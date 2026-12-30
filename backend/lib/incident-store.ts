import { randomUUID } from "node:crypto";
import { getDb, transaction } from "./db";
import { computeErrorSignature } from "./memory";
import type { Incident, Severity } from "./types";

/**
 * Transactional log of incidents reported to the app, in local SQLite.
 *
 * NOTE: this is application state (what was reported, what was suggested, what
 * the user rated it), not the agent's memory; learning goes through the memory
 * backend's retain()/recall(). It is also the only source of incident data the
 * API trusts: requests name an incident by id and never supply its contents.
 */

export interface CreateIncidentInput {
  service: string;
  error: string;
  severity: Severity;
  timestamp?: string;
}

function read(id: string): Incident | null {
  const row = getDb().prepare("SELECT data FROM incidents WHERE id = ?").get(id);
  return row ? (JSON.parse(String(row.data)) as Incident) : null;
}

export async function createIncident(input: CreateIncidentInput): Promise<Incident> {
  const incident: Incident = {
    id: randomUUID(),
    timestamp: input.timestamp || new Date().toISOString(),
    service: input.service.trim(),
    error: input.error.trim(),
    severity: input.severity,
    errorSignature: computeErrorSignature(input.service, input.error),
  };
  getDb()
    .prepare("INSERT INTO incidents (id, reported_ms, data) VALUES (?, ?, ?)")
    .run(incident.id, Date.parse(incident.timestamp), JSON.stringify(incident));
  return incident;
}

export async function getIncident(id: string): Promise<Incident | null> {
  return read(id);
}

export async function listIncidents(limit = 25): Promise<Incident[]> {
  return getDb()
    .prepare("SELECT data FROM incidents ORDER BY reported_ms DESC LIMIT ?")
    .all(limit)
    .map((row) => JSON.parse(String(row.data)) as Incident);
}

/**
 * Merge a patch into a stored incident. Pass only the fields being changed; a
 * key explicitly set to undefined is removed.
 */
export async function updateIncident(
  id: string,
  patch: Partial<Omit<Incident, "id" | "timestamp">>,
): Promise<Incident | null> {
  return transaction((db) => {
    const current = read(id);
    if (!current) return null;
    const data = JSON.stringify({ ...current, ...patch });
    db.prepare("UPDATE incidents SET data = ? WHERE id = ?").run(data, id);
    return JSON.parse(data) as Incident;
  });
}

/** Delete every incident (seed script --reset). */
export async function clearIncidents(): Promise<void> {
  getDb().exec("DELETE FROM incidents");
}

export interface IncidentStats {
  total: number;
  learned: number;
  /** retain() calls whose feedback landed today (UTC day). */
  learnedToday: number;
  successes: number;
  /** success rate over incidents the user gave feedback on (null when none). */
  successRate: number | null;
}

export async function getIncidentStats(): Promise<IncidentStats> {
  const row = getDb()
    .prepare(
      `SELECT
         count(*) AS total,
         count(*) FILTER (WHERE data ->> 'feedbackSubmitted') AS learned,
         count(*) FILTER (WHERE data ->> 'feedbackSubmitted' AND data ->> 'success') AS successes,
         count(*) FILTER (WHERE substr(data ->> 'feedbackAt', 1, 10) = ?) AS learnedToday
       FROM incidents`,
    )
    .get(new Date().toISOString().slice(0, 10));
  const learned = Number(row?.learned ?? 0);
  const successes = Number(row?.successes ?? 0);
  return {
    total: Number(row?.total ?? 0),
    learned,
    learnedToday: Number(row?.learnedToday ?? 0),
    successes,
    successRate: learned > 0 ? successes / learned : null,
  };
}
