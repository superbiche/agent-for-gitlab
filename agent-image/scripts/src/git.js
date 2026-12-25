import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import logger from "./logger.js";

export function gitSetup(context, { env = process.env } = {}) {
  const settings = [["push.autoSetupRemote", "true"], ["pull.rebase", "true"]];

  // The identity git writes commits with, the sync's pull --rebase included:
  // a rebase that replays a local commit fails without one.
  const identity = gitIdentity(context);
  if (identity) {
    logger.info(`Configuring git user as ${identity.name} <${identity.email}>`);
    settings.push(["user.name", identity.name], ["user.email", identity.email]);
  } else if (context.username) {
    logger.warn(`No commit email for ${context.username}; a sync that rebases will fail with "Committer identity unknown"`);
  }

  if (isEphemeralCheckout(env)) {
    storeGitSetup(context, settings);
  } else {
    Object.assign(env, runGitEnv(context, settings, env));
  }
  logger.info(`Configured git for host ${context.host} as user ${context.username}`);
}

// GitHub uses the x-access-token username convention; the token itself is
// never logged.
function gitUsername(context) {
  return context.platform === "github" ? "x-access-token" : context.username;
}

// CI: HOME belongs to the job, and what is written there outlives the runner
// process, so a later command of a consumer's job can still push.
function storeGitSetup(context, settings) {
  for (const [key, value] of [["credential.helper", "store"], ...settings]) {
    execFileSync("git", ["config", "--global", key, value], { encoding: "utf8" });
  }
  const password = context.platform === "github"
    ? (context.githubToken || process.env.GITHUB_TOKEN)
    : context.gitlabToken;
  execFileSync("git", ["credential", "approve"], {
    input: [
      "protocol=https",
      `host=${context.host}`,
      `username=${gitUsername(context)}`,
      `password=${password}`,
      "",
    ].join("\n"),
    encoding: "utf8",
  });
}

// Outside CI, HOME is a person's: nothing is written there and the token is
// not stored. The same setup travels in the environment as GIT_CONFIG_*, git's
// environment form of `-c`, so it covers every git command of this run (the
// runner's own, and the agent's `git push`, which the runner does not launch)
// and ends with it. The helper names the token's variable, never its value.
// The empty helper comes first: it clears the user's own helpers for this
// host, which git would otherwise ask to store the token once it has worked.
function runGitEnv(context, settings, env) {
  const tokenVariable = context.platform === "github" ? "GITHUB_TOKEN" : "GITLAB_TOKEN";
  const helperKey = `credential.https://${context.host}.helper`;
  const helper = `!f() { if test "$1" = get; then printf 'username=%s\\npassword=%s\\n' "$AI_GIT_USERNAME" "$${tokenVariable}"; fi; }; f`;
  const entries = [[helperKey, ""], [helperKey, helper], ...settings];
  const first = Number(env.GIT_CONFIG_COUNT) || 0;
  const result = {
    AI_GIT_USERNAME: gitUsername(context) || "oauth2",
    GIT_CONFIG_COUNT: String(first + entries.length),
  };
  entries.forEach(([key, value], index) => {
    result[`GIT_CONFIG_KEY_${first + index}`] = key;
    result[`GIT_CONFIG_VALUE_${first + index}`] = value;
  });
  return result;
}

// GitHub attributes a commit to a bot account through its noreply address,
// <user id>+<login>@users.noreply.github.com. The GitHub workflow template
// runs the agent as github-actions[bot] (AI_GITHUB_USERNAME), user id 41898282.
const GITHUB_NOREPLY_EMAILS = {
  "github-actions[bot]": "41898282+github-actions[bot]@users.noreply.github.com",
};

// The account the agent acts as: AI_GITLAB_USERNAME/AI_GITLAB_EMAIL from the
// webhook on GitLab; on GitHub the workflow passes only the login, so the
// email is that account's noreply address.
export function gitIdentity(context) {
  if (!context.username) return null;
  if (context.email) return { name: context.username, email: context.email };
  if (context.platform === "github" && GITHUB_NOREPLY_EMAILS[context.username]) {
    return { name: context.username, email: GITHUB_NOREPLY_EMAILS[context.username] };
  }
  return null;
}

