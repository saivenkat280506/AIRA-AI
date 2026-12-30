import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Shared protection for the POST routes: optional shared secret, basic rate
 * limiting, and strict JSON body parsing.
 */

/** An error the caller caused; its message is safe to return. */
export class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly headers?: Record<string, string>,
  ) {
    super(message);
  }
}

const WINDOW_MS = 60_000;
const DEFAULT_LIMIT = 60;
/** X-Forwarded-For can be forged, so all clients together are capped too. */
const ALL_CLIENTS_FACTOR = 5;
const MAX_TRACKED_KEYS = 5_000;
const MAX_BODY_BYTES = 64 * 1024;

const windows = new Map<string, { count: number; resetAt: number }>();

function limitPerMinute(): number {
  const n = Number(process.env.RATE_LIMIT_PER_MINUTE);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_LIMIT;
}

function hit(key: string, limit: number, now: number): void {
  const current = windows.get(key);
  if (!current || current.resetAt <= now) {
    if (windows.size >= MAX_TRACKED_KEYS) {
      for (const [k, w] of windows) if (w.resetAt <= now) windows.delete(k);
    }
    windows.set(key, { count: 1, resetAt: now + WINDOW_MS });
    return;
  }
  if (current.count >= limit) {
    const retryAfter = Math.ceil((current.resetAt - now) / 1000);
    throw new RequestError(429, `Too many requests. Try again in ${retryAfter}s.`, {
      "Retry-After": String(retryAfter),
    });
  }
  current.count += 1;
}

/**
 * Fixed one-minute window, counted in this process only. Good enough to stop a
 * runaway client; several instances would need a shared store.
 */
function enforceRateLimit(req: Request, route: string): void {
  const now = Date.now();
  const limit = limitPerMinute();
  // Global first: once it trips, forged client keys cannot grow the map.
  hit(`${route}|*`, limit * ALL_CLIENTS_FACTOR, now);
  const client = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
  hit(`${route}|${client.slice(0, 64)}`, limit, now);
}

/** Only enforced when AIRA_WRITE_SECRET is set, so the local demo stays open. */
function enforceWriteSecret(req: Request): void {
  const secret = (process.env.AIRA_WRITE_SECRET ?? "").trim();
  if (!secret) return;
  const digest = (s: string) => createHash("sha256").update(s).digest();
  const given = req.headers.get("x-aira-write-secret") ?? "";
  if (!timingSafeEqual(digest(given), digest(secret))) {
    throw new RequestError(
      401,
      "This server only accepts writes that carry a valid x-aira-write-secret header.",
    );
  }
}

/** Apply every guard, then return the request body as a plain JSON object. */
export async function readGuardedBody(
  req: Request,
  route: string,
): Promise<Record<string, unknown>> {
  // Secret first, so rejected callers cannot use up everyone's rate limit.
  enforceWriteSecret(req);
  enforceRateLimit(req, route);

  const tooLarge = () => new RequestError(413, "Request body is too large (max 64 KB).");
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) throw tooLarge();
  const raw = await req.text();
  if (Buffer.byteLength(raw) > MAX_BODY_BYTES) throw tooLarge();

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new RequestError(400, "Request body must be valid JSON.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new RequestError(400, "Request body must be a JSON object.");
  }
  return body as Record<string, unknown>;
}

/** Optional trimmed string; blank counts as absent, any other type is an error. */
export function optionalString(
  body: Record<string, unknown>,
  field: string,
  max: number,
): string | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new RequestError(400, `${field} must be a string.`);
  const trimmed = value.trim();
  if (trimmed.length > max) {
    throw new RequestError(400, `${field} is too long (max ${max} chars).`);
  }
  return trimmed || undefined;
}

export function requiredString(
  body: Record<string, unknown>,
  field: string,
  max: number,
): string {
  const value = optionalString(body, field, max);
  if (!value) throw new RequestError(400, `${field} is required.`);
  return value;
}

/** Optional list of non-blank strings. */
export function optionalStringList(
  body: Record<string, unknown>,
  field: string,
  maxItems: number,
  maxLength: number,
): string[] | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > maxItems) {
    throw new RequestError(400, `${field} must be a list of at most ${maxItems} strings.`);
  }
  const items = value.map((item) => {
    if (typeof item !== "string" || item.trim().length > maxLength) {
      throw new RequestError(400, `${field} entries must be strings of at most ${maxLength} chars.`);
    }
    return item.trim();
  });
  const filled = items.filter(Boolean);
  return filled.length > 0 ? filled : undefined;
}

/** JSON error response: caller errors keep their message, others stay generic. */
export function errorResponse(err: unknown, route: string, fallbackMessage: string): Response {
  if (err instanceof RequestError) {
    return Response.json({ error: err.message }, { status: err.status, headers: err.headers });
  }
  console.error(`[api/${route}] failed:`, err);
  return Response.json({ error: fallbackMessage }, { status: 500 });
}
