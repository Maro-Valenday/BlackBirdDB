import type { BaeMemoryBridge } from "./bae-memory-outbox.ts";
import type { ExperienceStore } from "./experience.ts";
import { sha256Hex } from "./text.ts";

export interface ProceduralMemoryExchangeIdentity {
  project: string;
  root: string;
  session: string;
}

export interface ProceduralMemoryExchangeResult {
  status: "ENQUEUED" | "DUPLICATE" | "NOT_PUBLISHED" | "BLOCKED";
  execution_id?: string;
  event_id?: string;
  reason?: string;
  scanned?: number;
  enqueued?: number;
  duplicates?: number;
  blocked?: number;
}

function rootKey(root: string): string {
  return `root_${sha256Hex(root.replace(/\\/g, "/").replace(/\/+$/u, "").toLowerCase()).slice(0, 32)}`;
}

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value.trim().slice(0, 2_000) : fallback;
}

function evidenceRefs(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim().slice(0, 300)))].slice(0, 16);
}

function normalizedOutcome(value: unknown): "PASS" | "FAIL" | null {
  return value === "PASS" || value === "FAIL" ? value : null;
}

/**
 * Publish one evidence-backed procedural execution through the existing
 * Experience -> Memory bridge. Caller identity is owned by the bridge.
 */
export function publishProceduralSkillOutcomeMemory(
  bridge: BaeMemoryBridge,
  outcome: Readonly<Record<string, unknown>>,
): ProceduralMemoryExchangeResult {
  const executionId = text(outcome.execution_id);
  const skillId = text(outcome.skill_id);
  const skillVersion = Number(outcome.version);
  const result = normalizedOutcome(outcome.outcome);
  const refs = evidenceRefs(outcome.evidence_refs);
  if (outcome.status !== "RECORDED") return { status: "NOT_PUBLISHED", execution_id: executionId || undefined, reason: "outcome_not_recorded" };
  if (executionId === "" || skillId === "" || !Number.isInteger(skillVersion) || skillVersion < 1) return { status: "BLOCKED", reason: "procedural_outcome_identity_missing" };
  if (result === null) return { status: "NOT_PUBLISHED", execution_id: executionId, reason: "unverified_outcome" };
  if (refs.length === 0) return { status: "NOT_PUBLISHED", execution_id: executionId, reason: "evidence_required" };
  const sourceRef = `procedural-skill:${executionId}`;
  const receipt = bridge.publishExperienceOutcome({
    outcome: result,
    sourceRef,
    outcomeId: executionId,
    correlationId: executionId,
    strategy: `${skillId}:v${skillVersion}`,
    evidenceRefs: refs,
    text: `Procedural skill ${skillId} v${skillVersion} execution ${result.toLowerCase()}${text(outcome.error_signature) === "" ? "" : `: ${text(outcome.error_signature)}`}`,
  });
  return {
    status: receipt.status === "PENDING" ? "ENQUEUED" : receipt.status === "DELIVERED" ? "DUPLICATE" : "BLOCKED",
    execution_id: executionId,
    event_id: receipt.eventId,
    ...(receipt.status === "QUARANTINED" ? { reason: receipt.lastError ?? "outbox_quarantined" } : {}),
  };
}

/** Reconcile authoritative execution rows after a caller or process restart. */
export function reconcileProceduralSkillOutcomes(
  store: ExperienceStore,
  bridge: BaeMemoryBridge,
  identity: ProceduralMemoryExchangeIdentity,
  limit = 100,
): ProceduralMemoryExchangeResult {
  const table = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='experience_skill_execution_outcomes'").get();
  if (table === undefined) return { status: "BLOCKED", reason: "procedural_outcome_schema_unavailable" };
  const bounded = Math.max(1, Math.min(500, Math.trunc(limit)));
  const rows = store.db.prepare(`SELECT execution_id,skill_id,version,outcome,source_ref,session_id,investigation_id,task_id,run_id,revision,step_effect,error_signature,missing_precondition,workaround,evidence_refs_json
    FROM experience_skill_execution_outcomes WHERE project=? AND root_key=? AND outcome IN ('PASS','FAIL') ORDER BY created_at,execution_id LIMIT ?`).all(
    identity.project, rootKey(identity.root), bounded,
  ) as Array<Record<string, unknown>>;
  let enqueued = 0;
  let duplicates = 0;
  let blocked = 0;
  for (const row of rows) {
    let refs: string[] = [];
    try { refs = evidenceRefs(JSON.parse(String(row.evidence_refs_json ?? "[]"))); } catch { refs = []; }
    const result = publishProceduralSkillOutcomeMemory(bridge, {
      status: "RECORDED", execution_id: row.execution_id, skill_id: row.skill_id,
      version: row.version, outcome: row.outcome, source_ref: row.source_ref,
      session_id: row.session_id, investigation_id: row.investigation_id,
      task_id: row.task_id, run_id: row.run_id, revision: row.revision,
      step_effect: row.step_effect, error_signature: row.error_signature,
      missing_precondition: row.missing_precondition, workaround: row.workaround,
      evidence_refs: refs,
    });
    if (result.status === "ENQUEUED") enqueued += 1;
    else if (result.status === "DUPLICATE") duplicates += 1;
    else blocked += 1;
  }
  return { status: blocked > 0 ? "BLOCKED" : enqueued > 0 ? "ENQUEUED" : duplicates > 0 ? "DUPLICATE" : "NOT_PUBLISHED", scanned: rows.length, enqueued, duplicates, blocked };
}
