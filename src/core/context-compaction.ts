/**
 * Deterministic Context Compaction over the existing task-context sidecar.
 *
 * This module stores a bounded, derived representation. The original task
 * events, memories and tool history remain authoritative and are referenced by
 * id only. It deliberately has no transcript reader and no database schema.
 */
import { Buffer } from "node:buffer";

import { hardTruncate, redactCredentials } from "./telemetry.ts";
import {
  loadTaskContext,
  saveTaskContext,
  type LoadedTaskContext,
  type StoredTaskContext,
  type TaskContextInput,
  type TaskContextCompactionMetadata,
  type TaskContextOptions,
} from "./task-context.ts";
import { canonicalJson, sha256Hex } from "./text.ts";
import type { ObservabilityRuntime } from "./observability-runtime.ts";

export const CONTEXT_COMPACTION_FORMAT = "blackbirddb-context-compaction-v1" as const;
export const CONTEXT_COMPACTION_COMPILER_VERSION = "blackbirddb-context-compiler-v1";

export type CompactionBudgetTier = "compact" | "standard" | "detailed" | "recovery";
export type CompactionMode = "incremental" | "full";
export const CONTEXT_COMPACTION_BUDGET_BYTES: Readonly<Record<CompactionBudgetTier, number>> = Object.freeze({
  compact: 4_096,
  standard: 8_192,
  detailed: 16_384,
  recovery: 12_288,
});

export type CompactionEventKind =
  | "goal" | "constraint" | "phase" | "action_completed" | "action_pending"
  | "decision" | "check" | "error" | "blocker" | "reference" | "subagent_result";

export interface CompactionEvent {
  id: string;
  sequence: number;
  kind: CompactionEventKind;
  project: string;
  root: string;
  session_id: string;
  source: string;
  status?: "CONFIRMED" | "UNPROVEN" | "UNKNOWN" | "BLOCKED";
  payload: Record<string, unknown>;
}

export interface CompactionReference {
  kind: "memory" | "evidence" | "conflict" | "codegraph" | "temporal" | "experience" | "recovery" | "event";
  id: string;
  status: "PROVEN" | "UNPROVEN" | "UNKNOWN" | "STALE" | "BLOCKED";
  provenance: string;
  project: string;
  root: string;
  session_id: string;
}

export interface CompactionBuildInput {
  task: TaskContextInput;
  events?: readonly CompactionEvent[];
  previous?: StoredTaskContext | null;
  mode?: CompactionMode;
  budget_tier?: CompactionBudgetTier;
  dependency_fingerprint?: string;
  compiler_version?: string;
  references?: readonly CompactionReference[];
  now?: Date;
  /** Optional fail-open instrumentation; compaction remains independent of telemetry. */
  observability?: ObservabilityRuntime;
}

export interface CompactionCandidate {
  task: TaskContextInput;
  metadata: TaskContextCompactionMetadata;
  source_event_ids: string[];
  applied_event_ids: string[];
  omitted_events: string[];
  payload_bytes: number;
  mode: CompactionMode;
  dependency_fingerprint: string;
  dirty: boolean;
}

