import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";

import { backupDatabase } from "./migrate-v2.ts";
import { prepareReadOnlySnapshotInput } from "./read-only-snapshot.ts";
import { assertSchemaReady, BlackBirdError, SCHEMA_VERSION } from "./store.ts";
import { canonicalJson } from "./text.ts";
import { hardTruncate, redactCredentials } from "./telemetry.ts";
import { estimateTokens } from "./tokenizer.ts";
import type { ObservabilityRuntime } from "./observability-runtime.ts";

export const SEMANTIC_COMPACTION_FORMAT = "blackbirddb-semantic-compaction-v1";
export const SEMANTIC_COMPACTION_METHOD = "deterministic-linked-dedup-v1";

interface SourceRecord {
  id: string;
  kind: string;
  project: string;
  title: string;
  body: string;
  status: string;
  content_hash: string;
  updated_at: string;
  stability: string;
  valid_from: string | null;
  valid_until: string | null;
  origin: string | null;
  lifecycle_status: string | null;
  provenance: Array<{ source_type: string; source_ref: string | null; verified_at: string | null; evidence_strength: string | null }>;
}

interface SemanticDerivedRecord {
  id: string;
  level: "L2";
  scope: string;
  project: string;
  kind: "exact_duplicate_group" | "explicit_relation_group";
  knowledge_kinds: string[];
  compact_content: string;
  source_ids: string[];
  source_statuses: Array<{ id: string; status: string; lifecycle_status: string | null; updated_at: string; stability: string; valid_from: string | null; valid_until: string | null }>;
  provenance: Array<{ id: string; origin: string | null; records: Array<{ source_type: string; source_ref: string | null; verified_at: string | null; evidence_strength: string | null }> }>;
  relation: string | null;
  conflict: boolean;
  source_checksum: string;
  truncated: boolean;
  method_version: typeof SEMANTIC_COMPACTION_METHOD;
  metadata: {
    schema_version: 1;
    source_record_ids: string[];
    source_fingerprint: string;
    algorithm_version: typeof SEMANTIC_COMPACTION_METHOD;
    generated_at: string;
    estimated_input_tokens: number;
    estimated_output_tokens: number;
    validity: "CURRENT_AT_PLAN";
    method: "deterministic";
    limitations: string[];
  };
}

export interface SemanticCompactionPlan {
  format: typeof SEMANTIC_COMPACTION_FORMAT;
  format_version: 1;
  method_version: typeof SEMANTIC_COMPACTION_METHOD;
  plan_id: string;
  plan_hash: string;
  created_at: string;
  source: { schema_version: number; database_sha256: string; record_count: number; record_ids: string[] };
  diagnostics: { exact_duplicate_groups: number; explicit_relation_groups: number; conflicts_preserved: number; singleton_records_omitted: number };
  derived: SemanticDerivedRecord[];
  guarantees: string[];
}

function sha256(value: Uint8Array | string): string { return createHash("sha256").update(value).digest("hex"); }

function compactText(value: string, max = 640): { text: string; truncated: boolean } {
  const redacted = redactCredentials(value);
  const result = hardTruncate(redacted, max);
  return { text: result, truncated: Array.from(redacted).length > Array.from(result).length };
}

function readSourceRecords(db: DatabaseSync): { records: SourceRecord[]; links: Array<{ from_id: string; to_id: string; relation: string }> } {
  const rows = db.prepare(`SELECT r.id,r.kind,r.project,r.title,r.body,r.status,r.content_hash,r.updated_at,r.stability,r.source,
      m.lifecycle_status,m.valid_from,m.valid_until
    FROM records AS r LEFT JOIN record_meta AS m ON m.record_id=r.id ORDER BY r.project,r.kind,r.id`).all() as Array<Record<string, unknown>>;
  const provenanceRows = db.prepare("SELECT record_id,source_type,source_ref,verified_at,evidence_strength FROM record_provenance ORDER BY record_id,source_type,verified_at,source_ref").all() as Array<Record<string, unknown>>;
  const provenance = new Map<string, SourceRecord["provenance"]>();
  for (const row of provenanceRows) {
    const id = String(row["record_id"]);
    const list = provenance.get(id) ?? [];
    list.push({ source_type: String(row["source_type"]), source_ref: row["source_ref"] === null ? null : String(row["source_ref"]), verified_at: row["verified_at"] === null ? null : String(row["verified_at"]), evidence_strength: row["evidence_strength"] === null ? null : String(row["evidence_strength"]) });
    provenance.set(id, list);
  }
  const records: SourceRecord[] = rows.map((row) => ({
    id: String(row["id"]), kind: String(row["kind"]), project: String(row["project"]), title: String(row["title"]), body: String(row["body"]),
    status: String(row["status"]), content_hash: String(row["content_hash"]), updated_at: String(row["updated_at"]), stability: String(row["stability"]),
    valid_from: row["valid_from"] === null ? null : String(row["valid_from"]), valid_until: row["valid_until"] === null ? null : String(row["valid_until"]),
    origin: row["source"] === null ? null : String(row["source"]), lifecycle_status: row["lifecycle_status"] === null ? null : String(row["lifecycle_status"]), provenance: provenance.get(String(row["id"])) ?? [],
  }));
  const links = db.prepare("SELECT from_id,to_id,relation FROM record_links ORDER BY from_id,to_id,relation").all() as Array<{ from_id: string; to_id: string; relation: string }>;
  return { records, links };
}

