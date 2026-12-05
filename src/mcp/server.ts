/**
 * MCP stdio server: JSON-RPC 2.0 over newline-delimited JSON (SPEC.md §6).
 *
 * Transport rules that are not negotiable here:
 *
 *  - **stdout carries protocol messages and nothing else.** One stray
 *    `console.log` corrupts the stream, so the only write to stdout in this
 *    process is `writeLine`, and `guardStdout` additionally rebinds the console
 *    methods onto stderr so an accidental log inside any dependency degrades to
 *    a diagnostic instead of a corrupt frame.
 *  - **A tool failure is a tool result, not a JSON-RPC error.** `isError: true`
 *    is how the agent learns that a memory operation did not happen
 *    (SPEC 9 item 15). JSON-RPC errors are reserved for protocol
 *    violations: unparsable line, malformed envelope, unknown method, missing
 *    `params.name`.
 *  - **Start-up is lazy.** The SQLite handle is opened on the first tool call, so
 *    `initialize` always succeeds even when storage is broken, and OpenCode
 *    keeps working when memory does not.
 *  - **Notifications get no response**, and dispatch is synchronous
 *    (`node:sqlite` is synchronous), so responses come back in request order
 *    with no interleaving.
 */

import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { realpathSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import type { EventEmitter } from "node:events";
import type { DatabaseSync } from "node:sqlite";

import { BlackBirdError, dbPathFromEnv, openStore, type Store } from "../core/store.ts";
import { openCoordinationStore, type CoordinationStore } from "../core/coordination-store.ts";
import { openCoordinationPlaneStore, type CoordinationPlaneStore } from "../core/coordination-plane-store.ts";
import { isPlainObject } from "../core/text.ts";
import type { ObservabilityRecorder } from "../core/observability.ts";
import { createRuntimeTraceRecorder, type RuntimeTraceRecorder } from "../core/runtime-trace.ts";
import { createObservabilityRuntime, type ObservabilityRuntime } from "../core/observability-runtime.ts";
import type { RuntimeProvenanceDiagnostic, RuntimeProvenanceEnvelope } from "../core/runtime-provenance.ts";
import { openExperienceStore, type ExperienceStore } from "../core/experience.ts";
import { openAiPanicStore, type AgentDispatchAdapter, type AiPanicStore } from "../core/ai-panic.ts";
import { createOpenCodeDispatchAdapterFromEnv } from "../core/opencode-dispatch.ts";
import { BaeMemoryBridge, BaeMemoryOutbox } from "../core/bae-memory-outbox.ts";
import { diagnosticInjectedOpenersAllowed, diagnosticModeEnabled, diagnosticWritesAllowed, guardDiagnosticPath } from "../core/diagnostic-isolation.ts";
import { createMemoryBrain } from "../memory-brain/index.ts";
import { MemoryAcquisitionWorker } from "../memory-runtime/acquisition-worker.ts";
import {
  isAgentRuntimeTestHarness,
  reconcileDiscoveredAgentRuns,
  type AgentRuntimeStartupOptions,
  type AgentRuntimeStartupResult,
} from "../core/agent-runtime-startup.ts";
import {
  callTool,
  deriveProject,
  listTools,
  type ExperienceMemoryPublisher,
  type ToolContext,
  type ToolResult,
} from "./tools.ts";

export const SERVER_NAME = "blackbirddb";
/**
 * The version this server advertises in `serverInfo`.
 *
 * R3c-I2. The comment here used to read "Kept in step with package.json
 * `version`; read at build time, not at runtime" - a promise made in prose, which
 * nothing could fail a build on, and 0.1.0 outlived a phase that changed a dozen
 * behaviours. The promise is now an ASSERTION:
 * tests/integration-2.test.ts reads package.json off disk at test time and
 * compares. Do not retype the number anywhere else; that is what drifted.
 */
export const SERVER_VERSION = "0.3.0";

/** The MCP revision this server is written against. */
export const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

/** Revisions this server implements. Anything else is served at the default. */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = [
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
];

/** The request-metadata key OpenCode sends the session id under. */
export const SESSION_ID_META_KEY = "ai.opencode/sessionID";

export const RPC_PARSE_ERROR = -32700;
export const RPC_INVALID_REQUEST = -32600;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;
export const RPC_INTERNAL_ERROR = -32603;

/** JSON-RPC envelope violation that is not attributable to a tool. */
class ProtocolError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = "ProtocolError";
    this.code = code;
  }
}

type JsonRpcId = string | number | null;
type JsonRpcIdOrUndefined = JsonRpcId | undefined;

/* -------------------------------------------------------------------------- */
/* Protocol negotiation                                                       */
/* -------------------------------------------------------------------------- */

export interface Negotiation {
  /** The version to answer `initialize` with. */
  version: string;
  /** True when the client's version is implemented as-is. */
  exact: boolean;
  /** What the client asked for, verbatim; null when it asked for nothing. */
  requested: string | null;
}

/**
 * Negotiate the protocol revision.
 *
 * A version this server implements is echoed back. Anything else - a newer
 * client, a typo, or no version at all - is answered with this server's own
 * default instead of an error: refusing to initialize would make the memory
 * server the one component that breaks a newer OpenCode (SPEC 9 item 15 -
 * "MCP failure does not break the session"). `exact` is reported so the downgrade is
 * than silent.
 */
export function negotiateProtocolVersion(requested: unknown): Negotiation {
  if (typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) {
    return { version: requested, exact: true, requested };
  }
  return {
    version: DEFAULT_PROTOCOL_VERSION,
    exact: false,
    requested: typeof requested === "string" ? requested : null,
  };
}

/* -------------------------------------------------------------------------- */
/* Envelopes                                                                  */
/* -------------------------------------------------------------------------- */

function successResponse(id: JsonRpcId, result: unknown): Record<string, unknown> {
  return { jsonrpc: "2.0", id, result };
}

function errorResponse(id: JsonRpcId, code: number, message: string, data?: unknown): Record<string, unknown> {
  const error: Record<string, unknown> = { code, message };
  if (data !== undefined) error["data"] = data;
  return { jsonrpc: "2.0", id, error };
}