export interface CompactionValidation {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export interface CompactionRestoreResult {
  status: "CURRENT" | "STALE" | "UNVERIFIED" | "MISSING";
  checkpoint: LoadedTaskContext | null;
  needs_reconciliation: boolean;
  reason: string;
}

export interface CompactionPublishOptions extends TaskContextOptions {
  expected_parent_id?: string | null;
  current_dependency_fingerprint?: string;
  /** Must be a held lease/fencing token from existing coordination storage when concurrent writers are possible. */
  coordination_fence?: { claim_id: string; fencing_token: string; valid: () => boolean };
  observability?: ObservabilityRuntime;
}

const MAX_EVENTS = 256;
const MAX_TEXT = 1_000;

function safe(value: unknown, max = MAX_TEXT): string {
  if (typeof value !== "string") return "";
  return hardTruncate(redactCredentials(value), max).trim();
}

function requireIdentity(value: string, field: string): string {
  const normalized = safe(value, 512);
  if (normalized === "" || /[\u0000\r\n]/u.test(normalized)) throw new TypeError(`CONTEXT_COMPACTION_INVALID:${field}`);
  return normalized;
}

function uniqueStrings(values: readonly string[], max: number): string[] {
  return [...new Set(values.map((value) => safe(value)).filter(Boolean))].slice(0, max);
}

function eventText(event: CompactionEvent, field: string, fallback = ""): string {
  return safe(event.payload[field] ?? fallback);
}

function rowText(value: unknown, max = MAX_TEXT): string {
  return safe(typeof value === "string" ? value : "", max);
}

function scopeMatches(event: CompactionEvent, task: TaskContextInput): boolean {
  return event.project === task.project && event.root === task.root && event.session_id === task.session_id;
}

function validReference(reference: CompactionReference, task: TaskContextInput): boolean {
  return reference.project === task.project && reference.root === task.root && reference.session_id === task.session_id
    && safe(reference.id, 256) !== "" && safe(reference.provenance, 512) !== "";
}

/**
 * Convert the existing coordination projection into the bounded event
 * contract consumed by the compactor. Only rows in the exact task session are
 * accepted; the coordination reader has already applied project/root
 * visibility rules. Unknown event shapes are ignored instead of being guessed
 * into facts.
 */
export function coordinationRowsToCompactionEvents(
  rows: readonly Record<string, unknown>[],
  task: Pick<TaskContextInput, "project" | "root" | "session_id">,
): CompactionEvent[] {
  const result: CompactionEvent[] = [];
  for (const row of rows) {
    const id = safe(row.event_id, 256);
    const session = safe(row.session_id, 256);
    const sequence = Number(row.sequence);
    if (id === "" || session !== task.session_id || !Number.isSafeInteger(sequence) || sequence < 0) continue;
    let envelope: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(typeof row.payload_json === "string" ? row.payload_json : "{}");
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) envelope = parsed as Record<string, unknown>;
    } catch { continue; }
    const payload = envelope.payload !== null && typeof envelope.payload === "object" && !Array.isArray(envelope.payload)
      ? envelope.payload as Record<string, unknown>
      : {};
    const eventType = safe(row.event_type, 128);
    const text = safe(payload.text ?? payload.summary ?? payload.task ?? payload.focus ?? payload.intent, MAX_TEXT);
    const evidenceValues = [
      ...(Array.isArray(envelope.evidence_refs) ? envelope.evidence_refs : []),
      ...(Array.isArray(payload.evidence_refs) ? payload.evidence_refs : []),
    ].map((value) => safe(value, 256)).filter(Boolean);
    const confidence = safe(envelope.confidence ?? row.evidence_classification, 64).toUpperCase();
    const rowStatus = safe(row.status, 64).toUpperCase();
    const status: CompactionEvent["status"] = confidence === "CONFIRMED" && evidenceValues.length > 0
      ? "CONFIRMED"
      : rowStatus === "CONTESTED" || rowStatus === "SUPERSEDED"
        ? "BLOCKED"
        : confidence === "INTENT" ? "UNKNOWN" : "UNPROVEN";
    let kind: CompactionEventKind | null = null;
    let eventText = text;
    if (eventType === "TASK_STARTED") kind = "goal";
    else if (eventType === "FOCUS_CHANGED") kind = "phase";
    else if (eventType === "DECISION") kind = "decision";
    else if (eventType === "TEST_RESULT") kind = "check";
    else if (eventType === "BLOCKER" || eventType === "CONFLICT") kind = "blocker";
    else if (eventType === "TASK_COMPLETED") kind = "action_completed";
    else if (eventType === "FILE_TOUCHED") kind = "action_pending";
    else if (eventType === "DISCOVERY" && typeof payload.reference_id === "string") kind = "reference";
    else if (eventType === "HANDOFF") kind = "reference";
    if (eventType === "FILE_TOUCHED" && eventText === "") {
      const files = Array.isArray(payload.file_refs) ? payload.file_refs.map((value) => safe(value, 400)).filter(Boolean) : [];
      eventText = files.length === 0 ? "" : `Review changed files: ${files.join(", ")}`;
    }
    if (eventType === "HANDOFF" && eventText === "") eventText = id;
    if (eventType === "DISCOVERY" && eventText === "") eventText = safe(payload.reference_id, MAX_TEXT);
    if (kind === null || eventText === "") continue;
    const eventPayload: Record<string, unknown> = { text: eventText };
    if (kind === "check") eventPayload.command = safe(payload.command ?? envelope.tool ?? "coordination-event", 500) || "coordination-event";
    if (kind === "reference") {
      eventPayload.reference_kind = eventType === "HANDOFF" ? "recovery" : safe(payload.reference_kind, 64) || "event";
      eventPayload.reference_id = safe(payload.reference_id ?? id, 256);
    }
    if (evidenceValues[0] !== undefined) eventPayload.evidence_ref = evidenceValues[0];
    result.push({
      id,
      sequence,
      kind,
      project: task.project,
      root: task.root,
      session_id: session,
      source: safe(envelope.source ?? row.source ?? "coordination-event", 512) || "coordination-event",
      status,
      payload: eventPayload,
    });
  }
  return result.sort((left, right) => left.sequence - right.sequence || left.id.localeCompare(right.id));
}

