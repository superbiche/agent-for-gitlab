# agent-for-gitlab agent instructions

This repository is a GitLab `@ai` bot fork. The active architecture is webhook-triggered CI plus a Node runner in `agent-image/scripts/`.

## Current Architecture

```text
GitLab comment
  -> gitlab-app webhook
  -> GitLab CI job using agent-image
  -> ai-runner
  -> Pi + GitLab REST posting
```

`gitlab-app/` is treated as working webhook infrastructure for the current review-port work. The runner owns GitLab posting; do not reintroduce the custom MCP server or switch the runner to bash for review orchestration.

## Review Command

`DIRECT_PROMPT` routes to review only when it matches `^\s*review\b` case-insensitively.

Review orchestration:

1. Fetch MR metadata, `diff_refs`, diffs, and notes through GitLab REST.
2. Run Pi FIND with `prompts/review/find.md`.
3. Run Pi SCORE with `prompts/review/score.md` when `REVIEW_SCORING=agents`.
4. Filter in Node by confidence threshold.
5. Post inline DiffNotes when positions map.
6. Fall back to plain MR notes when inline posting fails.
7. Post one summary note with `#note_<id>` links.

Generic `@ai <anything else>` still runs Pi once and posts captured stdout.

## Key Environment Variables

- `DIRECT_PROMPT`
- `AGENT_PROMPT`: the webhook's base prompt. `OPENCODE_AGENT_PROMPT` is its deprecated alias, still read and logged; `AGENT_PROMPT` wins.
- `CUSTOM_AGENT_PROMPT`
- `PI_MODEL`: the model, a `provider/model` id Pi knows. `OPENCODE_MODEL` (the webhook's name) is its deprecated alias, still read and logged; `PI_MODEL` wins.
- `AGENT_HARNESS`: unset or `pi`. Pi is the only harness since OpenCode's retirement (K22, 2026-12-17); `opencode` or any other value fails the job at start. See `docs/pi-runner.md`. `PI_BIN` overrides the `pi` binary.
- `GITLAB_TOKEN`
- `CI_SERVER_HOST`
- `CI_SERVER_URL`
- `CI_API_V4_URL`
- `CI_PROJECT_ID`
- `AI_PROJECT_PATH`
- `AI_AUTHOR`
- `AI_RESOURCE_TYPE`
- `AI_RESOURCE_ID`
- `AI_DISCUSSION_ID`
- `AI_BRANCH`

Review variables:

- `REVIEW_MODE`: `loose`, `strict`, `excessive`; default `strict`.
- `REVIEW_PROFILE`: `quick`, `standard`, `thorough`; default `standard`.
- `REVIEW_SCORING`: `global`, `agents`; default `agents` for excessive mode, else `global`.
- `REVIEW_LANG`: `en`, `fr`; default `en`.
- `REVIEW_AUDIENCE`: `team`, `oss`, `self`; default `team`.
- `AI_DRY_RUN`: fixture mode without GitLab or LLM calls.

DeepSeek deployment uses `DEEPSEEK_API_KEY` and `PI_MODEL=deepseek/deepseek-flash`.

Client mirrors: the remotes `studionet` and `unicstay` are client mirrors whose images rebuild on push. StudioNet runs OpenCode: never push a Pi-only version to `studionet` until the client accepts Pi (operator ruling 2026-11-28). Publish through `origin` only.

## Build And Test

Build from the repository root so Docker can copy top-level prompts:

```bash
docker build -f agent-image/Dockerfile -t ai-agent .
```

Run local tests:

```bash
cd agent-image/scripts
npm test
```

Run review dry-run:

```bash
cd agent-image/scripts
AI_DRY_RUN=1 DIRECT_PROMPT=review AI_RESOURCE_TYPE=mr AI_RESOURCE_ID=7 node ai-runner.js
```

## Guardrails

- Do not edit `gitlab-app/` for review runner changes.
- Do not run live GitLab, deployment, or LLM calls during offline implementation.
- Do not print secret values; use variable names only.
- Keep review posting deterministic in Node.
- Git sync (`agent-image/scripts/src/git.js`) runs `checkout -B` and the `reset --hard` fallback only when `CI=true`. Anywhere else, including the local-test recipe against a real checkout, it never moves a branch pointer or resets, does not switch branches from a detached HEAD that no local branch holds or during a rebase, merge, cherry-pick, revert or bisect, and a sync that fails stops the run with the git error. In CI, a sync where every attempt fails stops the run too (`handleError` posts the ❌ comment).
- Git setup (`gitSetup`, same file) writes the global git config and stores the token in `~/.git-credentials` only when `CI=true`. Anywhere else it passes the credential helper, the identity and the push/pull settings to the run's git commands as `GIT_CONFIG_*` variables: no global config write, no token on disk, in argv or in a URL. The GitHub job takes this path, because its `sudo` drops `CI`.