function planHash(plan: Omit<SemanticCompactionPlan, "plan_hash" | "plan_id" | "created_at">): string {
  // Generation timestamps are metadata, not source content. Excluding them
  // keeps a plan id stable while still exposing when each derived view was
  // produced and allowing stale-source checks to use the database hash.
  const hashable = {
    ...plan,
    derived: plan.derived.map((derived) => ({
      ...derived,
      metadata: { ...derived.metadata, generated_at: undefined },
    })),
  };
  return sha256(canonicalJson(hashable));
}

function snapshotDatabase(dbPath: string): { tempDir: string; snapshotPath: string; databaseHash: string; db: DatabaseSync; cleanup: () => void } {
  const input = prepareReadOnlySnapshotInput(dbPath);
  const tempDir = mkdtempSync(join(tmpdir(), "bbdb-semantic-snapshot-"));
  const snapshotPath = join(tempDir, "blackbird.db");
  let live: DatabaseSync | null = null;
  try {
    // The writable connection is confined to the checked temporary snapshot.
    live = new DatabaseSync(input.path);
    assertSchemaReady(live, resolve(dbPath));
    backupDatabase(live, snapshotPath);
    live.close();
    live = null;
    input.cleanup?.();
    const databaseHash = sha256(readFileSync(snapshotPath));
    const db = new DatabaseSync(snapshotPath, { readOnly: true });
    db.exec("PRAGMA query_only=ON");
    return { tempDir, snapshotPath, databaseHash, db, cleanup: () => { try { db.close(); } finally { rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } } };
  } catch (error) {
    try { live?.close(); } catch { /* preserve primary error */ }
    try { input.cleanup?.(); } finally { rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
    throw error;
  }
}

function derivedRecord(
  kind: SemanticDerivedRecord["kind"],
  relation: string | null,
  records: SourceRecord[],
  sourceChecksum: string,
  generatedAt: string,
): SemanticDerivedRecord {
  const sorted = [...records].sort((a, b) => a.id.localeCompare(b.id));
  const exactText = kind === "exact_duplicate_group"
    ? `[${sorted[0]!.kind}] ${sorted[0]!.title}: ${sorted[0]!.body}`
    : relation === "CONTRADICTS"
      ? `Explicit contradiction; do not choose between claims without source review. ${sorted.map((record) => `${record.id} [${record.status}] ${record.title}: ${record.body}`).join(" | ")}`
      : `Explicit ${relation ?? "RELATED"} relationship; source claims remain separate. ${sorted.map((record) => `${record.id}: ${record.title}`).join(" | ")}`;
  const compact = compactText(exactText);
  const source_ids = sorted.map((record) => record.id);
  const scope = sorted[0]!.project;
  const signature = sha256(canonicalJson({ method: SEMANTIC_COMPACTION_METHOD, kind, relation, source_ids, sourceChecksum })).slice(0, 24);
  const estimatedInputTokens = sorted.reduce((sum, record) => sum + estimateTokens(`${record.title}\n${record.body}`), 0);
  const estimatedOutputTokens = estimateTokens(compact.text);
  const limitations = [
    "Deterministic linked reduction; it does not infer semantic equivalence beyond the declared grouping rule.",
    "Canonical L0 records remain the source of truth and must be reopened for exact wording.",
  ];
  return {
    id: `sem_${signature}`,
    level: "L2",
    scope,
    project: scope,
    kind,
    knowledge_kinds: [...new Set(sorted.map((record) => record.kind))].sort(),
    compact_content: compact.text,
    source_ids,
    source_statuses: sorted.map((record) => ({ id: record.id, status: record.status, lifecycle_status: record.lifecycle_status, updated_at: record.updated_at, stability: record.stability, valid_from: record.valid_from, valid_until: record.valid_until })),
    provenance: sorted.map((record) => ({ id: record.id, origin: record.origin, records: record.provenance.map((item) => ({ ...item, source_ref: item.source_ref === null ? null : redactCredentials(item.source_ref) })) })),
    relation,
    conflict: relation === "CONTRADICTS",
    source_checksum: sourceChecksum,
    truncated: compact.truncated,
    method_version: SEMANTIC_COMPACTION_METHOD,
    metadata: {
      schema_version: 1,
      source_record_ids: source_ids,
      source_fingerprint: sourceChecksum,
      algorithm_version: SEMANTIC_COMPACTION_METHOD,
      generated_at: generatedAt,
      estimated_input_tokens: estimatedInputTokens,
      estimated_output_tokens: estimatedOutputTokens,
      validity: "CURRENT_AT_PLAN",
      method: "deterministic",
      limitations,
    },
  };
}

function sourceChecksum(records: readonly SourceRecord[]): string {
  return sha256(canonicalJson(records.map((record) => ({
    id: record.id, project: record.project, kind: record.kind, title: record.title, body: record.body,
    status: record.status, content_hash: record.content_hash, updated_at: record.updated_at,
    stability: record.stability, valid_from: record.valid_from, valid_until: record.valid_until,
    origin: record.origin, lifecycle_status: record.lifecycle_status, provenance: record.provenance,
  })).sort((a, b) => a.id.localeCompare(b.id))));
}

function buildSemanticCompactionPlanImpl(dbPath: string, now = new Date()): SemanticCompactionPlan {
  const snapshot = snapshotDatabase(dbPath);
  try {
    const generatedAt = now.toISOString();
    const { records, links } = readSourceRecords(snapshot.db);
    const byId = new Map(records.map((record) => [record.id, record]));
    const duplicateGroups = new Map<string, SourceRecord[]>();
    const normalizeExact = (value: string): string => value.normalize("NFC").replace(/\r\n?/gu, "\n").trim();
    for (const record of records) {
      const key = sha256(canonicalJson({ project: record.project, kind: record.kind, title: normalizeExact(record.title), body: normalizeExact(record.body) }));
      const group = duplicateGroups.get(key) ?? [];
      group.push(record);
      duplicateGroups.set(key, group);
    }
    const derived: SemanticDerivedRecord[] = [];
    for (const group of duplicateGroups.values()) {
      if (group.length < 2) continue;
      const checksum = sourceChecksum(group);
      derived.push(derivedRecord("exact_duplicate_group", null, group, checksum, generatedAt));
    }
    let conflicts = 0;
    const relationKeys = new Set<string>();
    for (const link of links) {
      const from = byId.get(link.from_id);
      const to = byId.get(link.to_id);
      if (from === undefined || to === undefined || from.project !== to.project) continue;
      const sourceIds = [from.id, to.id].sort();
      const key = `${from.project}|${link.relation}|${sourceIds.join("|")}`;
      if (relationKeys.has(key)) continue;
      relationKeys.add(key);
      const group = [from, to];
      derived.push(derivedRecord("explicit_relation_group", link.relation, group, sourceChecksum(group), generatedAt));
      if (link.relation === "CONTRADICTS") conflicts += 1;
    }
    derived.sort((a, b) => a.scope.localeCompare(b.scope) || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
    const base: Omit<SemanticCompactionPlan, "plan_hash" | "plan_id" | "created_at"> = {
      format: SEMANTIC_COMPACTION_FORMAT,
      format_version: 1,
      method_version: SEMANTIC_COMPACTION_METHOD,
      source: { schema_version: SCHEMA_VERSION, database_sha256: snapshot.databaseHash, record_count: records.length, record_ids: records.map((record) => record.id).sort() },
      diagnostics: {
        exact_duplicate_groups: derived.filter((item) => item.kind === "exact_duplicate_group").length,
        explicit_relation_groups: derived.filter((item) => item.kind === "explicit_relation_group").length,
        conflicts_preserved: conflicts,
        singleton_records_omitted: Math.max(0, records.length - new Set(derived.flatMap((item) => item.source_ids)).size),
      },
      derived,
      guarantees: [
        "Original memory records are never changed or removed.",
        "Only exact title/body duplicates and explicit stored links are grouped; similar titles or inferred causes are not merged.",
        "Source ids, status, lifecycle state, provenance, and source checksums remain available for reopening originals.",
        "CONTRADICTS links remain explicit conflicts and both source claims are retained.",
        "UNPROVEN and SUPERSEDED source statuses are copied as-is and are never promoted.",
      ],
    };
    const hash = planHash(base);
    return { ...base, plan_id: `semplan_${hash.slice(0, 24)}`, plan_hash: hash, created_at: now.toISOString() };
  } finally { snapshot.cleanup(); }
}

/** Build a semantic compaction plan with optional fail-open telemetry. */
export function buildSemanticCompactionPlan(dbPath: string, now = new Date(), observability?: ObservabilityRuntime): SemanticCompactionPlan {
  const span = observability?.startSpan("context.semantic_compaction.build", { attributes: { component: "context.semantic_compaction", operation: "build" } });
  try {
    const result = buildSemanticCompactionPlanImpl(dbPath, now);
    span?.setAttributes({ derived_records: result.derived.length, source_records: result.source.record_count, conflicts_preserved: result.diagnostics.conflicts_preserved });
    span?.end("OK");
    return result;
  } catch (error) {
    span?.recordError(error, "SEMANTIC_COMPACTION_BUILD_FAILED");
    span?.end("ERROR");
    throw error;
  }
}

function validatePlan(plan: SemanticCompactionPlan): void {
  if (!plan || plan.format !== SEMANTIC_COMPACTION_FORMAT || plan.format_version !== 1 || plan.method_version !== SEMANTIC_COMPACTION_METHOD || !Array.isArray(plan.derived)) throw new Error("SEMANTIC_PLAN_INVALID");
  const { plan_hash: _hash, plan_id: _id, created_at: _created, ...base } = plan;
  const expected = planHash(base);
  if (expected !== plan.plan_hash || plan.plan_id !== `semplan_${expected.slice(0, 24)}`) throw new Error("SEMANTIC_PLAN_CHECKSUM_INVALID");
}

function stateDirectory(directory?: string): string {
  return resolve(directory ?? process.env.BBDB_COMPACTION_DIR ?? join(process.env.LOCALAPPDATA ?? process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "blackbird-db-cluster", "semantic-compaction"));
}

function pathInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith(`${sep}`));
}

