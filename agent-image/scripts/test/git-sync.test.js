import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureBranch, pullWithToken, setupLocalRepository } from "../src/git.js";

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
      // git prints CONFLICT on stdout, before its hints on stderr.
      assert.match(error.message, /CONFLICT \(content\): Merge conflict in file\.txt/);
      assert.match(error.message, /could not apply/i);
      assert.doesNotMatch(error.message, /hint:/);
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

// A git on PATH that fails `rebase --abort` and runs the real git otherwise.
function withFailingAbort(root, fn) {
  const bin = join(root, "bin");
  mkdirSync(bin);
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "git"),
    `#!/bin/sh\nif [ "$1" = rebase ] && [ "$2" = --abort ]; then echo "fatal: simulated abort failure" >&2; exit 1; fi\nexec "${real}" "$@"\n`);
  chmodSync(join(bin, "git"), 0o755);
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  try {
    return fn();
  } finally {
    process.env.PATH = saved;
  }
}

test("outside CI, a detached HEAD carrying a commit no branch holds stops the run instead of switching", () => {
  const w = world();
  try {
    git(w.clone, "checkout", "-q", "--detach");
    const detached = commit(w.clone, "agent.txt", "agent\n", "detached work");
    assert.throws(() => ensureBranch(context, OUTSIDE_CI), /git sync failed: HEAD is detached at [0-9a-f]+ and no local branch holds it/);
    assert.equal(git(w.clone, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
    assert.equal(git(w.clone, "rev-parse", "HEAD"), detached);
  } finally {
    w.dispose();
  }
});

test("outside CI, a detached HEAD that a local branch holds is switched as before", () => {
  const w = world();
  try {
    const tip = git(w.clone, "rev-parse", "HEAD");
    git(w.clone, "checkout", "-q", "--detach");
    ensureBranch(context, OUTSIDE_CI);
    assert.equal(git(w.clone, "rev-parse", "--abbrev-ref", "HEAD"), "feature");
    assert.equal(git(w.clone, "rev-parse", "HEAD"), tip);
  } finally {
    w.dispose();
  }
});

test("outside CI, the user's own rebase in progress stops the run before any switch; its commit and uncommitted work stay", () => {
  const w = world();
  try {
    git(w.clone, "checkout", "-q", "-b", "topic");
    commit(w.clone, "topic.txt", "one\n", "topic work");
    execFileSync("git", ["rebase", "-q", "-i", "HEAD~1"], {
      cwd: w.clone,
      env: { ...process.env, GIT_SEQUENCE_EDITOR: "sed -i -e s/^pick/edit/" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const during = commit(w.clone, "during.txt", "during\n", "made during the rebase");
    // file.txt is the same on both branches, so git itself would carry the change across a switch.
    writeFileSync(join(w.clone, "file.txt"), "uncommitted\n");
    assert.throws(() => ensureBranch(context, OUTSIDE_CI), /git sync failed: a rebase is in progress/);
    assert.equal(git(w.clone, "rev-parse", "HEAD"), during);
    assert.ok(existsSync(join(w.clone, ".git", "rebase-merge")));
    assert.equal(readFileSync(join(w.clone, "file.txt"), "utf8"), "uncommitted\n");
  } finally {
    w.dispose();
  }
});

test("outside CI, a run started in a directory the rebase deletes still undoes the rebase", () => {
  const w = world();
  try {
    // The base gains sub/; the remote then deletes it and conflicts with the local commit.
    git(w.seed, "checkout", "-q", "-B", "feature", "main");
    mkdirSync(join(w.seed, "sub"));
    commit(w.seed, "sub/keep.txt", "keep\n", "add sub");
    git(w.seed, "push", "-q", "-f", w.remote, "feature");
    git(w.clone, "pull", "-q", "--ff-only", "origin", "feature");
    git(w.seed, "rm", "-q", "-r", "sub");
    commit(w.seed, "file.txt", "remote\n", "remote change");
    git(w.seed, "push", "-q", w.remote, "feature");
    const local = commit(w.clone, "file.txt", "local\n", "agent work");
    process.chdir(join(w.clone, "sub"));
    assert.throws(() => pullWithToken(context, OUTSIDE_CI), /the checkout is left as it was/);
    assert.equal(existsSync(join(w.clone, ".git", "rebase-merge")), false);
    assert.equal(git(w.clone, "rev-parse", "--abbrev-ref", "HEAD"), "feature");
    assert.equal(git(w.clone, "rev-parse", "HEAD"), local);
    assert.equal(readFileSync(join(w.clone, "sub", "keep.txt"), "utf8"), "keep\n");
  } finally {
    w.dispose();
  }
});

test("a rebase --abort that fails stops the run in and out of CI, and CI does not reset", () => {
  for (const [options, message] of [[OUTSIDE_CI, /could not be undone/], [IN_CI, /The checkout state is unknown/]]) {
    const w = world();
    try {
      w.pushRemoteChange();
      commit(w.clone, "file.txt", "local\n", "agent work");
      withFailingAbort(w.root, () => {
        assert.throws(() => pullWithToken(context, options), error => {
          assert.match(error.message, /rebase --abort also failed: fatal: simulated abort failure/);
          assert.match(error.message, message);
          assert.doesNotMatch(error.message, /reset --hard failed/);
          return true;
        });
      });
      // The rebase this pull started is still open: nothing reset it away.
      assert.ok(existsSync(join(w.clone, ".git", "rebase-merge")));
      assert.notEqual(git(w.clone, "rev-parse", "--abbrev-ref", "HEAD"), "feature");
    } finally {
      w.dispose();
    }
  }
});

// The GitHub job starts outside any repository and clones for the branch the webhook named.
// The default branch has moved on since the pull request head was cut from it.
function cloneWorld() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "git-clone-")));
  const remote = join(root, "remote.git");
  const seed = join(root, "seed");
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  commit(seed, "file.txt", "base\n", "base");
  git(seed, "checkout", "-q", "-b", "pr/head");
  const head = commit(seed, "pr.txt", "pull request\n", "pr work");
  git(seed, "checkout", "-q", "main");
  const main = commit(seed, "main.txt", "moved on\n", "later work on main");
  git(seed, "push", "-q", remote, "main", "pr/head");
  const previous = { cwd: process.cwd(), ci: process.env.CI };
  delete process.env.CI;
  Object.assign(process.env, {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${remote}.insteadOf`,
    GIT_CONFIG_VALUE_0: `https://${context.host}/${context.projectPath}.git`,
  });
  const checkoutDir = join(root, "repo");
  return {
    checkoutDir,
    head,
    main,
    setup(branch) {
      setupLocalRepository({ ...context, branch, checkoutDir });
      return { branch: git(checkoutDir, "rev-parse", "--abbrev-ref", "HEAD"), sha: git(checkoutDir, "rev-parse", "HEAD") };
    },
    dispose() {
      process.chdir(previous.cwd);
      if (previous.ci !== undefined) process.env.CI = previous.ci;
      for (const name of ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"]) delete process.env[name];
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("a fresh clone for a pull request head is exactly that head, not the default branch replayed on it", () => {
  const w = cloneWorld();
  try {
    assert.deepEqual(w.setup("pr/head"), { branch: "pr/head", sha: w.head });
    assert.equal(existsSync(join(w.checkoutDir, "main.txt")), false);
  } finally {
    w.dispose();
  }
});

test("a fresh clone for the default branch is its tip", () => {
  const w = cloneWorld();
  try {
    assert.deepEqual(w.setup("main"), { branch: "main", sha: w.main });
  } finally {
    w.dispose();
  }
});

test("a fresh clone for a branch the repository does not hold stops the run", () => {
  const w = cloneWorld();
  try {
    assert.throws(() => w.setup("gone"), /Remote branch gone not found/);
  } finally {
    w.dispose();
  }
});