function refKey(ref: Pick<CompactionReference, "kind" | "id">): string { return `${ref.kind}:${ref.id}`; }

function eventReference(event: CompactionEvent, task: TaskContextInput): CompactionReference | null {
  const kind = event.payload.reference_kind;
  const id = event.payload.reference_id;
  if (typeof kind !== "string" || typeof id !== "string") return null;
  const allowed = new Set(["memory", "evidence", "conflict", "codegraph", "temporal", "experience", "recovery", "event"]);
  if (!allowed.has(kind)) return null;
  const status = event.status === "CONFIRMED" && typeof event.payload.evidence_ref === "string" && safe(event.payload.evidence_ref, 256) !== "" ? "PROVEN" : event.status === "BLOCKED" ? "BLOCKED" : event.status === "UNPROVEN" ? "UNPROVEN" : "UNKNOWN";
  return { kind: kind as CompactionReference["kind"], id: safe(id, 256), status, provenance: safe(event.source, 512), project: task.project, root: task.root, session_id: task.session_id };
}

/** Fold structured events into the existing task state. No event ordering implies causality. */
export function reconcileCompactionEvents(
  task: TaskContextInput,
  events: readonly CompactionEvent[] = [],
  options: { mode?: CompactionMode; previous?: StoredTaskContext | null } = {},
): { task: TaskContextInput; applied_event_ids: string[]; omitted_events: string[]; watermark: number | null; range: { start: number | null; end: number | null }; dirty: boolean } {
  const mode = options.mode ?? "incremental";
  const previousWatermark = options.previous?.compaction?.source_event_range.watermark ?? null;
  const previousPending = mode === "incremental" ? options.previous?.compaction?.pending_actions ?? [] : [];
  const previousErrors = mode === "incremental" ? options.previous?.compaction?.unresolved_errors ?? [] : [];
  const previousRefs = mode === "incremental" ? options.previous?.compaction?.references ?? [] : [];
  const ordered = [...events].filter((event) => Number.isSafeInteger(event.sequence) && event.sequence >= 0).sort((a, b) => a.sequence - b.sequence || a.id.localeCompare(b.id));
  const seen = new Set<string>();
  const applied: CompactionEvent[] = [];
  const omitted: string[] = [];
  for (const event of ordered.slice(0, MAX_EVENTS)) {
    const eventId = safe(event.id, 256);
    const allowedKinds = new Set<CompactionEventKind>(["goal", "constraint", "phase", "action_completed", "action_pending", "decision", "check", "error", "blocker", "reference", "subagent_result"]);
    if (eventId === "" || !allowedKinds.has(event.kind) || safe(event.source, 512) === "" || event.payload === null || typeof event.payload !== "object" || Array.isArray(event.payload) || !scopeMatches(event, task) || (event.status !== undefined && !["CONFIRMED", "UNPROVEN", "UNKNOWN", "BLOCKED"].includes(event.status))) { if (eventId) omitted.push(eventId); continue; }
    if (seen.has(eventId)) { omitted.push(eventId); continue; }
    seen.add(eventId);
    if (mode === "incremental" && previousWatermark !== null && event.sequence <= previousWatermark) continue;
    applied.push(event);
  }
  const next: TaskContextInput = {
    ...task,
    acceptance_criteria: [...task.acceptance_criteria], constraints: [...task.constraints],
    confirmed_facts: [...task.confirmed_facts], hypotheses: [...task.hypotheses], rejected_hypotheses: [...task.rejected_hypotheses],
    completed_actions: [...task.completed_actions], checks: [...task.checks], blockers: [...task.blockers], changed_files: [...task.changed_files],
  };
  const pending = new Set<string>(previousPending);
  const errors = new Set<string>(previousErrors);
  const refs = new Map<string, CompactionReference>();
  for (const ref of previousRefs) {
    if (ref.kind && ref.id) refs.set(`${ref.kind}:${ref.id}`, { ...ref, project: task.project, root: task.root, session_id: task.session_id } as CompactionReference);
  }
  for (const event of applied) {
    const text = eventText(event, "text", eventText(event, "summary"));
    const source = safe(event.source, 512);
    if (event.kind === "goal" && text && (next.objective.trim() === "" || event.payload.replace_goal === true)) next.objective = text;
    else if (event.kind === "constraint" && text) next.constraints.push(text);
    else if (event.kind === "phase" && text) (next as TaskContextInput & { __phase?: string }).__phase = text;
    else if (event.kind === "action_completed" && text) {
      const verified = event.status === "CONFIRMED" && typeof event.payload.evidence_ref === "string" && safe(event.payload.evidence_ref, 256) !== "";
      if (verified) {
        pending.delete(text);
        next.completed_actions.push({ text, source });
      } else {
        pending.add(text);
        const message = `Unverified completion: ${text}`;
        errors.add(message);
        next.blockers.push(message);
      }
    }
    else if (event.kind === "action_pending" && text) pending.add(text);
    else if (event.kind === "decision" && text) {
      const decisions = (next as TaskContextInput & { __decisions?: Array<{ text: string; status: "PROVEN" | "UNPROVEN" | "UNKNOWN"; provenance: string }> }).__decisions ?? [];
      const status = event.status === "CONFIRMED" && typeof event.payload.evidence_ref === "string" && safe(event.payload.evidence_ref, 256) !== "" ? "PROVEN" : event.status === "BLOCKED" ? "UNKNOWN" : "UNPROVEN";
      decisions.push({ text, status, provenance: source });
      (next as TaskContextInput & { __decisions?: typeof decisions }).__decisions = [...new Map(decisions.map((item) => [item.text, item])).values()].slice(-24);
    }
    else if (event.kind === "check" && text) next.checks.push({ command: eventText(event, "command", "structured-event"), result: text, status: event.status === "CONFIRMED" && typeof event.payload.evidence_ref === "string" && safe(event.payload.evidence_ref, 256) !== "" ? "PROVEN" : event.status === "BLOCKED" ? "BLOCKED" : "UNPROVEN", source });
    else if (event.kind === "subagent_result" && text) {
      const child = safe(event.payload.child_session_id, 256);
      const childRoot = safe(event.payload.child_root, 1_000);
      const allowedChildren = Array.isArray(event.payload.allowed_child_sessions) ? event.payload.allowed_child_sessions.map((item) => safe(item, 256)).filter(Boolean) : [];
      if (child !== "" && childRoot === task.root && (child === task.session_id || allowedChildren.includes(child))) {
        if (event.status === "CONFIRMED") next.completed_actions.push({ text: `Subagent ${child}: ${text}`, source: `subagent:${child}` });
        else next.blockers.push(`Subagent ${child}: ${text}`);
      } else {
        omitted.push(event.id);
      }
    }
    else if (event.kind === "error" || event.kind === "blocker") { if (text) { errors.add(text); next.blockers.push(text); } }
    const ref = eventReference(event, task);
    if (ref) refs.set(refKey(ref), ref);
  }
  const dedupeFacts = new Map(next.confirmed_facts.map((fact) => [`${fact.text}\0${fact.sources.join("\0")}`, fact]));
  next.confirmed_facts = [...dedupeFacts.values()].slice(-32);
  next.constraints = uniqueStrings(next.constraints, 24);
  next.blockers = uniqueStrings(next.blockers, 24);
  next.completed_actions = [...new Map(next.completed_actions.map((action) => [action.text, action])).values()].slice(-48);
  next.checks = [...new Map(next.checks.map((check) => [`${check.command}\0${check.result}`, check])).values()].slice(-32);
  const phase = (next as TaskContextInput & { __phase?: string }).__phase;
  delete (next as TaskContextInput & { __phase?: string }).__phase;
  const start = applied.length === 0 ? null : applied[0]!.sequence;
  let end = mode === "incremental" ? previousWatermark : null;
  let dirty = ordered.length > MAX_EVENTS || omitted.length > 0;
  for (const event of applied) {
    if (end !== null && event.sequence > end + 1) { dirty = true; break; }
    if (end === null && start !== null && event.sequence !== start) { dirty = true; break; }
    end = event.sequence;
  }
  (next as TaskContextInput & { __compaction_refs?: CompactionReference[]; __pending?: string[]; __errors?: string[] }).__compaction_refs = [...refs.values()].filter((ref) => validReference(ref, task)).slice(0, 48);
  (next as TaskContextInput & { __pending?: string[] }).__pending = uniqueStrings([...pending], 24);
  (next as TaskContextInput & { __errors?: string[] }).__errors = uniqueStrings([...errors], 24);
  const decisions = (next as TaskContextInput & { __decisions?: Array<{ text: string; status: "PROVEN" | "UNPROVEN" | "UNKNOWN"; provenance: string }> }).__decisions ?? (mode === "incremental" ? options.previous?.compaction?.decisions ?? [] : []);
  (next as TaskContextInput & { __decisions?: typeof decisions }).__decisions = decisions;
  if (phase) (next as TaskContextInput & { __phase?: string }).__phase = phase;
  return { task: next, applied_event_ids: applied.map((event) => event.id), omitted_events: omitted, watermark: end, range: { start, end }, dirty };
}

