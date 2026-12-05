/**
 * Optional vector retrieval PoC.
 *
 * This module is deliberately independent of the baseline FTS5 retriever. It
 * provides a pluggable synchronous embedder and a scoped index which can live
 * in memory or in an explicitly opted-in SQLite table. The bundled hash
 * embedder is a deterministic feature hash for fixtures and smoke tests; it is
 * NOT a semantic model and must not be used as semantic quality evidence.
 */
import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";

export const VECTOR_POC_SCHEMA = "vector_poc_v1" as const;
export const VECTOR_TABLE = "vector_poc_embeddings" as const;

export interface VectorEmbedder {
  readonly model: string;
  readonly version: string;
  readonly dimension: number;
  readonly semantic: boolean;
  embed(text: string): number[];
}

export interface VectorDocument {
  id: string;
  project: string;
  sessionId?: string | null;
  text: string;
  contentHash?: string;
  provenanceRefs?: string[];
  updatedAt?: string;
}

export interface VectorCandidate {
  id: string;
  project: string;
  sessionId: string | null;
  score: number;
  source: "vector";
  provenanceRefs: string[];
  model: string;
  modelVersion: string;
  contentHash?: string;
}

export interface VectorSearchOptions {
  project: string;
  sessionId?: string | null;
  limit?: number;
}

export interface VectorIndexOptions {
  embedder: VectorEmbedder;
  db?: DatabaseSync;
  /** SQLite persistence is opt-in; the default never performs DDL or DML. */
  persist?: boolean;
  /** Required together with persist to make schema writes explicit. */
  allowSchemaWrite?: boolean;
}

export interface VectorIndexStatus {
  available: boolean;
  backend: "memory" | "sqlite";
  model: string;
  modelVersion: string;
  dimension: number;
  semantic: boolean;
  reason: string | null;
}

export interface VectorUpsertResult {
  indexed: boolean;
  unchanged: boolean;
  key: string;
  modelVersion: string;
}

export interface VectorIntegrity {
  ok: boolean;
  count: number;
  invalid: string[];
}

export interface VectorSyncOptions {
  project?: string;
  sessionId?: string | null;
  includeSuperseded?: boolean;
  removeSuperseded?: boolean;
  limit?: number;
}

export interface VectorSyncResult {
  scanned: number;
  indexed: number;
  unchanged: number;
  removed: number;
  skipped: number;
}

function sessionKey(sessionId: string | null | undefined): string {
  return sessionId ?? "";
}

function keyOf(id: string, project: string, sessionId: string | null | undefined): string {
  return `${project}\u0000${sessionKey(sessionId)}\u0000${id}`;
}

function assertText(value: unknown, name: string): asserts value is string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`VECTOR_${name.toUpperCase()}_INVALID`);
}

function validateVector(vector: number[], dimension: number): number[] {
  if (!Array.isArray(vector) || vector.length !== dimension || vector.some((v) => !Number.isFinite(v))) {
    throw new Error("VECTOR_DIMENSION_INVALID");
  }
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (!Number.isFinite(norm) || norm === 0) throw new Error("VECTOR_ZERO_INVALID");
  return vector.slice();
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i]! * b[i]!;
    aa += a[i]! * a[i]!;
    bb += b[i]! * b[i]!;
  }
  if (aa === 0 || bb === 0) return 0;
  return dot / Math.sqrt(aa * bb);
}

function normalizeText(text: string): string {
  // Locale-independent casing keeps fixture vectors reproducible across hosts
  // (notably Turkish locale rules for dotted/dotless I).
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, " ").trim();
}

function redactEmbeddingText(text: string): string {
  return text
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/gi, "[redacted-pem]")
    .replace(/(?:api[_-]?key|token|secret|password)\s*[:=]\s*[^\s,;]+/gi, "[redacted-secret]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]");
}

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function safeContentHash(value: string): string {
  const cleaned = redactEmbeddingText(value).trim();
  return /^[0-9a-f]{64}$/iu.test(cleaned) ? cleaned.toLowerCase() : digest(cleaned);
}

function sanitizeProvenanceRefs(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string" || value.trim() === "") continue;
    const cleaned = redactEmbeddingText(value).slice(0, 200);
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    result.push(cleaned);
    if (result.length >= 32) break;
  }
  return result;
}

