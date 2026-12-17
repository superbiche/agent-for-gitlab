import { HARNESS, harnessError } from "./harness.js";

export function validateProviderKeys() {
  const providerEnvVars = [
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "GROQ_API_KEY",
    "DEEPSEEK_API_KEY",
    "TOGETHER_API_KEY",
    "FIREWORKS_API_KEY",
    "OPENROUTER_API_KEY",
    "AZURE_API_KEY",
    "CEREBRAS_API_KEY",
    "Z_API_KEY",
    "AWS_ACCESS_KEY_ID",
    "AWS_PROFILE",
    "AWS_BEARER_TOKEN_BEDROCK",
  ];
  
  return providerEnvVars.some((k) => !!process.env[k]);
}

export function validateConfig(context) {
  if (context.harness !== HARNESS) throw new Error(harnessError(context.harness));
  if (context.reviewProfile === "risk" && context.reviewScoring !== "agents") throw new Error("Risk reviews require independent scoring (REVIEW_SCORING=agents)");
  if (context.platform === "github") {
    if (!context.dryRun && !context.githubToken && !process.env.GITHUB_TOKEN) throw new Error("Missing GITHUB_TOKEN environment variable");
    if (!context.dryRun && !context.projectPath) throw new Error("Missing project path. Set AI_PROJECT_PATH to owner/repo");
  } else {
    if (!context.dryRun && !context.gitlabToken) throw new Error("Missing GITLAB_TOKEN environment variable");
    if (!context.dryRun && !context.projectId) throw new Error("Missing CI_PROJECT_ID environment variable");
    if (!context.dryRun && !context.projectPath) {
      throw new Error("Missing project path. Set AI_PROJECT_PATH or CI_PROJECT_PATH (e.g. group/subgroup/project)");
    }
  }
  
  if (!context.dryRun && !context.model) {
    throw new Error("Missing PI_MODEL. Set it to a 'provider/model' id Pi knows (`pi --list-models`), e.g. deepseek/deepseek-flash.");
  }
}
