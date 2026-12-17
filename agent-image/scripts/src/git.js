import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import logger from "./logger.js";

export function gitSetup(context) {
  // Set credential helper to store credentials
  execFileSync("git", ["config", "--global", "credential.helper", "store"], {
    encoding: "utf8",
  });

  // The identity git writes commits with, the sync's pull --rebase included:
  // a rebase that replays a local commit fails without one.
  const identity = gitIdentity(context);
  if (identity) {
    logger.info(`Configuring git user as ${identity.name} <${identity.email}>`);
    execFileSync("git", ["config", "--global", "user.name", identity.name], {
      encoding: "utf8",
    });
    execFileSync("git", ["config", "--global", "user.email", identity.email], {
      encoding: "utf8",
    });
  } else if (context.username) {
    logger.warn(`No commit email for ${context.username}; a sync that rebases will fail with "Committer identity unknown"`);
  }

  // Prepare credential approval input. GitHub uses the x-access-token
  // username convention; the token itself is never logged.
  const gitPassword = context.platform === "github"
    ? (context.githubToken || process.env.GITHUB_TOKEN)
    : context.gitlabToken;
  const gitUsername = context.platform === "github" ? "x-access-token" : context.username;
  const credentialInput = [
    "protocol=https",
    `host=${context.host}`,
    `username=${gitUsername}`,
    `password=${gitPassword}`,
    "",
  ].join("\n");

  logger.info(`Configured git for host ${context.host} as user ${context.username}`);

  // Approve credentials for git
  execFileSync("git", ["credential", "approve"], {
    input: credentialInput,
    encoding: "utf8",
  });

  // Set additional git settings
  execFileSync("git", ["config", "--global", "push.autoSetupRemote", "true"], {
    encoding: "utf8",
  });
  execFileSync("git", ["config", "--global", "pull.rebase", "true"], {
    encoding: "utf8",
  });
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
// throwaway checkout. CI=true is that signal: GitLab CI and GitHub Actions set
// it. Anywhere else (the local-test recipe run against a real checkout) the
// runner never moves a branch pointer nor resets, and a sync it cannot
// complete stops the run instead of working on an unknown tree.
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

function setRemote(context, cwd) {
  // Set default remote and branch for push
  const remoteUrl = `https://${context.host}/${context.projectPath}.git`;
  try {
    execFileSync("git", ["remote", "remove", "origin"], { encoding: "utf8", cwd });
  } catch { }
  logger.info(`Setting remote 'origin' to ${remoteUrl}`);
  execFileSync("git", ["remote", "add", "origin", remoteUrl], { encoding: "utf8", cwd });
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

export function cloneRepository(cloneUrl, targetDir) {
  logger.start(`Cloning repository into ${targetDir}...`);
  execFileSync("git", ["clone", cloneUrl, targetDir], {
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
    cloneRepository(baseUrl, targetDir);
    process.chdir(targetDir);
  }

  ensureBranch(context);
}