function safeProvenanceRefs(rawMeta: unknown, source: unknown): string[] {
  const refs: string[] = [];
  if (typeof source === "string" && source.trim() !== "") refs.push(`source:${redactEmbeddingText(source).slice(0, 160)}`);
  if (typeof rawMeta === "string") {
    try {
      const meta = JSON.parse(rawMeta) as Record<string, unknown>;
      const candidates = meta["provenance_refs"];
      if (Array.isArray(candidates)) {
        for (const value of candidates) {
          if (typeof value !== "string" || value.trim() === "") continue;
          const cleaned = redactEmbeddingText(value).slice(0, 200);
          refs.push(cleaned);
        }
      }
      const evidence = meta["evidence_id"];
      if (typeof evidence === "string" && evidence.trim() !== "") refs.push(`evidence:${evidence.slice(0, 160)}`);
    } catch {
      // Malformed metadata is not allowed to break indexing; provenance stays empty.
    }
  }
  return [...new Set(refs)].slice(0, 32);
}

/** Deterministic feature hashing for tests only; it is explicitly non-semantic. */
export function createHashEmbedder(dimension = 128): VectorEmbedder {
  if (!Number.isInteger(dimension) || dimension < 8) throw new Error("VECTOR_DIMENSION_INVALID");
  return {
    model: "feature-hash",
    version: `v1-${dimension}`,
    dimension,
    semantic: false,
    embed(text: string): number[] {
      const vector = new Array<number>(dimension).fill(0);
      const tokens = normalizeText(text).split(/\s+/u).filter(Boolean);
      for (const token of tokens) {
        let hash = 2166136261;
        for (let i = 0; i < token.length; i += 1) {
          hash ^= token.charCodeAt(i);
          hash = Math.imul(hash, 16777619);
        }
        const index = (hash >>> 0) % dimension;
        vector[index] = (vector[index] ?? 0) + 1;
      }
      return vector;
    },
  };
}

interface IndexedVector {
  document: Omit<VectorDocument, "text"> & { sessionId: string | null };
  vector: number[];
  fingerprint: string;
}

function fingerprint(document: VectorDocument, embedder: VectorEmbedder): string {
  const source = document.contentHash ?? redactEmbeddingText(document.text);
  return `${embedder.model}\u0000${embedder.version}\u0000${safeContentHash(source)}`;
}

export class VectorIndex {
  readonly embedder: VectorEmbedder;
  readonly backend: "memory" | "sqlite";
  private readonly db?: DatabaseSync;
  private readonly entries = new Map<string, IndexedVector>();
  private readonly ready: boolean;
  private readonly reason: string | null;
  private readonly invalidPersisted: string[] = [];

  constructor(options: VectorIndexOptions) {
    this.embedder = options.embedder;
    if (!options.embedder || !Number.isInteger(options.embedder.dimension)) throw new Error("VECTOR_EMBEDDER_INVALID");
    this.db = options.db;
    this.backend = options.persist ? "sqlite" : "memory";
    if (options.persist && !options.db) throw new Error("VECTOR_DB_REQUIRED");
    if (options.persist && !options.allowSchemaWrite) {
      this.ready = false;
      this.reason = "SCHEMA_WRITE_NOT_OPTED_IN";
      return;
    }
    if (options.persist) {
      options.db!.exec(`CREATE TABLE IF NOT EXISTS ${VECTOR_TABLE} (
        record_id TEXT NOT NULL,
        project TEXT NOT NULL,
        session_id TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL,
        model_version TEXT NOT NULL,
        dimension INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        vector_json TEXT NOT NULL,
        provenance_json TEXT NOT NULL,
        updated_at TEXT,
        PRIMARY KEY(record_id, project, session_id)
      )`);
      this.loadPersisted();
    }
    this.ready = true;
    this.reason = null;
  }

  status(): VectorIndexStatus {
    return {
      available: this.ready,
      backend: this.backend,
      model: this.embedder.model,
      modelVersion: this.embedder.version,
      dimension: this.embedder.dimension,
      semantic: this.embedder.semantic,
      reason: this.reason,
    };
  }