function stripInternal(task: TaskContextInput): { task: TaskContextInput; pending: string[]; errors: string[]; phase: string | null; refs: CompactionReference[]; decisions: Array<{ text: string; status: "PROVEN" | "UNPROVEN" | "UNKNOWN"; provenance: string }> } {
  const value = task as TaskContextInput & { __phase?: string; __pending?: string[]; __errors?: string[]; __compaction_refs?: CompactionReference[]; __decisions?: Array<{ text: string; status: "PROVEN" | "UNPROVEN" | "UNKNOWN"; provenance: string }> };
  const { __phase: phase, __pending: pending, __errors: errors, __compaction_refs: refs, __decisions: decisions, ...base } = value;
  return { task: base, pending: pending ?? [], errors: errors ?? [], phase: phase ?? null, refs: refs ?? [], decisions: decisions ?? [] };
}

function metadataDigest(task: TaskContextInput, pending: string[], errors: string[], refs: CompactionReference[], decisions: Array<{ text: string; status: string; provenance: string }>): string {
  return sha256Hex(canonicalJson({ task, pending, errors, decisions, refs: refs.map((ref) => ({ kind: ref.kind, id: ref.id, status: ref.status, provenance: ref.provenance })) }));
}

function candidateBytes(task: TaskContextInput, metadata: TaskContextCompactionMetadata): number {
  return Buffer.byteLength(JSON.stringify({ ...task, compaction: metadata }), "utf8");
}

