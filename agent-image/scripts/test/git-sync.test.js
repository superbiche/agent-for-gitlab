import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureBranch, pullWithToken } from "../src/git.js";

// Each world is a bare "remote" plus a working clone. The runner builds
// https://<host>/<project>.git; an insteadOf rule in the clone's own config
// points that URL at the bare repository, so no network is involved. The
// user's global and system git configuration are kept out (signing, hooks).
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_TERMINAL_PROMPT: "0",
});

const OUTSIDE_CI = { env: {} };
const IN_CI = { env: { CI: "true" } };
const context = { host: "git.example.invalid", projectPath: "group/project", branch: "feature" };

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function commit(cwd, file, content, message) {
  writeFileSync(join(cwd, file), content);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

function world({ reachable = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "git-sync-")));
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  const clone = join(root, "clone");
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  commit(seed, "file.txt", "base\n", "base");
  git(seed, "push", "-q", remote, "main", "main:feature");
  git(root, "clone", "-q", "-b", "feature", remote, clone);
  const target = reachable ? remote : join(root, "missing.git");
  git(clone, "config", `url.${target}.insteadOf`, `https://${context.host}/${context.projectPath}.git`);
  const previous = process.cwd();
  process.chdir(clone);
  return {
    root,
    remote,
    seed,
    clone,
    // A commit on the remote branch that conflicts with the local one.
    pushRemoteChange(content = "remote\n") {
      git(seed, "checkout", "-q", "-B", "feature", "main");
      const sha = commit(seed, "file.txt", content, "remote change");
      git(seed, "push", "-q", "-f", remote, "feature");
      return sha;
    },
    dispose() {
      process.chdir(previous);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("outside CI, a sync where every attempt fails stops the run and keeps local commits and uncommitted work", () => {
  const w = world({ reachable: false });
  try {
    const local = commit(w.clone, "file.txt", "local\n", "agent work");
    writeFileSync(join(w.clone, "notes.txt"), "uncommitted\n");
    assert.throws(() => pullWithToken(context, OUTSIDE_CI), /git sync failed/);
    assert.equal(git(w.clone, "rev-parse", "HEAD"), local);
    assert.equal(git(w.clone, "rev-parse", "--abbrev-ref", "HEAD"), "feature");
    assert.equal(readFileSync(join(w.clone, "notes.txt"), "utf8"), "uncommitted\n");
  } finally {
    w.dispose();
  }
});

test("outside CI, a failed rebase is not followed by reset --hard: the local commit survives and the rebase is undone", () => {
  const w = world();
  try {
    w.pushRemoteChange();
    const local = commit(w.clone, "file.txt", "local\n", "agent work");
    assert.throws(() => pullWithToken(context, OUTSIDE_CI), error => {
      // The original pull error is surfaced, not a generic warning.
      assert.match(error.message, /git sync failed: pull --rebase/);
      assert.match(error.message, /CONFLICT|could not apply/i);
      return true;
    });
    assert.equal(git(w.clone, "rev-parse", "HEAD"), local);
    assert.equal(git(w.clone, "rev-parse", "--abbrev-ref", "HEAD"), "feature");
    assert.equal(readFileSync(join(w.clone, "file.txt"), "utf8"), "local\n");
    assert.equal(git(w.clone, "status", "--porcelain"), "");
  } finally {
    w.dispose();
  }
});

test("outside CI, uncommitted changes that block the pull are kept", () => {
  const w = world();
  try {
    w.pushRemoteChange();
    const head = git(w.clone, "rev-parse", "HEAD");
    writeFileSync(join(w.clone, "file.txt"), "work in progress\n");
    assert.throws(() => pullWithToken(context, OUTSIDE_CI), /git sync failed/);
    assert.equal(git(w.clone, "rev-parse", "HEAD"), head);
    assert.equal(readFileSync(join(w.clone, "file.txt"), "utf8"), "work in progress\n");
  } finally {
    w.dispose();
  }
});

test("outside CI, an existing local branch is checked out as it is, not moved to the current HEAD", () => {
  const w = world();
  try {
    const local = commit(w.clone, "agent.txt", "agent\n", "agent work");
    git(w.clone, "checkout", "-q", "-b", "elsewhere", "origin/main");
    ensureBranch(context, OUTSIDE_CI);
    assert.equal(git(w.clone, "rev-parse", "--abbrev-ref", "HEAD"), "feature");
    assert.equal(git(w.clone, "rev-parse", "HEAD"), local);
  } finally {
    w.dispose();
  }
});

test("in CI, the ephemeral checkout still falls back to the remote branch when the rebase fails", () => {
  const w = world();
  try {
    const remoteSha = w.pushRemoteChange();
    commit(w.clone, "file.txt", "local\n", "agent work");
    pullWithToken(context, IN_CI);
    assert.equal(git(w.clone, "rev-parse", "HEAD"), remoteSha);
    assert.equal(git(w.clone, "status", "--porcelain"), "");
  } finally {
    w.dispose();
  }
});

test("in CI, a sync where every attempt fails stops the run with both errors", () => {
  const w = world({ reachable: false });
  try {
    assert.throws(() => pullWithToken(context, IN_CI), error => {
      assert.match(error.message, /git sync failed/);
      assert.match(error.message, /pull --rebase/);
      assert.match(error.message, /fetch/);
      return true;
    });
  } finally {
    w.dispose();
  }
});

test("a successful pull rebases local commits onto the remote branch in and out of CI", () => {
  for (const options of [OUTSIDE_CI, IN_CI]) {
    const w = world();
    try {
      const remoteSha = w.pushRemoteChange("remote\n");
      commit(w.clone, "agent.txt", "agent\n", "agent work");
      pullWithToken(context, options);
      assert.equal(git(w.clone, "rev-parse", "HEAD~1"), remoteSha);
      assert.equal(git(w.clone, "log", "-1", "--format=%s"), "agent work");
    } finally {
      w.dispose();
    }
  }
});
