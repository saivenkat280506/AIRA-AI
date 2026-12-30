import assert from "node:assert/strict";
import { test } from "node:test";
import { wordOverlap } from "@backend/fallback-memory";
import {
  candidateSuccessRate,
  rankCandidates,
  recencyScore,
  selectProvenCandidate,
  successRate,
} from "@backend/scoring";
import { experience, ranked } from "./helpers";

test("success rate is Laplace-smoothed", () => {
  assert.equal(successRate(0, 0), 0.5);
  assert.equal(successRate(1, 1), 2 / 3);
  assert.equal(successRate(0, 2), 0.25);
});

test("a failed record scores below a successful one with the same aggregate", () => {
  assert.ok(candidateSuccessRate(false, 9, 10) < candidateSuccessRate(true, 9, 10));
  assert.equal(candidateSuccessRate(undefined, 1, 1), successRate(1, 1));
});

test("recency halves every 45 days and never goes above 1", () => {
  assert.equal(recencyScore(0), 1);
  assert.equal(recencyScore(45), 0.5);
  assert.equal(recencyScore(-5), 1);
});

test("the score is the documented weighted sum, sorted and ranked from 1", () => {
  const [first, second] = rankCandidates([
    { experience: experience({ recordId: "low" }), semantic: 0.2, successes: 1, attempts: 1 },
    { experience: experience({ recordId: "high" }), semantic: 0.8, successes: 1, attempts: 1 },
  ]);
  assert.deepEqual([first.experience.recordId, first.rank], ["high", 1]);
  assert.deepEqual([second.experience.recordId, second.rank], ["low", 2]);
  const expected = 0.55 * 0.8 + 0.3 * (0.35 + 0.65 * (2 / 3)) + 0.15 * first.recencyScore;
  assert.ok(Math.abs(first.score - expected) < 1e-9);
});

test("word overlap ignores repeated words on both sides", () => {
  assert.equal(wordOverlap("redis redis redis timeout", "redis timeout"), 1);
  assert.equal(wordOverlap("redis timeout", "redis redis redis"), 0.5);
  assert.equal(wordOverlap("redis redis kafka", "redis"), 0.5);
  assert.equal(wordOverlap("", "redis"), 0);
});

test("only a successful record with steps counts as proven", () => {
  const id = (c: ReturnType<typeof selectProvenCandidate>) => c?.experience.recordId;
  assert.equal(selectProvenCandidate([]), null);
  assert.equal(selectProvenCandidate(ranked({ success: false })), null);
  assert.equal(selectProvenCandidate(ranked({ success: undefined })), null);
  assert.equal(selectProvenCandidate(ranked({ resolutionSteps: undefined })), null);
  const list = ranked({ success: false, similarity: 1 }, { similarity: 0.1 });
  list.sort((a) => (a.experience.success === false ? -1 : 1)); // the failure ranks first
  assert.equal(id(selectProvenCandidate(list)), "r2");
});
