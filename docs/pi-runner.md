# Pi runner

The runner drives Pi (`@earendil-works/pi-coding-agent`, pinned 1.10.0 by `agent-image/pi-bootstrap/package-lock.json`).
Pi is the only harness: OpenCode was retired from the image on 2026-12-17 (campaign K22). `AGENT_HARNESS` may be
unset or `pi`; `opencode` fails the job at start with a message naming the retirement, and any other value fails it
as unknown. There is no fall back.

## Model variables

- `PI_MODEL`: the model, a `provider/model` id from Pi's catalogue (`pi --list-models`), e.g. `deepseek/deepseek-flash`.
  A model Pi does not know fails before any model call. The GitHub webhook lane sends `PI_MODEL` in `client_payload`
  (plus `OPENCODE_MODEL` while no agent prompt is configured); the GitLab webhook forwards `PI_MODEL` when set on
  the webhook and keeps `OPENCODE_MODEL` for pinned GitLab consumers.
- `OPENCODE_MODEL`: deprecated alias, still read because pinned GitLab webhooks/consumers still send it. The job logs
  a deprecation warning when the model comes from it. `PI_MODEL` wins when both are set; set `PI_MODEL` when the
  webhook's value is not a Pi id. `REVIEW_SMALL_MODEL` is not translated.
- Provider key variables (`DEEPSEEK_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, ...) are unchanged. Not
  supported by Pi in this image: `Z_API_KEY` (a zai provider needs a `models.json` entry), `AZURE_RESOURCE_NAME`
  (Pi's azure provider reads `AZURE_OPENAI_*`), Bedrock profiles.

On the GitHub lane (`github-utils/ai-agent.yml`), `AGENT_HARNESS` and `PI_MODEL` are repository variables that
the workflow passes through its `--preserve-env` list. The runner image must carry Pi: on lugus, `arc-runner-ai`
v5 and later (infra `servers/lugus/infra/arc/runner-image-ai/`).

Pin back: pin an image tag or digest from before the retirement; that is the only way back to OpenCode.

## Prompt variables

- `AGENT_PROMPT`: the webhook's base prompt, placed before the request. The GitHub webhook lane sends it in
  `client_payload`; the GitLab webhook forwards it when it is set on the webhook.
- `OPENCODE_AGENT_PROMPT`: deprecated alias, still read because the GitLab webhook keeps sending it to pinned consumers.
  The job logs a deprecation warning when the prompt comes from it. `AGENT_PROMPT` wins when both are set.
- `CUSTOM_AGENT_PROMPT`: the pipeline's additions, appended to either.

## Client mirrors

StudioNet's review agent is built from the `studionet` mirror of this repository and runs OpenCode. A version
without OpenCode must not be pushed to that mirror until the client accepts Pi (operator ruling 2026-11-28).
The `unicstay` mirror is a client mirror too. Publish through `origin` only.

## Contract (what the scripts guarantee)

| Evidence / guarantee | Pi |
|---|---|
| per-call usage (input, output, reasoning, cache, cost, steps) | `message_end` of each assistant message (`src/pi-events.js`); Pi's `reasoning` (a subset of `output`) is split out, so totals keep the meaning they had under OpenCode |
| final text | text blocks of assistant messages |
| failure | stream: Pi **exits 0 after a failed provider call**; failure is the run not settling or its last assistant message ending `error`/`aborted` |
| verified source reads (risk) | the guard's own decision record (canonical path, validated line range) joined with `tool_execution_end` for the same call id, **and the delivered text compared with the snapshot file**: a read counts for the lines it delivered; `limit: 0` and notice-only results count for nothing; a file seen in part is reported as partial with its lines (summary section "partial reads", and a limitation), never as read |

## Risk-review denials on Pi

Pi has no permission system: a tool runs with the process's rights. Each denial is owned by a named
mechanism; `verification/pi-mutations.mjs` removes each one and the Pi tests must fail, and
`checks/pi-risk-runtime.mjs <variant>` shows the guarantee lost on the real Pi when it is removed.

| Denial | Mechanism (file) |
|---|---|
| no shell, grep, find, ls, edit, web or delegation tool | tool allowlist: `--tools` (declaration), the extension's `setActiveTools`, and the guard's deny-by-default tool check (`src/pi-guard.js`, `src/pi-extension.js`, `src/pi.js`) |
| reads only of the approved snapshot (+ the two outputs) | guard `read` rule: canonical realpath must be an inventory file (links refused), executed with the canonical path |
| writes only `/tmp/review-findings.json`, `/tmp/review-scores.json` | guard `write` rule, link at the output path refused |
| no CI credential reachable | minimal process environment (`piRiskInvocation`: PATH, isolated HOME, the one model key, Pi switches); no shell to dump it; `/proc/self/environ` is outside the inventory |
| repository cannot configure or extend the agent | work directory outside any Git worktree, `--no-extensions` (+ explicit `-e` for the image's own extension), `--no-approve`, `--no-context-files`, `--no-skills`, `--no-prompt-templates`, `--no-mcp` |
| nothing fetched or phoned home at job time | `--offline`, `PI_OFFLINE`, `PI_TELEMETRY=0`, `PI_SKIP_VERSION_CHECK`; Pi is installed at build time from a locked, integrity-checked install |
| the path the guard approves is the path Pi opens | the guard reproduces the pinned Pi's path rules (`@`, `~`, `file://`, Unicode spaces, a different rule for the working directory, the four fallback spellings of `read`), refuses every spelling Pi would rewrite, judges every spelling Pi may open, and hands Pi only a canonical path Pi leaves unchanged; `test/pi-path-rules.test.js` compares the reproduction with the installed Pi's own functions (a Pi bump that changes a rule fails it); the Dockerfile runs it, and `test/pi-native-read.test.js`, after installing Pi with `REQUIRE_PI_DIST=1`, so such an image cannot be built |
| a cut-off answer is not a review | only `stopReason: stop` completes a run; `length`, `toolUse` and unknown states fail it, whatever files were written before |
| a run without its guard is not accepted | the runner requires the extension's `ready` record with exactly the expected tool set, and a guard decision for every executed call |
| filename discovery cannot reveal files outside the inventory | image-owned `glob` over the inventory (Pi's builtin `find` needs an `fd` binary and walks anywhere) |

## What the runner does not remove from the job

The risk review removes CI token variables from the Pi process it starts and reports the variable names that process
holds (a variable it was not given fails the run). It does **not** remove, and the review's safety therefore rests only
on the read and tool restrictions above for: the credentials of the parent runner process (the runner itself holds the
GitLab token and posts with it), the checked-out clone's remote configuration (`.git/config` of the job's clone; the
Pi process does not run there, but the runner does), files the runner writes (the snapshot, the two output files,
`ai-output.json`), sockets mounted into the job (e.g. a container runtime socket) and service containers reachable on the
job network. Pi does not restrict network egress. In generic (non-risk) mode the agent runs with the job's full rights.

## Retired and unknown harness values

`AGENT_HARNESS` (`opencode`, or any value other than unset or `pi`) is validated inside the runner's error path: the merge request gets the error comment, `ai-output.json`
is rewritten with `success: false`, exit status 1.

## Not verified

Network egress is not restricted (the image-owned `public_fetch` is the only fetch tool); review quality on Pi with
DeepSeek was not compared with the OpenCode era; Pi's default thinking level may differ from OpenCode's.
