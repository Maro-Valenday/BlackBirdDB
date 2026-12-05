import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

import { createMemoryBrain } from "../memory-brain/index.ts";
import type { AcquisitionResult, MemoryAcquisitionEvent, MemoryIdentity } from "../memory-brain/contracts.ts";
import { MemoryAcquisitionLedger, type MemoryAcquisitionHostContext } from "../memory-brain/acquisition-event.ts";
import { redactCredentials } from "../core/telemetry.ts";
import type { Store } from "../core/store.ts";
import { drainMemoryOutbox } from "../core/bae-memory-outbox.ts";

export type { MemoryAcquisitionEvent } from "../memory-brain/contracts.ts";

export interface MemoryAcquisitionAdapterOptions {
  readonly identity: MemoryIdentity;
  readonly enabled: boolean;
  readonly db?: DatabaseSync;
  readonly openStore?: (path: string) => Store;
  readonly databasePath?: string;
  readonly now?: () => Date;
  readonly log?: (line: string) => void;
  readonly exchangeEnabled?: boolean;
  readonly autoCreateSchema?: boolean;
}

export interface MemoryAcquisitionAdapterResult {
  readonly accepted: boolean;
  readonly reason: string;
  readonly event_id?: string;
  readonly acquisition?: AcquisitionResult;
}

const MAX_VALUE = 160;

function bounded(value: unknown, max = MAX_VALUE): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const clean = redactCredentials(value.trim());
  return Array.from(clean).slice(0, max).join("");
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

function stableEventId(event: MemoryAcquisitionEvent): string {
  return event.event_id.trim() || `opencode_${hash(`${event.idempotency_key}:${event.timestamp}`)}`;
}

/**
 * Host adapter for OpenCode's measured tool completion events. The host owns
 * project/root/session identity; payload values are treated as observations.
 */
export class OpenCodeMemoryAcquisitionAdapter {
  private readonly options: MemoryAcquisitionAdapterOptions;
  private store: Store | null = null;
  private ledger: MemoryAcquisitionLedger | null = null;

  constructor(options: MemoryAcquisitionAdapterOptions) {
    this.options = options;
  }

  enabled(): boolean { return this.options.enabled; }

  ingest(event: MemoryAcquisitionEvent, trustedIdentity?: MemoryIdentity): MemoryAcquisitionAdapterResult {
    if (event === null || typeof event !== "object" || Array.isArray(event)) return { accepted: false, reason: "invalid_envelope" };
    if (!this.options.enabled) return { accepted: false, reason: "disabled" };
    if (event.source !== "opencode" || event.payload_type !== "tool_observation") return { accepted: false, reason: "invalid_source" };
    if (typeof event.api_version !== "string" || typeof event.source_version !== "string" || typeof event.timestamp !== "string"
      || typeof event.event_id !== "string" || typeof event.correlation_id !== "string" || typeof event.idempotency_key !== "string"
      || event.api_version !== "memory-brain.v1" || bounded(event.source_version, 40) === undefined
      || Number.isNaN(Date.parse(event.timestamp)) || event.event_id.length > 240
      || event.trusted === null || typeof event.trusted !== "object" || Array.isArray(event.trusted)) return { accepted: false, reason: "invalid_envelope" };
    if (trustedIdentity === undefined || trustedIdentity.project !== this.options.identity.project || trustedIdentity.root !== this.options.identity.root || trustedIdentity.session.trim() === "") {
      return { accepted: false, reason: "trusted_identity_required" };
    }
    if (event.trusted.project !== trustedIdentity.project || event.trusted.root !== trustedIdentity.root || event.trusted.session !== trustedIdentity.session) {
      return { accepted: false, reason: "trusted_identity_mismatch" };
    }
    const eventId = stableEventId(event);
    try {
      const db = this.options.db ?? this.ensureStore()?.db;
      if (db === undefined) return { accepted: false, reason: "database_unavailable", event_id: eventId };
      // Host adapters must never mutate schema implicitly. Disposable callers
      // may opt in explicitly with autoCreateSchema:true.
      const autoCreateSchema = this.options.autoCreateSchema === true;
      this.ledger ??= new MemoryAcquisitionLedger(db, { autoCreateSchema });
      const context: MemoryAcquisitionHostContext = {
        // The callback supplies the host-derived identity. The event's trusted
        // object is only a consistency check and can never select a session.
        identity: trustedIdentity,
        adapter: "opencode-plugin",
        source: "opencode",
        source_version: event.source_version,
        consumer: "memory-brain",
        origin_brain: "host",
      };
      const receipt = this.ledger.ingest(event, context, (memoryEvent) => {
        const brain = createMemoryBrain({ db, identity: context.identity });
        try { return brain.acquire(memoryEvent); } finally { brain.stop(); }
      });
      if (this.options.exchangeEnabled === true) {
        try { drainMemoryOutbox(db, trustedIdentity, { limit: 8, autoCreateSchema }); } catch { /* pending exchange is retried on the next host event */ }
      }
      const accepted = receipt.status === "ACQUIRED" || receipt.status === "FILTERED";
      if (!accepted) this.options.log?.(`BLACKBIRDB_MEMORY_ACQUISITION_ERROR source=opencode event=${eventId.slice(0, 120)} correlation=${bounded(event.correlation_id, 120) ?? "unknown"} reason=${bounded(receipt.reason, 96) ?? "acquisition_failed"}`);
      return { accepted, reason: receipt.reason, event_id: eventId, acquisition: receipt.result ?? undefined };
    } catch (error) {
      const reason = error instanceof Error ? error.message.split(/[\r\n]/u, 1)[0].slice(0, 96) : "acquisition_failed";
      this.options.log?.(`BLACKBIRDB_MEMORY_ACQUISITION_ERROR source=opencode event=${eventId.slice(0, 120)} correlation=${bounded(event.correlation_id, 120) ?? "unknown"} reason=${reason}`);
      return { accepted: false, reason: "acquisition_failed", event_id: eventId };
    }
  }

  close(): void {
    if (this.options.db !== undefined) return;
    try { this.store?.close(); } catch { /* fail-open cleanup */ }
    this.store = null;
    this.ledger = null;
  }

  private ensureStore(): Store | null {
    if (this.store !== null) return this.store;
    if (this.options.openStore === undefined || this.options.databasePath === undefined) return null;
    // Acquisition is auxiliary and must never create a database as a side effect
    // of an enabled host plugin. Existing regular files are the only writable
    // targets accepted here; injected handles remain supported above.
    try {
      const stat = lstatSync(this.options.databasePath);
      if (!stat.isFile() || stat.isSymbolicLink()) return null;
    } catch {
      return null;
    }
    try {
      this.store = this.options.openStore(this.options.databasePath);
      return this.store;
    } catch (error) {
      this.options.log?.("BLACKBIRDB_MEMORY_ACQUISITION_STORE_ERROR reason=store_open_failed");
      return null;
    }
  }
}

export function opencodeMemoryAcquisitionEnabled(env: Record<string, string | undefined>): boolean {
  const value = env.BBDB_MEMORY_BRAIN_ACQUISITION?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "on" || value === "yes";
}
