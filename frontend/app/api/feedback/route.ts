import { NextRequest, NextResponse } from "next/server";
import { getIncident, updateIncident } from "@backend/incident-store";
import {
  getMemoryBackend,
  getSignatureStats,
  retainExperience,
} from "@backend/memory";
import { ratedSteps } from "@backend/records";
import {
  errorResponse,
  optionalString,
  optionalStringList,
  readGuardedBody,
  RequestError,
  requiredString,
} from "@backend/request-guard";
import { buildBackendStatus } from "@backend/status";
import type { FeedbackResponse } from "@backend/types";

/**
 * POST /api/feedback — the learning step.
 *
 *   "This fixed it"     → retain the full experience with success=true
 *   "This did not help" → retain with success=false (kept on purpose so the
 *                          fix's future success rate goes DOWN, never discarded)
 *
 * The incident and the rated suggestion are loaded from the server's own store.
 * `resolutionSteps` is optional and means "what the operator actually did".
 * Incident state is updated even if the retain fails (`retained:false`).
 */
export async function POST(req: NextRequest) {
  try {
    const body = await readGuardedBody(req, "feedback");
    const incidentId = requiredString(body, "incidentId", 64);
    const success = body.success;
    if (typeof success !== "boolean") {
      throw new RequestError(400, "success must be true or false.");
    }
    const rootCause = optionalString(body, "rootCause", 2000);
    const timeToResolve = optionalString(body, "timeToResolve", 120);
    const resolutionSteps = optionalStringList(body, "resolutionSteps", 12, 500);

    const existing = await getIncident(incidentId);
    if (!existing) throw new RequestError(404, "Incident not found.");

    // 1) Update the local transactional record.
    const incident = await updateIncident(incidentId, {
      success,
      feedbackSubmitted: true,
      resolutionSteps: ratedSteps(existing, resolutionSteps),
      ...(rootCause ? { rootCause } : {}),
      ...(timeToResolve ? { timeToResolve } : {}),
    });
    if (!incident) throw new RequestError(404, "Incident not found.");

    // 2) Retain the experience into the active memory backend.
    const backend = getMemoryBackend();
    let memoryError: string | undefined;
    try {
      await retainExperience(
        { incident, success, rootCause, timeToResolve, resolutionSteps },
        backend,
      );
    } catch (err) {
      memoryError = err instanceof Error ? err.message : String(err);
      console.error("[api/feedback] retain failed:", err);
    }
    const retained = memoryError === undefined;

    // 2b) Stamp the retain() event — this is what the "learned today" counter counts.
    const stamped = retained
      ? await updateIncident(incidentId, { feedbackAt: new Date().toISOString() })
      : null;

    // 3) Recompute this signature's stats so the UI can show the learning effect.
    const stats = incident.errorSignature
      ? await getSignatureStats(incident.errorSignature, backend)
      : null;

    const response: FeedbackResponse = {
      incident: stamped ?? incident,
      retained,
      stats,
      memoryError,
      backends: buildBackendStatus({
        degraded: !retained,
        note: retained
          ? undefined
          : `Feedback saved locally, but memory write failed (${memoryError})`,
      }),
    };
    return NextResponse.json(response);
  } catch (err) {
    return errorResponse(err, "feedback", "Could not save feedback. Please try again.");
  }
}