  private loadPersisted(): void {
    if (!this.db) return;
    const rows = this.db.prepare(`SELECT record_id, project, session_id, model, model_version, dimension,
      content_hash, vector_json, provenance_json, updated_at FROM ${VECTOR_TABLE}
      WHERE model = ? AND model_version = ? AND dimension = ?`).all(this.embedder.model, this.embedder.version, this.embedder.dimension) as Array<Record<string, unknown>>;
    for (const row of rows) {
      try {
        const vector = validateVector(JSON.parse(String(row.vector_json)) as number[], this.embedder.dimension);
        const refs = JSON.parse(String(row.provenance_json)) as unknown;
        this.entries.set(keyOf(String(row.record_id), String(row.project), String(row.session_id)), {
          document: { id: String(row.record_id), project: String(row.project), sessionId: String(row.session_id) || null, contentHash: String(row.content_hash), provenanceRefs: Array.isArray(refs) ? refs.map(String) : [], updatedAt: row.updated_at == null ? undefined : String(row.updated_at) },
          vector,
          fingerprint: `${this.embedder.model}\u0000${this.embedder.version}\u0000${String(row.content_hash)}`,
        });
      } catch {
        const key = keyOf(String(row.record_id), String(row.project), String(row.session_id));
        this.invalidPersisted.push(key);
      }
    }
  }

  upsert(document: VectorDocument): VectorUpsertResult {
    if (!this.ready) throw new Error(this.reason ?? "VECTOR_UNAVAILABLE");
    assertText(document.id, "id");
    assertText(document.project, "project");
    assertText(document.text, "text");
    const sessionId = document.sessionId ?? null;
    const key = keyOf(document.id, document.project, sessionId);
    const nextFingerprint = fingerprint(document, this.embedder);
    const previous = this.entries.get(key);
    if (previous?.fingerprint === nextFingerprint) return { indexed: false, unchanged: true, key, modelVersion: this.embedder.version };
    const vector = validateVector(this.embedder.embed(redactEmbeddingText(document.text)), this.embedder.dimension);
    const persistedHash = safeContentHash(document.contentHash ?? redactEmbeddingText(document.text));
    const provenanceRefs = sanitizeProvenanceRefs(document.provenanceRefs);
    const { text: _text, ...withoutText } = document;
    const indexed: IndexedVector = { document: { ...withoutText, contentHash: persistedHash, provenanceRefs, sessionId }, vector, fingerprint: nextFingerprint };
    if (this.db) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.prepare(`DELETE FROM ${VECTOR_TABLE} WHERE record_id = ? AND project = ? AND session_id = ?`).run(document.id, document.project, sessionKey(sessionId));
        this.db.prepare(`INSERT INTO ${VECTOR_TABLE} (record_id, project, session_id, model, model_version, dimension, content_hash, vector_json, provenance_json, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(document.id, document.project, sessionKey(sessionId), this.embedder.model, this.embedder.version,
          this.embedder.dimension, persistedHash, JSON.stringify(vector), JSON.stringify(provenanceRefs), document.updatedAt ?? null);
        this.db.exec("COMMIT");
      } catch (error) {
        try { this.db.exec("ROLLBACK"); } catch { /* preserve the original SQLite failure */ }
        throw error;
      }
    }
    this.entries.set(key, indexed);
    return { indexed: true, unchanged: false, key, modelVersion: this.embedder.version };
  }

  remove(scope: { id: string; project: string; sessionId?: string | null }): boolean {
    const key = keyOf(scope.id, scope.project, scope.sessionId);
    const removed = this.entries.delete(key);
    if (this.db) this.db.prepare(`DELETE FROM ${VECTOR_TABLE} WHERE record_id = ? AND project = ? AND session_id = ?`).run(scope.id, scope.project, sessionKey(scope.sessionId));
    return removed;
  }

  rebuild(documents: VectorDocument[]): { indexed: number; skipped: number } {
    if (!this.ready) throw new Error(this.reason ?? "VECTOR_UNAVAILABLE");
    // Stage the complete replacement independently of the active index. Any
    // embedder or validation failure leaves both the current map and SQLite
    // rows untouched. Duplicate keys are resolved deterministically by the
    // last document in the input sequence, matching ordinary upsert behavior.
    const staged = new Map<string, IndexedVector>();
    let skipped = 0;
    for (const document of documents) {
      try {
        assertText(document.id, "id");
        assertText(document.project, "project");
        assertText(document.text, "text");
        const sessionId = document.sessionId ?? null;
        const key = keyOf(document.id, document.project, sessionId);
        const vector = validateVector(this.embedder.embed(redactEmbeddingText(document.text)), this.embedder.dimension);
        const persistedHash = safeContentHash(document.contentHash ?? redactEmbeddingText(document.text));
        const provenanceRefs = sanitizeProvenanceRefs(document.provenanceRefs);
        const { text: _text, ...withoutText } = document;
        staged.set(key, {
          document: { ...withoutText, contentHash: persistedHash, provenanceRefs, sessionId },
          vector,
          fingerprint: fingerprint(document, this.embedder),
        });
      } catch (error) {
        // Preserve the historical skipped count for malformed documents while
        // propagating embedder failures so a partial rebuild cannot publish.
        const message = error instanceof Error ? error.message : String(error);
        if (/^VECTOR_(?:ID|PROJECT|TEXT|DIMENSION|ZERO)_INVALID$/u.test(message)) {
          skipped += 1;
          continue;
        }
        throw error;
      }
    }

    if (this.db) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.prepare(`DELETE FROM ${VECTOR_TABLE} WHERE model = ? AND model_version = ?`)
          .run(this.embedder.model, this.embedder.version);
        // The table's primary key is record/project/session (it predates model
        // scoping), so a replacement key may still be occupied by another
        // model version. Remove those candidate keys in the same transaction;
        // rollback restores them if any subsequent insert fails.
        const removeKey = this.db.prepare(`DELETE FROM ${VECTOR_TABLE}
          WHERE record_id = ? AND project = ? AND session_id = ?`);
        for (const entry of staged.values()) {
          removeKey.run(entry.document.id, entry.document.project, sessionKey(entry.document.sessionId));
        }
        const insert = this.db.prepare(`INSERT INTO ${VECTOR_TABLE}
          (record_id, project, session_id, model, model_version, dimension, content_hash, vector_json, provenance_json, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        for (const entry of staged.values()) {
          insert.run(entry.document.id, entry.document.project, sessionKey(entry.document.sessionId), this.embedder.model,
            this.embedder.version, this.embedder.dimension, entry.document.contentHash!, JSON.stringify(entry.vector),
            JSON.stringify(entry.document.provenanceRefs ?? []), entry.document.updatedAt ?? null);
        }
        this.db.exec("COMMIT");
      } catch (error) {
        try { this.db.exec("ROLLBACK"); } catch { /* preserve the original SQLite failure */ }
        throw error;
      }
    }
    this.entries.clear();
    for (const [key, entry] of staged) this.entries.set(key, entry);
    return { indexed: staged.size, skipped };
  }

