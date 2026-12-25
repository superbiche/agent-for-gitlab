import { test, expect } from "bun:test";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The lugus shape: both credentials as files (OpenBao lane A), App ids in env.
const dir = mkdtempSync(join(tmpdir(), "gh-routing-"));
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
writeFileSync(join(dir, "GITHUB_APP_PRIVATE_KEY"), privateKey.export({ type: "pkcs1", format: "pem" }));
writeFileSync(join(dir, "GITHUB_WEBHOOK_SECRET"), "gh-secret");
process.env.GITHUB_WEBHOOK_SECRET_FILE = join(dir, "GITHUB_WEBHOOK_SECRET");
process.env.GITHUB_APP_PRIVATE_KEY_FILE = join(dir, "GITHUB_APP_PRIVATE_KEY");
process.env.GITHUB_APP_CLIENT_ID = "Iv23test";
process.env.GITHUB_APP_INSTALLATION_ID = "123";
process.env.WEBHOOK_SECRET = "gl-secret";
process.env.RATE_LIMITING_ENABLED = "false";
process.env.AI_GITHUB_USERNAME = "ai-bot";
process.env.LOG_LEVEL = "error";
process.env.REVIEW_ONLY = "true";
// The model, prompt, and commenter allowlist defaults are asserted below: do not take them from the shell that runs the tests.
for (const name of ["PI_MODEL", "OPENCODE_MODEL", "AGENT_PROMPT", "OPENCODE_AGENT_PROMPT", "GITHUB_ALLOWED_USERS"]) delete process.env[name];

// bun test shares one module cache across files: a query gives this file its own
// server instance, started with the environment above.
const { default: app } = await import("../src/index.ts?github-routing");

function signed(body: unknown): { raw: string; sig: string } {
  const raw = JSON.stringify(body);
  const sig = "sha256=" + createHmac("sha256", "gh-secret").update(raw).digest("hex");
  return { raw, sig };
}

const tokenResponse = () =>
  new Response(JSON.stringify({ token: "ghs_installation", expires_at: new Date(Date.now() + 3600_000).toISOString() }), {
    status: 201,
  });

const comment = (
  text: string,
  pr = true,
  commentOverrides: {
    author_association?: string;
    user?: { login?: string; type?: string };
  } = {}
) => ({
  action: "created",
  comment: {
    id: 55,
    body: text,
    author_association: "OWNER",
    user: { login: "operator", type: "User" },
    ...commentOverrides,
  },
  issue: pr ? { number: 7, title: "PR title", pull_request: {} } : { number: 3, title: "Issue" },
  repository: { full_name: "owner/repo", default_branch: "main" },
});

// GET /pulls/{n}: an open pull request whose head is a branch of this repository unless a test says otherwise.
const pullResponse = (pull: { state?: string; headRepo?: string | null; ref?: string } = {}) =>
  new Response(
    JSON.stringify({
      state: pull.state ?? "open",
      head: {
        ref: pull.ref ?? "feature/pr-head",
        sha: "headsha",
        repo: pull.headRepo === null ? null : { full_name: pull.headRepo ?? "owner/repo" },
      },
      base: { ref: "main", repo: { full_name: "owner/repo" } },
    }),
    { status: 200 }
  );
const PULL_URL = "https://api.github.com/repos/owner/repo/pulls/7";

const postGitHub = (body: unknown, event = "issue_comment", sig?: string) => {
  const { raw, sig: good } = signed(body);
  return app.fetch(
    new Request("http://localhost/webhook/github", {
      method: "POST",
      headers: { "content-type": "application/json", "x-github-event": event, "x-hub-signature-256": sig ?? good },
      body: raw,
    })
  );
};

test("rejects bad signature and non-comment events before dispatch", async () => {
  expect((await postGitHub(comment("@ai review"), "issue_comment", "sha256=bad")).status).toBe(401);
  expect(await (await postGitHub(comment("@ai review"), "push")).text()).toContain("ignored");
  expect(await (await postGitHub({ ...comment("@ai review"), action: "edited" })).text()).toContain("ignored");
});

