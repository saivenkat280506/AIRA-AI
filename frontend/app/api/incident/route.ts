import { NextRequest, NextResponse } from "next/server";
import {
  createIncident,
  getIncident,
  getIncidentStats,
  listIncidents,
} from "@backend/incident-store";
import {
  errorResponse,
  optionalString,
  readGuardedBody,
  RequestError,
  requiredString,
} from "@backend/request-guard";
import type { Severity } from "@backend/types";

/**
 * POST /api/incident — create an incident report from the dashboard form.
 * GET  /api/incident — list recent incidents, or a single one via ?id=.
 */

const SEVERITIES: Severity[] = ["critical", "high", "medium", "low"];

export async function POST(req: NextRequest) {
  try {
    const body = await readGuardedBody(req, "incident");
    const service = requiredString(body, "service", 120);
    const error = requiredString(body, "error", 4000);
    const severity = SEVERITIES.find((s) => s === body.severity);
    if (!severity) {
      throw new RequestError(400, "severity must be one of critical, high, medium, low.");
    }
    const rawTimestamp = optionalString(body, "timestamp", 64);
    const parsed = rawTimestamp ? Date.parse(rawTimestamp) : undefined;
    if (parsed !== undefined && Number.isNaN(parsed)) {
      throw new RequestError(400, "timestamp must be a valid date.");
    }

    const incident = await createIncident({
      service,
      error,
      severity,
      timestamp: parsed === undefined ? undefined : new Date(parsed).toISOString(),
    });
    return NextResponse.json({ incident }, { status: 201 });
  } catch (err) {
    return errorResponse(err, "incident", "Could not save the incident. Please try again.");
  }
}

export async function GET(req: NextRequest) {
  try {
    const id = req.nextUrl.searchParams.get("id");
    if (id) {
      const incident = await getIncident(id);
      if (!incident) throw new RequestError(404, "Incident not found.");
      return NextResponse.json({ incident });
    }

    const limitParam = Math.trunc(Number(req.nextUrl.searchParams.get("limit") ?? "25"));
    const limit = Number.isFinite(limitParam) ? Math.min(100, Math.max(1, limitParam)) : 25;
    const [incidents, stats] = await Promise.all([listIncidents(limit), getIncidentStats()]);
    return NextResponse.json({ incidents, stats });
  } catch (err) {
    return errorResponse(err, "incident", "Could not load incidents.");
  }
}