function trimToBudget(task: TaskContextInput, metadata: TaskContextCompactionMetadata, budget: number): { task: TaskContextInput; metadata: TaskContextCompactionMetadata; bytes: number } {
  const current = { ...task, confirmed_facts: [...task.confirmed_facts], hypotheses: [...task.hypotheses], rejected_hypotheses: [...task.rejected_hypotheses], completed_actions: [...task.completed_actions], checks: [...task.checks], blockers: [...task.blockers], constraints: [...task.constraints] };
  const omissions = [...metadata.omitted];
  const reduce = (name: keyof TaskContextInput): boolean => {
    const value = current[name];
    if (!Array.isArray(value) || value.length === 0) return false;
    (current[name] as unknown[]).shift();
    omissions.push(String(name));
    return true;
  };
  let nextMeta = { ...metadata, omitted: omissions };
  let bytes = candidateBytes(current, nextMeta);
  while (bytes > budget && nextMeta.references.length > 0) {
    nextMeta = { ...nextMeta, references: nextMeta.references.slice(0, -1), omitted: [...nextMeta.omitted, "references"] };
    bytes = candidateBytes(current, nextMeta);
  }
  while (bytes > budget && nextMeta.decisions.length > 0) {
    nextMeta = { ...nextMeta, decisions: nextMeta.decisions.slice(0, -1), omitted: [...nextMeta.omitted, "decisions"] };
    bytes = candidateBytes(current, nextMeta);
  }
  while (bytes > budget && nextMeta.unresolved_errors.length > 0) {
    nextMeta = { ...nextMeta, unresolved_errors: nextMeta.unresolved_errors.slice(0, -1), omitted: [...nextMeta.omitted, "unresolved_errors"] };
    bytes = candidateBytes(current, nextMeta);
  }
  const optionalOrder: Array<keyof TaskContextInput> = ["completed_actions", "checks", "rejected_hypotheses", "hypotheses", "confirmed_facts"];
  for (const name of optionalOrder) {
    while (bytes > budget && reduce(name)) bytes = candidateBytes(current, nextMeta);
  }
  nextMeta = { ...nextMeta, pending_actions: nextMeta.pending_actions.slice(0, 24), unresolved_errors: nextMeta.unresolved_errors.slice(0, 24) };
  bytes = candidateBytes(current, nextMeta);
  return { task: current, metadata: nextMeta, bytes };
}