export interface ServerDeps {
  /** Environment snapshot for this server instance; defaults to process.env. */
  env?: Readonly<Record<string, string | undefined>> | undefined;
  /** Opens the store. Injected so tests can supply a temp database. */
  openStore?: (() => Store) | undefined;
  /** Project of the calling session; defaults to deriveProject(). */
  defaultProject?: string | undefined;
  /** Server-owned working root used by coordination identity derivation. */
  root?: string | undefined;
  /** Diagnostics sink; defaults to stderr. */
  log?: ((line: string) => void) | undefined;
  /** Clock for derived timestamps. */
  now?: (() => Date) | undefined;
  /** Optional legacy local observer. Omitted means no sidecar telemetry is opened. */
  observability?: ObservabilityRecorder | null | undefined;
  /** Primary-database runtime trace recorder. Omitted means lazy best-effort creation. */
  runtimeTrace?: RuntimeTraceRecorder | null | undefined;
  /** Optional OpenTelemetry-shaped runtime observer; disabled unless enabled by env/injection. */
  runtimeObservability?: ObservabilityRuntime | null | undefined;
  /** Opens the experience store lazily; injected for isolated tests. */
  openExperienceStore?: ((root?: string) => ExperienceStore) | undefined;
  /** Opens the AI Panic control store lazily; injected for isolated tests. */
  openAiPanicStore?: ((project?: string) => AiPanicStore) | undefined;
  /**
   * Use the primary BLACKBIRD_DB for experience and AI Panic tables. This is
   * the default Lite/UI distribution path; set false only for legacy sidecars.
   */
  primarySubsystemStores?: boolean | undefined;
  /** Opens the shared coordination plane lazily. */
  openCoordinationStore?: (() => CoordinationStore) | undefined;
  /** Opens the opt-in coordination control plane lazily. */
  openCoordinationPlaneStore?: (() => CoordinationPlaneStore) | undefined;
  /** Trusted host session identity; never read from MCP request metadata. */
  trustedHostSessionId?: string | null | undefined;
  /** Permit MCP session metadata as an owner identity only for a trusted transport. */
  trustTransportSessionMetadata?: boolean | undefined;
  /** Optional host-owned dispatch bridge. Omitted means dispatch remains BLOCKED. */
  aiPanicDispatcher?: AgentDispatchAdapter | undefined;
  /** Optional host-owned Experience -> Memory publisher for disposable/runtime tests. */
  experienceMemoryPublisher?: ExperienceMemoryPublisher | undefined;
  /** Test seam for local agent reconciliation; production uses bounded Windows discovery. */
  agentRuntimeStartup?: ((db: DatabaseSync, options: AgentRuntimeStartupOptions) => Promise<AgentRuntimeStartupResult>) | undefined;
}

export interface Server {
  /** Handle one line of input; returns the response line, or null for silence. */
  handleLine(line: string): string | null;
  /** Handle one parsed message (or a JSON-RPC batch); null means no response. */
  handleMessage(message: unknown): string | null;
  /** Close the SQLite handle if one was opened. Idempotent. */
  close(): void;
  /** Close resources and await the bounded telemetry flush when the host supports async shutdown. */
  closeAsync(): Promise<void>;
  /** False once the store has been opened and closed. */
  isStoreOpen(): boolean;
  /** True after a `notifications/initialized` has been seen. */
  isInitialized(): boolean;
}

const defaultLog = (line: string): void => {
  process.stderr.write(`${line}\n`);
};

const MAX_EXPERIENCE_STORE_HANDLES = 8;

function validHostSessionId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value.trim();
  return id === "" || id.length > 200 || id.includes("\0") ? null : id;
}

function canonicalDatabaseIdentity(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    try { return realpathSync(path); } catch { return null; }
  }
}

export function codexSessionIdFromEnvironment(env: Record<string, string | undefined>): string | null {
  return validHostSessionId(env.CODEX_SESSION_ID);
}

/**
 * Build the protocol layer. It has no side effects beyond opening the store on
 * demand: the caller decides where the returned lines go, which is what makes
 * the whole framing testable without a child process.
 */
