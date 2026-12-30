import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach } from "node:test";
import { closeDb } from "@backend/db";
import { rankCandidates } from "@backend/scoring";
import type { MemoryExperience, RankedCandidate } from "@backend/types";

const CONFIG = [
  "GROQ_API_KEY", "HINDSIGHT_API_KEY", "MEMORY_BACKEND", "LLM_BACKEND",
  "AIRA_WRITE_SECRET", "RATE_LIMIT_PER_MINUTE",
];

/** Give every test in the file its own empty database and offline config. */
export function withTempDatabase(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aira-test-"));
  let n = 0;
  beforeEach(() => {
    for (const name of CONFIG) delete process.env[name];
    process.env.DEMO_FALLBACK = "1";
    process.env.AIRA_DB_PATH = path.join(dir, `${(n += 1)}.db`);
  });
  after(() => {
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

export function experience(over: Partial<MemoryExperience> = {}): MemoryExperience {
  return {
    recordId: "r1",
    service: "orders-api",
    error: "boom",
    similarity: 0.9,
    text: "",
    occurredAt: new Date().toISOString(),
    success: true,
    resolutionSteps: ["Raise the limit"],
    ...over,
  };
}

/** Ranked in the order given (similarity falls slightly per position). */
export function ranked(...exps: Partial<MemoryExperience>[]): RankedCandidate[] {
  return rankCandidates(
    exps.map((e, i) => ({
      experience: experience({ recordId: `r${i + 1}`, ...e }),
      semantic: e.similarity ?? 0.9 - i * 0.01,
      successes: e.success === false ? 0 : 1,
      attempts: 1,
    })),
  );
}