test("review-only refuses generic and issue commands", async () => {
  for (const b of [comment("@ai fix this"), comment("@ai review", false)]) {
    expect(await (await postGitHub(b)).text()).toContain("review-only");
  }
});

test("ignores self-triggered comments", async () => {
  for (const login of ["ai-bot", "AI-Bot"]) {
    const body = comment("@ai review", true, { user: { login, type: "User" } });
    expect(await (await postGitHub(body)).text()).toContain("self-trigger");
  }
});

test("allows OWNER, MEMBER, and COLLABORATOR commenters on issue and review comments", async () => {
  for (const association of ["OWNER", "MEMBER", "COLLABORATOR"]) {
    const issueRun = await dispatched(
      (url) => (url === PULL_URL ? pullResponse() : undefined),
      comment("@ai review", true, { author_association: association })
    );
    expect(issueRun.status).toBe(200);
    expect(issueRun.calls).toContain("https://api.github.com/repos/owner/repo/dispatches");

    const reviewRun = await dispatched(
      (url) => (url === PULL_URL ? pullResponse() : undefined),
      {
        action: "created",
        comment: { id: 57, body: "@ai review", author_association: association, user: { login: "maintainer", type: "User" } },
        pull_request: { number: 7 },
        repository: { full_name: "owner/repo", default_branch: "main" },
      },
      "pull_request_review_comment"
    );
    expect(reviewRun.status).toBe(200);
    expect(reviewRun.calls).toContain("https://api.github.com/repos/owner/repo/dispatches");
  }
});

test("rejects untrusted author associations, missing association, missing login, and Bot accounts before any API call", async () => {
  const original = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error("unauthorized commenter must not trigger any outbound GitHub API call");
  }) as typeof fetch;
  try {
    const deniedAssociations: Array<string | undefined> = [
      "NONE",
      "CONTRIBUTOR",
      "FIRST_TIME_CONTRIBUTOR",
      "FIRST_TIMER",
      "MANNEQUIN",
      "",
      "owner",
      "ADMIN",
      undefined,
    ];
    for (const association of deniedAssociations) {
      const res = await postGitHub(comment("@ai review", true, { author_association: association }));
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("unauthorized-commenter");

      const reviewRes = await postGitHub(
        {
          action: "created",
          comment: {
            id: 58,
            body: "@ai review",
            ...(association !== undefined ? { author_association: association } : {}),
            user: { login: "stranger", type: "User" },
          },
          pull_request: { number: 7 },
          repository: { full_name: "owner/repo", default_branch: "main" },
        },
        "pull_request_review_comment"
      );
      expect(reviewRes.status).toBe(200);
      expect(await reviewRes.text()).toBe("unauthorized-commenter");
    }

    // Bot accounts are denied even if they carry an otherwise-allowed association.
    for (const association of ["OWNER", "COLLABORATOR"]) {
      const botRes = await postGitHub(
        comment("@ai review", true, {
          author_association: association,
          user: { login: "some-app[bot]", type: "Bot" },
        })
      );
      expect(botRes.status).toBe(200);
      expect(await botRes.text()).toBe("unauthorized-commenter");
    }

    // Missing or empty commenter login is denied.
    for (const user of [{}, { login: "" }, { login: "   " }]) {
      const missingRes = await postGitHub(comment("@ai review", true, { user }));
      expect(missingRes.status).toBe(200);
      expect(await missingRes.text()).toBe("unauthorized-commenter");
    }

    expect(fetchCalls).toBe(0);
  } finally {
    globalThis.fetch = original;
  }
});

