import type { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";
import { createHash } from "node:crypto";
import { acquireMemory, type AcquisitionStageTiming, type AcquisitionTimingSink } from "./acquisition.ts";
import { consolidateMemory } from "./consolidation.ts";
import { deliverMemory, planMemoryDelivery } from "./delivery.ts";
import type { AcquisitionResult, ConsolidationReport, MemoryBrainHealth, MemoryBrainLifecycle, MemoryDeliveryResult, MemoryEvent, MemoryIdentity, MemoryRetrievalRequest } from "./contracts.ts";
import { retrieveMemory, type MemoryRetrievalResult } from "./retrieval.ts";
import { acceptExperienceEvent } from "./experience-adapter.ts";
import type { ExperienceObservation, ExperienceOutcome } from "./contracts.ts";
import { recordAcquisitionTrace } from "./acquisition-observability.ts";

export class MemoryBrainCore {
  readonly identity: MemoryIdentity;
  private state: MemoryBrainLifecycle = "created";
  private readonly db: DatabaseSync | null;

  constructor(identityOrOptions: MemoryIdentity | { identity: MemoryIdentity; db?: DatabaseSync | null; enabled?: boolean; includeGlobal?: boolean; allowGlobal?: boolean }, db?: DatabaseSync | null) {
    const options = "identity" in identityOrOptions ? identityOrOptions : { identity: identityOrOptions, db };
    this.identity = { project: options.identity.project.trim(), root: options.identity.root.trim(), session: options.identity.session.trim() };
    if (!this.identity.project || !this.identity.root || !this.identity.session) throw new TypeError("MEMORY_IDENTITY_INVALID");
    this.db = options.db ?? null;
  }

  start(): this { if (this.state === "failed") throw new Error("MEMORY_BRAIN_FAILED"); this.state = "running"; return this; }
  stop(): void { this.state = "stopped"; }
  shutdown(): void { this.stop(); }
  ready(): boolean { return this.state === "running"; }
  lifecycle(): MemoryBrainLifecycle { return this.state; }
  health(): MemoryBrainHealth {
    return { lifecycle: this.state, storage_available: this.db !== null, experience_available: false };
  }

  acquire(event: MemoryEvent, options: { persistCanonical?: boolean } = {}): AcquisitionResult {
    if (!this.ready()) throw new Error("MEMORY_BRAIN_NOT_RUNNING");
    if (this.db === null) return { candidate: null, candidateStored: false, canonical: null, disposition: "REVIEW", reason: "database_unavailable" };
    // Validation failures belong to the caller and must not poison the brain
    // lifecycle; storage failures are surfaced to the host for fail-open handling.
    const stageTimings = new Map<string, { startedAtMs: number; finishedAtMs?: number }>();
    const clockMs = (): number => performance.timeOrigin + performance.now();
    const timing: AcquisitionTimingSink = {
      start: (stage) => stageTimings.set(stage, { startedAtMs: clockMs() }),
      finish: (stage) => {
        const current = stageTimings.get(stage);
        if (current !== undefined) current.finishedAtMs = clockMs();
      },
    };
    const startedAt = performance.now();
    try {
      const result = acquireMemory(this.db, this.identity, event, { ...options, timing });
      recordAcquisitionTrace(this.db, this.identity, event, result, undefined, {
        durationMs: performance.now() - startedAt,
        stageTimings: toStageTimings(stageTimings),
      });
      return result;
    } catch (error) {
      const fallback: AcquisitionResult = { candidate: null, candidateStored: false, canonical: null, disposition: "REVIEW", reason: "acquisition_failed" };
      recordAcquisitionTrace(this.db, this.identity, event, fallback, error, {
        durationMs: performance.now() - startedAt,
        stageTimings: toStageTimings(stageTimings),
      });
      throw error;
    }
  }

  acceptExperience(event: ExperienceObservation | ExperienceOutcome, options: { persistCanonical?: boolean } = {}): AcquisitionResult {
    if (!this.ready()) throw new Error("MEMORY_BRAIN_NOT_RUNNING");
    if (this.db === null) return { candidate: null, candidateStored: false, canonical: null, disposition: "REVIEW", reason: "database_unavailable" };
    const evidenceReference = event.evidenceRefs?.find((value) => typeof value === "string" && value.trim() !== "");
    const memoryEvent = {
      text: event.text,
      source: "experience" as const,
      project: this.identity.project,
      root: this.identity.root,
      session: this.identity.session,
      ...(evidenceReference === undefined ? {} : { evidence: { source: "experience" as const, reference: evidenceReference } }),
      metadata: { outcome: event.outcome, correlation_id: `experience:${this.identity.session}:${createHash("sha256").update(event.text).digest("hex").slice(0, 16)}` },
    };
    const stageTimings = new Map<string, { startedAtMs: number; finishedAtMs?: number }>();
    const clockMs = (): number => performance.timeOrigin + performance.now();
    const timing: AcquisitionTimingSink = {
      start: (stage) => stageTimings.set(stage, { startedAtMs: clockMs() }),
      finish: (stage) => {
        const current = stageTimings.get(stage);
        if (current !== undefined) current.finishedAtMs = clockMs();
      },
    };
    const startedAt = performance.now();
    try {
      const result = acceptExperienceEvent(this.db, this.identity, event, { ...options, timing });
      recordAcquisitionTrace(this.db, this.identity, memoryEvent, result, undefined, {
        durationMs: performance.now() - startedAt,
        stageTimings: toStageTimings(stageTimings),
      });
      return result;
    } catch (error) {
      const fallback: AcquisitionResult = { candidate: null, candidateStored: false, canonical: null, disposition: "REVIEW", reason: "experience_acquisition_failed" };
      recordAcquisitionTrace(this.db, this.identity, memoryEvent, fallback, error, {
        durationMs: performance.now() - startedAt,
        stageTimings: toStageTimings(stageTimings),
      });
      throw error;
    }
  }

  retrieve(request: Omit<MemoryRetrievalRequest, "identity">): MemoryRetrievalResult {
    if (!this.ready()) throw new Error("MEMORY_BRAIN_NOT_RUNNING");
    if (this.db === null) return { records: [], diagnostics: ["database_unavailable"] };
    try { return retrieveMemory(this.db, { ...request, identity: this.identity }); }
    catch { return { records: [], diagnostics: ["retrieval_unavailable"] }; }
  }

  planDelivery(query: string, options: Parameters<typeof planMemoryDelivery>[2] = {}) { return planMemoryDelivery(this.identity, query, options); }
  deliver(query: string, options: Parameters<typeof planMemoryDelivery>[2] = {}): MemoryDeliveryResult { return deliverMemory(this.db, this.planDelivery(query, options)); }
  consolidate(limit = 200): ConsolidationReport { if (!this.ready()) throw new Error("MEMORY_BRAIN_NOT_RUNNING"); return this.db === null ? { scanned: 0, duplicates: [], conflicts: [], stale: [], preservedEvidence: true } : consolidateMemory(this.db, this.identity, limit); }
}

function toStageTimings(input: Map<string, { startedAtMs: number; finishedAtMs?: number }>): ReadonlyMap<string, AcquisitionStageTiming> {
  const output = new Map<string, AcquisitionStageTiming>();
  for (const [stage, timing] of input) {
    const finishedAtMs = timing.finishedAtMs ?? timing.startedAtMs;
    output.set(stage, {
      startedAt: new Date(timing.startedAtMs).toISOString(),
      finishedAt: new Date(finishedAtMs).toISOString(),
      durationMs: Math.max(0, finishedAtMs - timing.startedAtMs),
    });
  }
  return output;
}
