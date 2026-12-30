import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { buildMemorySuggestion } from "@backend/demo-fallback";
import { generateSuggestion, type GenerateInput } from "@backend/groq";
import type { Incident } from "@backend/types";
import { ranked, withTempDatabase } from "./helpers";

withTempDatabase();

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const incident: Incident = {
  id: "abc",
  timestamp: "2026-01-01T00:00:00.000Z",
  service: "checkout-api",
  error: "Redis connection timeout",
  severity: "high",
};

const input = (over: Partial<GenerateInput>): GenerateInput => ({
  incident,
  candidates: [],
  useMemory: true,
  memoryBackend: "fallback",
  ...over,
});

test("steps come only from the proven record, even for the demo scenario", () => {
  const s = buildMemorySuggestion(
    input({ candidates: ranked({ resolutionSteps: ["Rotate the flux capacitor"] }) }),
  );
  assert.deepEqual(s.steps, ["Rotate the flux capacitor"]);
  assert.doesNotMatch(JSON.stringify(s), /512|jitter|proven on/);
});

test("a sole failed candidate is a warning, not a recommendation", () => {
  const s = buildMemorySuggestion(
    input({ candidates: ranked({ success: false, resolutionSteps: ["Restart the pod"] }) }),
  );
  assert.doesNotMatch(s.steps.join(" "), /Restart the pod/);
  assert.match(s.reasoning, /none has a successful fix/);
  assert.match(s.reasoning, /Do not repeat .*failed resolution \(tried: Restart the pod\)/);
  assert.doesNotMatch(s.reasoning, /succeeded|resolved incident/);
  assert.ok(s.confidence <= 0.4);
});

test("a failed recall is not reported as an absence of history", () => {
  const s = buildMemorySuggestion(input({ recallFailed: true }));
  assert.match(s.reasoning, /could not be read/);
  assert.doesNotMatch(s.reasoning, /no similar/);
});

test("the reasoning names the similarity measure actually used", () => {
  const candidates = ranked({});
  assert.match(buildMemorySuggestion(input({ candidates })).reasoning, /word overlap/);
  assert.match(
    buildMemorySuggestion(input({ candidates, memoryBackend: "hindsight" })).reasoning,
    /semantic similarity/,
  );
});

/** Turn on the Groq path with a stubbed network; returns the prompts sent. */
function stubGroq(status: number, content: string): string[] {
  delete process.env.DEMO_FALLBACK;
  process.env.GROQ_API_KEY = "test";
  const prompts: string[] = [];
  globalThis.fetch = async (_url, init) => {
    prompts.push(String(init?.body));
    return Response.json({ choices: [{ message: { content } }] }, { status });
  };
  return prompts;
}

test("Groq is told nothing is proven, and its confidence is capped", async () => {
  const prompts = stubGroq(
    200,
    JSON.stringify({ steps: ["Look around"], reasoning: "x", confidence: 0.95 }),
  );
  const out = await generateSuggestion(input({ candidates: ranked({ success: false }) }));
  assert.equal(out.provider, "groq");
  assert.match(prompts[0], /NONE of these candidates has a successful fix/);
  assert.match(prompts[0], /word overlap/);
  assert.equal(out.suggestion.confidence, 0.4);
});

test("a Groq outage does not raise confidence in an unproven answer", async () => {
  stubGroq(400, "");
  const out = await generateSuggestion(input({ candidates: ranked({ success: false }) }));
  assert.equal(out.provider, "fallback");
  assert.equal(out.degraded, true);
  assert.ok(out.suggestion.confidence <= 0.4);
});