export function currentBranch() {
  return execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
    encoding: "utf8",
  }).trim();
}

// `checkout -B` and `reset --hard` discard work, so they only run in a
// throwaway checkout. CI=true is that signal: GitLab CI sets it. Anywhere else
// (the local-test recipe run against a real checkout, and the GitHub job, whose
// sudo drops CI) the runner never moves a branch pointer nor resets, and a sync
// it cannot complete stops the run instead of working on an unknown tree.
export function isEphemeralCheckout(env = process.env) {
  return env.CI === "true";
}

const SYNC_GIT_OPTIONS = { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] };

function git(args, cwd) {
  return execFileSync("git", args, cwd ? { ...SYNC_GIT_OPTIONS, cwd } : SYNC_GIT_OPTIONS);
}

// What git said, not just "Command failed": stderr, then stdout (where a
// rebase prints its CONFLICT lines), without git's hint lines.
function gitFailure(error) {
  const lines = [error?.stderr, error?.stdout]
    .flatMap(stream => String(stream || "").split("\n"))
    .map(line => line.trimEnd())
    .filter(line => line.trim() !== "" && !/^\s*hint:/.test(line));
  const detail = lines.length > 0 ? lines : [String(error?.message || error || "unknown error").trim()];
  return detail.slice(-12).join("\n").slice(-1500);
}

