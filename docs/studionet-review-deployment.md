# StudioNet Review Deployment Checklist

This checklist is for deploying the review-capable `@ai` runner to StudioNet GitLab.

> **Client constraint.** StudioNet's mirror (`studionet` remote) runs a version from before OpenCode's retirement and its runs use OpenCode. This repository's `main` is Pi-only since 2026-12-17: do not push it to the `studionet` remote until the client accepts Pi (operator ruling 2026-11-28). The rest of this checklist describes that mirror's version, not `main`.

## Build And Publish Agent Image

This repo is mirrored to `studio-net/gitlab-review-agent` on gitlab.gedeon.im. Its own pipeline (root `.gitlab-ci.yml`, dind) builds and pushes both images to the project registry on every branch push:

- `$CI_REGISTRY_IMAGE/agent:<sha|ref-slug|latest>` — the CI review runner (`AI_AGENT_IMAGE`)
- `$CI_REGISTRY_IMAGE/webhook:<sha|ref-slug|latest>` — the gitlab-app webhook

`latest` is only published from the default branch. Set `AI_AGENT_IMAGE=docker-registry.gedeon.im/studio-net/gitlab-review-agent/agent:latest` (or pin a sha).

Manual fallback from the repository root:

```bash
docker build -f agent-image/Dockerfile -t docker-registry.gedeon.im/studio-net/gitlab-review-agent/agent:<tag> .
```

Note: on this GitLab (15.11), cross-project image pulls with job-payload credentials are refused by the registry auth service. Consumer pulls are handled by the group-level `DOCKER_AUTH_CONFIG` CI variable, which gitlab-runner prefers over job-payload credentials. It carries a group deploy token (`ai-agent-image-pull`, scope `read_registry`, expires 2027-06-11). If pulls start failing with `pull access denied`, check that token's expiry first.

## GitLab Group Or Project CI Variables

Set these variables at the StudioNet group or project level. Values must be masked/protected according to StudioNet policy; do not commit values to the repo.

The nyx webhook deployment currently uses `deepseek/deepseek-v4-flash` via the
`OPENCODE_MODEL` key in the `ai-agent/ai-webhook-env` Kubernetes Secret.

Required:

- `AI_AGENT_IMAGE`: fork-built review image.
- `GITLAB_TOKEN`: token with API access for notes/discussions and repository reads.
- `OPENCODE_MODEL`: `deepseek/<model-id>`.
- `DEEPSEEK_API_KEY`: DeepSeek provider key.

Review behavior:

- `REVIEW_MODE=excessive`
- `REVIEW_PROFILE=thorough`
- `REVIEW_SCORING=agents`
- `REVIEW_LANG=fr`
- `REVIEW_AUDIENCE=team`

Optional:

- `CUSTOM_AGENT_PROMPT`: repository-specific additions to the base agent prompt.

## Webhook App Environment

Confirm the webhook app forwards the expected pipeline variables:

- `DIRECT_PROMPT`
- `OPENCODE_AGENT_PROMPT`
- `OPENCODE_MODEL`
- `AI_PROJECT_PATH`
- `AI_AUTHOR`
- `AI_RESOURCE_TYPE`
- `AI_RESOURCE_ID`
- `AI_DISCUSSION_ID`
- `AI_BRANCH`

Webhook-side variables to configure:

- `GITLAB_URL`
- `WEBHOOK_SECRET`
- `GITLAB_TOKEN`
- `AI_GITLAB_USERNAME`
- `AI_GITLAB_EMAIL`
- `TRIGGER_PHRASE`
- `OPENCODE_MODEL`
- `OPENCODE_AGENT_PROMPT`

## Enrolling A Project

The webhook is deployed at `https://ai-webhook.nyx.k8s.studio-net.fr/webhook` (nyx cluster, namespace `ai-agent`, manifests in `k8s/webhook/`). Per project:

1. In `.gitlab-ci.yml`: add an `ai` stage, append the `ai_webhook_handler` job (see `gitlab-utils/.gitlab-ci.yml`), and gate EVERY existing job with `except: variables: - $AI_TRIGGER == "true"` (legacy `only/except` syntax; in `except`, any matching key excludes the job). Without gating, an `@ai` comment runs the project's builds/deploys.
2. The `ai` job must set `before_script: []` if the project defines a global `before_script` (docker login loops would hang the agent image).
3. Push the enrollment commit with `git push -o ci.skip` to avoid triggering the project's own pipeline (some projects auto-deploy from default-branch pipelines).
4. Register the webhook: note events only, URL above, secret token = `WEBHOOK_SECRET` from the `ai-webhook-env` k8s secret, SSL verification on.
5. Caveat: MR source branches created BEFORE enrollment still carry the old un-gated CI (pipeline config is read from the source ref). Rebase or merge the default branch into them before using `@ai` there.

## Offline Smoke Checks

Before live GitLab testing:

```bash
cd agent-image/scripts
npm test
AI_DRY_RUN=1 DIRECT_PROMPT=review AI_RESOURCE_TYPE=mr AI_RESOURCE_ID=7 node ai-runner.js
```

Expected:

- Diff position tests pass.
- Dry-run prints a post plan and summary.
- No GitLab API or LLM call is made in dry-run mode.

## Live Acceptance Checks

Michel runs these on a sandbox MR:

- `@ai review` triggers the review path only when `DIRECT_PROMPT` starts with `review`.
- Inline DiffNotes land on valid changed lines.
- Findings with rejected positions fall back to plain MR notes.
- The summary note links to `#note_<id>` anchors.
- `REVIEW_MODE=excessive` includes the 40-59 confidence tier.
- Generic `@ai hello` still posts a normal opencode response.