function writeActivePointer(directory: string, planId: string): void {
  if (!/^semplan_[a-f0-9]{24}$/u.test(planId)) throw new Error("SEMANTIC_VERSION_INVALID");
  const activePath = join(directory, "active.json");
  if (existsSync(activePath)) {
    let previous: Record<string, unknown>;
    try { previous = JSON.parse(readFileSync(activePath, "utf8")) as Record<string, unknown>; }
    catch { throw new Error("SEMANTIC_ACTIVE_POINTER_INVALID"); }
    const previousId = String(previous["version"] ?? "");
    if (/^semplan_[a-f0-9]{24}$/u.test(previousId) && previousId !== planId) {
      const historyDir = join(directory, "history");
      mkdirSync(historyDir, { recursive: true });
      const historyPath = join(historyDir, `${previousId}.json`);
      if (!existsSync(historyPath)) writeFileSync(historyPath, `${JSON.stringify(previous, null, 2)}\n`, { flag: "wx" });
    }
  }
  const tempPath = join(directory, `.active-${randomUUID()}.tmp`);
  writeFileSync(tempPath, `${JSON.stringify({ format: SEMANTIC_COMPACTION_FORMAT, version: planId, updated_at: new Date().toISOString() }, null, 2)}\n`, { flag: "wx" });
  try { renameSync(tempPath, activePath); }
  catch (error) { try { rmSync(tempPath, { force: true }); } catch { /* preserve primary error */ } throw error; }
}

