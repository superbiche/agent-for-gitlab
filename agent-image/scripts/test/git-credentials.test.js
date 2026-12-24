import test from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The whole runner (ai-runner.js) against a real git server that demands the
// token: a local HTTPS server in front of `git http-backend`. The fake pi
// commits and runs `git push` itself, as the agent does. HOME is temporary.
const TOKEN = "sentinel-token-4f1c2d";
const runner = fileURLToPath(new URL("../ai-runner.js", import.meta.url));
const stream = fileURLToPath(new URL("./fixtures/pi-events-ok.jsonl", import.meta.url));
const ISOLATED = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
const SEED = { ...ISOLATED, GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "seed", GIT_AUTHOR_EMAIL: "seed@example.invalid", GIT_COMMITTER_NAME: "seed", GIT_COMMITTER_EMAIL: "seed@example.invalid" };

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, env: SEED, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function commit(cwd, file, message) {
  writeFileSync(join(cwd, file), `${message}\n`);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

// A throwaway self-signed certificate, built here so that no key is committed
// and no openssl binary is needed. The client does not verify it.
function selfSigned() {
  const der = (tag, ...parts) => {
    const body = Buffer.concat(parts);
    const length = body.length < 128 ? [body.length] : body.length < 256 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 255];
    return Buffer.concat([Buffer.from([tag, ...length]), body]);
  };
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const algorithm = der(0x30, Buffer.from("06082a8648ce3d040302", "hex")); // ecdsa-with-SHA256
  const name = der(0x30, der(0x31, der(0x30, Buffer.from("0603550403", "hex"), der(0x0c, Buffer.from("localhost")))));
  const utc = ms => der(0x17, Buffer.from(`${new Date(ms).toISOString().replace(/[-:T]/g, "").slice(2, 14)}Z`));
  const validity = der(0x30, utc(Date.now() - 86400_000), utc(Date.now() + 86400_000));
  const body = der(0x30, der(0x02, Buffer.from([1])), algorithm, name, validity, name, publicKey.export({ type: "spki", format: "der" }));
  const certificate = der(0x30, body, algorithm, der(0x03, Buffer.from([0]), sign("sha256", body, privateKey)));
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }),
    cert: `-----BEGIN CERTIFICATE-----\n${certificate.toString("base64").match(/.{1,64}/g).join("\n")}\n-----END CERTIFICATE-----\n`,
  };
}

const listen = server => new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(`127.0.0.1:${server.address().port}`)));