test("GITHUB_ALLOWED_USERS restricts triggering commenters to the explicit allowlist (case-insensitive, fail-closed)", async () => {
  const savedAllowlist = process.env.GITHUB_ALLOWED_USERS;
  try {
    process.env.GITHUB_ALLOWED_USERS = "Trusted-User, operator ";

    // Listed login is allowed even when author_association is CONTRIBUTOR or NONE.
    const allowed = await dispatched(
      (url) => (url === PULL_URL ? pullResponse() : undefined),
      comment("@ai review", true, {
        author_association: "CONTRIBUTOR",
        user: { login: "trusted-user", type: "User" },
      })
    );
    expect(allowed.status).toBe(200);
    expect(allowed.calls).toContain("https://api.github.com/repos/owner/repo/dispatches");

    // Unlisted login is denied even when author_association is OWNER, with no API call.
    const denied = await dispatched(
      () => {
        throw new Error("should not call GitHub");
      },
      comment("@ai review", true, {
        author_association: "OWNER",
        user: { login: "other-owner", type: "User" },
      })
    );
    expect(denied.status).toBe(200);
    expect(denied.calls).toEqual([]);

    // Bot accounts remain blocked even if listed.
    process.env.GITHUB_ALLOWED_USERS = "some-app[bot], ai-bot";
    const botDenied = await dispatched(
      () => {
        throw new Error("should not call GitHub");
      },
      comment("@ai review", true, {
        author_association: "OWNER",
        user: { login: "some-app[bot]", type: "Bot" },
      })
    );
    expect(botDenied.status).toBe(200);
    expect(botDenied.calls).toEqual([]);

    // Self-trigger still takes precedence over GITHUB_ALLOWED_USERS.
    const selfRes = await postGitHub(comment("@ai review", true, { user: { login: "ai-bot", type: "User" } }));
    expect(await selfRes.text()).toBe("self-trigger");

    // Non-empty whitespace/comma allowlist fails closed.
    process.env.GITHUB_ALLOWED_USERS = " , ";
    const emptyListRes = await postGitHub(comment("@ai review"));
    expect(emptyListRes.status).toBe(200);
    expect(await emptyListRes.text()).toBe("unauthorized-commenter");
  } finally {
    if (savedAllowlist === undefined) delete process.env.GITHUB_ALLOWED_USERS;
    else process.env.GITHUB_ALLOWED_USERS = savedAllowlist;
  }
});

