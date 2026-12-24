import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitIdentity, gitSetup, pullWithToken } from "../src/git.js";

// The GitHub job (github-utils/ai-agent.yml) passes AI_GITHUB_USERNAME and no
// email. Its pull --rebase replays the PR branch's commits onto the remote
// branch, which writes commits, so git needs a committer identity there.
// That job has no CI variable (sudo resets it), so gitSetup configures git
// through the environment here. HOME and the global config are throwaway, the
// commits of the world carry their own identity on the command line, and
// user.useConfigOnly stands for the runner, where git cannot guess one.
const root = realpathSync(mkdtempSync(join(tmpdir(), "git-identity-")));
const globalConfig = join(root, "gitconfig");
writeFileSync(globalConfig, "[user]\n\tuseConfigOnly = true\n");
for (const name of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL", "CI"]) {
  delete process.env[name];
}
Object.assign(process.env, {
  HOME: root,
  GIT_CONFIG_GLOBAL: globalConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
});
test.after(() => rmSync(root, { recursive: true, force: true }));

const host = "github.example.invalid";
const githubContext = {
  platform: "github",
  host,
  projectPath: "owner/repo",
  branch: "feature",
  username: "github-actions[bot]",
  githubToken: "not-a-token",
};
const AS = ["-c", "user.name=someone", "-c", "user.email=someone@example.invalid"];

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function commit(cwd, file, content, message) {
  writeFileSync(join(cwd, file), content);
  git(cwd, "add", file);
  git(cwd, ...AS, "commit", "-q", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

// A clone whose branch is one commit behind the remote and one commit ahead,
// on different files: the sync must rebase, without conflict.
function behindBranch(name) {
  const dir = join(root, name);
  const remote = join(dir, "remote.git");
  const seed = join(dir, "seed");
  const clone = join(dir, "clone");
  mkdirSync(seed, { recursive: true });
  git(dir, "init", "-q", "--bare", "-b", "main", remote);
  git(seed, "init", "-q", "-b", "feature");
  commit(seed, "base.txt", "base\n", "base");
  git(seed, "push", "-q", remote, "feature");
  git(dir, "clone", "-q", "-b", "feature", remote, clone);
  git(clone, "config", `url.${remote}.insteadOf`, `https://${host}/owner/repo.git`);
  const remoteSha = commit(seed, "upstream.txt", "upstream\n", "upstream change");
  git(seed, "push", "-q", remote, "feature");
  commit(clone, "local.txt", "local\n", "branch change");
  return { clone, remoteSha };
}

function inDir(dir, fn) {
  const previous = process.cwd();
  process.chdir(dir);
  try {
    return fn();
  } finally {
    process.chdir(previous);
  }
}

test("without a committer identity, the sync's rebase of a branch behind its base fails (the failure this fixes)", () => {
  writeFileSync(globalConfig, "[user]\n\tuseConfigOnly = true\n");
  const { clone } = behindBranch("without");
  assert.throws(
    () => inDir(clone, () => pullWithToken(githubContext, { env: {} })),
    /Committer identity unknown|no email was given|unable to auto-detect/,
  );
});

test("on GitHub, gitSetup gives the agent's account a committer identity and the sync rebases the branch", () => {
  writeFileSync(globalConfig, "[user]\n\tuseConfigOnly = true\n");
  gitSetup(githubContext);
  assert.equal(git(root, "config", "user.name"), "github-actions[bot]");
  assert.equal(git(root, "config", "user.email"), "41898282+github-actions[bot]@users.noreply.github.com");
  const { clone, remoteSha } = behindBranch("with");
  inDir(clone, () => pullWithToken(githubContext, { env: {} }));
  assert.equal(git(clone, "rev-parse", "HEAD~1"), remoteSha);
  assert.equal(git(clone, "log", "-1", "--format=%cn <%ce>"), "github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>");
});

test("gitIdentity keeps the webhook's GitLab identity and sets none it cannot name", () => {
  assert.deepEqual(gitIdentity({ platform: "gitlab", username: "bot", email: "bot@example.invalid" }), { name: "bot", email: "bot@example.invalid" });
  assert.equal(gitIdentity({ platform: "gitlab", username: "bot" }), null);
  assert.equal(gitIdentity({ platform: "github", username: "someone-else" }), null);
  assert.equal(gitIdentity({ platform: "github" }), null);
});