async function world() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "git-credentials-")));
  const remote = join(root, "srv", "group", "project.git");
  const seed = join(root, "seed");
  const checkout = join(root, "checkout");
  const home = join(root, "home");
  for (const dir of [remote, seed, home]) mkdirSync(dir, { recursive: true });
  git(remote, "init", "-q", "--bare", "-b", "main");
  git(remote, "config", "http.receivepack", "true");
  git(seed, "init", "-q", "-b", "main");
  commit(seed, "base.txt", "base");
  git(seed, "push", "-q", remote, "main", "main:feature");
  git(root, "clone", "-q", "-b", "feature", remote, checkout);
  // The remote branch moves on, so the sync has something to fetch.
  git(seed, "checkout", "-q", "-b", "feature");
  const upstream = commit(seed, "upstream.txt", "upstream change");
  git(seed, "push", "-q", remote, "feature");

  const served = []; // "<user> <service>" of each request that carried the token
  const gitServer = createHttpsServer(selfSigned(), (req, res) => {
    const [user, password] = Buffer.from((req.headers.authorization || "").replace(/^Basic /, ""), "base64").toString().split(":");
    if (password !== TOKEN) {
      req.resume();
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="git"' }).end();
      return;
    }
    const url = new URL(req.url, "https://localhost");
    served.push(`${user} ${url.pathname.split("/").pop()}`);
    const backend = spawn("git", ["http-backend"], {
      env: {
        ...SEED, GIT_PROJECT_ROOT: join(root, "srv"), GIT_HTTP_EXPORT_ALL: "1", REMOTE_USER: user,
        REQUEST_METHOD: req.method, PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers["content-type"] || "", HTTP_CONTENT_ENCODING: req.headers["content-encoding"] || "",
        GIT_PROTOCOL: req.headers["git-protocol"] || "",
      },
      stdio: ["pipe", "pipe", "ignore"],
    });
    req.pipe(backend.stdin);
    const chunks = [];
    backend.stdout.on("data", chunk => chunks.push(chunk));
    backend.on("close", () => {
      const output = Buffer.concat(chunks);
      const split = output.indexOf("\r\n\r\n");
      const headers = Object.fromEntries(output.subarray(0, split).toString().split("\r\n").map(line => line.split(/:\s*/, 2)));
      const { Status: status = "200", ...rest } = headers;
      res.writeHead(Number.parseInt(status, 10), rest).end(output.subarray(split + 4));
    });
  });
  const notes = [];
  const api = createHttpServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => { notes.push(JSON.parse(body).body); res.writeHead(201, { "content-type": "application/json" }).end("{}"); });
  });
  const host = await listen(gitServer);
  const apiUrl = `http://${await listen(api)}`;

  const pi = join(root, "pi");
  writeFileSync(pi, `#!/bin/sh
if [ "$1" = --list-models ]; then echo "provider  model"; echo "anthropic  claude-sonnet-5-5"; exit 0; fi
cat > /dev/null
{ echo agent > agent.txt && git add agent.txt && git commit -q -m "agent change" && git push; } >&2 || exit 1
cat "${stream}"
`);
  chmodSync(pi, 0o755);
  const trace = join(root, "trace.jsonl");

  return {
    root, remote, checkout, home, host, served, notes, upstream,
    // Variables of the job are given in full: nothing leaks in from the machine running the tests.
    async run(cwd, env) {
      const child = spawn(process.execPath, [runner], {
        cwd,
        env: {
          ...ISOLATED, HOME: home, PI_BIN: pi, PI_MODEL: "anthropic/claude-sonnet-5-5",
          CI_SERVER_HOST: host, AI_PROJECT_PATH: "group/project", AI_BRANCH: "feature",
          AI_RESOURCE_TYPE: "mr", AI_RESOURCE_ID: "7", DIRECT_PROMPT: "change something",
          AI_OUTPUT_PATH: join(root, "ai-output.json"), GIT_TRACE2_EVENT: trace,
          // Given as the caller's own GIT_CONFIG_* entry: a runner that overwrote it could not reach the server.
          GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.sslVerify", GIT_CONFIG_VALUE_0: "false",
          CI_API_V4_URL: apiUrl, ...env,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let log = "";
      for (const output of [child.stdout, child.stderr]) output.on("data", chunk => { log += chunk; });
      const status = await new Promise(resolve => child.on("close", resolve));
      return { status, log };
    },
    // argv of every git process and of everything git started, credential helpers included.
    argv: () => readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(event => event.argv).map(event => event.argv.join(" ")),
    dispose() {
      gitServer.closeAllConnections(); gitServer.close();
      api.closeAllConnections(); api.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function filesContaining(root, needles) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name))
    .filter(file => { const bytes = readFileSync(file); return needles.some(needle => bytes.includes(needle)); });
}

const GITLAB = { GITLAB_TOKEN: TOKEN, CI_PROJECT_ID: "7", AI_GITLAB_USERNAME: "bot", AI_GITLAB_EMAIL: "bot@example.invalid" };
const USER_CONFIG = "[user]\n\tname = A Person\n\temail = person@example.invalid\n[credential]\n\thelper = store\n[credential \"https://127.0.0.1\"]\n\thelper = store\n";

test("outside CI, a run on a real checkout writes neither the user's git config nor a token, and keeps the tracking refs", async () => {
  const w = await world();
  try {
    // The user keeps credentials with git's own `store`: git must not hand it the bot's token either.
    writeFileSync(join(w.home, ".gitconfig"), USER_CONFIG);
    git(w.checkout, "remote", "set-url", "origin", "git@git.example.invalid:group/project.git");
    const refs = git(w.checkout, "for-each-ref", "refs/remotes");
    assert.match(refs, /refs\/remotes\/origin\/main/);

    const { status, log } = await w.run(w.checkout, GITLAB);
    assert.equal(status, 0, log);

    assert.equal(existsSync(join(w.home, ".git-credentials")), false, "no credential store");
    assert.equal(readFileSync(join(w.home, ".gitconfig"), "utf8"), USER_CONFIG, "global config unchanged");
    const names = output => output.split("\n").map(line => line.split("\t")[1]);
    const after = git(w.checkout, "for-each-ref", "refs/remotes");
    assert.deepEqual(names(after), names(refs), "tracking refs kept");
    assert.equal(after.split("\n").find(line => line.endsWith("origin/main")), refs.split("\n").find(line => line.endsWith("origin/main")));
    assert.equal(git(w.checkout, "rev-parse", "--abbrev-ref", "feature@{upstream}"), "origin/feature", "upstream setting kept");
    assert.equal(git(w.checkout, "remote", "get-url", "origin"), `https://${w.host}/group/project.git`);
  } finally {
    w.dispose();
  }
});

test("outside CI, the sync's fetch and the agent's push authenticate, and the token is in no argv, URL, log or file", async () => {
  const w = await world();
  try {
    const { status, log } = await w.run(w.checkout, GITLAB);
    assert.equal(status, 0, log);

    assert.ok(w.served.includes("bot git-upload-pack"), "authenticated fetch");
    assert.ok(w.served.includes("bot git-receive-pack"), "authenticated push");
    assert.equal(git(w.remote, "log", "-1", "--format=%s <%ae>", "feature"), "agent change <bot@example.invalid>");
    assert.equal(git(w.remote, "rev-parse", "feature~1"), w.upstream, "pushed on top of what the sync fetched");

    const secrets = [TOKEN, Buffer.from(`bot:${TOKEN}`).toString("base64")];
    const argv = w.argv();
    for (const expected of [/^git pull --rebase /, /^git push$/, / get$/]) assert.ok(argv.some(line => expected.test(line)), `the probe saw ${expected}`);
    assert.deepEqual(argv.filter(line => secrets.some(secret => line.includes(secret))), [], "argv");
    assert.equal(secrets.some(secret => log.includes(secret) || w.notes.join("\n").includes(secret)), false, "logs and posted note");
    // .git/config (the remote URL), HOME, the artifact and the trace are all under root.
    assert.deepEqual(filesContaining(w.root, secrets), [], "files");
  } finally {
    w.dispose();
  }
});

test("the GitHub job, which has no CI variable (sudo resets it), clones, syncs and pushes without storing the token", async () => {
  const w = await world();
  const workdir = join(w.root, "job");
  mkdirSync(workdir);
  try {
    const { status, log } = await w.run(workdir, {
      AI_PLATFORM: "github", GITHUB_TOKEN: TOKEN, AI_GITHUB_USERNAME: "github-actions[bot]", AI_RESOURCE_TYPE: "pull_request",
    });
    assert.equal(status, 0, log);
    assert.ok(w.served.includes("x-access-token git-upload-pack"));
    assert.ok(w.served.includes("x-access-token git-receive-pack"));
    assert.equal(git(w.remote, "log", "-1", "--format=%s <%ae>", "feature"), "agent change <41898282+github-actions[bot]@users.noreply.github.com>");
    assert.deepEqual(readdirSync(w.home), [], "nothing written to HOME");
    assert.deepEqual(filesContaining(w.root, [TOKEN]), []);
  } finally {
    w.dispose();
  }
});

// Unchanged behaviour, so this one also passes on the code before #2405.
test("in CI, the credential and git settings stay in the job's HOME, so a later command of the job can push", async () => {
  const w = await world();
  try {
    git(w.checkout, "remote", "set-url", "origin", `https://gitlab-ci-token:job-token@${w.host}/group/project.git`);
    const { status, log } = await w.run(w.checkout, { ...GITLAB, CI: "true" });
    assert.equal(status, 0, log);
    assert.equal(git(w.checkout, "remote", "get-url", "origin"), `https://${w.host}/group/project.git`, "the job token's URL is replaced");

    const later = { ...ISOLATED, HOME: w.home };
    const setting = key => execFileSync("git", ["config", "--global", key], { env: later, encoding: "utf8" }).trim();
    assert.deepEqual(["credential.helper", "user.name", "user.email", "push.autoSetupRemote", "pull.rebase"].map(setting),
      ["store", "bot", "bot@example.invalid", "true", "true"]);
    commit(w.checkout, "later.txt", "later step");
    await new Promise((resolve, reject) => {
      const push = spawn("git", ["-c", "http.sslVerify=false", "push", "-q"], { cwd: w.checkout, env: later, stdio: "ignore" });
      push.on("close", code => (code === 0 ? resolve() : reject(new Error(`later push exited ${code}`))));
    });
    assert.equal(git(w.remote, "log", "-1", "--format=%s", "feature"), "later step");
  } finally {
    w.dispose();
  }
});
