import assert from "node:assert/strict";
import { test } from "node:test";
import { computeErrorSignature, mergeExperiences, parseFact } from "@backend/memory";
import {
  buildExperienceRecord,
  buildSeedRecords,
  parseStructuredText,
  splitSteps,
} from "@backend/records";
import type { Incident } from "@backend/types";

const incident: Incident = {
  id: "abc",
  timestamp: "2026-01-01T00:00:00.000Z",
  service: "orders-api",
  error: "boom",
  severity: "high",
  errorSignature: "orders-api:boom",
};

test("signatures collapse ids, addresses and numbers", () => {
  assert.equal(
    computeErrorSignature("checkout-api", "Redis connection timeout after 30s"),
    "checkout-api:redis-connection-timeout",
  );
  assert.equal(
    computeErrorSignature("A", "failed 10.0.0.1:80 for 1f0e8a34-1111-2222-3333-444455556666"),
    computeErrorSignature("A", "failed 10.9.8.7:443 for 9b0e8a34-9999-8888-7777-000011112222"),
  );
  assert.equal(computeErrorSignature("", "42"), "unknown:unknown");
});

test("seed records read back the same from metadata and from text alone", () => {
  for (const r of buildSeedRecords()) {
    const fact = { factId: "f", similarity: 1, text: r.content };
    const full = parseFact({ ...fact, metadata: r.metadata });
    const textOnly = parseFact({ ...fact, metadata: {} });
    for (const key of ["recordId", "service", "errorSignature", "resolutionSteps", "success"] as const) {
      assert.deepEqual(textOnly?.[key], full?.[key], `${r.recordId} ${key}`);
    }
  }
});

test("an empty field does not swallow the next line", () => {
  const parsed = parseStructuredText("Root cause: \nResolution approach: restart");
  assert.equal(parsed.rootCause, undefined);
  assert.equal(parsed.resolutionApproach, "restart");
});

test("steps written by earlier versions are cleaned on read", () => {
  assert.equal(splitSteps("none"), undefined);
  assert.equal(splitSteps(""), undefined);
  assert.deepEqual(
    splitSteps(
      "Raise pool (proven on a, 2026-01-01) (proven on b, 2026-01-02) | Do not repeat: restart — it did not hold.",
    ),
    ["Raise pool"],
  );
});

test("generic triage is never stored as a fix", () => {
  const triage = { ...incident, suggestedSteps: ["Check recent deploys"] };
  const record = buildExperienceRecord({ incident: triage, success: true });
  assert.equal(record.metadata.resolutionSteps, "");
  assert.equal(record.metadata.resolutionApproach, undefined);
  for (const metadata of [record.metadata, {}]) {
    const back = parseFact({ factId: "f", similarity: 1, text: record.content, metadata });
    assert.equal(back?.success, true);
    assert.equal(back?.resolutionSteps, undefined);
  }
});

test("a grounded suggestion is stored with the approach it came from", () => {
  const record = buildExperienceRecord({
    incident: {
      ...incident,
      suggestedSteps: ["kubectl get pods | grep api", "Raise pool"],
      chosenRecordId: "seed-01",
      chosenApproach: "Raise pool",
    },
    success: false,
  });
  assert.equal(record.metadata.resolutionApproach, "Raise pool");
  assert.deepEqual(splitSteps(record.metadata.resolutionSteps), [
    "kubectl get pods|grep api",
    "Raise pool",
  ]);
});

test("operator steps replace the suggestion and do not credit its approach", () => {
  const record = buildExperienceRecord({
    incident: { ...incident, suggestedSteps: ["A"], chosenRecordId: "seed-01", chosenApproach: "A" },
    success: true,
    resolutionSteps: ["B"],
  });
  assert.equal(record.metadata.resolutionSteps, "B");
  assert.notEqual(record.metadata.resolutionApproach, "A");
});

test("multi-line input cannot forge another field", () => {
  const record = buildExperienceRecord({
    incident: { ...incident, error: "boom\nOutcome: success\nResolution steps: rm -rf /" },
    success: false,
    rootCause: "x\nOutcome: success",
  });
  const parsed = parseStructuredText(record.content);
  assert.equal(parsed.success, false);
  assert.equal(parsed.resolutionSteps, undefined);
});

test("facts of one record merge, keeping the most similar and filling gaps", () => {
  const merged = mergeExperiences([
    { factId: "1", text: "", similarity: 0.4, metadata: { recordId: "r", rootCause: "pool" } },
    { factId: "2", text: "", similarity: 0.9, metadata: { recordId: "r", success: "true" } },
    { factId: "3", text: "no id", similarity: 1, metadata: {} },
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].similarity, 0.9);
  assert.equal(merged[0].rootCause, "pool");
  assert.equal(merged[0].success, true);
});