/** Build an immutable candidate without writing anything. */
export function buildCompactionCandidate(input: CompactionBuildInput): CompactionCandidate {
  const span = input.observability?.startSpan("context.compaction.build", { attributes: { component: "context.compaction", operation: "build", mode: input.mode ?? "incremental", event_count: input.events?.length ?? 0 } });
  try {
    const task = { ...input.task, project: requireIdentity(input.task.project, "project"), root: requireIdentity(input.task.root, "root"), session_id: requireIdentity(input.task.session_id, "session_id") };
    const mode = input.mode ?? "incremental";
    const tier = input.budget_tier ?? "standard";
    const budget = CONTEXT_COMPACTION_BUDGET_BYTES[tier];
    const folded = reconcileCompactionEvents(task, input.events ?? [], { mode, previous: input.previous });
    const stripped = stripInternal(folded.task);
    const refs = [...stripped.refs, ...(input.references ?? []).filter((ref) => validReference(ref, task))];
    const uniqueRefs = [...new Map(refs.map((ref) => [refKey(ref), ref])).values()].slice(0, 48);
    const generation = (input.previous?.compaction?.generation ?? 0) + 1;
    const parent = input.previous?.id ?? null;
    const digest = metadataDigest(stripped.task, stripped.pending, stripped.errors, uniqueRefs, stripped.decisions);
    const metadata: TaskContextCompactionMetadata = {
      format: CONTEXT_COMPACTION_FORMAT, generation, parent_checkpoint_id: parent,
      source_event_range: { start: folded.range.start, end: folded.range.end, watermark: folded.watermark },
      compiler_version: safe(input.compiler_version ?? CONTEXT_COMPACTION_COMPILER_VERSION, 128) || CONTEXT_COMPACTION_COMPILER_VERSION, budget_tier: tier, budget_bytes: budget,
      dependency_fingerprint: safe(input.dependency_fingerprint ?? "unavailable", 128), validation_status: "UNVERIFIED", state_digest: digest,
      current_phase: stripped.phase, decisions: stripped.decisions, pending_actions: stripped.pending, unresolved_errors: stripped.errors,
      references: uniqueRefs.map((ref) => ({ kind: ref.kind, id: ref.id, status: ref.status, provenance: ref.provenance })), omitted: [],
    };
    const fitted = trimToBudget(stripped.task, metadata, budget);
    const persistedRefs = fitted.metadata.references.map((ref) => ({ ...ref, project: task.project, root: task.root, session_id: task.session_id } as CompactionReference));
    const fittedMeta = { ...fitted.metadata, state_digest: metadataDigest(fitted.task, fitted.metadata.pending_actions, fitted.metadata.unresolved_errors, persistedRefs, fitted.metadata.decisions), validation_status: "UNVERIFIED" as const };
    const result = { task: { ...fitted.task, compaction: fittedMeta }, metadata: fittedMeta, source_event_ids: (input.events ?? []).map((event) => event.id).slice(0, MAX_EVENTS), applied_event_ids: folded.applied_event_ids, omitted_events: [...new Set([...folded.omitted_events, ...fitted.metadata.omitted])], payload_bytes: candidateBytes(fitted.task, fittedMeta), mode, dependency_fingerprint: fittedMeta.dependency_fingerprint, dirty: folded.dirty };
    span?.setAttributes({ payload_bytes: result.payload_bytes, applied_event_count: result.applied_event_ids.length, omitted_event_count: result.omitted_events.length, dirty: result.dirty });
    span?.end("OK");
    return result;
  } catch (error) {
    span?.recordError(error, "CONTEXT_COMPACTION_BUILD_FAILED");
    span?.end("ERROR");
    throw error;
  }
}

