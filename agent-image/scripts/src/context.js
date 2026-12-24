import { DEFAULT_MAX_DIFF_TOKENS } from "./diff-compression.js";

export function buildContext() {
  // Combine prompts: webhook (AGENT_PROMPT) + pipeline (CUSTOM_AGENT_PROMPT)
  const { webhookAppPrompt, agentPromptSource } = agentPromptSetting(process.env);
  const pipelinePrompt = process.env.CUSTOM_AGENT_PROMPT || "";
  let combinedPrompt = "";
  if (webhookAppPrompt && pipelinePrompt) {
    combinedPrompt = `${webhookAppPrompt.trim()}\n\n---\n# Pipeline Additions\n${pipelinePrompt.trim()}`;
  } else {
    combinedPrompt = webhookAppPrompt || pipelinePrompt || "";
  }

  const reviewMode = normalizeChoice(process.env.REVIEW_MODE, ["loose", "strict", "excessive"], "strict");
  const reviewProfile = normalizeChoice(process.env.REVIEW_PROFILE, ["quick", "standard", "thorough", "risk"], "standard");
  const reviewScoringDefault = reviewMode === "excessive" || reviewProfile === "risk" ? "agents" : "global";
  const resourceType = process.env.AI_RESOURCE_TYPE;
  const resourceId = process.env.AI_RESOURCE_ID;
  const platform = normalizeChoice(process.env.AI_PLATFORM, ["gitlab", "github"], "gitlab");
  const isGitHub = platform === "github";

  return {
    platform,
    projectPath: process.env.AI_PROJECT_PATH,
    author: process.env.AI_AUTHOR,
    resourceType,
    resourceId,
    discussionId: process.env.AI_DISCUSSION_ID,
    triggerNoteId: process.env.AI_TRIGGER_NOTE_ID,
    pipelineUrl: process.env.CI_PIPELINE_URL,
    pipelineSha: process.env.CI_COMMIT_SHA,
    prompt: process.env.DIRECT_PROMPT,
    branch: process.env.AI_BRANCH,
    email: process.env.AI_GITLAB_EMAIL,
    username: process.env.AI_GITLAB_USERNAME || process.env.AI_GITHUB_USERNAME,
    // Agent harness behind the runner: Pi, the only one since OpenCode's retirement (K22).
    harness: normalizeHarness(process.env.AGENT_HARNESS),
    ...modelSetting(process.env),
    // Shared by reference with routed model contexts; one entry per model call.
    usage: [],
    agentPrompt: combinedPrompt,
    agentPromptSource,
    gitlabToken: process.env.GITLAB_TOKEN,
    githubToken: process.env.GITHUB_TOKEN,
    host: process.env.CI_SERVER_HOST || (isGitHub ? "github.com" : "gitlab.com"),
    projectId: isGitHub ? undefined : process.env.CI_PROJECT_ID,
    serverUrl: process.env.CI_SERVER_URL || (isGitHub ? "https://github.com" : "https://gitlab.com"),
    apiUrl: process.env.CI_API_V4_URL || process.env.GITHUB_API_URL,
    checkoutDir: "./repo",
    mrIid: ["mr", "merge_request", "pr", "pull_request"].includes((resourceType || "").toLowerCase()) ? resourceId : undefined,
    reviewMode,
    reviewProfile,
    reviewScoring: normalizeChoice(process.env.REVIEW_SCORING, ["global", "agents"], reviewScoringDefault),
    reviewLang: normalizeChoice(process.env.REVIEW_LANG, ["en", "fr"], "en"),
    reviewAudience: normalizeChoice(process.env.REVIEW_AUDIENCE, ["team", "oss", "self"], "team"),
    reviewMaxDiffTokens: positiveInt(process.env.REVIEW_MAX_DIFF_TOKENS, DEFAULT_MAX_DIFF_TOKENS),
    reviewSmallModel: process.env.REVIEW_SMALL_MODEL || "",
    reviewSmallMaxLines: positiveInt(process.env.REVIEW_SMALL_MAX_LINES, 100),
    reviewSmallMaxFiles: positiveInt(process.env.REVIEW_SMALL_MAX_FILES, 5),
    dryRun: isTruthy(process.env.AI_DRY_RUN),
    dryRunFixtures: {
      mr: process.env.REVIEW_FIXTURE_MR,
      diffs: process.env.REVIEW_FIXTURE_DIFFS,
      findings: process.env.REVIEW_FIXTURE_FINDINGS,
      scores: process.env.REVIEW_FIXTURE_SCORES,
    },
  };
}

function normalizeChoice(value, allowed, fallback) {
  const normalized = String(value || "").trim().toLowerCase();
  return allowed.includes(normalized) ? normalized : fallback;
}

function isTruthy(value) {
  return ["1", "true", "yes", "on"].includes(String(value || "").trim().toLowerCase());
}

function positiveInt(value, fallback) {
  const number = Number.parseInt(String(value || ""), 10);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

// The value is kept as given (lower-cased): validateConfig, which runs inside the runner's
// error path, rejects anything but "pi" (a leftover "opencode" included), so the failure
// reaches the merge request and the result artifact instead of ending as a stack trace
// before either exists. Unset means Pi.
function normalizeHarness(value) {
  return String(value || "").trim().toLowerCase() || "pi";
}

// PI_MODEL names the model (a `provider/model` id from Pi's catalogue). OPENCODE_MODEL is
// its deprecated alias, still read because live consumers send it: the webhook sets it as
// a pipeline variable, and a workflow may set nothing else. PI_MODEL wins when both are
// set (a project variable that must outrank the webhook's value). modelSource names the
// variable used so the runner can log the deprecation.
function modelSetting(env) {
  if (env.PI_MODEL) return { model: env.PI_MODEL, modelSource: "PI_MODEL" };
  if (env.OPENCODE_MODEL) return { model: env.OPENCODE_MODEL, modelSource: "OPENCODE_MODEL" };
  return { model: undefined, modelSource: undefined };
}

// AGENT_PROMPT is the webhook's base prompt. OPENCODE_AGENT_PROMPT is its deprecated alias,
// still read because GitLab webhooks send it. AGENT_PROMPT wins when both are set; an empty
// value counts as unset (the GitLab webhook sends the alias empty when it has no prompt).
function agentPromptSetting(env) {
  if (env.AGENT_PROMPT) return { webhookAppPrompt: env.AGENT_PROMPT, agentPromptSource: "AGENT_PROMPT" };
  if (env.OPENCODE_AGENT_PROMPT) return { webhookAppPrompt: env.OPENCODE_AGENT_PROMPT, agentPromptSource: "OPENCODE_AGENT_PROMPT" };
  return { webhookAppPrompt: "", agentPromptSource: undefined };
}
