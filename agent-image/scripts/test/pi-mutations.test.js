// The mutation check (verification/pi-mutations.mjs) runs the Pi tests in copies that leave
// node_modules out. The copies must still reach the installed Pi: without it the comparison
// tests skip and their mutants survive for the wrong reason. The real script runs here over a
// stand-in tree whose three "Pi tests" pass only when they find a Pi.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const STAND_IN = `import test from "node:test";
import assert from "node:assert/strict";
import { piDist } from "../verification/pi-dist.js";
test("the copy reaches the installed Pi", () => assert.ok(piDist()));
`;

function runMutationCheck(install) {
  const root = mkdtempSync(join(tmpdir(), "pi-mutations-check-"));
  const image = join(root, "agent-image");
  const scripts = join(image, "scripts");
  mkdirSync(join(scripts, "test"), { recursive: true });
  writeFileSync(join(scripts, "package.json"), '{ "type": "module" }\n');
  cpSync(fileURLToPath(new URL("../verification", import.meta.url)), join(scripts, "verification"), { recursive: true });
  for (const name of ["pi-runner", "pi-path-rules", "pi-native-read"]) writeFileSync(join(scripts, "test", `${name}.test.js`), STAND_IN);
  install(join(image, "pi-bootstrap", "node_modules"));
  // NODE_TEST_CONTEXT would make the script's own `node --test` report to this runner and exit 0.
  const env = { ...process.env };
  for (const name of ["PI_DIST", "REQUIRE_PI_DIST", "NODE_TEST_CONTEXT"]) delete env[name];
  try {
    return spawnSync(process.execPath, [join(scripts, "verification", "pi-mutations.mjs")], { env, encoding: "utf8" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("with only the pinned install, the mutated copies run against that Pi", () => {
  const run = runMutationCheck(modules => {
    const tools = join(modules, "@earendil-works", "pi-coding-agent", "dist", "core", "tools");
    mkdirSync(tools, { recursive: true });
    writeFileSync(join(tools, "path-utils.js"), "export {};\n");
  });
  assert.match(run.stdout, /baseline {2}unmutated copy passes/, run.stdout + run.stderr);
});

test("an install that holds no Pi is refused before any mutation runs", () => {
  const run = runMutationCheck(modules => mkdirSync(modules, { recursive: true }));
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /PI_DIST .* is required/);
  assert.equal(run.stdout, "");
});
