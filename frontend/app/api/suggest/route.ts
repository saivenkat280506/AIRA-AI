import { NextRequest, NextResponse } from "next/server";
import { getIncident, updateIncident } from "@backend/incident-store";
import { buildCandidates, getMemoryBackend } from "@backend/memory";
import { generateSuggestion } from "@backend/groq";
import { errorResponse, readGuardedBody, RequestError, requiredString } from "@backend/request-guard";
import { selectProvenCandidate } from "@backend/scoring";
import { buildBackendStatus } from "@backend/status";
import type { RankedCandidate, SuggestResponse } from "@backend/types";

/**
 * POST /api/suggest — the core agent call.
 *
 *   useMemory=true  → recall() → application-side ranking → phrasing
 *   useMemory=false → recall skipped entirely, empty context → generic answer
 *
 * Both modes use the same generator (Groq, or the local fallback) on the same
 * incident; only the memory context differs.
 */
export async function POST(req: NextRequest) {
  const started = Date.now();
  try {
    const body = await readGuardedBody(req, "suggest");
    const incidentId = requiredString(body, "incidentId", 64);
    if (body.useMemory !== undefined && typeof body.useMemory !== "boolean") {
      throw new RequestError(400, "useMemory must be true or false.");
    }
    const useMemory = body.useMemory !== false;

    const incident = await getIncident(incidentId);
    if (!incident) throw new RequestError(404, "Incident not found.");

    const backend = getMemoryBackend();

    // 1) Recall similar past incidents (skipped entirely when memory is off).
    let candidates: RankedCandidate[] = [];
    let memoryError: string | undefined;
    const recallStart = Date.now();
    if (useMemory) {
      try {
        candidates = await buildCandidates(incident, backend);
      } catch (err) {
        memoryError = err instanceof Error ? err.message : String(err);
        console.error("[api/suggest] recall failed, continuing without memory:", err);
      }
    }
    const recallMs = Date.now() - recallStart;

    // 2) Phrase the suggestion from the already-ranked candidates.
    const generated = await generateSuggestion({
      incident,
      candidates,
      useMemory,
      memoryBackend: backend.name,
      recallFailed: memoryError !== undefined,
    });

    // 3) Persist the suggestion the user will rate, together with the record its
    //    steps came from. The without-memory answer is only a comparison and is
    //    never rated, so it is not stored (the page requests both in parallel).
    //    undefined clears values left over from an earlier run.
    const chosen = selectProvenCandidate(candidates);
    const stored = useMemory
      ? await updateIncident(incident.id, {
          agentSuggestion: generated.suggestion.steps.slice(0, 4).join(" | "),
          suggestedSteps: generated.suggestion.steps,
          memoryMode: memoryError ? "without" : "with",
          matchScore: chosen?.score,
          chosenRecordId: chosen?.experience.recordId,
          chosenApproach: chosen?.experience.resolutionApproach,
        })
      : incident;

    const response: SuggestResponse = {
      incident: stored ?? incident,
      usedMemory: useMemory && !memoryError,
      candidates,
      suggestion: generated.suggestion,
      backends: buildBackendStatus({
        llmProvider: generated.provider,
        degraded: generated.degraded || Boolean(memoryError),
        note:
          [
            memoryError && `Memory recall failed — answered without memory (${memoryError})`,
            generated.degraded &&
              `Groq unavailable — used local fallback (${generated.error ?? "unknown error"})`,
          ]
            .filter(Boolean)
            .join(". ") || undefined,
      }),
      memoryError,
      timings: { recallMs, llmMs: generated.ms, totalMs: Date.now() - started },
      generatedAt: new Date().toISOString(),
    };
    return NextResponse.json(response);
  } catch (err) {
    return errorResponse(
      err,
      "suggest",
      "The agent could not generate a suggestion. Please try again.",
    );
  }
}