test("dispatches review with platform variables and reacts", async () => {
  const original = globalThis.fetch;
  let dispatch: { url: string; body: Record<string, unknown> } | undefined;
  let reaction: string | undefined;
  let auth: string | undefined;
  globalThis.fetch = (async (input: unknown, init?: { body?: string }) => {
    const url = String(input);
    if (url.endsWith("/app/installations/123/access_tokens")) return tokenResponse();
    if (url === PULL_URL) return pullResponse();
    if (url.endsWith("/dispatches")) {
      auth = (init as { headers?: Record<string, string> })?.headers?.Authorization;
      dispatch = { url, body: JSON.parse(init?.body || "{}") };
      return new Response("", { status: 204 });
    }
    if (url.includes("/reactions")) {
      reaction = url;
      return new Response(JSON.stringify({ id: 1 }), { status: 201 });
    }
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  try {
    const res = await postGitHub(comment("@ai review the diff"));
    expect(res.status).toBe(200);
    const payload = dispatch?.body.client_payload as Record<string, string>;
    expect(dispatch?.body.event_type).toBe("ai-agent");
    // GitHub caps client_payload at 10 properties; AI_PLATFORM defaults in the consumer workflow.
    expect(Object.keys(payload).length).toBeLessThanOrEqual(10);
    expect(payload.AI_RESOURCE_TYPE).toBe("pull_request");
    expect(payload.AI_RESOURCE_ID).toBe("7");
    expect(payload.AI_PROJECT_PATH).toBe("owner/repo");
    expect(payload.AI_BRANCH).toBe("feature/pr-head");
    expect(payload.DIRECT_PROMPT).toBe("review the diff");
    expect(payload.PI_MODEL).toBe("azure/gpt-4.1");
    expect(payload.OPENCODE_MODEL).toBe("azure/gpt-4.1");
    expect(reaction).toContain("/repos/owner/repo/issues/comments/55/reactions");
    // The dispatch runs as the App installation, never with a personal token.
    expect(auth).toBe("Bearer ghs_installation");
  } finally {
    globalThis.fetch = original;
  }
});

test("GitHub dispatch prefers PI_MODEL over OPENCODE_MODEL, sends the prompt as AGENT_PROMPT and keeps <=10 payload keys", async () => {
  const original = globalThis.fetch;
  const savedPi = process.env.PI_MODEL;
  const savedOc = process.env.OPENCODE_MODEL;
  const savedPrompt = process.env.AGENT_PROMPT;
  const savedOldPrompt = process.env.OPENCODE_AGENT_PROMPT;
  const payloads: Array<Record<string, string>> = [];
  globalThis.fetch = (async (input: unknown, init?: { body?: string }) => {
    const url = String(input);
    if (url.endsWith("/access_tokens")) return tokenResponse();
    if (url === PULL_URL) return pullResponse();
    if (url.endsWith("/dispatches")) {
      payloads.push((JSON.parse(init?.body || "{}").client_payload || {}) as Record<string, string>);
      return new Response("", { status: 204 });
    }
    if (url.includes("/reactions")) return new Response(JSON.stringify({ id: 1 }), { status: 201 });
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  try {
    process.env.OPENCODE_MODEL = "legacy/model";
    process.env.PI_MODEL = "openrouter/openai/gpt-6-luna";
    delete process.env.AGENT_PROMPT;
    delete process.env.OPENCODE_AGENT_PROMPT;
    expect((await postGitHub(comment("@ai review"))).status).toBe(200);
    expect(Object.keys(payloads[0]).length).toBeLessThanOrEqual(10);
    expect(payloads[0].PI_MODEL).toBe("openrouter/openai/gpt-6-luna");
    expect(payloads[0].OPENCODE_MODEL).toBe("openrouter/openai/gpt-6-luna");
    expect("AGENT_PROMPT" in payloads[0]).toBe(false);
    expect("OPENCODE_AGENT_PROMPT" in payloads[0]).toBe(false);

    // Configured under the old name, the new one, then both: the payload names it AGENT_PROMPT.
    for (const [oldName, newName, sent] of [["old prompt", "", "old prompt"], ["", "new prompt", "new prompt"], ["old prompt", "new prompt", "new prompt"]]) {
      process.env.OPENCODE_AGENT_PROMPT = oldName;
      process.env.AGENT_PROMPT = newName;
      expect((await postGitHub(comment("@ai review"))).status).toBe(200);
      const payload = payloads.at(-1)!;
      expect(Object.keys(payload).length).toBeLessThanOrEqual(10);
      expect(payload.PI_MODEL).toBe("openrouter/openai/gpt-6-luna");
      expect(payload.AGENT_PROMPT).toBe(sent);
      expect("OPENCODE_AGENT_PROMPT" in payload).toBe(false);
      expect("OPENCODE_MODEL" in payload).toBe(false);
    }
    expect(payloads.length).toBe(4);
  } finally {
    globalThis.fetch = original;
    if (savedPi === undefined) delete process.env.PI_MODEL; else process.env.PI_MODEL = savedPi;
    if (savedOc === undefined) delete process.env.OPENCODE_MODEL; else process.env.OPENCODE_MODEL = savedOc;
    if (savedPrompt === undefined) delete process.env.AGENT_PROMPT; else process.env.AGENT_PROMPT = savedPrompt;
    if (savedOldPrompt === undefined) delete process.env.OPENCODE_AGENT_PROMPT; else process.env.OPENCODE_AGENT_PROMPT = savedOldPrompt;
  }
});

test("reacts to inline review comments without posting a comment", async () => {
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.endsWith("/access_tokens")) return tokenResponse();
    calls.push(url);
    if (url === PULL_URL) return pullResponse();
    if (url.endsWith("/dispatches")) return new Response("", { status: 204 });
    if (url.includes("/reactions")) return new Response(JSON.stringify({ id: 1 }), { status: 201 });
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  try {
    const body = {
      action: "created",
      comment: { id: 56, body: "@ai review", author_association: "OWNER", user: { login: "operator", type: "User" } },
      pull_request: { number: 7 },
      repository: { full_name: "owner/repo", default_branch: "main" },
    };
    expect((await postGitHub(body, "pull_request_review_comment")).status).toBe(200);
    expect(calls).toEqual([
      PULL_URL,
      "https://api.github.com/repos/owner/repo/dispatches",
      "https://api.github.com/repos/owner/repo/pulls/comments/56/reactions",
    ]);
  } finally {
    globalThis.fetch = original;
  }
});

// Posts one comment against a stubbed GitHub and returns what was dispatched and answered.
async function dispatched(
  github: (url: string) => Response | undefined,
  body: unknown = comment("@ai review"),
  event = "issue_comment"
) {
  const original = globalThis.fetch;
  const calls: string[] = [];
  let branch: string | undefined;
  globalThis.fetch = (async (input: unknown, init?: { body?: string }) => {
    const url = String(input);
    if (url.endsWith("/access_tokens")) return tokenResponse();
    calls.push(url);
    if (url.endsWith("/dispatches")) {
      branch = (JSON.parse(init?.body || "{}").client_payload as Record<string, string>).AI_BRANCH;
      return new Response("", { status: 204 });
    }
    if (url.includes("/reactions")) return new Response(JSON.stringify({ id: 1 }), { status: 201 });
    const response = github(url);
    if (response) return response;
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  try {
    const response = await postGitHub(body, event);
    return { status: response.status, branch, calls };
  } finally {
    globalThis.fetch = original;
  }
}

const BRANCH_URL = "https://api.github.com/repos/owner/repo/git/ref/heads/feature/pr-head";
const branchAt = (sha: string) => new Response(JSON.stringify({ object: { sha } }), { status: 200 });

test("a fork's head is never named to the workflow: the run stays on the default branch", async () => {
  // A fork may name its branch like one of this repository's: neither it nor the fork is sent.
  for (const pull of [{ headRepo: "stranger/repo" }, { headRepo: "stranger/repo", ref: "release" }, { headRepo: null }]) {
    const run = await dispatched(url => (url === PULL_URL ? pullResponse(pull) : undefined));
    expect(run.branch).toBe("main");
  }
});

test("a closed pull request uses its head only while the branch still holds it", async () => {
  const closed = (branch: Response) =>
    dispatched(url => (url === PULL_URL ? pullResponse({ state: "closed" }) : url === BRANCH_URL ? branch : undefined));
  expect((await closed(branchAt("headsha"))).branch).toBe("feature/pr-head");
  expect((await closed(branchAt("moved-on"))).branch).toBe("main");
  expect((await closed(new Response("{}", { status: 404 }))).branch).toBe("main");
});

test("an unreadable pull request or branch dispatches nothing", async () => {
  const lookup = await dispatched(url => (url === PULL_URL ? new Response("{}", { status: 403 }) : undefined));
  expect(lookup.status).toBe(500);
  expect(lookup.calls).toEqual([PULL_URL]);
  const branch = await dispatched(url =>
    url === PULL_URL ? pullResponse({ state: "closed" }) : url === BRANCH_URL ? new Response("{}", { status: 502 }) : undefined
  );
  expect(branch.status).toBe(500);
  expect(branch.calls).toEqual([PULL_URL, BRANCH_URL]);
});

test("an issue comment reads no pull request and uses the default branch", async () => {
  process.env.REVIEW_ONLY = "false";
  try {
    const run = await dispatched(() => undefined, comment("@ai explain this", false));
    expect(run.branch).toBe("main");
    expect(run.calls[0]).toEndWith("/dispatches");
  } finally {
    process.env.REVIEW_ONLY = "true";
  }
});