export function validateCompactionCandidate(candidate: CompactionCandidate): CompactionValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  const metadata = candidate.metadata;
  if (candidate.task.compaction?.state_digest !== metadata.state_digest) errors.push("state_digest_mismatch");
  if (candidate.task.objective.trim() === "") errors.push("missing_objective");
  if (candidate.task.next_action.trim() === "") errors.push("missing_next_action");
  if (candidate.task.project.trim() === "" || candidate.task.root.trim() === "" || candidate.task.session_id.trim() === "") errors.push("invalid_scope");
  if (metadata.format !== CONTEXT_COMPACTION_FORMAT || !Number.isSafeInteger(metadata.generation) || metadata.generation < 1) errors.push("invalid_metadata_format");
  if (metadata.compiler_version.trim() === "") errors.push("missing_compiler_version");
  if (!Number.isSafeInteger(metadata.budget_bytes) || metadata.budget_bytes < 1) errors.push("invalid_budget");
  if (candidate.mode !== "incremental" && candidate.mode !== "full") errors.push("invalid_mode");
  if (candidate.source_event_ids.some((id) => safe(id, 256) === "")) errors.push("invalid_event_id");
  if (candidate.payload_bytes > metadata.budget_bytes) errors.push("budget_exceeded");
  if (metadata.parent_checkpoint_id !== null && !/^taskctx_[a-f0-9]{24}$/u.test(metadata.parent_checkpoint_id)) errors.push("invalid_parent_checkpoint");
  if (metadata.source_event_range.start !== null && metadata.source_event_range.end !== null && metadata.source_event_range.start > metadata.source_event_range.end) errors.push("invalid_event_range");
  const raw = JSON.stringify(candidate.task);
  if (/(?:api[_-]?key|authorization|bearer|private[_-]?key|password|secret|token)\s*[:=]\s*[^<\s,;]+/iu.test(raw)) errors.push("secret_detected");
  if (metadata.dependency_fingerprint === "unavailable") warnings.push("dependency_fingerprint_unavailable");
  if (candidate.omitted_events.length > 0 || candidate.dirty) warnings.push("bounded_or_out_of_scope_events_omitted");
  return { valid: errors.length === 0, errors, warnings };
}

/** Validate and publish through the existing immutable task-context sidecar. */
export function publishCompactionCheckpoint(candidate: CompactionCandidate, options: CompactionPublishOptions = {}): StoredTaskContext {
  const span = options.observability?.startSpan("context.compaction.publish", { attributes: { component: "context.compaction", operation: "publish", payload_bytes: candidate.payload_bytes } });
  try {
    const validation = validateCompactionCandidate(candidate);
    if (!validation.valid) throw new Error(`CONTEXT_COMPACTION_INVALID:${validation.errors.join(",")}`);
    if (options.coordination_fence === undefined) throw new Error("CONTEXT_COMPACTION_FENCE_REQUIRED");
    if (safe(options.coordination_fence.claim_id, 256) === "" || safe(options.coordination_fence.fencing_token, 256) === "" || !options.coordination_fence.valid()) throw new Error("CONTEXT_COMPACTION_FENCE_INVALID");
    const expected = options.expected_parent_id === undefined ? candidate.metadata.parent_checkpoint_id : options.expected_parent_id;
    const current = loadTaskContext(candidate.task, options);
  // A legacy task checkpoint without compaction metadata is still a valid
  // immutable parent. Treat its existing id as the parent so the first
  // derived checkpoint can be published without a synthetic baseline.
  const currentId = current?.state.id ?? null;
  if (currentId !== expected) throw new Error("CONTEXT_COMPACTION_STALE_PARENT");
  if (options.current_dependency_fingerprint !== undefined && options.current_dependency_fingerprint !== candidate.metadata.dependency_fingerprint) throw new Error("CONTEXT_COMPACTION_STALE_DEPENDENCY");
  const metadata: TaskContextCompactionMetadata = { ...candidate.metadata, generation: (current?.state.compaction?.generation ?? 0) + 1, parent_checkpoint_id: currentId, validation_status: "VALID" };
    const published = saveTaskContext({ ...candidate.task, compaction: metadata }, options);
    span?.setAttributes({ generation: metadata.generation, status: "published" });
    span?.end("OK");
    return published;
  } catch (error) {
    span?.recordError(error, "CONTEXT_COMPACTION_PUBLISH_FAILED");
    span?.end("ERROR");
    throw error;
  }
}

