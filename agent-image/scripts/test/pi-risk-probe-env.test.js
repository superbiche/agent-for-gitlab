// The real-binary probe (checks/pi-risk-runtime.mjs) is run by hand, from developer and agent
// shells: no variant may hand the process it starts anything from the caller's environment.
// A fake Pi records what it was given; no real Pi is needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const scripts = fileURLToPath(new URL("..", import.meta.url));

for (const [variant, widened] of [["full", false], ["env-widened", true], ["no-guard-env-widened", true]]) {
  test(`the risk probe keeps the caller's environment from Pi (${variant})`, () => {
    const dir = mkdtempSync(join(tmpdir(), "probe-env-"));
    try {
      const seen = join(dir, "seen.json"), pi = join(dir, "pi");
      writeFileSync(pi, `#!${process.execPath}\nprocess.stdin.resume().on("end", () => require("node:fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.env)));\n`, { mode: 0o755 });
      // The probe then fails its own assertions, the fake having run nothing: only what Pi held matters.
      const probe = spawnSync(process.execPath, ["checks/pi-risk-runtime.mjs", variant], {
        cwd: scripts,
        encoding: "utf8",
        env: { PATH: process.env.PATH, TMPDIR: dir, PI_BIN: pi, CALLER_ONLY: "from-the-caller", GITLAB_TOKEN: "from-the-caller" },
      });
      let held;
      try { held = JSON.parse(readFileSync(seen, "utf8")); } catch { assert.fail(`the probe did not start Pi:\n${probe.stderr}`); }
      assert.deepEqual(Object.keys(held).filter(key => key === "CALLER_ONLY" || held[key] === "from-the-caller"), []);
      // The widened variants still hand Pi a CI credential to lose, a made-up one.
      assert.equal(held.GITLAB_TOKEN, widened ? "CI_TOKEN_CANARY" : undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
