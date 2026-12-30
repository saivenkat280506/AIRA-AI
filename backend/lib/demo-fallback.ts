import type { GenerateInput } from "./groq";
import { confidenceFromCandidate, selectProvenCandidate } from "./scoring";
import type { AgentSuggestion, Incident, RankedCandidate } from "./types";

/**
 * Deterministic suggestions, used when Groq is not configured or a live Groq
 * call fails.
 *
 * With memory on, every incident-specific step is copied from a recalled record
 * whose fix is recorded as successful. When there is no such record the answer
 * is openly generic triage; nothing here is tailored to a particular scenario.
 */

/** Generic, honest, first-principles advice — what the agent says with memory OFF. */
export function buildGenericSuggestion(incident: Incident): AgentSuggestion {
  return {
    steps: [
      `Check the last deploys, config changes and scaling events for ${incident.service} around the incident timestamp.`,
      `Grep application and platform logs for the exact error and its neighbours in the 10 minutes before it appeared.`,
      `Verify dependencies ${incident.service} talks to (databases, caches, brokers, DNS) — health, saturation and connection-pool metrics.`,
      `Correlate with dashboards: latency, error rate, saturation; look for a burst that matches the failure window.`,
      `Roll back the most recent change if correlation is strong; otherwise restart/replicate the affected component and watch for recurrence.`,
      `Escalate with a structured timeline if the error persists beyond 15 minutes of these checks.`,
    ],
    reasoning:
      "Memory is disabled for this run, so no past incidents were retrieved. This is generic first-principles SRE guidance, not grounded in your team's history — treat it as a starting checklist rather than a proven fix.",
    confidence: 0.22,
  };
}

/** Suggestion for a memory-enabled run, built only from the ranked candidates. */
export function buildMemorySuggestion(input: GenerateInput): AgentSuggestion {
  const { incident, candidates } = input;
  const proven = selectProvenCandidate(candidates);

  if (!proven) {
    return {
      steps: [
        `Follow standard triage for ${incident.service}: check recent deploys and config changes, then dependency health and saturation.`,
        "Grep the logs for the exact error and what preceded it, and record the root cause once confirmed.",
      ],
      reasoning: `${explainNothingProven(input)} The steps above are generic triage, not a known fix.`,
      confidence: 0.3,
    };
  }

  return {
    steps: [...(proven.experience.resolutionSteps ?? [])],
    reasoning: explainProven(input, proven),
    confidence: confidenceFromCandidate(proven),
  };
}

function explainNothingProven({ candidates, recallFailed }: GenerateInput): string {
  if (recallFailed) {
    return "Memory could not be read for this run, so it is unknown whether a similar incident was solved before.";
  }
  if (candidates.length === 0) {
    return "Memory was queried but returned no similar past incidents, so there is nothing proven to draw from yet.";
  }
  const parts = [
    `Memory returned ${candidates.length} similar past incident${candidates.length === 1 ? "" : "s"}, but none has a successful fix with recorded steps.`,
  ];
  const failed = candidates.find((c) => c.experience.success === false);
  if (failed) parts.push(warnAgainst(failed));
  return parts.join(" ");
}

function explainProven(
  { candidates, memoryBackend }: GenerateInput,
  proven: RankedCandidate,
): string {
  const top = candidates[0];
  const similarity = memoryBackend === "hindsight" ? "semantic similarity" : "word overlap";
  const parts = [
    `Ranked ${candidates.length} past incidents from memory using the weighted score (0.55·similarity + 0.30·success rate + 0.15·recency). ` +
      `${shortDesc(top)} came first at ${top.score.toFixed(2)} — ${similarity} ${top.semanticScore.toFixed(2)}, ` +
      `${top.successes}/${top.attempts} successful with its resolution approach, recency ${top.recencyScore.toFixed(2)}.`,
  ];

  if (proven !== top) {
    const why =
      top.experience.success === false
        ? "recorded outcome was a failure"
        : top.experience.success === true
          ? "record does not say which steps fixed it"
          : "outcome is unknown";
    parts.push(`The steps come from ${shortDesc(proven)} instead, because ${shortDesc(top)}'s ${why}.`);
  }
  parts.push(
    `The steps are what resolved incident record ${proven.experience.recordId}` +
      `${proven.experience.timeToResolve ? ` (time to resolve: ${proven.experience.timeToResolve})` : ""}; adapt them to the current report.`,
  );

  const failed = candidates.find((c) => c.experience.success === false);
  if (failed) parts.push(warnAgainst(failed));

  const others = candidates.filter((c) => c !== proven && c !== failed && c !== top).slice(0, 2);
  if (others.length > 0) {
    parts.push(`Also considered: ${others.map(shortDesc).join("; ")}.`);
  }
  return parts.join(" ");
}

function warnAgainst(failed: RankedCandidate): string {
  const tried = failed.experience.resolutionSteps?.join("; ");
  return `Do not repeat ${shortDesc(failed)}, which is recorded as a failed resolution${tried ? ` (tried: ${tried})` : ""}.`;
}

function shortDesc(c: RankedCandidate): string {
  return `#${c.rank} ${c.experience.service ?? "unknown service"} (${formatDate(c.experience.occurredAt)})`;
}

function formatDate(iso: string | undefined): string {
  if (!iso) return "unknown date";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "unknown date";
  return d.toISOString().slice(0, 10);
}