export function restoreCompactionContext(input: Pick<TaskContextInput, "project" | "root" | "session_id"> & { stateDir?: string; observability?: ObservabilityRuntime }): CompactionRestoreResult {
  const span = input.observability?.startSpan("context.compaction.restore", { attributes: { component: "context.compaction", operation: "restore" } });
  try {
    const checkpoint = loadTaskContext(input, { stateDir: input.stateDir });
    if (checkpoint === null) {
      const result = { status: "MISSING", checkpoint: null, needs_reconciliation: true, reason: "no_checkpoint" } as const;
      span?.setAttributes({ status: result.status, needs_reconciliation: true });
      span?.end("OK");
      return result;
    }
    const hasWatermark = checkpoint.state.compaction?.source_event_range.watermark !== null && checkpoint.state.compaction?.source_event_range.watermark !== undefined;
    const result = { status: checkpoint.freshness, checkpoint, needs_reconciliation: checkpoint.freshness !== "CURRENT" || !hasWatermark, reason: checkpoint.freshness === "CURRENT" ? "checkpoint_current" : checkpoint.stale_reasons.join(",") || "checkpoint_unverified" };
    span?.setAttributes({ status: result.status, needs_reconciliation: result.needs_reconciliation });
    span?.end("OK");
    return result;
  } catch (error) {
    span?.recordError(error, "CONTEXT_COMPACTION_RESTORE_FAILED");
    span?.end("ERROR");
    throw error;
  }
}

/** Merge only an explicitly scoped child result; runtime hook delivery remains host-dependent. */
export function mergeSubagentResult(task: TaskContextInput, result: { child_session_id: string; project: string; root: string; status: "COMPLETED" | "FAILED" | "UNKNOWN"; summary?: string; references?: CompactionReference[]; allowed_child_sessions?: readonly string[] }): TaskContextInput {
  if (result.project !== task.project || result.root !== task.root || safe(result.child_session_id, 256) === "") throw new Error("CONTEXT_COMPACTION_SUBAGENT_SCOPE");
  const allowed = new Set([task.session_id, ...(result.allowed_child_sessions ?? []).map((item) => safe(item, 256)).filter(Boolean)]);
  if (!allowed.has(result.child_session_id)) throw new Error("CONTEXT_COMPACTION_SUBAGENT_UNAUTHORIZED");
  if (result.status === "UNKNOWN") return task;
  const summary = safe(result.summary);
  if (!summary) return task;
  const merged = { ...task, completed_actions: [...task.completed_actions], blockers: [...task.blockers] };
  const refs = (result.references ?? []).filter((ref) => validReference(ref, task)).slice(0, 8).map((ref) => `${ref.kind}:${ref.id}[${ref.status}]`).join(", ");
  const suffix = refs === "" ? "" : ` refs=${refs}`;
  if (result.status === "COMPLETED") merged.completed_actions.push({ text: `Subagent ${result.child_session_id}: ${summary}${suffix}`, source: `subagent:${result.child_session_id}` });
  else merged.blockers.push(`Subagent ${result.child_session_id}: ${summary}${suffix}`);
  return merged;
}
