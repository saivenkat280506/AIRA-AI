import type { RetainRecord } from "./hindsight";
import type { Incident } from "./types";
import { SEED_INCIDENTS, seedTimestamp } from "./seed-data";

/**
 * Record-level helpers: turn incidents into structured Hindsight content and
 * parse recalled facts back into fields.
 *
 * Every retained record uses `Field: value` lines so a fact can be re-parsed
 * even when Hindsight's metadata does not survive extraction — this keeps the
 * success-rate math working either way.
 */

/** Fields recovered from a structured record (metadata or text). */
export interface ParsedRecordFields {
  recordId?: string;
  service?: string;
  severity?: string;
  error?: string;
  errorSignature?: string;
  rootCause?: string;
  resolutionSteps?: string[];
  timeToResolve?: string;
  success?: boolean;
  occurredAt?: string;
  agentSuggestion?: string;
  resolutionApproach?: string;
}

function line(text: string, label: string): string | undefined {
  // [ \t], not \s: an empty value must not swallow the next line.
  const m = text.match(new RegExp(`^${label}:[ \\t]*(.+)$`, "mi"));
  return m?.[1]?.trim() || undefined;
}

/** Keep a value on one line so it cannot forge another `Field: value` line. */
function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

const STEP_SEPARATOR = " | ";

function joinSteps(steps: string[]): string {
  // A shell pipe inside a step would otherwise read back as a step boundary.
  return steps.map((s) => oneLine(s).replace(/ \| /g, "|")).join(STEP_SEPARATOR);
}

/**
 * Read back a stored step list. Undoes what earlier versions wrote into fixes:
 * repeated "(proven on ...)" suffixes, "Do not repeat" warnings, and the
 * literal "none".
 */
export function splitSteps(raw: string | undefined): string[] | undefined {
  const steps = (raw ?? "")
    .split(STEP_SEPARATOR)
    .map((s) => s.replace(/(\s*\(proven on [^)]*\))+\s*$/, "").trim())
    .filter((s) => s !== "" && s.toLowerCase() !== "none" && !s.startsWith("Do not repeat: "));
  return steps.length > 0 ? steps : undefined;
}

/** Parse `Field: value` lines back into structured fields. */
export function parseStructuredText(text: string): ParsedRecordFields {
  const fields: ParsedRecordFields = {};

  fields.recordId = line(text, "Record ID");
  fields.service = line(text, "Service");
  fields.severity = line(text, "Severity");
  fields.error = line(text, "Error");
  fields.errorSignature = line(text, "Error signature");
  fields.rootCause = line(text, "Root cause");
  fields.timeToResolve = line(text, "Time to resolve");
  fields.occurredAt = line(text, "Occurred at");
  fields.agentSuggestion = line(text, "Agent suggestion given");
  fields.resolutionApproach = line(text, "Resolution approach");

  fields.resolutionSteps = splitSteps(line(text, "Resolution steps"));

  const outcome = line(text, "Outcome");
  if (outcome) fields.success = /^success/i.test(outcome);

  return fields;
}

/** Seed content builder (also used by scripts/seed-hindsight.ts for Hindsight). */
export function buildSeedRecords(): RetainRecord[] {
  return SEED_INCIDENTS.map((s) => {
    const timestamp = seedTimestamp(s.daysAgo);
    const content = [
      "Past production incident resolved by the SRE team.",
      `Record ID: ${s.id}`,
      `Service: ${s.service}`,
      `Severity: ${s.severity}`,
      `Error: ${s.error}`,
      `Error signature: ${s.errorSignature}`,
      `Root cause: ${s.rootCause}`,
      `Resolution approach: ${s.resolutionApproach}`,
      `Resolution steps: ${s.resolutionSteps.join(" | ")}`,
      `Time to resolve: ${s.timeToResolve}`,
      `Outcome: ${s.success ? "success" : "failure"} — resolution ${s.success ? "worked" : "did not hold"}`,
      `Occurred at: ${timestamp}`,
    ].join("\n");

    return {
      recordId: s.id,
      content,
      context: `incident-record:${s.id}`,
      metadata: {
        recordId: s.id,
        source: "seed",
        service: s.service,
        severity: s.severity,
        error: s.error,
        errorSignature: s.errorSignature,
        rootCause: s.rootCause,
        resolutionApproach: s.resolutionApproach,
        resolutionSteps: s.resolutionSteps.join(" | "),
        timeToResolve: s.timeToResolve,
        success: String(s.success),
        occurredAt: timestamp,
      },
      timestamp,
    };
  });
}

export interface ExperienceInput {
  incident: Incident;
  success: boolean;
  rootCause?: string;
  resolutionSteps?: string[];
  timeToResolve?: string;
}

/**
 * Which steps the user's outcome applies to:
 *   - steps the operator reports having taken, if any;
 *   - otherwise the suggested steps, but only when they came from a proven past
 *     fix. Generic triage shown for an unknown incident is not a fix, so it is
 *     never stored as one: the record then has an outcome but no steps.
 */
export function ratedSteps(incident: Incident, operatorSteps?: string[]): string[] {
  if (operatorSteps?.length) return operatorSteps;
  return incident.chosenRecordId ? incident.suggestedSteps ?? [] : [];
}

/**
 * Build the record retained after user feedback — the learning event.
 * Contains the incident, what the agent suggested, the outcome and the
 * resolution, so future recalls can quote proven specifics.
 */
export function buildExperienceRecord(input: ExperienceInput): RetainRecord {
  const { incident, success } = input;
  const recordId = `live-${incident.id}`;
  const rootCause = input.rootCause?.trim() || incident.rootCause || "not recorded";
  const steps = joinSteps(ratedSteps(incident, input.resolutionSteps));
  const timeToResolve = input.timeToResolve?.trim() || incident.timeToResolve || "unknown";
  const occurredAt = incident.timestamp;
  const signature = incident.errorSignature ?? "unspecified-error";
  // Group the live record under the SAME approach as the fix the agent
  // suggested, so that fix's aggregate picks up this outcome. Steps the operator
  // reports are a new approach: label it so later ratings of it can pool too.
  const approach = input.resolutionSteps?.length
    ? `Operator fix from ${recordId}`
    : incident.chosenApproach?.trim();
  const suggestionText = joinSteps(incident.suggestedSteps ?? []) || "none recorded";

  const content = [
    "Production incident experience retained by the Adaptive Incident Response Agent.",
    `Record ID: ${recordId}`,
    `Service: ${oneLine(incident.service)}`,
    `Severity: ${incident.severity}`,
    `Error: ${oneLine(incident.error)}`,
    `Error signature: ${signature}`,
    `Agent suggestion given: ${suggestionText}`,
    `Root cause: ${oneLine(rootCause)}`,
    ...(approach ? [`Resolution approach: ${approach}`] : []),
    `Resolution steps: ${steps || "none"}`,
    `Time to resolve: ${oneLine(timeToResolve)}`,
    `Outcome: ${success ? "success" : "failure"} — ${success ? "the incident was resolved" : "this did not resolve the incident"}`,
    `Occurred at: ${occurredAt}`,
  ].join("\n");

  return {
    recordId,
    content,
    context: `incident-record:${recordId}`,
    metadata: {
      recordId,
      source: "live",
      incidentId: incident.id,
      service: incident.service,
      severity: incident.severity,
      error: incident.error,
      errorSignature: signature,
      rootCause,
      ...(approach ? { resolutionApproach: approach } : {}),
      resolutionSteps: steps,
      timeToResolve,
      success: String(success),
      occurredAt,
      agentSuggestion: suggestionText,
    },
    timestamp: new Date().toISOString(),
  };
}
