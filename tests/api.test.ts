import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { NextRequest } from "next/server";
import { closeDb } from "@backend/db";
import { fallbackRecall, fallbackReset, fallbackRetain } from "@backend/fallback-memory";
import { buildExperienceRecord } from "@backend/records";
import type {
  FeedbackResponse,
  Incident,
  MemoryOverview,
  RerankResponse,
  SuggestResponse,
} from "@backend/types";
import * as feedbackRoute from "../frontend/app/api/feedback/route";
import * as incidentRoute from "../frontend/app/api/incident/route";
import * as memoryRoute from "../frontend/app/api/memory/route";
import * as rerankRoute from "../frontend/app/api/rerank/route";
import * as suggestRoute from "../frontend/app/api/suggest/route";
import { withTempDatabase } from "./helpers";

withTempDatabase();

// A fresh client address per test keeps their rate-limit windows apart.
let client = 0;
beforeEach(() => {
  client += 1;
});

type Handler = (req: NextRequest) => Promise<Response>;

function post(handler: Handler, body: unknown, headers: Record<string, string> = {}) {
  return handler(
    new NextRequest("http://localhost/api", {
      method: "POST",
      headers: { "x-forwarded-for": `10.0.0.${client}`, ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

async function ok<T>(res: Response | Promise<Response>): Promise<T> {
  const r = await res;
  const text = await r.text();
  assert.ok(r.ok, `${r.status} ${text}`);
  return JSON.parse(text) as T;
}

async function report(service: string, error: string): Promise<Incident> {
  const body = { service, error, severity: "high" };
  return (await ok<{ incident: Incident }>(post(incidentRoute.POST, body))).incident;
}

const suggest = (incidentId: string, useMemory = true) =>
  ok<SuggestResponse>(post(suggestRoute.POST, { incidentId, useMemory }));
const feedback = (incidentId: string, success: boolean, extra = {}) =>
  ok<FeedbackResponse>(post(feedbackRoute.POST, { incidentId, success, ...extra }));

const NOVEL = ["ml-trainer", "CUDA kernel panic segfault libtorch"] as const;
const REDIS = ["checkout-api", "Redis connection timeout after 30s"] as const;

const WRITE_ROUTES: [string, Handler][] = [
  ["incident", incidentRoute.POST],
  ["suggest", suggestRoute.POST],
  ["feedback", feedbackRoute.POST],
  ["rerank", rerankRoute.POST],
];

test("suggested steps are exactly those of the recorded chosen candidate", async () => {
  const { id } = await report(...REDIS);
  const res = await suggest(id);
  const chosen = res.candidates.find(
    (c) => c.experience.recordId === res.incident.chosenRecordId,
  );
  assert.equal(chosen?.experience.success, true);
  assert.deepEqual(res.suggestion.steps, chosen?.experience.resolutionSteps);
  assert.equal(res.backends.llm, "fallback");
});

test("the recorded choice is the source of the steps even when a failure ranks first", async () => {
  const [service, error] = NOVEL;
  await fallbackReset();
  const past = (id: string, ageDays: number) => ({
    id,
    service,
    error,
    severity: "high" as const,
    timestamp: new Date(Date.now() - ageDays * 86_400_000).toISOString(),
    errorSignature: "ml-trainer:cuda-kernel-panic-segfault-libtorch",
  });
  await fallbackRetain([
    buildExperienceRecord({ incident: past("bad", 0), success: false, resolutionSteps: ["Reboot"] }),
    buildExperienceRecord({
      // Less similar and much older, so the failed record outranks it.
      incident: { ...past("good", 2000), error: "CUDA panic", errorSignature: "cuda-panic" },
      success: true,
      resolutionSteps: ["Pin the driver"],
    }),
  ]);
  const { id } = await report(service, `${error} segfault`);
  const res = await suggest(id);
  assert.equal(res.candidates[0].experience.recordId, "live-bad");
  assert.equal(res.incident.chosenRecordId, "live-good");
  assert.equal(res.incident.matchScore, res.candidates[1].score);
  assert.deepEqual(res.suggestion.steps, ["Pin the driver"]);
});

test("extra log text around a known error still recalls its records", async () => {
  const { id } = await report(
    REDIS[0],
    `${REDIS[1]} while processing POST /cart/checkout for user session, pool waiters 240`,
  );
  const res = await suggest(id);
  assert.equal(res.candidates[0].experience.errorSignature, "checkout-api:redis-connection-timeout");
});

test("an unrelated incident made of common report words recalls nothing", async () => {
  const { id } = await report("login-service", "error: service unavailable, production outage");
  assert.deepEqual((await suggest(id)).candidates, []);
});

test("rating a no-match answer never turns triage text into a proven fix", async () => {
  const first = await report(...NOVEL);
  const shown = await suggest(first.id);
  assert.equal(shown.candidates.length, 0);
  assert.equal(shown.incident.chosenRecordId, undefined);
  await feedback(first.id, true);

  const again = await suggest((await report(...NOVEL)).id);
  assert.equal(again.candidates[0].experience.recordId, `live-${first.id}`);
  assert.equal(again.candidates[0].experience.resolutionSteps, undefined);
  assert.equal(again.incident.chosenRecordId, undefined);
  assert.ok(again.suggestion.confidence <= 0.4);
});

test("steps the operator reports are learned and suggested next time", async () => {
  const first = await report(...NOVEL);
  await suggest(first.id);
  await feedback(first.id, true, { resolutionSteps: ["Pin the driver"] });
  const again = await suggest((await report(...NOVEL)).id);
  assert.equal(again.incident.chosenRecordId, `live-${first.id}`);
  assert.deepEqual(again.suggestion.steps, ["Pin the driver"]);
});

test("a fix that only ever failed is not recommended", async () => {
  const first = await report(...NOVEL);
  await feedback(first.id, false, { resolutionSteps: ["Reboot the node"] });
  const again = await suggest((await report(...NOVEL)).id);
  assert.equal(again.candidates.length, 1);
  assert.equal(again.incident.chosenRecordId, undefined);
  assert.doesNotMatch(again.suggestion.steps.join(" "), /Reboot the node/);
});

test("steps stay identical over repeated learning rounds", async () => {
  let previous: string[] | undefined;
  for (let round = 0; round < 3; round += 1) {
    const { id } = await report(...REDIS);
    const { suggestion } = await suggest(id);
    if (previous) assert.deepEqual(suggestion.steps, previous);
    previous = suggestion.steps;
    await feedback(id, true);
  }
});

test("the parallel without-memory answer does not overwrite the rated suggestion", async () => {
  const { id } = await report(...REDIS);
  const [withMemory] = await Promise.all([suggest(id), suggest(id, false)]);
  const { incident } = await ok<{ incident: Incident }>(
    incidentRoute.GET(new NextRequest(`http://localhost/api/incident?id=${id}`)),
  );
  assert.deepEqual(incident.suggestedSteps, withMemory.suggestion.steps);
  assert.equal(incident.memoryMode, "with");
});

test("incidents supplied by the client, in the body or a cookie, are ignored", async () => {
  const forged = {
    id: "forged", timestamp: new Date().toISOString(), service: "x", error: "x", severity: "low",
  };
  const cookie = `aira-incident-forged=${Buffer.from(JSON.stringify(forged)).toString("base64url")}`;
  for (const [name, handler] of WRITE_ROUTES.slice(1)) {
    const res = await post(
      handler,
      { incidentId: "forged", success: true, incident: forged },
      { cookie },
    );
    assert.equal(res.status, 404, name);
  }

  const { id, service } = await report(...NOVEL);
  await feedback(id, true, { incident: { ...forged, id, service: "evil" } });
  const facts = await fallbackRecall("ml-trainer cuda kernel panic segfault libtorch");
  assert.equal(facts[0].metadata.service, service);
});

test("malformed or wrongly typed input is a 400", async () => {
  for (const [name, handler] of WRITE_ROUTES) {
    for (const body of ["{not json", "", "null", "[]", '"text"', {}]) {
      assert.equal((await post(handler, body)).status, 400, `${name} ${JSON.stringify(body)}`);
    }
  }
  const { id } = await report(...NOVEL);
  const bad: [Handler, object][] = [
    [incidentRoute.POST, { service: 5, error: "x", severity: "low" }],
    [incidentRoute.POST, { service: "x", error: "x", severity: "urgent" }],
    [incidentRoute.POST, { service: "x", error: "x", severity: "low", timestamp: "soon" }],
    [incidentRoute.POST, { service: "x", error: "x".repeat(4001), severity: "low" }],
    [suggestRoute.POST, { incidentId: { a: 1 } }],
    [suggestRoute.POST, { incidentId: id, useMemory: "false" }],
    [feedbackRoute.POST, { incidentId: id, success: "true" }],
    [feedbackRoute.POST, { incidentId: id, success: true, rootCause: 7 }],
    [feedbackRoute.POST, { incidentId: id, success: true, resolutionSteps: [1] }],
    [feedbackRoute.POST, { incidentId: id, success: true, resolutionSteps: Array(13).fill("a") }],
  ];
  for (const [handler, body] of bad) {
    assert.equal((await post(handler, body)).status, 400, JSON.stringify(body).slice(0, 90));
  }
});

test("oversized bodies are rejected", async () => {
  const res = await post(incidentRoute.POST, { pad: "x".repeat(70_000) });
  assert.equal(res.status, 413);
});

test("write routes are rate limited per client", async () => {
  process.env.RATE_LIMIT_PER_MINUTE = "2";
  for (const [name, handler] of WRITE_ROUTES) {
    const as = (ip: string) => post(handler, {}, { "x-forwarded-for": ip });
    const statuses = [];
    for (let i = 0; i < 3; i += 1) statuses.push((await as("192.0.2.1")).status);
    // Earlier tests share the all-clients window, so it may already be full.
    assert.equal(statuses[2], 429, name);
    assert.ok(Number((await as("192.0.2.1")).headers.get("retry-after")) > 0, name);
  }
});

test("the write secret is enforced only when configured", async () => {
  process.env.AIRA_WRITE_SECRET = "s3cret";
  const body = { service: "x", error: "x", severity: "low" };
  for (const [name, handler] of WRITE_ROUTES) {
    assert.equal((await post(handler, body)).status, 401, name);
    assert.equal((await post(handler, body, { "x-aira-write-secret": "no" })).status, 401, name);
  }
  const allowed = await post(incidentRoute.POST, body, { "x-aira-write-secret": "s3cret" });
  assert.equal(allowed.status, 201);
});

test("incidents and memory survive reopening the database", async () => {
  const { id } = await report(...NOVEL);
  await feedback(id, true, { resolutionSteps: ["Pin the driver"] });
  closeDb();
  const overview = await ok<MemoryOverview>(memoryRoute.GET());
  assert.equal(overview.incidentCount, 1);
  assert.equal(overview.learnedCount, 1);
  assert.equal(overview.learnedSuccessRate, 1);
  assert.equal(overview.retainedTotal, 16);
  assert.equal(overview.experiences[0].recordId, `live-${id}`);
});

test("rerank includes both the rated fix and the new record", async () => {
  const { id } = await report(...REDIS);
  const { incident } = await suggest(id);
  await feedback(id, true);
  const { candidates } = await ok<RerankResponse>(post(rerankRoute.POST, { incidentId: id }));
  const ids = candidates.map((c) => c.experience.recordId);
  assert.ok(ids.includes(`live-${id}`));
  assert.ok(ids.includes(incident.chosenRecordId ?? "missing"));
});

test("an unreadable memory backend degrades openly instead of claiming no match", async () => {
  delete process.env.DEMO_FALLBACK;
  process.env.MEMORY_BACKEND = "hindsight"; // selected, but no key configured
  const { id } = await report(...REDIS);
  const res = await suggest(id);
  assert.equal(res.usedMemory, false);
  assert.equal(res.backends.degraded, true);
  assert.match(res.suggestion.reasoning, /could not be read/);
});