export function createServer(deps: ServerDeps = {}): Server {
  const log = deps.log ?? defaultLog;
  const runtimeEnv: Record<string, string | undefined> = { ...(deps.env ?? process.env) };
  const diagnosticProfile = diagnosticModeEnabled(runtimeEnv)
    ? guardDiagnosticPath({ env: runtimeEnv, path: runtimeEnv.BLACKBIRD_DB })
    : null;
  const diagnosticWrites = diagnosticWritesAllowed(runtimeEnv);
  const diagnosticInjectedOpeners = diagnosticInjectedOpenersAllowed(runtimeEnv);
  if (diagnosticModeEnabled(runtimeEnv)) {
    if (diagnosticProfile === null) throw new Error("DIAGNOSTIC_PROFILE_INCOMPLETE");
    runtimeEnv.BLACKBIRD_DB = diagnosticProfile.path;
  }
  const defaultProject = deps.defaultProject ?? deriveProject();
  const defaultRoot = resolvePath(deps.root ?? process.cwd());
  if (diagnosticProfile !== null && deps.openStore !== undefined && !diagnosticInjectedOpeners) {
    throw new Error("DIAGNOSTIC_INJECTED_OPENER_NOT_ATTESTED");
  }
  const opener = deps.openStore === undefined
    ? ((): Store => openStore({ env: runtimeEnv, cwd: defaultRoot, path: runtimeEnv.BLACKBIRD_DB, readonly: diagnosticProfile !== null && !diagnosticWrites, observability: runtimeObservability }))
    : ((): Store => {
      const candidate = deps.openStore!();
      if (diagnosticProfile !== null) {
        try {
          guardDiagnosticPath({ env: runtimeEnv, path: candidate.path, readonly: candidate.readonly });
        } catch (error) {
          try { candidate.close(); } catch { /* fail closed even if cleanup fails */ }
          throw error;
        }
      }
      return candidate;
    });
  let store: Store | null = null;
  let memoryAcquisitionWorker: MemoryAcquisitionWorker | null = null;
  let agentRuntimeStartupScheduled = false;
  // Runtime tracing belongs to the primary DB. The older sidecar recorder is
  // retained only for callers that explicitly inject it (for compatibility
  // labs); normal Lite/MCP startup must not create a second telemetry file.
  const observability = diagnosticProfile !== null && !diagnosticWrites ? null : deps.observability ?? null;
  const primarySubsystemStores = deps.primarySubsystemStores
    ?? runtimeEnv.BBDB_LEGACY_SIDECAR_STORES !== "true";
  const primaryPath = (): string => store?.path ?? dbPathFromEnv(runtimeEnv, defaultRoot);
  const aiPanicDispatcher = deps.aiPanicDispatcher ?? (() => {
    // OpenCode dispatch is opt-in. A missing or invalid host configuration
    // stays fail-closed instead of making the MCP server unavailable.
    if (diagnosticProfile !== null || runtimeEnv.BLACKBIRD_OPENCODE_DISPATCH !== "true") return undefined;
    try {
      return createOpenCodeDispatchAdapterFromEnv({ env: runtimeEnv });
    } catch (error) {
      log(`[blackbirddb] AI Panic OpenCode dispatcher unavailable: ${error instanceof Error ? error.message : "CONFIG_INVALID"}`);
      return undefined;
    }
  })();
  const experienceOpener = diagnosticProfile !== null && !diagnosticWrites
    ? (() => { throw new Error("DIAGNOSTIC_AUXILIARY_STORE_BLOCKED"); })
    : deps.openExperienceStore ?? ((root?: string) => openExperienceStore({
    root,
    path: primarySubsystemStores ? primaryPath() : undefined,
    env: runtimeEnv,
    cwd: defaultRoot,
    allowPrimary: primarySubsystemStores,
  }));
  const aiPanicOpener = diagnosticProfile !== null && !diagnosticWrites
    ? (() => { throw new Error("DIAGNOSTIC_AUXILIARY_STORE_BLOCKED"); })
    : deps.openAiPanicStore ?? (() => openAiPanicStore({
    path: primarySubsystemStores ? primaryPath() : undefined,
    env: runtimeEnv,
    cwd: defaultRoot,
    dispatcher: aiPanicDispatcher,
    allowPrimary: primarySubsystemStores,
  }));

  let runtimeTrace: RuntimeTraceRecorder | null = diagnosticProfile !== null && !diagnosticWrites ? null : deps.runtimeTrace ?? null;
  // A server can serve requests for more than one indexed root. Keep a
  // separate lazy handle per root so a later request cannot reuse a store
  // that was opened without that root's containment check.
  const experienceStores = new Map<string, ExperienceStore>();
  let aiPanicStore: AiPanicStore | null = null;
  let coordinationStore: CoordinationStore | null = null;
  let coordinationPlaneStore: CoordinationPlaneStore | null = null;
  const experienceMemoryBridges = new Map<string, BaeMemoryBridge>();
  const experienceMemoryCores = new Map<string, ReturnType<typeof createMemoryBrain>>();
  const coordinationOpener = diagnosticProfile !== null && !diagnosticWrites
    ? (() => { throw new Error("DIAGNOSTIC_AUXILIARY_STORE_BLOCKED"); })
    : deps.openCoordinationStore ?? (() => openCoordinationStore({ env: runtimeEnv, cwd: defaultRoot, observability: runtimeObservability }));
  const coordinationPlaneOpener = diagnosticProfile !== null && !diagnosticWrites
    ? (() => { throw new Error("DIAGNOSTIC_AUXILIARY_STORE_BLOCKED"); })
    : deps.openCoordinationPlaneStore ?? (() => openCoordinationPlaneStore({ env: runtimeEnv, cwd: defaultRoot }));
  // The server-bound ID wins; metadata is used only on a trusted transport.
  // Missing identity stays unattributed instead of receiving a generated ID.
  const coordinationSessionId = validHostSessionId(deps.trustedHostSessionId);

  const truthy = (value: string | undefined): boolean => value !== undefined && ["1", "true", "on", "yes"].includes(value.trim().toLowerCase());
  const experienceMemoryEnabled = (): boolean => truthy(runtimeEnv.BBDB_MEMORY_BRAIN) && truthy(runtimeEnv.BBDB_EXPERIENCE_MEMORY_BRAIN);
  // The durable Memory Brain consumer must continue draining already-published
  // events when Experience Brain is disabled or unavailable. Experience
  // publishing remains separately gated by experienceMemoryEnabled().
  const memoryAcquisitionWorkerEnabled = (): boolean => truthy(runtimeEnv.BBDB_MEMORY_BRAIN_WORKER) && truthy(runtimeEnv.BBDB_MEMORY_BRAIN);
  const experienceMemory = (trustedSession: string | null): ExperienceMemoryPublisher | undefined => {
    if (diagnosticProfile !== null && !diagnosticWrites) return undefined;
    if (deps.experienceMemoryPublisher !== undefined) return deps.experienceMemoryPublisher;
    if (!experienceMemoryEnabled() || trustedSession === null) return undefined;
    try {
      const primary = db();
      let bridge = experienceMemoryBridges.get(trustedSession);
      if (bridge === undefined) {
        const identity = { project: defaultProject, root: defaultRoot, session: trustedSession };
        const core = createMemoryBrain({ db: primary, identity });
        bridge = new BaeMemoryBridge({
          outbox: new BaeMemoryOutbox(primary, { autoCreateSchema: false }),
          identity,
          core,
          coreForEvent: (eventIdentity) => createMemoryBrain({ db: primary, identity: eventIdentity }),
        });
        experienceMemoryCores.set(trustedSession, core);
        experienceMemoryBridges.set(trustedSession, bridge);
      }
      try {
        bridge.recover();
        bridge.drain({ limit: 8, allowSessionRecovery: true });
      } catch { /* durable exchange remains pending and is retried by the next host lifecycle */ }
      return (input) => {
        const normalizeRoot = (value: string): string => {
          const resolved = resolvePath(value).replace(/\\/gu, "/").replace(/\/$/u, "");
          return process.platform === "win32" ? resolved.toLocaleLowerCase("en-US") : resolved;
        };
        if (input.project.trim() !== defaultProject.trim() || normalizeRoot(input.root) !== normalizeRoot(defaultRoot)) {
          return { status: "UNATTRIBUTED", reason: "experience publication scope does not match the trusted server identity" };
        }
        const refs = [...new Set(input.evidenceRefs.filter((ref): ref is string => typeof ref === "string" && ref.trim() !== ""))].slice(0, 16);
        const outcome = input.outcome;
        const event = bridge!.publishExperienceOutcome({
          outcomeId: typeof outcome.outcome_id === "string" ? outcome.outcome_id : undefined,
          traceId: typeof outcome.trace_id === "string" ? outcome.trace_id : undefined,
          strategy: typeof outcome.strategy === "string" ? outcome.strategy : undefined,
          outcome: typeof outcome.outcome === "string" ? outcome.outcome : undefined,
          sourceRef: typeof outcome.outcome_id === "string" ? outcome.outcome_id : undefined,
          evidenceRefs: refs,
          correlationId: typeof outcome.trace_id === "string" ? outcome.trace_id : undefined,
        });
        let delivery = { delivered: 0, retried: 0, quarantined: 0 };
        try { delivery = bridge!.drain({ limit: 8, allowSessionRecovery: true }); } catch { /* publish is durable even when delivery is temporarily unavailable */ }
        return {
          status: event.status === "DELIVERED" ? "DUPLICATE" : "ENQUEUED",
          eventId: event.eventId,
          reason: `outbox=${event.status.toLowerCase()};delivered=${delivery.delivered};retried=${delivery.retried};quarantined=${delivery.quarantined}`,
        };
      };
    } catch {
      return undefined;
    }
  };
  const trustTransportSessionMetadata = deps.trustTransportSessionMetadata === true;
  const closeExperienceStoreIfUnused = (candidate: ExperienceStore): void => {
    for (const current of experienceStores.values()) {
      if (current === candidate) return;
    }
    if (candidate.isOpen()) {
      candidate.close();
      log("[blackbirddb] experience store evicted");
    }
  };
  let storeError: string | null = null;
  let initialized = false;
  let closed = false;
  let runtimeShutdown: Promise<void> | null = null;

  const mcpProvenance = (meta: unknown): RuntimeProvenanceEnvelope => {
    const metadataSessionId = sessionIdFromMeta(meta);
    const metadataTurnId = isPlainObject(meta) ? validHostSessionId(meta["turn_id"] ?? meta["turnId"]) : null;
    const metadataToolUseId = isPlainObject(meta) ? validHostSessionId(meta["tool_use_id"] ?? meta["toolUseId"]) : null;
    const diagnostics: RuntimeProvenanceDiagnostic[] = [];
    if (coordinationSessionId !== null && metadataSessionId !== null && coordinationSessionId !== metadataSessionId) {
      diagnostics.push("HOST_INPUT_MISMATCH");
    }
    const canaryRunId = validHostSessionId(process.env.BBDB_CANARY_RUN_ID);
    const databaseIdentity = canonicalDatabaseIdentity(primaryPath());
    if (databaseIdentity === null) {
      diagnostics.push("UNKNOWN_PROCESS_IDENTITY", "DB_IDENTITY_MISMATCH");
    }
    return {
      origin_kind: "MCP",
      environment_class: canaryRunId === null ? "RUNTIME" : "LIVE_CANARY",
      attestation_level: "PROCESS_BOUND",
      attestation_method: "mcp-server-process",
      attestation_reference: `pid:${process.pid}`,
      run_id: canaryRunId,
      session_id: metadataSessionId,
      turn_id: metadataTurnId,
      tool_use_id: metadataToolUseId,
      process_id: String(process.pid),
      parent_process_id: typeof process.ppid === "number" ? String(process.ppid) : null,
      workspace_id: defaultRoot,
      project_id: defaultProject,
      canonical_root: defaultRoot,
      database_identity: databaseIdentity,
      database_role: canaryRunId === null ? "PRIMARY" : "CANARY",
      source_event_id: null,
      captured_at: (deps.now?.() ?? new Date()).toISOString(),
      diagnostics,
    } as RuntimeProvenanceEnvelope;
  };

  const db = (): DatabaseSync => {
    if (closed) {
      throw new BlackBirdError("STORE_CLOSED", "the memory store has been shut down and cannot serve requests");
    }
    if (store !== null) return store.db;
    try {
      store = opener();
      storeError = null;
      log(`[blackbirddb] store opened at ${store.path}`);
      // A diagnostic profile may run the durable worker only when its path is
      // explicitly disposable and writes are allowed. Read-only diagnostic
      // profiles remain worker-free and cannot mutate any database.
      if (memoryAcquisitionWorkerEnabled() && (diagnosticProfile === null || diagnosticWrites)) {
        try {
          const workerIdentity = {
            project: defaultProject,
            root: defaultRoot,
            session: coordinationSessionId ?? `mcp:${process.pid}`,
          };
          memoryAcquisitionWorker = new MemoryAcquisitionWorker({
            db: store.db,
            identity: workerIdentity,
            databasePath: store.path,
            logger: (event) => {
              const counts = event.delivered === undefined
                ? ""
                : ` delivered=${event.delivered} retried=${event.retried ?? 0} quarantined=${event.quarantined ?? 0}`;
              log(`[blackbirddb] memory-worker ${event.event} worker=${event.worker_id}${event.correlation_id === undefined ? "" : ` correlation=${event.correlation_id}`}${counts}`);
            },
          });
          const initial = memoryAcquisitionWorker.runOnce();
          if (initial.status === "FAILED") log(`[blackbirddb] memory-worker initial cycle failed correlation=${initial.correlationId}`);
          memoryAcquisitionWorker.start();
        } catch (error) {
          const reason = error instanceof Error ? error.message.split(/[\r\n]/u, 1)[0].slice(0, 120) : "MEMORY_WORKER_START_FAILED";
          log(`[blackbirddb] memory-worker unavailable reason=${reason}`);
          memoryAcquisitionWorker = null;
        }
      }
      if (!agentRuntimeStartupScheduled) {
        agentRuntimeStartupScheduled = true;
        const startup = deps.agentRuntimeStartup ?? reconcileDiscoveredAgentRuns;
        if (deps.agentRuntimeStartup !== undefined || (process.platform === "win32" && !isAgentRuntimeTestHarness(runtimeEnv))) {
          const openedStore = store;
          void startup(openedStore.db, {
            platform: process.platform,
            env: runtimeEnv,
            shouldContinue: () => !closed && store === openedStore && openedStore.isOpen(),
          }).then((result) => {
            if (result.status === "RECONCILED") {
              log(`[blackbirddb] agent registry startup reconciled discovered=${result.discovered} checked=${result.checked} running=${result.running} interrupted=${result.interrupted} unknown=${result.unknown}`);
            }
          }).catch((error: unknown) => {
            log(`[blackbirddb] agent registry startup skipped: ${error instanceof Error ? error.name : "DISCOVERY_FAILED"}`);
          });
        }
      }
      return store.db;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      storeError = message;
      throw new BlackBirdError(
        "STORE_UNAVAILABLE",
        `memory storage is unavailable, so nothing was written or read: ${message}`,
        { expected_path: dbPathFromEnv() },
      );
    }
  };

  const runtime = (): RuntimeTraceRecorder | undefined => {
    // A strict diagnostic profile must not even construct the recorder.  The
    // primary handle is query-only in this mode, but recorder construction
    // still prepares an INSERT statement and would leave a misleading
    // telemetry path in a supposedly read-only diagnostic process.
    if (diagnosticProfile !== null && !diagnosticWrites) return undefined;
    if (runtimeTrace !== null) return runtimeTrace;
    try {
      // Runtime trace is deliberately attached to the primary handle. A
      // missing/old schema is reported by the core operation and never turns
      // telemetry setup into a second database or a request failure.
      runtimeTrace = createRuntimeTraceRecorder(db());
      return runtimeTrace;
    } catch {
      return undefined;
    }
  };
  // Existing runtime_trace_events remains the canonical primary trace. The
  // runtime observer is intentionally in-process/export-only here so a single
  // MCP call cannot create duplicate primary trace rows.
  const runtimeObservability = deps.runtimeObservability ?? createObservabilityRuntime({ env: runtimeEnv });

  /**
   * Record the protocol lifecycle around the existing synchronous dispatcher.
   * The helper deliberately accepts only scalar, protocol-safe attributes and
   * never captures params, tool arguments or response bodies.  A valid
   * traceparent is used as the remote parent; the tools/call path removes that
   * field before invoking callTool so its real mcp.call span becomes a child of
   * the lifecycle span through AsyncLocalStorage.
   */
  const lifecycleSpan = (name: string, params: Record<string, unknown> | undefined, id: JsonRpcIdOrUndefined, attributes: Record<string, unknown> = {}) => {
    const meta = params !== undefined && isPlainObject(params["_meta"]) ? params["_meta"] as Record<string, unknown> : undefined;
    const traceparent = meta !== undefined && typeof meta.traceparent === "string" ? meta.traceparent : undefined;
    const context = {
      request_id: id === undefined || id === null ? undefined : String(id),
      session_id: sessionIdFromMeta(meta),
      project_id: defaultProject,
    };
    return runtimeObservability.startSpan(name, {
      traceparent,
      context,
      attributes: { component: "integration.mcp", transport: "stdio", server: SERVER_NAME, ...attributes },
    });
  };

  const runLifecycle = <T>(name: string, params: Record<string, unknown> | undefined, id: JsonRpcIdOrUndefined, operation: () => T, attributes: Record<string, unknown> = {}): T => {
    const span = lifecycleSpan(name, params, id, attributes);
    try {
      const result = runtimeObservability.withContext(span.context, operation);
      span.setAttributes({ result: result === null ? "notification" : "response" });
      span.end("OK");
      return result;
    } catch (error) {
      span.recordError(error, "MCP_DISPATCH_ERROR");
      span.end("ERROR");
      throw error;
    }
  };

  const coordination = (): CoordinationStore => {
    if (closed) {
      throw new BlackBirdError("STORE_CLOSED", "the coordination store has been shut down and cannot serve requests");
    }
    if (coordinationStore !== null && coordinationStore.isOpen()) return coordinationStore;
    coordinationStore = coordinationOpener();
    log(`[blackbirddb] coordination store opened at ${coordinationStore.path}`);
    return coordinationStore;
  };

  const coordinationPlane = (): CoordinationPlaneStore => {
    if (closed) {
      throw new BlackBirdError("STORE_CLOSED", "the coordination control plane has been shut down and cannot serve requests");
    }
    if (coordinationPlaneStore !== null && coordinationPlaneStore.isOpen()) return coordinationPlaneStore;
    coordinationPlaneStore = coordinationPlaneOpener();
    log(`[blackbirddb] coordination control plane opened at ${coordinationPlaneStore.path}`);
    return coordinationPlaneStore;
  };

  const toolContext = (meta: unknown, requestId?: JsonRpcIdOrUndefined): ToolContext => {
    // Resolve the opened handle before provenance is constructed so the
    // envelope binds to the actual canonical database identity, including
    // injected test/canary openers rather than the process default path.
    try { db(); } catch { /* the normal tool path reports STORE_UNAVAILABLE */ }
    return {
      db,
      sessionId: sessionIdFromMeta(meta),
      trustedHostSessionId: coordinationSessionId ?? (trustTransportSessionMetadata ? sessionIdFromMeta(meta) : null),
      traceId: isPlainObject(meta) ? validHostSessionId(meta["trace_id"] ?? meta["traceId"]) : null,
      traceparent: isPlainObject(meta) ? validHostSessionId(meta["traceparent"]) : null,
      turnId: isPlainObject(meta) ? validHostSessionId(meta["turn_id"] ?? meta["turnId"]) : null,
      toolUseId: isPlainObject(meta) ? validHostSessionId(meta["tool_use_id"] ?? meta["toolUseId"]) : null,
      coordinationSessionId,
      coordinationPlaneSessionId: coordinationSessionId
        ?? (trustTransportSessionMetadata ? validHostSessionId(sessionIdFromMeta(meta)) : null),
      requestId,
      root: defaultRoot,
      defaultProject,
      // The handler still writes temporal projections only when the existing
      // primary store already has the rehearsal/activated schema. This flag
      // authorizes using that same handle after a committed Codebase Map
      // refresh; it does not run schema DDL or a migration.
      temporalProjectionEnabled: true,
      provenance: mcpProvenance(meta),
      databaseIdentity: () => canonicalDatabaseIdentity(store?.path ?? primaryPath()),
      log,
      now: deps.now,
      observability: observability ?? undefined,
      runtimeObservability,
      runtimeTrace: runtime,
      coordinationStore: coordination,
      coordinationPlaneStore: coordinationPlane,
      experienceStore: (root?: string) => {
      if (closed) {
        throw new BlackBirdError("STORE_CLOSED", "the memory store has been shut down and cannot serve requests");
      }
      const key = root === undefined ? "\u0000default" : root;
      const cached = experienceStores.get(key);
      if (cached !== undefined && cached.isOpen()) {
        // Map insertion order is the LRU order for this small bounded cache.
        experienceStores.delete(key);
        experienceStores.set(key, cached);
        return cached;
      }
      if (cached !== undefined) {
        experienceStores.delete(key);
        closeExperienceStoreIfUnused(cached);
      }
      const opened = experienceOpener(root);
      while (experienceStores.size >= MAX_EXPERIENCE_STORE_HANDLES) {
        const oldest = experienceStores.entries().next().value as [string, ExperienceStore] | undefined;
        if (oldest === undefined) break;
        experienceStores.delete(oldest[0]);
        closeExperienceStoreIfUnused(oldest[1]);
      }
      experienceStores.set(key, opened);
      return opened;
      },
      experienceMemory: experienceMemory(coordinationSessionId ?? (trustTransportSessionMetadata ? sessionIdFromMeta(meta) : null)),
      aiPanicStore: () => {
      if (closed) {
        throw new BlackBirdError("STORE_CLOSED", "the AI Panic store has been shut down and cannot serve requests");
      }
      if (aiPanicStore !== null && aiPanicStore.isOpen()) return aiPanicStore;
      aiPanicStore = aiPanicOpener();
      return aiPanicStore;
      },
    };
  };

  function initializeResult(params: Record<string, unknown>): Record<string, unknown> {
    const negotiationSpan = lifecycleSpan("mcp.capability.negotiation", params, undefined, { operation: "capability_negotiation" });
    let negotiation: Negotiation;
    try {
      negotiation = negotiateProtocolVersion(params["protocolVersion"]);
      negotiationSpan.setAttributes({ protocol_version: negotiation.version, negotiation: negotiation.exact ? "exact" : "fallback" });
      negotiationSpan.end("OK");
    } catch (error) {
      negotiationSpan.recordError(error, "MCP_PROTOCOL_VERSION_MISMATCH");
      negotiationSpan.end("ERROR");
      throw error;
    }
    if (!negotiation.exact) {
      log(
        `[blackbirddb] protocol ${JSON.stringify(negotiation.requested)} is not implemented; ` +
          `answering with ${negotiation.version} (implemented: ${SUPPORTED_PROTOCOL_VERSIONS.join(", ")})`,
      );
    }
    if (storeError !== null) {
      log(`[blackbirddb] memory storage is currently unavailable: ${storeError}`);
    }
    return {
      protocolVersion: negotiation.version,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
    };
  }

  function toolsCallResult(params: Record<string, unknown>, requestId: JsonRpcIdOrUndefined): ToolResult {
    const name = params["name"];
    if (typeof name !== "string" || name === "") {
      // A missing tool name is a malformed call, not a failed tool: there is no
      // tool to attach `isError` to.
      throw new ProtocolError(
        RPC_INVALID_PARAMS,
        "tools/call requires params.name to be a non-empty tool name string",
      );
    }
    if (!initialized) log(`[blackbirddb] ${name} called before notifications/initialized`);
    return callTool(name, params["arguments"], toolContext(params["_meta"], requestId));
  }

  function dispatch(method: string, params: Record<string, unknown>, id: JsonRpcIdOrUndefined): Record<string, unknown> | null {
    switch (method) {
      case "initialize":
        return runLifecycle("mcp.initialize", params, id, () => id === undefined ? null : successResponse(id, initializeResult(params)), { operation: "initialize", protocol_version: typeof params["protocolVersion"] === "string" ? params["protocolVersion"] : "unspecified" });
      case "ping":
        return runLifecycle("mcp.ping", params, id, () => id === undefined ? null : successResponse(id, {}), { operation: "ping" });
      case "tools/list":
        return runLifecycle("mcp.tools.list", params, id, () => id === undefined ? null : successResponse(id, { tools: listTools() }), { operation: "tools.list" });
      case "tools/call": {
        if (id === undefined) return null;
        return runLifecycle("mcp.tools.call", params, id, () => {
          // The remote traceparent has already been consumed by the lifecycle
          // span. Keep the rest of _meta intact while allowing mcp.call to
          // inherit the lifecycle span as its parent.
          const meta = isPlainObject(params["_meta"]) ? params["_meta"] as Record<string, unknown> : undefined;
          const callParams = meta !== undefined && Object.hasOwn(meta, "traceparent")
            ? { ...params, _meta: Object.fromEntries(Object.entries(meta).filter(([key]) => key !== "traceparent")) }
            : params;
          try {
            return successResponse(id, toolsCallResult(callParams, id));
          } catch (error) {
            if (error instanceof ProtocolError) return errorResponse(id, error.code, error.message);
            throw error;
          }
        }, { operation: "tools.call" });
      }
      case "notifications/initialized":
        return runLifecycle("mcp.notification.initialized", params, id, () => {
          initialized = true;
          log("[blackbirddb] client initialized");
          return null;
        }, { operation: "notifications.initialized" });
      default:
        return runLifecycle("mcp.protocol.error", params, id, () => {
          if (method.startsWith("notifications/")) return null;
          if (id === undefined) return null;
          return errorResponse(
            id,
            RPC_METHOD_NOT_FOUND,
            `unknown method ${JSON.stringify(method)}; this server implements initialize, ping, tools/list and tools/call`,
          );
        }, { operation: "method_not_found", method });
    }
  }

  function handleMessage(message: unknown): string | null {
    try {
      if (Array.isArray(message)) {
        const responses: Array<Record<string, unknown>> = [];
        for (const entry of message) {
          const serialized = handleMessage(entry);
          if (serialized !== null) responses.push(JSON.parse(serialized) as Record<string, unknown>);
        }
        return responses.length === 0 ? null : JSON.stringify(responses);
      }

      if (!isPlainObject(message)) {
        return runLifecycle("mcp.protocol.error", undefined, null, () => JSON.stringify(errorResponse(null, RPC_INVALID_REQUEST, "a JSON-RPC message must be an object")), { operation: "invalid_request" });
      }
      if (message["jsonrpc"] !== "2.0") {
        const id = validId(message) ?? null;
        return runLifecycle("mcp.protocol.error", undefined, id, () => JSON.stringify(
          errorResponse(id, RPC_INVALID_REQUEST, 'jsonrpc must be exactly "2.0"'),
        ), { operation: "invalid_jsonrpc" });
      }
      const method = message["method"];
      if (typeof method !== "string" || method === "") {
        const id = validId(message) ?? null;
        return runLifecycle("mcp.protocol.error", undefined, id, () => JSON.stringify(
          errorResponse(id, RPC_INVALID_REQUEST, "method must be a non-empty string"),
        ), { operation: "invalid_method" });
      }
      const rawParams = message["params"];
      if (rawParams !== undefined && !isPlainObject(rawParams)) {
        const id = validId(message);
        if (id === undefined) return null;
        return runLifecycle("mcp.protocol.error", undefined, id, () => JSON.stringify(errorResponse(id, RPC_INVALID_PARAMS, "params must be an object when supplied")), { operation: "invalid_params" });
      }
      const params = (rawParams ?? {}) as Record<string, unknown>;
      const requestId = validId(message);
      const response = runLifecycle("mcp.request", params, requestId, () => dispatch(method, params, requestId), { operation: "request", method });
      return response === null ? null : JSON.stringify(response);
    } catch (error) {
      // The last line of defence: a crash here must still be a JSON-RPC frame,
      // never a silent death that the client reads as a hung server.
      const message = error instanceof Error ? error.message : String(error);
      log(`[blackbirddb] unhandled dispatch failure: ${message}`);
      // Keep internal paths, SQL details and other implementation data off the
      // MCP wire. The configured diagnostic sink still receives the original
      // error for local debugging.
      return JSON.stringify(errorResponse(null, RPC_INTERNAL_ERROR, "internal error"));
    }
  }

  return {
    handleLine(line: string): string | null {
      const trimmed = line.trim();
      if (trimmed === "") return null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(`[blackbirddb] unparsable input line: ${message}`);
        const span = lifecycleSpan("mcp.transport.parse", undefined, null, { operation: "parse_error" });
        span.recordError(error, "MCP_PARSE_ERROR");
        span.end("ERROR");
        return JSON.stringify(errorResponse(null, RPC_PARSE_ERROR, `invalid JSON: ${message}`));
      }
      return handleMessage(parsed);
    },
    handleMessage,
    close(): void {
      if (closed) return;
      const shutdownSpan = lifecycleSpan("mcp.shutdown", undefined, null, { operation: "shutdown" });
      try {
        closed = true;
        try { memoryAcquisitionWorker?.stop(); } catch { /* worker teardown is auxiliary */ }
        memoryAcquisitionWorker = null;
        if (store !== null) {
          store.close();
          log("[blackbirddb] store closed");
          store = null;
        }
        const closedExperienceStores = new Set<ExperienceStore>();
        for (const experienceStore of experienceStores.values()) {
          if (closedExperienceStores.has(experienceStore)) continue;
          experienceStore.close();
          closedExperienceStores.add(experienceStore);
          log("[blackbirddb] experience store closed");
        }
        experienceStores.clear();
        if (aiPanicStore !== null) {
          aiPanicStore.close();
          aiPanicStore = null;
          log("[blackbirddb] AI Panic store closed");
        }
        for (const core of experienceMemoryCores.values()) {
          try { core.stop(); } catch { /* auxiliary memory exchange is fail-open */ }
        }
        experienceMemoryCores.clear();
        experienceMemoryBridges.clear();
        if (coordinationStore !== null) {
          coordinationStore.close();
          coordinationStore = null;
          log("[blackbirddb] coordination store closed");
        }
        if (coordinationPlaneStore !== null) {
          coordinationPlaneStore.close();
          coordinationPlaneStore = null;
          log("[blackbirddb] coordination control plane closed");
        }
        runtimeTrace?.close();
        runtimeTrace = null;
        observability?.close();
        shutdownSpan.end("OK");
        runtimeShutdown ??= runtimeObservability.shutdown();
      } catch (error) {
        shutdownSpan.recordError(error, "MCP_SHUTDOWN_ERROR");
        shutdownSpan.end("ERROR");
        throw error;
      }
    },
    async closeAsync(): Promise<void> {
      if (!closed) this.close();
      await (runtimeShutdown ?? Promise.resolve());
    },
    isStoreOpen: () => store !== null && store.isOpen(),
    isInitialized: () => initialized,
  };
}