  search(query: string, options: VectorSearchOptions): VectorCandidate[] {
    if (!this.ready) return [];
    assertText(query, "query");
    assertText(options.project, "project");
    const vector = validateVector(this.embedder.embed(query), this.embedder.dimension);
    const limit = Math.max(1, Math.min(100, Math.trunc(options.limit ?? 20)));
    const sessionId = options.sessionId === undefined ? undefined : options.sessionId ?? null;
    return [...this.entries.values()]
      .filter((entry) => entry.document.project === options.project && (sessionId === undefined || entry.document.sessionId === sessionId))
      .map((entry) => ({
        id: entry.document.id,
        project: entry.document.project,
        sessionId: entry.document.sessionId,
        score: cosine(vector, entry.vector),
        source: "vector" as const,
        provenanceRefs: [...(entry.document.provenanceRefs ?? [])],
        model: this.embedder.model,
        modelVersion: this.embedder.version,
        contentHash: entry.document.contentHash,
      }))
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
      .slice(0, limit);
  }

  integrity(): VectorIntegrity {
    const invalid: string[] = [];
    const seen = new Set<string>();
    for (const [key, entry] of this.entries) {
      if (seen.has(key)) invalid.push(`DUPLICATE:${key}`);
      seen.add(key);
      try { validateVector(entry.vector, this.embedder.dimension); } catch (error) { invalid.push(`${key}:${String(error)}`); }
    }
    invalid.push(...this.invalidPersisted);
    return { ok: invalid.length === 0, count: this.entries.size, invalid };
  }

