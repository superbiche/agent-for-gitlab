# Unicstay risk reviews

This deployment adds an on-demand second opinion for risky agent-authored MRs. It supplements local orthogonal review. The bot never approves or merges an MR.

## Review settings

- Harness: Pi since 2026-11-15, selected by the group variables `AGENT_HARNESS=pi` and `PI_MODEL=deepseek/deepseek-flash` (`PI_MODEL` outranks the webhook's `OPENCODE_MODEL` pipeline variable, which the runner still reads as a deprecated alias). Pi has been the only harness of the image since OpenCode's retirement on 2026-12-17; what it guarantees, and how each denial is enforced, is in [the Pi runner contract](pi-runner.md). The project consumes a digest-pinned image built by the `unicstay` mirror (`AI_AGENT_IMAGE`), so a change here reaches it only when that mirror is updated and the digest bumped.
- Model: `deepseek/deepseek-flash` (Pi's id); existing `DEEPSEEK_API_KEY`.
- `REVIEW_PROFILE=risk`: contracts/callers, security, state/money, failure handling, tests, rollout and available history. Dedicated FIND/SCORE prompts; English, self audience, no teaching or optional style suggestions.
- `REVIEW_MODE=loose`: historical name meaning confidence >=80. Depth comes from profile, not this name. StudioNet's excessive mode admits >=40 and remains available with its original prompts.
- `REVIEW_SCORING=agents`: a separate model invocation verifies candidates; this is not a claim of model-family independence.
- Severity P1/P2/P3 is independent of confidence. Findings require triggers, reach, causal evidence and smallest remedies. Empty results list inspected surfaces and limitations.

Risk runs execute Pi outside the reviewed repository with an image-owned guard extension: source reading, image-owned glob/source search/public fetch/locked dependency tools, and the two JSON output writes only; no shell, delegation, repository extensions, context files or MCP. CI GitLab credentials are not passed to the model subprocess. Source access is limited to inventoried tracked regular files in the committed source snapshot. Symlinks, submodules, files over 1 MiB and unsupported paths remain excluded. Native TruffleHog 3.97.0 findings remove files from source-read permissions; findings in changed source or submitted prompt content block external review. TruffleHog is the sole credential detector, with the coverage limits of that pinned tool; missing context is reported. This is tool-call enforcement by the guard, not an OS sandbox; [the Pi runner contract](pi-runner.md#risk-review-denials-on-pi) names the mechanism behind each denial. Runtime tests are performed by the implementing agent outside this credential-bearing job.

The [native secret policy](../README.md#native-secret-policy-for-risk-reviews) defines scanner flags and exceptions. `.trufflehog-exclude-paths` comes from the reviewed head, matching the local hook's staged configuration. Operator approval of exceptions is a workflow requirement; an approved source fixture and its exception may be introduced in the same MR. Source-file exceptions do not exempt discussion, history or model-generated scoring text. A missing scanner, invalid configuration or scanning failure blocks review; an absent configuration file means no exceptions.

`PI_MODEL` owns model selection: a group or project `PI_MODEL`, else the template's Flash fallback, outranks the webhook's `OPENCODE_MODEL` pipeline variable, which the runner reads only when `PI_MODEL` is empty. Verify the effective model in the result. Risk requires independent scoring even outside the template.

Each risk model call has a 20-minute timeout and a 512 KiB assembled-input limit; oversized input fails explicitly without submitting a partial review. The source inventory is limited to 2,000 names in the prompt; the model can locate other allowed files with glob. These limits do not change generic invocation timing. Pi gets a separate isolated workspace, home and agent directory. The working directory is deliberately outside every Git worktree, so no repository can supply Pi resources or context; a preflight refuses a Git-backed temporary directory. Pi is installed at image build from a locked, integrity-checked install; nothing is fetched at job time.

The runner joins the guard's decision records with Pi's JSON tool events and compares the delivered text with the snapshot. Each FIND/SCORE invocation must complete a verified read of an allowlisted source file, or the review fails as incomplete. Summaries distinguish model-reported inspection from tool-verified reads and report unsuccessful read attempts. A successful read proves access, not exhaustive understanding; findings and coverage still require independent triage.

The runner checks the MR head against the triggering pipeline, checks out that head, paginates diffs/notes, checks GitLab 17.x `/changes` overflow as well as newer diff-size flags, accepts metadata-only rename/mode/binary entries with explicit limitations, rejects incomplete GitLab context and missing scores, then checks head freshness before posting. Each summary identifies head SHA, pipeline and triggering note. A later push makes the old result stale even if posting has already begun.

GitLab's `/changes` endpoint is deprecated and scheduled for removal in API v5. Revalidate completeness detection before a GitLab/API upgrade; an unavailable or unknown overflow result fails closed.

## Deployment

Source mirror: `unicstay/infra/gitlab-review-agent` (project212). Its CI config is `.gitlab-ci.unicstay.yml`, using Unicstay's untagged runner. Build immutable SHA-tagged agent/webhook images in the native registry. Preserve StudioNet's pipeline and deployment.

Upgrade the existing `sombrero / gitlab / ai-webhook` deployment and existing `ai-webhook.gitlab.superbiche.co` ingress. Align the bot username to `ai`, select Flash, set `REVIEW_ONLY=true`, disable pending-pipeline cancellation, and retain the existing webhook secret. Never apply a Secret from the historical all.yaml merely to update the deployment.

Use `AI_AGENT_IMAGE` pointing at the verified immutable agent image. Record its digest alongside the webhook digest, source commit and template ref in the deployment evidence. The bot token must be the existing ai user's credential and have repository-read, note-posting and pipeline privileges. Consumer jobs need private registry pull authorization; validate it with a real job rather than assuming cross-project CI_JOB_TOKEN permissions.

## Enrollment

For main apps and stack, move the original root CI byte-for-byte into `.gitlab/normal-pipeline.yml`. Root conditional includes select the normal pipeline for AI_TRIGGER != true or `gitlab-utils/risk-review.yml` from the mirror at a full commit SHA for equality. Normal and review configurations never merge. Update stack's `.gitlab-ci.yml` changes-watchers to also include the moved normal file. Infra had no CI: include the review template unconditionally so the YAML remains valid, with its workflow denying ordinary pipelines.

CI lint must confirm normal merged configuration equivalence and exactly one review job. Deploy the comma-separated SHA-256 hashes of the validated CI entrypoint files in `REVIEW_CI_CONFIG_SHA256`. In review-only mode, missing/unapproved entrypoints refuse before pipeline creation and post an explanatory MR note. Refresh this allowlist when the router or its pinned ref changes, after validating isolation. This guards old/unenrolled branches; it does not replace GitLab's CI authoring permissions or make arbitrary CI secure. The dedicated source mirror uses its separately validated custom entrypoint during acceptance.

Register note-only hooks after enrollment, SSL verification enabled, using the existing webhook secret. Existing MR branches need the enrolled CI files before invoking the bot.

## Validation

Local gates: `npm --prefix agent-image/scripts test`, `npm --prefix gitlab-app run typecheck`, `bun test gitlab-app/test`, the README dry-run, and `git diff --check`. Build CI runs the runner tests before publishing images. Live acceptance uses a controlled MR, verifies one review-only job and complete summary on its exact SHA, inspects findings, and checks a follow-up review after a corrective commit.

The operator cycle is documented in Unicstay `.agents/gitlab-risk-review.md`, linked from the stack-root AGENTS.md. It uses GitLab artifacts/discussions and normal review triage, without Liaison records for this additional remote review.

## Non-Git runtime acceptance

History: the non-Git working directory was introduced under OpenCode 1.18.18, whose synthetic `git init` context stalled before the main model call (upstream [Git-context startup report](https://github.com/anomalyco/opencode/issues/42857), similar but not proven identical). The Pi runner keeps the non-Git working directory for a different reason: no repository may configure or extend the agent.

## Read-only investigation

Risk reviews use three image-owned tools; no MCP server or project-controlled plugin is loaded:

- `source_search`: literal, case-sensitive search across the exact approved snapshot inventory, including hidden files. Optional repository-relative prefix and match offset; output names files, line numbers, scan scope and truncation. It cannot search TruffleHog-excluded files, untracked files or the surrounding CI filesystem. Native `grep` remains denied because its permission does not enforce the per-file read inventory.
- `public_fetch`: unauthenticated HTTPS GET for public documentation/source, port 443, fixed headers, no cookies/proxy credentials. Resolve public IPv4 addresses and pin the selected address for TLS requests; check every redirect, reject private/reserved/IPv6 destinations, bound redirects (3), total network time (20 seconds) and body (1 MiB). Text only; no compressed bodies. Native TruffleHog scans requested/final URLs and complete returned text without source exceptions before exposure. Each pass permits 40 fetches; returned model text is capped at 60,000 characters with explicit truncation. Public URLs are externally visible requests; this is not a guarantee against disclosure of non-secret repository content. Prefer official sources and avoid unrelated requests.
- `dependency_read`: Composer GitHub source pinned to the reviewed lockfile's 40-character commit, or npm source pinned to an exact package-lock version through the public distribution. npm tarball integrity is not independently checked and is labeled accordingly. Yarn/other locks and unsupported/private hosts require explicit version-pinned `public_fetch` reads or a precise limitation; no install scripts or dependency code execute.

The parent runner fetches bounded, exact-head GitLab pipeline/job/test-summary evidence and excludes the current review pipeline. It supplies that snapshot through the native-scanned prompt, never gives its GitLab token to the model, and does not retrieve raw traces or arbitrary artifacts. Missing, running, truncated or unavailable reports remain explicit; green unrelated jobs do not certify an unreported suite.

Successful searches and public fetches are recorded by the trusted tools, outside model-writable paths. Summary evidence names search scope and final source URL/SHA-256; the original required successful source-read gate remains. Fetched pages and CI reports are untrusted evidence. Public docs establish API contracts, not production credentials, channel membership or live operational configuration.