function validId(message: Record<string, unknown>): JsonRpcIdOrUndefined {
  if (!Object.hasOwn(message, "id")) return undefined;
  const id = message["id"];
  if (id === null || typeof id === "string") return id;
  if (typeof id === "number" && Number.isFinite(id)) return id;
  return undefined;
}

/**
 * Read a caller supplied session label from request metadata. This value is
 * attribution only and must not authorize private coordination access.
 */
export function sessionIdFromMeta(meta: unknown): string | null {
  if (!isPlainObject(meta)) return null;
  const value = meta[SESSION_ID_META_KEY];
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  return null;
}

/* -------------------------------------------------------------------------- */
/* stdout protection                                                          */
/* -------------------------------------------------------------------------- */

const CONSOLE_METHODS = ["log", "info", "debug", "trace", "dir"] as const;

/**
 * Rebind the console's stdout methods onto a diagnostics sink.
 *
 * The stdio transport is unforgiving: one `console.log` on stdout injects a
 * non-JSON line into the frame stream and the client drops the connection. This
 * is cheap insurance, not a substitute for the discipline above.
 */
export function guardStdout(
  target: Console = console,
  sink: (text: string) => void = (text) => process.stderr.write(text),
): void {
  for (const method of CONSOLE_METHODS) {
    target[method] = (...args: unknown[]): void => {
      const rendered = args
        .map((value) => (typeof value === "string" ? value : safeInspect(value)))
        .join(" ");
      sink(`[stdout-guard] ${rendered}\n`);
    };
  }
}

