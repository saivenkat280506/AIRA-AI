import { getDb, transaction } from "./db";
import { buildSeedRecords } from "./records";
import type { RetainRecord } from "./hindsight";
import type { RecalledFact } from "./types";

/**
 * Local fallback memory backend.
 *
 * Implements the same retain()/recall() contract as the Hindsight backend so
 * the app works without a Hindsight key. Records live in the local SQLite
 * database (see db.ts), seeded once with the corpus from seed-data.ts.
 *
 * Recall here is plain word overlap, NOT semantic search: it cannot match
 * synonyms or paraphrases the way Hindsight's embeddings can.
 */

/**
 * Records sharing fewer than this fraction of the query's words are not recalled.
 * Measured against the seed corpus: unrelated incidents score up to 0.25, related
 * ones 0.33 and up. Long log dumps dilute the overlap and may still miss.
 */
export const MIN_WORD_OVERLAP = 0.3;

const SEEDED_KEY = "fallback_memory_seeded";

const STOPWORDS = new Set([
  "a", "an", "the", "to", "of", "in", "on", "for", "and", "or", "is", "are",
  "at", "by", "with", "from", "after", "during", "when", "that", "this",
  "it", "as", "be", "been", "was", "were", "has", "have", "had", "not", "no",
  "we", "our", "their", "its", "into", "than", "then", "but", "if",
]);

function uniqueWords(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(/\s+/)
      .filter((t) => t.length > 1 && !STOPWORDS.has(t)),
  );
}

/**
 * Words of the record template itself (see records.ts). They appear in every
 * record, so matching them says nothing about the incident.
 */
const TEMPLATE_WORDS = uniqueWords(
  "Past production incident resolved by the SRE team. Production incident experience retained " +
    "by the Adaptive Incident Response Agent. Record ID Service Severity Error signature Agent " +
    "suggestion given Root cause Resolution approach steps Time to resolve Outcome Occurred at",
);

/**
 * Word overlap in 0..1: the share of the query's distinct words that also
 * appear in the document. Repeating a word on either side changes nothing.
 * Template words are ignored unless the query consists only of them (the
 * Memory page's "show me everything" query).
 */
export function wordOverlap(query: string, document: string): number {
  const allWords = uniqueWords(query);
  const specific = allWords.difference(TEMPLATE_WORDS);
  const queryWords = specific.size > 0 ? specific : allWords;
  if (queryWords.size === 0) return 0;
  const documentWords = uniqueWords(document);
  let matched = 0;
  for (const word of queryWords) if (documentWords.has(word)) matched += 1;
  return matched / queryWords.size;
}

function isSeeded(): boolean {
  return getDb().prepare("SELECT 1 FROM app_meta WHERE key = ?").get(SEEDED_KEY) !== undefined;
}

function insertRecords(records: RetainRecord[]): void {
  const upsert = getDb().prepare(`
    INSERT INTO memory_records (record_id, content, context, metadata, retained_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (record_id) DO UPDATE SET
      content = excluded.content, context = excluded.context,
      metadata = excluded.metadata, retained_at = excluded.retained_at
  `);
  for (const r of records) {
    upsert.run(r.recordId, r.content, r.context ?? null, JSON.stringify(r.metadata), r.timestamp);
  }
}

function ensureSeeded(): void {
  if (isSeeded()) return;
  transaction((db) => {
    if (isSeeded()) return; // another process seeded while we waited for the lock
    insertRecords(buildSeedRecords());
    db.prepare("INSERT INTO app_meta (key, value) VALUES (?, ?)").run(
      SEEDED_KEY,
      new Date().toISOString(),
    );
  });
}

/** Append records (used by feedback + the seed script). */
export async function fallbackRetain(records: RetainRecord[]): Promise<void> {
  ensureSeeded();
  transaction(() => insertRecords(records));
}

/** Recall records by word overlap, best first, above the MIN_WORD_OVERLAP floor. */
export async function fallbackRecall(
  query: string,
  options: { maxTokens?: number; limit?: number } = {},
): Promise<RecalledFact[]> {
  ensureSeeded();
  const rows = getDb()
    .prepare("SELECT record_id, content, context, metadata, retained_at FROM memory_records")
    .all() as {
    record_id: string;
    content: string;
    context: string | null;
    metadata: string;
    retained_at: string;
  }[];

  return rows
    .map((row) => ({ row, similarity: wordOverlap(query, row.content) }))
    .filter((s) => s.similarity >= MIN_WORD_OVERLAP)
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, options.limit ?? 8)
    .map(({ row, similarity }) => ({
      factId: `${row.record_id}:fact-0`,
      text: row.content,
      similarity,
      metadata: JSON.parse(row.metadata) as Record<string, string>,
      context: row.context ?? undefined,
      mentionedAt: row.retained_at,
    }));
}

/** Number of records currently stored (for memory-view stats). */
export async function fallbackCount(): Promise<number> {
  ensureSeeded();
  const row = getDb().prepare("SELECT count(*) AS n FROM memory_records").get();
  return Number(row?.n ?? 0);
}

export async function fallbackIsSeeded(): Promise<boolean> {
  return isSeeded();
}

/** Empty the local memory; it reseeds on next use (seed script --force / --reset). */
export async function fallbackReset(): Promise<void> {
  transaction((db) => {
    db.exec("DELETE FROM memory_records");
    db.prepare("DELETE FROM app_meta WHERE key = ?").run(SEEDED_KEY);
  });
}
