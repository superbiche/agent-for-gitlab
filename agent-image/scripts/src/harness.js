import { runPi } from "./pi.js";

// OpenCode was retired (K22, 2026-12-17); Pi is the only harness. AGENT_HARNESS may be
// unset or "pi". Any other value, "opencode" included, is refused here too (validateConfig
// refuses it earlier, inside the runner's error path): never a silent fall back.
export const HARNESS = "pi";

export function harnessError(harness) {
  if (harness === "opencode") return `AGENT_HARNESS "opencode" is no longer supported: OpenCode was retired from this image (K22, 2026-12-17) and Pi is the only harness. Unset AGENT_HARNESS or set it to "pi".`;
  return `Unknown AGENT_HARNESS ${JSON.stringify(harness)}; Pi is the only harness (unset AGENT_HARNESS or set it to "pi").`;
}

export function runAgent(context, prompt, options) {
  if (context.harness === HARNESS || context.harness === undefined) return runPi(context, prompt, options);
  throw new Error(harnessError(context.harness));
}