function safeInspect(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/* -------------------------------------------------------------------------- */
/* Shutdown                                                                   */
/* -------------------------------------------------------------------------- */

export interface Shutdown {
  /** Run the shutdown sequence once; further calls are no-ops. */
  (reason: string): void;
  isStopping(): boolean;
}

/**
 * Build the shutdown sequence: stop serving, release the SQLite handle, flush
 * stdout, exit 0.
 *
 * The exit function and the flush are injectable so the sequence can be tested
 * without terminating the test runner.
 */
export function createShutdown(options: {
  close: () => void;
  /** Optional async close used by real transports that must await telemetry flush. */
  closeAsync?: (() => Promise<void>) | undefined;
  log?: ((line: string) => void) | undefined;
  flush?: ((done: () => void) => void) | undefined;
  exit?: ((code: number) => void) | undefined;
}): Shutdown {
  const log = options.log ?? defaultLog;
  const flush = options.flush ?? ((done: () => void) => done());
  const exit = options.exit ?? ((code: number) => process.exit(code));
  let stopping = false;

  const shutdown = ((reason: string): void => {
    if (stopping) return;
    stopping = true;
    log(`[blackbirddb] shutting down (${reason})`);
    let exited = false;
    const done = (): void => {
      if (exited) return;
      exited = true;
      exit(0);
    };
    let closeFinished = false;
    const flushAfterClose = (): void => {
      if (closeFinished) return;
      closeFinished = true;
      // Flush first: process.exit() can truncate a pending async stdout write,
      // and a truncated frame is the one failure this transport cannot recover from.
      try {
        flush(done);
      } catch {
        done();
      }
    };
    if (options.closeAsync !== undefined) {
      // The real stdio transport uses this branch so exporter queues and other
      // bounded runtime shutdown work complete before the process exits.
      void Promise.resolve()
        .then(() => options.closeAsync!())
        .catch((error: unknown) => {
          log(`[blackbirddb] error while closing the store: ${error instanceof Error ? error.message : String(error)}`);
        })
        .finally(flushAfterClose);
    } else {
      try {
        options.close();
      } catch (error) {
        log(`[blackbirddb] error while closing the store: ${error instanceof Error ? error.message : String(error)}`);
      }
      flushAfterClose();
    }
    const failsafe = setTimeout(done, 1000);
    if (typeof failsafe.unref === "function") failsafe.unref();
  }) as Shutdown;
  shutdown.isStopping = () => stopping;
  return shutdown;
}

/** Wire SIGINT and SIGTERM to one handler; injected target keeps it testable. */
export function installSignalHandlers(
  onSignal: (signal: string) => void,
  target: EventEmitter = process,
): void {
  for (const signal of ["SIGINT", "SIGTERM"]) {
    target.on(signal, () => onSignal(signal));
  }
}

/* -------------------------------------------------------------------------- */
/* stdio entry point                                                          */
/* -------------------------------------------------------------------------- */

export interface RunOptions {
  input?: NodeJS.ReadableStream | undefined;
  output?: NodeJS.WritableStream | undefined;
}

/**
 * Serve MCP on stdio until stdin ends or a signal arrives.
 *
 * Returns the server so a caller (and a test) can drive or inspect it; the
 * function itself does not exit, which is what `shutdown` is for.
 */
export function runStdioServer(deps: ServerDeps = {}, options: RunOptions = {}): Server {
  const log = deps.log ?? defaultLog;
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;

  guardStdout(console, (text) => process.stderr.write(text));
  log(`[blackbirddb] ${SERVER_NAME} ${SERVER_VERSION} ready on stdio (node ${process.version})`);

  const trustedHostSessionId = deps.trustedHostSessionId === undefined
    ? codexSessionIdFromEnvironment(process.env)
    : deps.trustedHostSessionId;
  const trustTransportSessionMetadata = deps.trustTransportSessionMetadata ?? true;
  const server = createServer({ ...deps, trustedHostSessionId, trustTransportSessionMetadata });

  const writeLine = (line: string): void => {
    // The single write to stdout in this process.
    output.write(`${line}\n`);
  };

  const shutdown = createShutdown({
    close: () => server.close(),
    closeAsync: () => server.closeAsync(),
    log,
    flush: (done) => {
      output.write("", () => done());
    },
  });

  installSignalHandlers((signal) => shutdown(signal));

  const lines = createInterface({ input, crlfDelay: Infinity });
  lines.on("line", (line) => {
    const response = server.handleLine(line);
    if (response !== null) writeLine(response);
  });
  lines.on("close", () => shutdown("stdin-end"));

  return server;
}

/** True when this module is the process entry point, not an import. */
function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined || entry === "") return false;
  try {
    const self = fileURLToPath(import.meta.url);
    const resolvedEntry = resolvePath(entry);
    const resolvedSelf = resolvePath(self);
    return process.platform === "win32"
      ? resolvedEntry.toLowerCase() === resolvedSelf.toLowerCase()
      : resolvedEntry === resolvedSelf;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  runStdioServer();
}