export function applySemanticCompactionPlan(dbPath: string, plan: SemanticCompactionPlan, directory?: string, observability?: ObservabilityRuntime): Record<string, unknown> {
  const span = observability?.startSpan("context.semantic_compaction.apply", { attributes: { component: "context.semantic_compaction", operation: "apply", derived_records: plan.derived.length } });
  try {
  validatePlan(plan);
  const current = buildSemanticCompactionPlan(dbPath, new Date(), observability);
  if (current.source.database_sha256 !== plan.source.database_sha256 || current.plan_hash !== plan.plan_hash) throw new BlackBirdError("SEMANTIC_SOURCE_CHANGED", "the primary memory changed after preview; create a new plan before applying", { expected_source_hash: plan.source.database_sha256, actual_source_hash: current.source.database_sha256 });
  const output = stateDirectory(directory);
  const source = resolve(dbPath);
  const protectedPaths = [source, `${source}-wal`, `${source}-shm`, `${source}-journal`].map((item) => resolve(item));
  if (protectedPaths.some((item) => pathInside(item, output))) throw new Error("SEMANTIC_OUTPUT_OVERLAPS_DATABASE");
  mkdirSync(join(output, "versions"), { recursive: true });
  const versionPath = join(output, "versions", `${plan.plan_id}.json`);
  if (!existsSync(versionPath)) writeFileSync(versionPath, `${JSON.stringify(plan, null, 2)}\n`, { flag: "wx" });
  else {
    const existing = JSON.parse(readFileSync(versionPath, "utf8")) as SemanticCompactionPlan;
    validatePlan(existing);
    if (existing.plan_hash !== plan.plan_hash) throw new Error("SEMANTIC_VERSION_COLLISION");
  }
  writeActivePointer(output, plan.plan_id);
  const result = { status: "APPLIED", version: plan.plan_id, plan_hash: plan.plan_hash, derived_records: plan.derived.length, output_directory: output };
  span?.setAttributes({ status: "APPLIED" });
  span?.end("OK");
  return result;
  } catch (error) {
    span?.recordError(error, "SEMANTIC_COMPACTION_APPLY_FAILED");
    span?.end("ERROR");
    throw error;
  }
}

