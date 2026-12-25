# `@ai` on GitLab

![Comments Showcase](./docs/assets/header.png)

This fork runs an AI assistant from GitLab CI when the webhook app sees an `@ai` comment. The webhook in `gitlab-app/` starts a pipeline; the agent image runs Pi (`@earendil-works/pi-coding-agent`, the only harness since OpenCode's retirement on 2026-12-17; see [docs/pi-runner.md](docs/pi-runner.md)) and posts results back to the MR or issue through GitLab REST.

## Current Architecture

![Architecture](./docs/assets/architecture.png)

```text
GitLab comment "@ai ..."
  -> webhook app triggers a CI job with DIRECT_PROMPT and AI_* variables
  -> agent-image ai-runner clones/checks out the target branch
  -> generic requests run Pi once and post its answer as a note
  -> "review" requests run deterministic MR review orchestration
```

There is no custom MCP server in the runner. GitLab reads/writes are done by Node through REST. `glab` is installed in the image for model-side read-only investigation during review, but posting is runner-owned.

## Unicstay agent-authored MRs

The opt-in `risk` profile adds evidence-focused second opinions with separate impact/confidence, exact-head summaries, complete independent scoring and restricted source-inspection tools. See [Unicstay deployment](docs/unicstay-review-deployment.md). StudioNet keeps its existing profiles.

## Review Flow

`DIRECT_PROMPT` is routed to review only when it matches `^\s*review\b` case-insensitively. Everything else stays on the generic path.

For `@ai review` on a merge request, the runner:

1. Fetches MR metadata, `diff_refs`, diffs, and existing notes through GitLab REST.
2. Runs Pi with `prompts/review/find.md` to produce candidate findings JSON.
3. Runs Pi with `prompts/review/score.md` when `REVIEW_SCORING=agents`.
4. Filters findings in Node using the mode threshold: `loose=80`, `strict=60`, `excessive=40`.
5. Posts inline DiffNotes when a valid diff position can be mapped.
6. Falls back to a plain MR note per finding when GitLab rejects an inline position.
7. Posts one summary MR note with `#note_<id>` links to inline or fallback notes.

The review behavior is a port of Michel's `/review` command: passes A-I, confidence rubric, false-positive filters, severity tiers, suggestions, strengths, and English/French audience-aware report text.

## Agent Image

Build the image from the repository root so the top-level `prompts/` directory is included:

```bash
docker build -f agent-image/Dockerfile -t ai-agent .
```

The image uses `node:22-bookworm-slim`, installs pinned `glab`, `gh`, TruffleHog and Pi (locked by `agent-image/pi-bootstrap/package-lock.json`), copies `agent-image/scripts/`, and copies `prompts/` to `/opt/agent/prompts/`.

## CI Template

Copy or include [gitlab-utils/.gitlab-ci.yml](./gitlab-utils/.gitlab-ci.yml). Override `AI_AGENT_IMAGE` with the image built from this fork; the template default is only a placeholder inherited from upstream.

Required CI variables:

- `AI_AGENT_IMAGE`: fork-built agent image.
- `GITLAB_TOKEN`: masked token with GitLab API access.
- `PI_MODEL`: `provider/model` from Pi's catalogue (`pi --list-models`), for example `deepseek/deepseek-flash`. `OPENCODE_MODEL` is still read as a deprecated alias (the job logs a warning); `PI_MODEL` wins when both are set.
- `AGENT_HARNESS`: optional; unset or `pi`. `opencode` or any other value fails the job at start.
- Provider key for the selected model, for DeepSeek use `DEEPSEEK_API_KEY`.

Review variables:

- `REVIEW_MODE`: `loose`, `strict`, or `excessive`; default `strict`.
- `REVIEW_PROFILE`: `quick`, `standard`, `thorough`, or `risk`; default `standard`.
- `REVIEW_SCORING`: `global` or `agents`; default is `agents` when mode is `excessive`, otherwise `global`.
- `REVIEW_LANG`: `en` or `fr`; default `en`.
- `REVIEW_AUDIENCE`: `team`, `oss`, or `self`; default `team`.
- `REVIEW_MAX_DIFF_TOKENS`: estimated token budget for diffs in review prompts; default `64000`. Larger MRs are compressed after [PR-Agent's strategy](https://docs.pr-agent.ai/core-abilities/compression_strategy/): deleted files and deletion-only hunks are dropped, patches are fitted by most common extension then size, and the rest is listed by name. The summary note says when this happened. The `risk` profile never compresses.
- `REVIEW_SMALL_MODEL`: optional `provider/model` for small MRs; its provider key must also be set. Not applied to the `risk` profile.
- `REVIEW_SMALL_MAX_LINES` / `REVIEW_SMALL_MAX_FILES`: small-MR limits on changed lines and files; defaults `100` and `5`.

StudioNet target variables:

- `REVIEW_MODE=excessive`
- `REVIEW_PROFILE=thorough`
- `REVIEW_SCORING=agents`
- `REVIEW_LANG=fr`
- `REVIEW_AUDIENCE=team`
- `OPENCODE_MODEL=deepseek/<model-id>`
- `DEEPSEEK_API_KEY` set as a masked secret

StudioNet runs its own mirror of this repository, on a version from before OpenCode's retirement. A Pi-only version must not be pushed to that mirror until the client accepts Pi.

## GitHub Lane

The same webhook app also serves `/webhook/github`: an `@ai review` comment on a pull request triggers a `repository_dispatch` (type `ai-agent`) and the consumer workflow runs `ai-runner`. Copy [github-utils/ai-agent.yml](./github-utils/ai-agent.yml) into the consumer repo as `.github/workflows/ai-agent.yml`, set `runs-on` to the consumer's runner scale set and wire the provider key into its `env`. The reference consumer is `superbiche/rio-grande`.

Jobs run on self-hosted ARC runners (lugus, `servers/lugus/infra/arc/` in the infra repo). Runner pods have no Docker daemon, so each consumer repo gets a scale set whose runner image carries the agent toolchain: `arc-runner-ai`, built in the infra repo (`runner-image-ai/`) from this repo's published agent image and rebuilt per agent release. The job runs `ai-runner` as the image's isolated `agent` user; every variable it needs must appear in the workflow's `--preserve-env` list. This repo's own image builds run on the `agent-for-gitlab-ci` set through the in-cluster buildkitd and need the `BUILDKIT_CLIENT_TLS_CACERT`, `BUILDKIT_CLIENT_TLS_CERT` and `BUILDKIT_CLIENT_TLS_KEY` repository secrets.

A comment on a pull request dispatches that pull request's head branch as `AI_BRANCH`, and the runner clones the repository directly on it. Only a branch of the repository itself is ever named, because the workflow holds secrets: for a fork, or a closed pull request whose head branch is gone or has moved, the dispatch carries the default branch and the runner reads the change through the API. When upgrading, ship the runner image before the webhook app: an older runner clones the default branch and replays its newer commits on top of the head.

The webhook app acts on GitHub as a GitHub App installation, so the dispatch and the 👍 reaction appear as `<app>[bot]` and no personal token is involved. The App needs repository permissions Contents (write, for `repository_dispatch`), Issues (write) and Pull requests (write, for the reactions), plus the mandatory Metadata (read); install it on the consumer repositories only. The app signs a short-lived RS256 JWT with the App's private key, exchanges it for an installation token (`POST /app/installations/{id}/access_tokens`), and caches that token until five minutes before its one-hour expiry. Installation tokens have no refresh token: the app mints a new one, and a 401 from GitHub drops the cached token and retries once. The reference deployment is `superbiche-ai` on lugus (infra `servers/lugus/apps/ai-webhook/manifests.yaml`).

Webhook app settings for the GitHub lane:

- `GITHUB_APP_CLIENT_ID`: the App's client ID (the JWT issuer; the numeric App ID also works). Not a secret.
- `GITHUB_APP_INSTALLATION_ID`: the numeric installation ID (the number at the end of `https://github.com/settings/installations/<id>`). Not a secret.
- `GITHUB_APP_PRIVATE_KEY_FILE`: path to the App's private key PEM. `GITHUB_APP_PRIVATE_KEY` may hold the PEM itself instead; the file form keeps the key out of the process environment.
- `GITHUB_WEBHOOK_SECRET_FILE` or `GITHUB_WEBHOOK_SECRET`: the repository webhook's HMAC secret (`x-hub-signature-256`). Without either, the GitLab `WEBHOOK_SECRET` is used.

Each credential comes from `<NAME>_FILE` or `<NAME>`, never both. The app reads them once at startup and refuses to start, with exit status 78, when both forms are set, when a file is missing, unreadable or empty, when only part of the App settings is present, when the key is not an RSA private key, or when the App is configured without a webhook secret. After a key rotation, restart the deployment.

Consumer repository secrets:

- `DEEPSEEK_API_KEY`: the DeepSeek key. `PI_MODEL` is not a secret here; the webhook app sends `PI_MODEL` in the dispatch payload (with `OPENCODE_MODEL` as a transitional duplicate when no agent prompt is configured). A repository variable `PI_MODEL` overrides it.
- `ANTHROPIC_API_KEY` / `OPENROUTER_API_KEY`: optional, for `anthropic/<model>` (e.g. `anthropic/claude-sonnet-5-5`) and `openrouter/<vendor>/<model>` (e.g. `openrouter/openai/gpt-6-luna`).

Switch provider with the consumer's `PI_MODEL` repository variable, or by changing `PI_MODEL` in the webhook pod's `ai-webhook-env` Secret and restarting the deployment; the id must be one Pi knows, and the consumer needs that provider's key. The `risk` profile is DeepSeek-only. The Anthropic key is the Bitwarden item "Anthropic API Key - Max Michel - Github CI Reviews" (Console organization on the Max plan's monthly API credits, spend-capped), mapped as `ANTHROPIC_GITHUB_CI_API_KEY` in `~/.config/setup-new-machines/bw-env.d/anthropic-github-ci-reviews.env`, installed the same way as the DeepSeek key.

Every Pi call logs a `Usage <label>:` line (tokens, cache and USD cost as priced by Pi's model catalogue), and `ai-output.json` carries `usage.total` plus per-call entries, including on failed runs. A failed call is marked `complete: false` and counts only the steps it finished, so its cost is a lower bound; `usage.total.complete` says whether any call failed.

The GitHub CI DeepSeek key is the dedicated Bitwarden item "DeepSeek API Key - Github CI", mapped as `DEEPSEEK_GITHUB_CI_API_KEY` in `~/.config/setup-new-machines/bw-env.d/deepseek-github-ci.env`. It is distinct from the workstation DeepSeek key; do not share them. The webhook app never holds a provider key. To rotate, update the Bitwarden item, then pipe the value on stdin into every consumer repo:

```bash
bw-env-run --file ~/.config/setup-new-machines/bw-env.d/deepseek-github-ci.env -- \
  bash -c 'printf %s "$DEEPSEEK_GITHUB_CI_API_KEY" | gh secret set DEEPSEEK_API_KEY --repo <owner/repo>'
```

Do not pass `--body -`: `gh secret set` then stores the literal `-`. Check with `gh secret list --repo <owner/repo>` (names and timestamps only).

## Webhook App

The webhook app remains in `gitlab-app/` and is not part of the review runner changes. Configure it with the GitLab URL, webhook secret, trigger phrase, bot identity, and the model/prompt variables it forwards: `PI_MODEL` (GitHub dispatches always send `PI_MODEL`, plus `OPENCODE_MODEL` while no agent prompt is configured; GitLab pipelines keep `OPENCODE_MODEL` unconditionally for pinned consumer images and also send `PI_MODEL` when `PI_MODEL` is configured on the webhook), `AGENT_PROMPT` (GitHub dispatches send the prompt under this name only, because the payload is capped at 10 properties; GitLab pipelines keep `OPENCODE_AGENT_PROMPT` and also send `AGENT_PROMPT` when it is configured on the webhook), `DIRECT_PROMPT`, and `AI_*` values.

Webhook variables to check for deployment:

- `GITLAB_URL`
- `WEBHOOK_SECRET`
- `GITLAB_TOKEN`
- `AI_GITLAB_USERNAME`
- `AI_GITLAB_EMAIL`
- `TRIGGER_PHRASE`, default `@ai`
- `PI_MODEL` (preferred; falls back to `OPENCODE_MODEL` when unset)
- `OPENCODE_MODEL` (kept for pinned GitLab consumers)
- `AGENT_PROMPT` (preferred; falls back to `OPENCODE_AGENT_PROMPT` when unset)
- `OPENCODE_AGENT_PROMPT` (kept for pinned GitLab consumers)

## Dry-run Review

`AI_DRY_RUN=1` lets the review orchestrator run without GitLab or LLM calls. It loads fixture JSON and prints the post plan plus summary.

```bash
cd agent-image/scripts
AI_DRY_RUN=1 \
DIRECT_PROMPT=review \
AI_RESOURCE_TYPE=mr \
AI_RESOURCE_ID=7 \
node ai-runner.js
```

Optional fixture overrides:

- `REVIEW_FIXTURE_MR`
- `REVIEW_FIXTURE_DIFFS`
- `REVIEW_FIXTURE_FINDINGS`
- `REVIEW_FIXTURE_SCORES`

## Testing

Run the fixture test for DiffNote position mapping:

```bash
cd agent-image/scripts
npm test
```

The test covers added lines, context lines, renamed files, deleted lines, and missing `diff_refs`.

## Notes And Limits

- No live GitLab, deployment, or LLM calls are required for local tests.
- Large MRs may exceed model context in thorough mode; v1 documents this but does not chunk diffs.
- Inline DiffNotes depend on GitLab accepting the position object. The runner falls back to plain MR notes when a position is unmappable or rejected.
- The generic `@ai <anything>` path captures Pi's answer and posts it as a note.

### Native secret policy for risk reviews

Risk reviews use TruffleHog 3.97.0, matching the local commit hook. The image pins
its official Linux amd64 archive SHA256; there is no runtime scanner download.
Source files are read from a private snapshot of the reviewed Git head. Native
findings remove a file from model-read permissions; unrelated unchanged findings
do not block every MR. Changes touching an excluded file fail before provider
submission. Symlink, submodule, oversized and unsupported paths remain excluded.

The tracked `.trufflehog-exclude-paths` at that head uses TruffleHog's native
repository-relative path regex semantics, including anchored expressions. Missing
configuration means no exceptions. Invalid configuration and scanner failures
block review. Only the operator should approve narrow whole-file exceptions;
an exception permits that source file and its diff to reach the provider.

Diffs include removed lines and old paths. Source segments are scanned under their
original paths; MR metadata, notes, focus, recent history and scoring/retry text
are scanned separately without source-file exceptions. This prevents a fixture
exception from also exempting a credential pasted into a discussion. TruffleHog
is the sole detector: all result classes are included, verification and updates
are disabled, and raw scanner diagnostics are suppressed. Detection has the same
limits as the pinned native tool; this is not proof that arbitrary text is secret-free.

Offline verification from `agent-image/scripts`:

```sh
npm test
node verification/native-policy.mjs
AI_DRY_RUN=1 DIRECT_PROMPT=review AI_RESOURCE_TYPE=mr AI_RESOURCE_ID=7 node ai-runner.js
```

Unit tests use controlled fake scanner processes and require no installed binary.
The separate native gate requires TruffleHog on PATH (or `NATIVE_SCANNER` pointing
to its binary) and fails if unavailable; it uses generated nonfunctional fixtures,
never live credentials or provider calls. Run that gate inside the built image too.
Official checksum source:
https://github.com/trufflesecurity/trufflehog/releases/download/v3.97.0/trufflehog_3.97.0_checksums.txt

Risk-profile read-only investigation includes approved-source content search, public HTTPS documentation, locked dependency source and exact-head published CI/test summaries. See [Unicstay investigation policy](docs/unicstay-review-deployment.md#read-only-investigation) for access boundaries and evidence limits.

For risk-tool changes, also run `PI_BIN=<pinned pi> node agent-image/scripts/checks/pi-risk-runtime.mjs` and `node agent-image/scripts/verification/pi-mutations.mjs` (with the Pi install of `agent-image/pi-bootstrap`); see [docs/pi-runner.md](docs/pi-runner.md). The probe uses a scripted local model server with the real Pi and the image-owned tools.