  indexedDocuments(): Array<{ id: string; project: string; sessionId: string | null; contentHash?: string }> {
    return [...this.entries.values()].map((entry) => ({
      id: entry.document.id,
      project: entry.document.project,
      sessionId: entry.document.sessionId,
      contentHash: entry.document.contentHash,
    }));
  }
}

/** Synchronize the optional index from authoritative `records` rows. */
export function syncVectorIndexFromRecords(index: VectorIndex, db: DatabaseSync, options: VectorSyncOptions = {}): VectorSyncResult {
  if (!index.status().available) throw new Error(index.status().reason ?? "VECTOR_UNAVAILABLE");
  const where = ["1 = 1"];
  const bindings: Array<string | number> = [];
  if (options.project !== undefined) { where.push("project = ?"); bindings.push(options.project); }
  if (options.sessionId !== undefined) { where.push("session_id IS ?"); bindings.push(options.sessionId); }
  if (!options.includeSuperseded) where.push("superseded_by IS NULL AND status <> 'SUPERSEDED'");
  const requestedLimit = options.limit;
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(1, Math.min(100_000, Math.trunc(requestedLimit as number)))
    : 100_000;
  const rows = db.prepare(`SELECT id, project, session_id, title, body, meta, content_hash, updated_at, source
    FROM records WHERE ${where.join(" AND ")} ORDER BY updated_at, id LIMIT ?`).all(...bindings, limit + 1) as Array<Record<string, unknown>>;
  // A bounded batch is not evidence that rows outside the batch were deleted or
  // superseded. Keep those index entries until a complete scan can reconcile
  // removals; this makes incremental workers safe to resume in small batches.
  const completeScan = rows.length <= limit;
  const scannedRows = rows.slice(0, limit);
  const desired = new Set<string>();
  let indexed = 0;
  let unchanged = 0;
  let skipped = 0;
  for (const row of scannedRows) {
    const id = String(row.id);
    const project = String(row.project);
    const sessionId = row.session_id === null || row.session_id === undefined ? null : String(row.session_id);
    const key = keyOf(id, project, sessionId);
    desired.add(key);
    try {
      const result = index.upsert({
        id,
        project,
        sessionId,
        text: `${String(row.title)}\n${String(row.body)}`,
        contentHash: String(row.content_hash),
        updatedAt: String(row.updated_at),
        provenanceRefs: safeProvenanceRefs(row.meta, row.source),
      });
      if (result.unchanged) unchanged += 1; else indexed += 1;
    } catch {
      skipped += 1;
    }
  }
  let removed = 0;
  const removeSuperseded = options.removeSuperseded !== false;
  for (const existing of index.indexedDocuments()) {
    if (!completeScan) continue;
    const inScope = options.project === undefined || existing.project === options.project;
    const sessionMatch = options.sessionId === undefined || existing.sessionId === (options.sessionId ?? null);
    if (!inScope || !sessionMatch || desired.has(keyOf(existing.id, existing.project, existing.sessionId))) continue;
    const row = db.prepare("SELECT superseded_by, status FROM records WHERE id = ? AND project = ? AND session_id IS ? LIMIT 1")
      .get(existing.id, existing.project, existing.sessionId) as Record<string, unknown> | undefined;
    const superseded = row !== undefined && (row.superseded_by !== null && row.superseded_by !== undefined || row.status === "SUPERSEDED");
    if (!superseded || removeSuperseded) {
      if (index.remove(existing)) removed += 1;
    }
  }
  return { scanned: scannedRows.length, indexed, unchanged, removed, skipped };
}

export function safeVectorSearch(index: VectorIndex | undefined, query: string, options: VectorSearchOptions): { candidates: VectorCandidate[]; fallback: boolean; reason: string | null } {
  if (!index || !index.status().available) return { candidates: [], fallback: true, reason: index?.status().reason ?? "VECTOR_UNAVAILABLE" };
  try { return { candidates: index.search(query, options), fallback: false, reason: null }; }
  catch (error) { return { candidates: [], fallback: true, reason: error instanceof Error ? error.message : "VECTOR_SEARCH_FAILED" }; }
}
