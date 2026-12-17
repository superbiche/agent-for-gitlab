import test from "node:test";
import assert from "node:assert/strict";
import { recordUsage, summarizeUsage } from "../src/usage.js";

// One Pi assistant message (`message_end`) is one model request.
const step = (cost, input, output, read = 0, write = 0, reasoning = 0) => JSON.stringify({
  type: "message_end",
  message: { role: "assistant", content: [{ type: "text", text: "x" }], stopReason: "stop", usage: { input, output: output + reasoning, reasoning, cacheRead: read, cacheWrite: write, cost: { total: cost } } },
});
const stream = [step(0.01, 1000, 200, 500, 100, 50), "not json", step(0.02, 2000, 300), ""].join("\n");

test("records per-call usage on a shared context array and totals it", () => {
  const context = { model: "anthropic/claude-sonnet-5-5", usage: [] };
  const routed = { ...context, model: "openrouter/openai/gpt-5.5" };
  recordUsage(context, "findings", stream);
  recordUsage(routed, "scores", step(0.005, 100, 10));
  assert.equal(context.usage.length, 2);
  assert.deepEqual(context.usage.map((call) => [call.label, call.model]), [["findings", "anthropic/claude-sonnet-5-5"], ["scores", "openrouter/openai/gpt-5.5"]]);
  assert.deepEqual([context.usage[0].steps, context.usage[0].output, context.usage[0].reasoning, context.usage[0].cache_read], [2, 500, 50, 500]);
  const { total } = summarizeUsage(context.usage);
  assert.equal(total.cost, 0.035);
  assert.equal(total.input, 3100);
});

test("failed calls keep their completed steps and mark totals as a lower bound", () => {
  const context = { model: "deepseek/deepseek-flash", usage: [] };
  recordUsage(context, "findings", stream);
  recordUsage(context, "scores", step(0.125, 100, 20, 30, 10), { complete: false });
  assert.equal(context.usage[1].complete, false);
  assert.equal(context.usage[1].cost, 0.125);
  const { total } = summarizeUsage(context.usage);
  assert.equal(total.complete, false);
  assert.equal(total.cost, 0.155);
});