function localBranchExists(branch) {
  try {
    git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

function gitPathExists(name, cwd) {
  try {
    return existsSync(path.resolve(cwd || process.cwd(), git(["rev-parse", "--git-path", name], cwd).trim()));
  } catch {
    return false;
  }
}

function rebaseInProgress(cwd) {
  return gitPathExists("rebase-merge", cwd) || gitPathExists("rebase-apply", cwd);
}

const OPERATIONS = [
  ["rebase-merge", "a rebase"],
  ["rebase-apply", "a rebase or am"],
  ["MERGE_HEAD", "a merge"],
  ["CHERRY_PICK_HEAD", "a cherry-pick"],
  ["REVERT_HEAD", "a revert"],
  ["BISECT_LOG", "a bisect"],
];

// Outside CI a switch must not strand work. Not in the middle of a rebase,
// merge, cherry-pick, revert or bisect (a commit made during it is on no
// branch, and the operation would continue on the wrong one), and not from a
// detached HEAD whose commit no local branch holds: git only warns that it
// leaves commits behind, on a stderr nobody reads.
function refuseUnsafeSwitch(current, branch) {
  const operation = OPERATIONS.find(([name]) => gitPathExists(name));
  if (operation) {
    throw new Error(
      `git sync failed: ${operation[1]} is in progress; outside CI the runner does not switch to ${branch} ` +
      "in the middle of it. Finish or abort it, then run again.",
    );
  }
  if (current !== "HEAD") return;
  const holders = git(["for-each-ref", "--contains", "HEAD", "--format=%(refname)", "refs/heads"]).trim();
  if (holders === "") {
    const sha = git(["rev-parse", "--short", "HEAD"]).trim();
    throw new Error(
      `git sync failed: HEAD is detached at ${sha} and no local branch holds it; outside CI the runner does not ` +
      `switch to ${branch}, which would leave that commit on no branch. Put it on a branch, then run again.`,
    );
  }
}

export function ensureBranch(context, { env = process.env } = {}) {
  const cur = currentBranch();
  if (cur !== context.branch) {
    logger.info(`Checking out branch '${context.branch}' (was '${cur}')`);
    if (isEphemeralCheckout(env)) {
      git(["checkout", "-B", context.branch]);
    } else {
      refuseUnsafeSwitch(cur, context.branch);
      git(localBranchExists(context.branch) ? ["checkout", context.branch] : ["checkout", "-b", context.branch]);
    }
  }

  pullWithToken(context, { env });
}

export function pullWithToken(context, { env = process.env } = {}) {
  const remoteUrl = `https://${context.host}/${context.projectPath}.git`;
  const source = `${context.host}/${context.projectPath} branch ${context.branch}`;
  logger.start(`Pulling latest changes from ${context.host}/${context.projectPath}...`);
  // Every step runs at the top level: a conflicting rebase can delete the
  // directory the run started in, and git cannot run from a deleted directory.
  const top = git(["rev-parse", "--show-toplevel"]).trim();
  const rebaseBefore = rebaseInProgress(top);
  let pullError = null;
  try {
    // Use rebase strategy to handle divergent branches
    git(["pull", "--rebase", remoteUrl, context.branch], top);
  } catch (error) {
    pullError = gitFailure(error);
  }
  if (pullError === null) {
    setRemote(context, top);
    return;
  }

  // Undo only a rebase this pull started; never one that was already there.
  let abortNote = "";
  if (!rebaseBefore && rebaseInProgress(top)) {
    try {
      git(["rebase", "--abort"], top);
    } catch (error) {
      abortNote = `; rebase --abort also failed: ${gitFailure(error)}`;
    }
  }

  if (!isEphemeralCheckout(env)) {
    throw new Error(
      `git sync failed: pull --rebase from ${source} failed: ${pullError}${abortNote}. ` +
      "Outside CI (CI is not \"true\") the runner does not fall back to reset --hard, " +
      "which would discard local commits and uncommitted work" +
      (abortNote ? "; the rebase this pull started could not be undone, see above." : "; the checkout is left as it was."),
    );
  }

  if (abortNote) {
    // A reset under a rebase that is still open would report success on a
    // detached HEAD with the branch left where it was.
    throw new Error(
      `git sync failed: pull --rebase from ${source} failed: ${pullError}${abortNote}. ` +
      "The checkout state is unknown, so the run stops.",
    );
  }

  logger.warn(`Pull with rebase failed (${pullError}); CI checkout is ephemeral, resetting to the remote branch`);
  try {
    git(["fetch", remoteUrl, context.branch], top);
    git(["reset", "--hard", "FETCH_HEAD"], top);
  } catch (error) {
    throw new Error(
      `git sync failed: pull --rebase from ${source} failed: ${pullError}${abortNote}; ` +
      `then fetch + reset --hard failed: ${gitFailure(error)}. The checkout state is unknown, so the run stops.`,
    );
  }
  setRemote(context, top);
  logger.info("Synced with the remote branch by reset --hard");
}

// Point origin at the project for the agent's push, with no credential in the
// URL. set-url, not remove + add: removing a remote deletes its tracking refs
// and every branch's upstream setting.
function setRemote(context, cwd) {
  const remoteUrl = `https://${context.host}/${context.projectPath}.git`;
  const verb = git(["remote"], cwd).split("\n").includes("origin") ? "set-url" : "add";
  logger.info(`Setting remote 'origin' to ${remoteUrl}`);
  git(["remote", verb, "origin", remoteUrl], cwd);
}

export function isInsideGitRepo() {
  try {
    const out = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    return out === "true";
  } catch {
    return false;
  }
}

// A fresh clone starts on the branch the run is for. Cloned on the default
// branch and then synced, a pull request head would have the default branch's
// newer commits replayed on top of it.
export function cloneRepository(cloneUrl, targetDir, branch) {
  logger.start(`Cloning repository into ${targetDir}...`);
  execFileSync("git", ["clone", ...(branch ? ["--branch", branch] : []), cloneUrl, targetDir], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  });
  logger.success("Clone completed");
}

export function setupLocalRepository(context) {
  const targetDir = path.resolve(context.checkoutDir);

  if (existsSync(path.join(targetDir, ".git"))) {
    process.chdir(targetDir);
    logger.info(`Using existing checkout at ${targetDir}`);
  } else {
    const baseUrl = `https://${context.host}/${context.projectPath}.git`;
    cloneRepository(baseUrl, targetDir, context.branch);
    process.chdir(targetDir);
  }

  ensureBranch(context);
}