export function listSemanticCompactionVersions(directory?: string): Record<string, unknown> {
  const root = stateDirectory(directory);
  const versionsPath = join(root, "versions");
  if (!existsSync(versionsPath)) return { active: null, versions: [] };
  const active = (() => {
    try { return String((JSON.parse(readFileSync(join(root, "active.json"), "utf8")) as Record<string, unknown>)["version"] ?? ""); }
    catch { return null; }
  })();
  const versions = readdirSync(versionsPath).filter((name) => /^semplan_[a-f0-9]{24}\.json$/u.test(name)).sort().map((name) => {
    try {
      const plan = JSON.parse(readFileSync(join(versionsPath, name), "utf8")) as SemanticCompactionPlan;
      validatePlan(plan);
      return {
        version: plan.plan_id,
        created_at: plan.created_at,
        source_sha256: plan.source.database_sha256,
        derived_records: plan.derived.length,
        active: plan.plan_id === active,
        status: "VALID",
        validity: "CURRENT_AT_PLAN",
        current_source_check: "UNVERIFIED_WITHOUT_DB",
      };
    } catch { return { version: name.slice(0, -5), active: false, status: "INVALID" }; }
  });
  return { active, versions };
}

export function revertSemanticCompaction(directory: string | undefined, version: string): Record<string, unknown> {
  if (!/^semplan_[a-f0-9]{24}$/u.test(version)) throw new Error("SEMANTIC_VERSION_INVALID");
  const root = stateDirectory(directory);
  const path = join(root, "versions", `${version}.json`);
  if (!existsSync(path)) throw new Error("SEMANTIC_VERSION_NOT_FOUND");
  const plan = JSON.parse(readFileSync(path, "utf8")) as SemanticCompactionPlan;
  validatePlan(plan);
  writeActivePointer(root, version);
  return { status: "REVERTED", active_version: version, derived_records: plan.derived.length };
}

export function readSemanticCompactionVersion(directory: string | undefined, version: string): SemanticCompactionPlan {
  if (!/^semplan_[a-f0-9]{24}$/u.test(version)) throw new Error("SEMANTIC_VERSION_INVALID");
  const root = stateDirectory(directory);
  const rootPath = resolve(root, "versions", `${version}.json`);
  if (!existsSync(rootPath)) throw new Error("SEMANTIC_VERSION_NOT_FOUND");
  const plan = JSON.parse(readFileSync(rootPath, "utf8")) as SemanticCompactionPlan;
  validatePlan(plan);
  return plan;
}

export function semanticCompactionDefaultDirectory(): string { return stateDirectory(); }
