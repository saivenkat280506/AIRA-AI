import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Local SQLite database (Node's built-in node:sqlite, no native dependency).
 *
 * Holds the incident log and the local fallback memory. Opened lazily, so a
 * build that merely imports a route never touches the disk. If the file cannot
 * be opened the error propagates: silently keeping data in process memory
 * would lose it on restart. Hosts without a persistent, writable disk (most
 * serverless platforms) therefore need a hosted database instead.
 */

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS incidents (
    id          TEXT PRIMARY KEY,
    reported_ms INTEGER NOT NULL,
    data        TEXT NOT NULL CHECK (json_valid(data))
  );
  CREATE INDEX IF NOT EXISTS incidents_reported ON incidents (reported_ms DESC);

  CREATE TABLE IF NOT EXISTS memory_records (
    record_id   TEXT PRIMARY KEY,
    content     TEXT NOT NULL,
    context     TEXT,
    metadata    TEXT NOT NULL CHECK (json_valid(metadata)),
    retained_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS app_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

// Survives Next.js dev-mode module reloads.
const runtime = globalThis as typeof globalThis & {
  __airaDb?: { path: string; db: DatabaseSync };
};

/** AIRA_DB_PATH, or .data/aira.db under the directory the app was started from. */
export function databasePath(): string {
  const configured = (process.env.AIRA_DB_PATH ?? "").trim();
  return path.resolve(configured || path.join(process.cwd(), ".data", "aira.db"));
}

export function getDb(): DatabaseSync {
  const file = databasePath();
  if (runtime.__airaDb?.path === file) return runtime.__airaDb.db;
  closeDb();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  // busy_timeout first: the seed script may be writing at the same moment.
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
  db.exec(SCHEMA);
  runtime.__airaDb = { path: file, db };
  return db;
}

export function closeDb(): void {
  runtime.__airaDb?.db.close();
  runtime.__airaDb = undefined;
}

/** Run fn in a write transaction. fn is synchronous, so calls cannot interleave. */
export function transaction<T>(fn: (db: DatabaseSync) => T): T {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn(db);
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
