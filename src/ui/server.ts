import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { basename } from "node:path";
import { dbPathFromEnv, openStore, SCHEMA_VERSION, type Store } from "../core/store.ts";
import { readHealthStatus } from "../core/health-status.ts";
import { COMPONENT_REGISTRY, buildIntegrationMatrix, validateComponentRegistry } from "../core/component-registry.ts";
import { createRuntimeTraceRecorder, pruneRuntimeTrace } from "../core/runtime-trace.ts";
import { rollbackExperienceBrainPolicy } from "../core/experience-brain.ts";
import { openExperienceStore } from "../core/experience.ts";
import { acceptSkillEvolutionCandidate } from "../core/procedural-skills.ts";
import { inspectDatabaseIdentity, compareDatabaseIdentities } from "../core/database-identity.ts";
import { listPrivateAgentRunIds } from "../core/agent-runtime-registry.ts";
import { auditInstrumentationCoverage } from "../core/instrumentation-coverage.ts";
import { runGuidedDiagnostics } from "../core/guided-diagnostics.ts";
import { auditProfileConsistency } from "../core/profile-consistency.ts";
import { auditRuntimeChain } from "../core/runtime-chain-audit.ts";
import { loadForensicOverlay, type ForensicClassificationStatus, type ForensicOverlay, type ForensicOverlayEvent } from "../core/forensic-overlay.ts";
import type { RuntimeProvenanceInput } from "../core/runtime-provenance.ts";
import type { ObservabilityRuntime } from "../core/observability-runtime.ts";

export interface UiServerOptions {
  dbPath: string;
  root?: string;
  env?: Record<string, string | undefined>;
  host?: string;
  port?: number;
  token?: string;
  maxTraceRows?: number;
  forensicManifestPath?: string;
  forensicSnapshotPath?: string;
  forensicClassificationPath?: string;
  forensicReportPath?: string;
  forensicArtifactRoot?: string;
  forensicAllowedSnapshotRoots?: string[];
  forensicSnapshotId?: string;
  forensicProcedureId?: string;
  /** Reporting mode is read-only by default; legacy management routes require an explicit opt-in. */
  allowMutations?: boolean;
  /** Optional in-process runtime telemetry; diagnostics remain available when omitted. */
  runtimeObservability?: ObservabilityRuntime;
}
export interface UiServerHandle {
  readonly server: HttpServer;
  readonly host: string;
  readonly token: string;
  readonly port: number;
  close(): Promise<void>;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } as const;

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, JSON_HEADERS);
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage, maxBytes = 16_384): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > maxBytes) throw new Error("REQUEST_BODY_TOO_LARGE");
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("JSON_OBJECT_REQUIRED");
  return parsed as Record<string, unknown>;
}

function safeToken(value: string): string {
  return value.length > 0 && value.length <= 256 ? value : randomBytes(32).toString("base64url");
}

function isLoopbackHostHeader(value: string | undefined): boolean {
  if (value === undefined) return false;
  const host = value.startsWith("[") ? value.slice(1, value.indexOf("]")) : value.split(":")[0];
  return LOOPBACK_HOSTS.has(host.toLowerCase());
}

function hostHeaderMatches(value: string | undefined, port: number): boolean {
  if (value === undefined) return false;
  const host = value.startsWith("[") ? value.slice(1, value.indexOf("]")) : value.split(":")[0];
  if (host.toLowerCase() !== "127.0.0.1") return false;
  const raw = value.startsWith("[") ? value.slice(value.indexOf("]") + 1) : value.includes(":") ? value.slice(value.lastIndexOf(":") + 1) : "";
  return raw === "" || raw === String(port);
}

function uiRuntimeProvenance(options: UiServerOptions, root: string, project: string, sourceEventId: string): RuntimeProvenanceInput {
  const env = options.env ?? process.env;
  const diagnostics: NonNullable<RuntimeProvenanceInput["diagnostics"]> = [];
  let identity: ReturnType<typeof inspectDatabaseIdentity> | null = null;
  try {
    identity = inspectDatabaseIdentity({
      componentId: "ui.local-dashboard",
      configuredPath: options.dbPath,
      pathSource: "injected",
      env,
      cwd: root,
      expectedSchemaVersion: undefined,
      pid: process.pid,
      readOnly: true,
      config: { root, resolution: "ui.options.dbPath" },
    });
  } catch {
    diagnostics.push("UNKNOWN_PROCESS_IDENTITY", "ATTESTATION_INSUFFICIENT");
  }
  if (identity === null || identity.status !== "PASS" || identity.canonicalPath === null) {
    if (!diagnostics.includes("ATTESTATION_INSUFFICIENT")) diagnostics.push("ATTESTATION_INSUFFICIENT");
  }
  const runId = typeof env.BBDB_CANARY_RUN_ID === "string" && env.BBDB_CANARY_RUN_ID.trim() !== ""
    ? env.BBDB_CANARY_RUN_ID.trim().slice(0, 160)
    : typeof env.BBDB_RUN_ID === "string" && env.BBDB_RUN_ID.trim() !== ""
      ? env.BBDB_RUN_ID.trim().slice(0, 160)
      : null;
  return {
    origin_kind: "UI",
    environment_class: runId !== null ? "LIVE_CANARY" : "RUNTIME",
    attestation_level: identity?.status === "PASS" && identity.canonicalPath !== null ? "PROCESS_BOUND" : "UNKNOWN",
    attestation_method: identity?.status === "PASS" ? "ui-process-and-read-only-database-identity" : "ui-process-only",
    attestation_reference: `pid:${process.pid}`,
    run_id: runId,
    process_id: String(process.pid),
    parent_process_id: typeof process.ppid === "number" ? String(process.ppid) : null,
    workspace_id: root,
    project_id: project,
    canonical_root: root,
    database_identity: identity?.canonicalPath ?? null,
    database_role: identity?.status === "PASS" ? (runId !== null ? "CANARY" : "PRIMARY") : "UNKNOWN",
    source_event_id: sourceEventId,
    diagnostics,
  };
}

function headerToken(req: IncomingMessage): string | null {
  const authorization = req.headers.authorization;
  if (typeof authorization === "string" && /^Bearer\s+/iu.test(authorization)) return authorization.replace(/^Bearer\s+/iu, "").trim();
  return null;
}

function equalToken(actual: string | null, expected: string): boolean {
  if (actual === null) return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function originAllowed(req: IncomingMessage, expectedPort: number, required = false): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return !required;
  if (origin === "null") return false;
  try {
    const parsed = new URL(origin);
    if (parsed.hostname.toLowerCase() !== "127.0.0.1") return false;
    return parsed.port === String(expectedPort);
  } catch {
    return false;
  }
}

function tableExists(store: Store, name: string): boolean {
  try {
    return store.db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;
  } catch {
    return false;
  }
}

function safeTelemetryEndpoint(endpoint: string | null): string | null {
  if (endpoint === null) return null;
  try {
    const parsed = new URL(endpoint);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString().replace(/\/$/u, "");
  } catch {
    return null;
  }
}

function observabilityDiagnostics(runtime: ObservabilityRuntime | undefined): Record<string, unknown> {
  if (runtime === undefined) return { status: "UNAVAILABLE", reason: "runtime_observability_not_attached" };
  try {
    const snapshot = runtime.snapshot();
    const spans = snapshot.spans.slice(0, 256);
    const metricCounts = new Map<string, number>();
    for (const metric of snapshot.metrics.slice(0, 256)) metricCounts.set(metric.name, (metricCounts.get(metric.name) ?? 0) + 1);
    const errorLogs = snapshot.logs.filter((entry) => entry.level === "error").slice(-32).map((entry) => ({ event: entry.event, trace_id: entry.trace_id }));
    const slow = spans
      .filter((span) => typeof span.duration_ms === "number")
      .sort((left, right) => (right.duration_ms ?? 0) - (left.duration_ms ?? 0))
      .slice(0, 20)
      .map((span) => ({ name: span.name, duration_ms: span.duration_ms, status: span.status, error_code: span.error_code }));
    return {
      status: "OBSERVED",
      enabled: runtime.enabled,
      config: {
        enabled: runtime.config.enabled,
        tracing: runtime.config.tracing,
        metrics: runtime.config.metrics,
        logs: runtime.config.logs,
        sample_rate: runtime.config.sample_rate,
        max_records: runtime.config.max_records,
        queue_limit: runtime.config.queue_limit,
        flush_timeout_ms: runtime.config.flush_timeout_ms,
        exporter: runtime.config.exporter,
        endpoint: safeTelemetryEndpoint(runtime.config.endpoint),
        config_error: runtime.config.config_error,
      },
      counts: { spans: snapshot.spans.length, metrics: snapshot.metrics.length, logs: snapshot.logs.length },
      queue_depth: snapshot.queue_depth,
      dropped: snapshot.dropped,
      export_failures: snapshot.export_failures,
      metric_names: [...metricCounts.entries()].slice(0, 32).map(([name, count]) => ({ name, count })),
      recent_errors: errorLogs,
      slow_operations: slow,
    };
  } catch {
    return { status: "UNAVAILABLE", reason: "runtime_observability_snapshot_failed" };
  }
}

function traceRows(store: Store, url: URL, maxRows: number): Record<string, unknown>[] {
  if (!tableExists(store, "runtime_trace_events")) return [];
  const limitRaw = Number(url.searchParams.get("limit") ?? maxRows);
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(maxRows, Math.trunc(limitRaw))) : maxRows;
  const clauses: string[] = [];
  const params: unknown[] = [];
  const fields: Array<[string, string]> = [["trace", "trace_id"], ["session", "session_id"], ["turn", "turn_id"], ["project", "project_scope"], ["project_scope", "project_scope"], ["workspace", "workspace_scope"], ["component", "component_id"], ["status", "status"], ["operation", "operation"], ["event", "operation"], ["event_type", "operation"], ["since", "started_at"], ["until", "finished_at"]];
  for (const [query, column] of fields) {
    const value = url.searchParams.get(query);
    if (value !== null && value !== "") {
      clauses.push(`${column} ${query === "since" ? ">=" : query === "until" ? "<=" : "="} ?`);
      params.push(value.slice(0, 300));
    }
  }
  const where = clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`;
  return (store.db.prepare(`SELECT * FROM runtime_trace_events${where} ORDER BY started_at DESC LIMIT ${limit}`).all(...params) as Record<string, unknown>[]).map(annotateRuntimeRow);
}

const AGENT_RUN_TABLES = ["agent_runs", "agent_processes", "agent_run_processes", "agent_run_events"] as const;

function agentRegistryReady(store: Store): boolean {
  return AGENT_RUN_TABLES.every((name) => tableExists(store, name));
}

function agentRunLimit(url: URL): number {
  const raw = Number(url.searchParams.get("limit") ?? 200);
  return Number.isFinite(raw) ? Math.max(1, Math.min(500, Math.trunc(raw))) : 200;
}

function agentRunsHtml(token: string): string {
  const escaped = JSON.stringify(token).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("&", "\\u0026");
  const home = `/?token=${encodeURIComponent(token)}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Agent Runs · BBDB Observatory</title><style>
:root{color-scheme:dark;--bg:#111827;--panel:#1f2937;--line:#374151;--muted:#9ca3af;--text:#e5e7eb;--accent:#38bdf8;--warn:#fbbf24}*{box-sizing:border-box}body{font:14px system-ui,sans-serif;margin:0;background:var(--bg);color:var(--text)}header{padding:16px 22px;border-bottom:1px solid var(--line);display:flex;gap:18px;align-items:center;justify-content:space-between;flex-wrap:wrap}h1{font-size:22px;margin:0;letter-spacing:0}h2{font-size:15px;margin:0 0 10px}p{margin:5px 0;color:var(--muted)}a,button{font:inherit;color:var(--text);background:#111827;border:1px solid #4b5563;border-radius:4px;padding:6px 9px}a{color:var(--accent);text-decoration:none}button{cursor:pointer}button:hover,button:focus-visible,a:focus-visible{border-color:var(--accent);outline:2px solid #075985}.toolbar{display:flex;gap:8px;align-items:center}main{padding:18px;display:grid;gap:14px;grid-template-columns:repeat(12,minmax(0,1fr))}section{border-top:1px solid var(--line);padding:13px 0;min-width:0}.span-12{grid-column:1/-1}.span-6{grid-column:span 6}.table-wrap{overflow:auto;max-height:480px}table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:7px;border-bottom:1px solid var(--line);font-size:12px;vertical-align:top}th{color:#cbd5e1;position:sticky;top:0;background:var(--panel)}.status{display:inline-block;border:1px solid var(--line);border-radius:3px;padding:2px 6px;font-size:11px}.RUNNING,.ATTACHED{color:#34d399}.FAILED,.INTERRUPTED{color:#fb7185}.UNKNOWN,.STALE,.STARTING{color:var(--warn)}.empty{color:var(--muted);padding:10px 0}.muted{color:var(--muted)}.selected{background:#26364a}pre{white-space:pre-wrap;overflow-wrap:anywhere;margin:0;color:#cbd5e1}@media(max-width:850px){.span-6{grid-column:1/-1}header{align-items:flex-start}}
</style></head><body><header><div><h1>Agent Runs</h1><p id="summary" aria-live="polite">Loading registry…</p></div><nav class="toolbar"><a href="${home}">Observatory</a><button id="refresh" type="button">Refresh</button></nav></header><main><section class="span-12"><h2>Runs</h2><div id="runs" class="table-wrap" aria-live="polite">Loading…</div></section><section class="span-12"><h2>Processes</h2><div id="processes" class="table-wrap" aria-live="polite">Loading…</div></section><section class="span-6"><h2>Run details</h2><div id="detail" class="empty">Select a run.</div></section><section class="span-6"><h2>Run events</h2><div id="events" class="table-wrap">Select a run.</div></section><section class="span-12"><h2>Activity</h2><div id="activity" class="table-wrap">Select a run.</div></section></main><script>
const token=${escaped};
const el=(tag,text,cls)=>{const node=document.createElement(tag);if(text!==undefined)node.textContent=String(text??"");if(cls)node.className=cls;return node};
const get=async(path)=>{const response=await fetch(path,{headers:{Authorization:"Bearer "+token}});if(!response.ok)throw new Error(response.status+" "+response.statusText);return response.json()};
const refs={summary:document.getElementById("summary"),runs:document.getElementById("runs"),processes:document.getElementById("processes"),detail:document.getElementById("detail"),events:document.getElementById("events"),activity:document.getElementById("activity")};
let selectedRun="";let runRows=[];
function cell(row,value){const item=el("td",value===null||value===undefined||value===""?"UNKNOWN":value);row.append(item);return item}
function empty(target,message){target.replaceChildren(el("div",message,"empty"))}
function table(target,headers,rows,render){if(!rows.length){empty(target,"No observed rows");return}const t=el("table"),head=el("tr");for(const h of headers)head.append(el("th",h));const thead=el("thead");thead.append(head);const body=el("tbody");for(const item of rows){const row=el("tr");render(row,item);body.append(row)}t.append(thead,body);target.replaceChildren(t)}
function renderRuns(){table(refs.runs,["Run","Runtime","PID","Project","Started","Status","Confidence"],runRows,(row,item)=>{if(item.run_id===selectedRun)row.className="selected";const run=el("td"),button=el("button",item.run_id);button.type="button";button.addEventListener("click",()=>selectRun(item.run_id));run.append(button);row.append(run);cell(row,item.runtime);cell(row,item.pid);cell(row,item.project_root||item.working_directory);cell(row,item.started_at);const status=cell(row,item.status);status.replaceChildren(el("span",item.status||"UNKNOWN","status "+(item.status||"UNKNOWN")));cell(row,item.source_confidence)})}
function renderProcesses(rows){table(refs.processes,["PID","Created","Executable","Working directory","Status","Runs"],rows,(row,item)=>{cell(row,item.pid);cell(row,item.process_created_at);cell(row,item.executable_path);cell(row,item.working_directory);const status=cell(row,item.status);status.replaceChildren(el("span",item.status||"UNKNOWN","status "+(item.status||"UNKNOWN")));cell(row,(item.run_links||[]).map((link)=>link.run_id+" ("+link.process_role+")").join(", "))})}
function renderEvents(target,rows){table(target,["Time","Event","Tool","File","Operation","Exit","Source","Confidence"],rows,(row,item)=>{cell(row,item.timestamp);cell(row,item.event_type);cell(row,item.tool_name);cell(row,item.file_path);cell(row,item.operation);cell(row,item.exit_code);cell(row,item.source);cell(row,item.confidence)})}
async function selectRun(runId){selectedRun=runId;renderRuns();refs.detail.textContent="Loading…";refs.events.textContent="Loading…";refs.activity.textContent="Loading…";try{const [detail,events,activity]=await Promise.all([get("/api/agent-runs/"+encodeURIComponent(runId)),get("/api/agent-runs/"+encodeURIComponent(runId)+"/events"),get("/api/agent-runs/"+encodeURIComponent(runId)+"/activity")]);const pre=el("pre",JSON.stringify(detail.run,null,2));refs.detail.replaceChildren(pre);renderEvents(refs.events,events.events||[]);renderEvents(refs.activity,activity.events||[])}catch(error){refs.detail.textContent=String(error);empty(refs.events,"Unable to load run events");empty(refs.activity,"Unable to load run activity")}}
async function load(){refs.summary.textContent="Loading registry…";refs.runs.textContent="Loading…";refs.processes.textContent="Loading…";try{const [runs,processes]=await Promise.all([get("/api/agent-runs?limit=200"),get("/api/agent-processes?limit=300")]);runRows=runs.runs||[];renderRuns();renderProcesses(processes.processes||[]);refs.summary.textContent=runs.state==="UNKNOWN"?runs.detail:""+runRows.length+" runs · "+(processes.processes||[]).length+" processes · "+(runs.source||"primary.sqlite");if(selectedRun&&runRows.some((row)=>row.run_id===selectedRun))await selectRun(selectedRun);else if(runRows.length)await selectRun(runRows[0].run_id);else{empty(refs.detail,runs.state==="UNKNOWN"?runs.detail:"No agent runs recorded");empty(refs.events,"No selected run");empty(refs.activity,"No selected run")}}catch(error){refs.summary.textContent="Registry unavailable";empty(refs.runs,String(error));empty(refs.processes,"Registry unavailable");refs.detail.textContent=String(error);empty(refs.events,"Registry unavailable");empty(refs.activity,"Registry unavailable")}}
document.getElementById("refresh").addEventListener("click",load);load();document.addEventListener("visibilitychange",()=>{if(document.visibilityState==="visible")load()});setInterval(()=>{if(document.visibilityState==="visible")load()},5000);
</script></body></html>`;
}

function agentRunRows(store: Store, url: URL): Record<string, unknown>[] {
  if (!agentRegistryReady(store)) return [];
  const privateRunIds = listPrivateAgentRunIds(store.db);
  const status = url.searchParams.get("status");
  const validStatuses = new Set(["STARTING", "RUNNING", "COMPLETED", "FAILED", "INTERRUPTED", "UNKNOWN", "ATTACHED", "STALE"]);
  const where = status !== null && validStatuses.has(status) ? "WHERE r.status=?" : "";
  const args: unknown[] = where === "" ? [] : [status];
  return (store.db.prepare(`SELECT r.run_id,r.runtime,r.provider,r.model,r.pid,r.ppid,r.executable_path,
      r.process_created_at,r.started_at,r.ended_at,r.last_seen_at,r.exit_code,r.status,r.working_directory,
      r.project_root,r.git_root,r.git_branch,r.git_worktree,r.session_id,r.source,r.source_confidence,
      r.created_at,r.updated_at,
      (SELECT COUNT(*) FROM agent_run_processes rp WHERE rp.run_id=r.run_id) AS process_count
    FROM agent_runs r ${where} ORDER BY COALESCE(r.started_at,r.created_at) DESC`)
    .all(...args) as Array<Record<string, unknown>>)
    .filter((run) => !privateRunIds.has(String(run.run_id))).slice(0, agentRunLimit(url));
}

function agentProcessRows(store: Store, url: URL): Record<string, unknown>[] {
  if (!agentRegistryReady(store)) return [];
  const privateRunIds = listPrivateAgentRunIds(store.db);
  const rows = store.db.prepare(`SELECT p.process_key,p.pid,p.process_created_at,p.ppid,p.executable_path,
      p.working_directory,p.last_seen_at,p.ended_at,p.exit_code,p.status,p.created_at,p.updated_at,
      (SELECT COUNT(*) FROM agent_run_processes rp WHERE rp.process_key=p.process_key) AS run_link_count,
      COALESCE((SELECT json_group_array(json_object('run_id',rp.run_id,'process_role',rp.process_role,'source',rp.source,'confidence',rp.confidence))
        FROM agent_run_processes rp WHERE rp.process_key=p.process_key),'[]') AS run_links
    FROM agent_processes p ORDER BY p.last_seen_at DESC`)
    .all() as Array<Record<string, unknown>>;
  return rows.flatMap((row) => {
    let links: unknown;
    try {
      links = JSON.parse(String(row.run_links ?? "[]"));
    } catch { links = []; }
    const visibleLinks = Array.isArray(links) ? links.filter((link) => link !== null && typeof link === "object"
      && !privateRunIds.has(String((link as Record<string, unknown>).run_id ?? ""))) : [];
    if (Number(row.run_link_count) > 0 && visibleLinks.length === 0) return [];
    const visibleRow: Record<string, unknown> = { ...row, run_links: visibleLinks };
    delete visibleRow.run_link_count;
    return [visibleRow];
  }).slice(0, agentRunLimit(url));
}

type RuntimeProvenanceView = {
  origin_kind: string;
  environment_class: string;
  attestation_level: string;
  attestation_method?: string;
  attestation_reference?: string;
  run_id?: string;
  session_id?: string;
  turn_id?: string;
  tool_use_id?: string;
  process_id?: string;
  parent_process_id?: string;
  workspace_id?: string;
  project_id?: string;
  canonical_root?: string;
  database_identity?: string;
  database_role?: string;
  source_event_id?: string;
  captured_at?: string;
  diagnostics?: string[];
};

function safeProvenanceText(value: unknown, max = 256): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  return value
    .replace(/(authorization\s*:\s*bearer\s+)[^\s,;]+/giu, "$1[REDACTED]")
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu, "$1[REDACTED]")
    .replace(/((?:password|passwd|api[_-]?key|secret|private[_-]?key|token|cookie|credential)\s*[:=]\s*)[^\s,;]+/giu, "$1[REDACTED]")
    .replace(/[\u0000-\u001f\u007f]/gu, " ")
    .trim()
    .slice(0, max);
}

function decodeEmbeddedProvenance(sourceRefsJson: unknown): Record<string, unknown> | null {
  if (typeof sourceRefsJson !== "string") return null;
  let refs: unknown;
  try { refs = JSON.parse(sourceRefsJson); } catch { return null; }
  if (!Array.isArray(refs)) return null;
  for (const item of refs) {
    if (typeof item !== "string") continue;
    const match = item.match(/^(?:BBDB_PROVENANCE_V1:|bbdb:provenance:v1:)([A-Za-z0-9_-]+)$/u);
    if (!match) continue;
    try {
      const decoded = Buffer.from(match[1], "base64url").toString("utf8");
      const value = JSON.parse(decoded) as unknown;
      return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
    } catch { return null; }
  }
  return null;
}

function safeRuntimeProvenance(value: unknown): RuntimeProvenanceView | null {
  if (typeof value === "string") {
    try { return safeRuntimeProvenance(JSON.parse(value)); } catch { return null; }
  }
  const candidate = value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  if (candidate === null) return null;
  const output: RuntimeProvenanceView = {
    origin_kind: safeProvenanceText(candidate.origin_kind, 64) ?? "UNKNOWN",
    environment_class: safeProvenanceText(candidate.environment_class, 64) ?? "UNKNOWN",
    attestation_level: safeProvenanceText(candidate.attestation_level, 64) ?? "UNKNOWN",
  };
  const keys = ["attestation_method", "attestation_reference", "run_id", "session_id", "turn_id", "tool_use_id", "process_id", "parent_process_id", "workspace_id", "project_id", "canonical_root", "database_identity", "database_role", "source_event_id", "captured_at"] as const;
  for (const key of keys) {
    const text = safeProvenanceText(candidate[key]);
    if (text !== undefined) output[key] = text;
  }
  if (Array.isArray(candidate.diagnostics)) output.diagnostics = candidate.diagnostics.filter((item): item is string => typeof item === "string").slice(0, 8).map((item) => safeProvenanceText(item, 160) ?? "UNKNOWN");
  return output;
}

function runtimeProvenanceForRow(row: Record<string, unknown>): RuntimeProvenanceView | null {
  return safeRuntimeProvenance(row.provenance) ?? safeRuntimeProvenance(row.provenance_json) ?? safeRuntimeProvenance(decodeEmbeddedProvenance(row.source_refs_json));
}

function annotateRuntimeRow(row: Record<string, unknown>): Record<string, unknown> {
  const provenance = runtimeProvenanceForRow(row);
  return {
    ...row,
    provenance,
    provenanceStatus: provenance === null ? "PROVENANCE_MISSING" : "PRESENT",
  };
}

function forensicOverlay(options: UiServerOptions): ForensicOverlay {
  const env = options.env ?? process.env;
  const manifestPath = options.forensicManifestPath ?? env.BLACKBIRD_FORENSIC_MANIFEST;
  const snapshotPath = options.forensicSnapshotPath ?? env.BLACKBIRD_FORENSIC_SNAPSHOT;
  const classificationPath = options.forensicClassificationPath ?? env.BLACKBIRD_FORENSIC_CLASSIFICATION;
  const reportPath = options.forensicReportPath ?? env.BLACKBIRD_FORENSIC_REPORT;
  const artifactRoot = options.forensicArtifactRoot ?? env.BLACKBIRD_FORENSIC_ROOT;
  const allowedSnapshotRoots = options.forensicAllowedSnapshotRoots ?? (artifactRoot === undefined ? undefined : [artifactRoot]);
  return loadForensicOverlay({
    sourceDbPath: options.dbPath,
    ...(manifestPath === undefined ? {} : { manifestPath }),
    ...(snapshotPath === undefined ? {} : { snapshotPath }),
    ...(classificationPath === undefined ? {} : { classificationPath }),
    ...(reportPath === undefined ? {} : { reportPath }),
    ...(allowedSnapshotRoots === undefined ? {} : { allowedSnapshotRoots }),
    ...(options.forensicSnapshotId === undefined ? {} : { snapshotId: options.forensicSnapshotId }),
    ...(options.forensicProcedureId === undefined ? {} : { procedureId: options.forensicProcedureId }),
  });
}

function forensicRowsForQuery(overlay: ForensicOverlay, url: URL, maxRows: number): ForensicOverlayEvent[] {
  const requested = url.searchParams.get("category")?.split(",").map((value) => value.trim()).filter(Boolean) as ForensicClassificationStatus[] | undefined;
  const profile = url.searchParams.get("profile") ?? "raw";
  let rows = (profile === "trusted" || profile === "trusted-operational") && overlay.active
    ? overlay.trustedOperational
    : overlay.filter(requested);
  if (requested && requested.length > 0) rows = rows.filter((row) => requested.includes(row.forensicStatus));
  const limitRaw = Number(url.searchParams.get("limit") ?? maxRows);
  const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(maxRows, Math.trunc(limitRaw))) : maxRows;
  const exact = (field: keyof ForensicOverlayEvent, query: string): void => {
    const value = url.searchParams.get(query);
    if (value !== null && value !== "") rows = rows.filter((row) => String(row[field] ?? "") === value);
  };
  exact("trace_id", "trace"); exact("session_id", "session"); exact("turn_id", "turn");
  exact("project_scope", "project"); exact("project_scope", "project_scope"); exact("workspace_scope", "workspace");
  exact("component_id", "component"); exact("status", "status"); exact("operation", "operation");
  const since = url.searchParams.get("since"); if (since) rows = rows.filter((row) => String(row.started_at ?? "") >= since);
  const until = url.searchParams.get("until"); if (until) rows = rows.filter((row) => String(row.finished_at ?? "") <= until);
  return rows.sort((left, right) => String(right.started_at ?? "").localeCompare(String(left.started_at ?? ""))).slice(0, limit).map((row) => annotateRuntimeRow(row) as ForensicOverlayEvent);
}

function forensicSummary(overlay: ForensicOverlay): Record<string, unknown> {
  const snapshot = overlay.manifest?.snapshot;
  const trustedOperationalMeasured = overlay.active && overlay.counts.confirmedProduction > 0;
  const artifact = (value: { path: string; sha256: string; formatVersion: string } | null | undefined): Record<string, string> | null => value === undefined || value === null
    ? null
    : { path: basename(value.path), sha256: value.sha256, formatVersion: value.formatVersion };
  const classificationCounts = { confirmedCanary: 0, productionCandidate: 0, maintenance: 0 };
  const provenance = { present: 0, missing: 0, byOriginKind: {} as Record<string, number>, byEnvironment: {} as Record<string, number>, byAttestation: {} as Record<string, number> };
  for (const event of overlay.events) {
    if (event.forensicStatus === "CONFIRMED_CANARY") classificationCounts.confirmedCanary += 1;
    else if (event.forensicStatus === "PRODUCTION_CANDIDATE") classificationCounts.productionCandidate += 1;
    else if (event.forensicStatus === "MAINTENANCE") classificationCounts.maintenance += 1;
    const envelope = runtimeProvenanceForRow(event as unknown as Record<string, unknown>);
    if (envelope === null) { provenance.missing += 1; continue; }
    provenance.present += 1;
    provenance.byOriginKind[envelope.origin_kind] = (provenance.byOriginKind[envelope.origin_kind] ?? 0) + 1;
    provenance.byEnvironment[envelope.environment_class] = (provenance.byEnvironment[envelope.environment_class] ?? 0) + 1;
    provenance.byAttestation[envelope.attestation_level] = (provenance.byAttestation[envelope.attestation_level] ?? 0) + 1;
  }
  return {
    active: overlay.active,
    indicator: overlay.active ? "FORENSIC CLASSIFICATION ACTIVE" : "FORENSIC CLASSIFICATION INACTIVE",
    counts: overlay.counts,
    snapshot: snapshot ? { id: snapshot.id, sha256: snapshot.sha256, schemaVersion: snapshot.schemaVersion, cutoff: snapshot.cutoff, eventCount: snapshot.eventCount, traceCount: snapshot.traceCount } : null,
    artifacts: overlay.manifest ? {
      classification: artifact(overlay.manifest.classificationArtifact),
      report: artifact(overlay.manifest.reportArtifact),
      artifactRoot: basename(overlay.manifest.artifactRoot),
      procedureId: overlay.manifest.procedureId,
      bindingMode: overlay.manifest.bindingMode,
      formatVersion: overlay.manifest.formatVersion,
      classificationVersion: overlay.manifest.classificationVersion,
    } : null,
    diagnostics: overlay.diagnostics,
    provenance,
    classificationCounts,
    profiles: { raw: "all source events", trustedOperational: "CONFIRMED_PRODUCTION only" },
    trustedOperational: {
      status: trustedOperationalMeasured ? "MEASURED" : "NOT_MEASURED",
      eventCount: overlay.counts.confirmedProduction,
      reason: trustedOperationalMeasured
        ? "only CONFIRMED_PRODUCTION events are included"
        : overlay.active
          ? "no event has independently confirmed production provenance"
          : "forensic overlay is inactive; raw telemetry is shown for safety",
    },
  };
}
function trustedCoverage(root: string, events: Record<string, unknown>[]): unknown {
  return events.length === 0
    ? { status: "NOT_MEASURED", reason: "no CONFIRMED_PRODUCTION events are present in the active forensic overlay" }
    : auditInstrumentationCoverage(root, events as never[]);
}

function trustedRuntimeChain(events: Record<string, unknown>[], config: Record<string, unknown> = {}): unknown {
  return events.length === 0
    ? { status: "NOT_MEASURED", reason: "no CONFIRMED_PRODUCTION events are present in the active forensic overlay" }
    : auditRuntimeChain(events as never[], config);
}

function sessions(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  const bySession = new Map<string, { session_id: string; events: number; latest: string | null; components: Set<string>; project_scopes: Set<string>; turn_ids: Set<string>; task_ids: Set<string>; investigation_ids: Set<string>; skill_ids: Set<string> }>();
  for (const row of rows) {
    const id = String(row.session_id ?? "UNKNOWN");
    const entry = bySession.get(id) ?? { session_id: id, events: 0, latest: null, components: new Set<string>(), project_scopes: new Set<string>(), turn_ids: new Set<string>(), task_ids: new Set<string>(), investigation_ids: new Set<string>(), skill_ids: new Set<string>() };
    entry.events += 1;
    entry.latest = entry.latest === null || String(row.finished_at ?? "") > entry.latest ? String(row.finished_at ?? "") : entry.latest;
    if (row.component_id !== null && row.component_id !== undefined) entry.components.add(String(row.component_id));
    for (const [key, target] of [["project_scope", entry.project_scopes], ["turn_id", entry.turn_ids], ["task_id", entry.task_ids], ["investigation_id", entry.investigation_ids], ["skill_id", entry.skill_ids]] as const) {
      if (row[key] !== null && row[key] !== undefined && String(row[key]) !== "") target.add(String(row[key]));
    }
    bySession.set(id, entry);
  }
  return [...bySession.values()].map((entry) => ({ session_id: entry.session_id, events: entry.events, latest: entry.latest, components: [...entry.components], project_scopes: [...entry.project_scopes], turn_ids: [...entry.turn_ids], task_ids: [...entry.task_ids], investigation_ids: [...entry.investigation_ids], skill_ids: [...entry.skill_ids] }));
}

function runtimeEvidence(rows: Record<string, unknown>): Array<{ componentId: string; stage: "invoked" | "executed" | "output_delivered" | "outcome_linked"; status: "INVOKED" | "EXECUTED" | "OUTPUT_DELIVERED" | "OUTCOME_LINKED" | "UNKNOWN"; observedAt: string; reason?: string }> {
  const componentId = String(rows.component_id ?? "unknown");
  const observedAt = String(rows.finished_at ?? rows.started_at ?? rows.created_at ?? "");
  const status = String(rows.status ?? "UNKNOWN");
  const evidence: Array<{ componentId: string; stage: "invoked" | "executed" | "output_delivered" | "outcome_linked"; status: "INVOKED" | "EXECUTED" | "OUTPUT_DELIVERED" | "OUTCOME_LINKED" | "UNKNOWN"; observedAt: string; reason?: string }> = [
    { componentId, stage: "invoked", status: "INVOKED", observedAt },
  ];
  if (status === "SUCCEEDED") {
    evidence.push({ componentId, stage: "executed", status: "EXECUTED", observedAt });
    const operation = String(rows.operation ?? "").toLowerCase();
    const source = String(rows.source ?? "").toLowerCase();
    const outputCount = Number(rows.output_count ?? 0);
    const explicitDelivery = outputCount > 0 && (
      componentId === "integration.mcp"
      || operation.startsWith("handler:")
      || operation.includes("context_delivery")
      || operation.includes("additionalcontext")
      || operation.includes("delivery")
      || source.includes("codex-context")
      || source.includes("context-delivery")
    );
    evidence.push({
      componentId,
      stage: "output_delivered",
      status: explicitDelivery ? "OUTPUT_DELIVERED" : "UNKNOWN",
      observedAt,
      ...(explicitDelivery ? {} : { reason: "no_explicit_local_delivery_boundary" }),
    });
  } else if (status === "FAILED" || status === "BLOCKED" || status === "TIMEOUT") {
    evidence.push({ componentId, stage: "executed", status: status === "BLOCKED" ? "UNKNOWN" : "EXECUTED", observedAt, reason: String(rows.reason ?? status) });
    evidence.push({ componentId, stage: "output_delivered", status: "UNKNOWN", observedAt, reason: String(rows.reason ?? status) });
  } else {
    evidence.push({ componentId, stage: "executed", status: "UNKNOWN", observedAt, reason: status });
    evidence.push({ componentId, stage: "output_delivered", status: "UNKNOWN", observedAt, reason: status });
  }
  return evidence;
}

type ProjectionStatus = "OBSERVED" | "UNKNOWN";

function tableColumns(store: Store, table: string): string[] {
  try { return (store.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>).map((row) => String(row.name ?? "")); } catch { return []; }
}

function safeProjection(store: Store, tables: readonly string[], preferredColumns: readonly string[] = []): Record<string, unknown> {
  const present = tables.filter((table) => tableExists(store, table));
  if (present.length === 0) return { status: "UNKNOWN", reason: "no_supported_storage_table" };
  const summaries = present.map((table) => {
    try {
      const columns = tableColumns(store, table);
      const count = Number((store.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count?: unknown } | undefined)?.count ?? 0);
       const timeColumn = ["updated_at", "occurred_at", "created_at", "calculated_at", "last_calculated_at", "timestamp", "at"].find((column) => columns.includes(column));
      const selected = preferredColumns.filter((column) => columns.includes(column));
      const projection = selected.length > 0 ? selected : columns.filter((column) => /(^id$|_id$|status|state|outcome|strategy|revision|version)/iu.test(column)).slice(0, 10);
      const latest = timeColumn === undefined || projection.length === 0 ? [] : store.db.prepare(`SELECT ${projection.join(",")} FROM ${table} ORDER BY ${timeColumn} DESC LIMIT 5`).all() as Array<Record<string, unknown>>;
      return { table, status: "OBSERVED", count, latest };
    } catch (error) {
      return { table, status: "UNKNOWN", reason: error instanceof Error ? error.name : "query_failed" };
    }
  });
  return { status: "OBSERVED", tables: summaries };
}

function storagePresence(store: Store, tables: readonly string[]): Record<string, unknown> {
  const present = tables.filter((table) => tableExists(store, table));
  if (present.length === 0) return { status: "UNKNOWN", source: "primary.sqlite", reason: "no_supported_primary_table", tables: [] };
  return {
    status: "OBSERVED",
    source: "primary.sqlite",
    tables: present.map((table) => ({ table, count: Number((store.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count?: unknown } | undefined)?.count ?? 0) })),
  };
}

function subsystemSnapshot(store: Store): Record<string, unknown> {
  return {
    experience: { source: "primary.sqlite", ...safeProjection(store, ["experience_meta", "experience_precedents", "experience_recommendations", "experience_feedback", "experience_ratings", "experience_rating_history", "records", "record_meta", "record_provenance", "search_telemetry"], ["id", "key", "value", "title", "kind", "project", "status", "reaction", "outcome", "score_v3", "precedent_id", "updated_at", "occurred_at", "calculated_at", "last_calculated_at"]) },
    engineering: safeProjection(store, ["ai_panic_plans", "ai_panic_tasks", "ai_panic_evidence", "ai_panic_evidence_history"], ["plan_id", "task_id", "evidence_id", "status", "event_type", "occurred_at"]),
    maintenance: safeProjection(store, ["schema_migrations", "runtime_trace_events", "observability_events"], ["version", "event_id", "status", "created_at"]),
    brain: safeProjection(store, ["experience_brain_meta", "experience_brain_policies", "experience_brain_policy_history", "experience_brain_recommendations", "experience_brain_decision_traces", "experience_brain_outcomes", "experience_brain_policy_training"], ["trace_id", "recommendation_id", "outcome_id", "strategy", "status", "outcome", "updated_at", "occurred_at"]),
    memory: safeProjection(store, ["records", "record_meta", "record_provenance", "record_links", "request_traces"], ["record_id", "id", "status", "kind", "updated_at"]),
    investigation: safeProjection(store, ["ai_panic_evidence", "ai_panic_evidence_history", "causal_investigations", "investigations"], ["investigation_id", "evidence_id", "status", "event_type", "occurred_at"]),
    skills: safeProjection(store, ["experience_skill_procedures", "experience_skill_evidence", "experience_skill_evaluations", "experience_skill_feedback", "experience_skill_status_history", "experience_skill_evolution_candidates", "experience_skill_evolution_history", "experience_skill_execution_outcomes", "experience_skill_rejected_edits"], ["skill_id", "procedure_id", "status", "outcome", "updated_at", "created_at"]),
    coordination: safeProjection(store, ["coordination_projects", "coordination_sessions", "coordination_events", "coordination_claims", "coordination_handoffs"], ["project_id", "session_id", "claim_id", "handoff_id", "event_id", "status", "updated_at", "timestamp"]),
    archives: { status: "UNKNOWN", reason: "filesystem_artifact_not_read_by_readonly_projection" },
    compaction: { status: "UNKNOWN", reason: "filesystem_artifact_not_read_by_readonly_projection" },
    snapshots: { status: "UNKNOWN", reason: "filesystem_artifact_not_read_by_readonly_projection" },
  };
}

function diagnosticSnapshot(store: Store, root: string, dbPath: string): Record<string, unknown> {
  const checks: Array<Record<string, unknown>> = [];
  const add = (name: string, status: string, reason: string, details: Record<string, unknown> = {}): void => {
    checks.push({ name, status, reason, ...details });
  };
  try {
    const integrity = store.db.prepare("PRAGMA integrity_check").all() as Array<Record<string, unknown>>;
    const ok = integrity.length === 1 && String(integrity[0]?.integrity_check ?? "") === "ok";
    add("core_health", ok ? "PASS" : "FAIL", ok ? "sqlite integrity_check returned ok" : "sqlite integrity_check reported a problem", { integrity });
  } catch (error) { add("core_health", "FAIL", error instanceof Error ? error.name : "integrity_check_failed"); }
  const schema = tableExists(store, "schema_migrations");
  add("migration_status", schema ? "PASS" : "UNKNOWN", schema ? "schema_migrations is readable" : "schema_migrations is unavailable");
  const registry = validateComponentRegistry(root);
  add("component_registry", registry.length === 0 ? "PASS" : "FAIL", registry.length === 0 ? "registry sources and declarations are consistent" : "registry validation reported issues", { issue_count: registry.length });
  add("runtime_trace", tableExists(store, "runtime_trace_events") ? "PASS" : "UNKNOWN", tableExists(store, "runtime_trace_events") ? "primary runtime trace table is available" : "runtime trace migration is unavailable");
  add("mcp_connectivity", "UNKNOWN", "local UI cannot prove a separate MCP client transport is connected");
  add("bae_provider", tableExists(store, "bae_tasks") ? "UNKNOWN" : "NOT_APPLICABLE", tableExists(store, "bae_tasks") ? "BAE state is present; provider inference is not provider execution" : "BAE primary tables are unavailable");
  add("codex_hooks", "UNKNOWN", "configuration and local adapter evidence do not prove trusted host execution");
  add("project_isolation", "PASS", "UI is bound to one configured workspace root", { root });
  add("storage_integrity", "PASS", "read-only SQLite handle is open", { db_path: dbPath });
  return { status: checks.some((check) => check.status === "FAIL") ? "FAIL" : "OBSERVED", checks };
}

function databaseIdentitySnapshot(dbPath: string, root: string, env: Record<string, string | undefined> = process.env): Record<string, unknown> {
  const configuredPrimary = dbPathFromEnv(env, root);
  const expectedSchemaVersion = SCHEMA_VERSION;
  const configuredBae = env.BLACKBIRD_BAE_DB?.trim();
  const legacyPaths = ["data/blackbird-bae.sqlite", "data/blackbird-coordination.sqlite", ...(configuredBae === undefined ? [] : [configuredBae])];
  const identities = [
    inspectDatabaseIdentity({ componentId: "ui.local-dashboard", configuredPath: dbPath, pathSource: "injected", env, cwd: root, primaryPath: configuredPrimary, legacyPaths, expectedSchemaVersion, pid: process.pid, readOnly: true, config: { root, resolution: "ui.options.dbPath" } }),
    ...["lite", "mcp", "codex-hooks", "maintenance"].map((componentId) => inspectDatabaseIdentity({ componentId, env, envKey: "BLACKBIRD_DB", cwd: root, primaryPath: configuredPrimary, legacyPaths, expectedSchemaVersion, pid: process.pid, readOnly: true, config: { root, resolution: "BLACKBIRD_DB-or-default" } })),
    configuredBae === undefined
      ? inspectDatabaseIdentity({ componentId: "bae", env, envKey: "BLACKBIRD_DB", cwd: root, primaryPath: configuredPrimary, legacyPaths, expectedSchemaVersion, pid: process.pid, readOnly: true, config: { root, resolution: "BLACKBIRD_DB-primary-default" } })
      : inspectDatabaseIdentity({ componentId: "bae", configuredPath: configuredBae, pathSource: "explicit", env, cwd: root, primaryPath: configuredPrimary, legacyPaths, expectedSchemaVersion, pid: process.pid, readOnly: true, config: { root, resolution: "BLACKBIRD_BAE_DB" } }),
  ];
  const primary = identities.find((item) => item.componentId === "mcp") ?? identities[0];
  const ui = identities.find((item) => item.componentId === "ui.local-dashboard") ?? null;
  return { status: identities.some((item) => item.status === "FAIL") ? "FAIL" : "OBSERVED", primary, ui, components: identities, comparison: compareDatabaseIdentities(identities) };
}

function html(token: string): string {
  const escaped = JSON.stringify(token).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("&", "\\u0026");
  const agentRunsHref = `/agent-runs?token=${encodeURIComponent(token)}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>BBDB Observatory</title><style>
:root{color-scheme:dark;--bg:#111827;--panel:#1f2937;--line:#374151;--muted:#9ca3af;--text:#e5e7eb;--accent:#38bdf8;--good:#34d399;--warn:#fbbf24;--bad:#fb7185}*{box-sizing:border-box}body{font:14px system-ui,sans-serif;margin:0;background:var(--bg);color:var(--text)}header{padding:16px 22px;border-bottom:1px solid var(--line);display:flex;gap:18px;align-items:end;justify-content:space-between;flex-wrap:wrap}h1{margin:0;font-size:22px;letter-spacing:0}h2{font-size:15px;margin:0 0 10px}h3{font-size:13px;margin:14px 0 7px;color:#cbd5e1}p{margin:5px 0;color:var(--muted)}main{padding:18px;display:grid;gap:14px;grid-template-columns:repeat(12,minmax(0,1fr))}section{border:1px solid var(--line);padding:13px;background:var(--panel);border-radius:6px;min-width:0}.span-4{grid-column:span 4}.span-6{grid-column:span 6}.span-8{grid-column:span 8}.span-12{grid-column:1/-1}.toolbar{display:flex;gap:7px;align-items:end;flex-wrap:wrap}.toolbar label{display:grid;gap:3px;color:var(--muted);font-size:11px}input,select,button{font:inherit;color:var(--text);background:#111827;border:1px solid #4b5563;border-radius:4px;padding:6px 8px}button{cursor:pointer}button:hover,button:focus-visible{border-color:var(--accent);outline:2px solid #075985}button.primary{background:#075985;border-color:#0ea5e9}.scroll{max-height:360px;overflow:auto}pre{white-space:pre-wrap;max-height:360px;overflow:auto;color:#d1d5db;margin:0}.table-wrap{overflow:auto}table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:6px;border-bottom:1px solid var(--line);font-size:12px;vertical-align:top}th{color:#cbd5e1;position:sticky;top:0;background:var(--panel)}tr[data-id],tr[data-event]{cursor:pointer}tr[data-id]:hover,tr[data-event]:hover{background:#26364a}.status{font-size:11px;padding:2px 5px;border-radius:3px;border:1px solid var(--line);display:inline-block}.SUCCEEDED,.EXECUTED,.OUTPUT_DELIVERED{color:var(--good)}.FAILED,.BLOCKED,.TIMEOUT{color:var(--bad)}.UNKNOWN,.SKIPPED,.NOT_APPLICABLE{color:var(--warn)}.arch-graph{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px}.node{min-height:50px;text-align:left;background:#172033}.node.active{border-color:var(--accent);box-shadow:0 0 0 1px #075985}.edge-list{display:grid;gap:4px;margin-top:10px}.edge{font-size:12px;color:#cbd5e1;padding:4px 6px;border-left:3px solid #64748b}.edge.runtime_invocation{border-color:var(--accent)}.muted{color:var(--muted)}.metric{font-size:22px;color:var(--accent);font-weight:650}.chips{display:flex;gap:5px;flex-wrap:wrap}.chip{border:1px solid var(--line);border-radius:4px;padding:3px 6px;font-size:11px}.empty{color:var(--muted);padding:10px 0}@media(max-width:900px){.span-4,.span-6,.span-8{grid-column:1/-1}header{align-items:start}}
</style></head><body><header><div><h1>BBDB Observatory</h1><p id="headline">Primary SQLite runtime evidence</p><a href="${agentRunsHref}">Agent Runs</a></div><div class="toolbar"><label>Profile<select id="profile-filter"><option value="raw">Raw Telemetry</option><option value="trusted">Trusted Operational Telemetry</option></select></label><label>Category<select id="category-filter"><option value="">All categories</option><option>CONFIRMED_TEST</option><option>CONFIRMED_CANARY</option><option>CONFIRMED_PRODUCTION</option><option>PRODUCTION_CANDIDATE</option><option>MAINTENANCE</option><option>AMBIGUOUS</option><option>UNKNOWN</option><option>DUPLICATE</option><option>UNCLASSIFIED</option></select></label><label>Session<select id="session-filter"><option value="">All sessions</option></select></label><label>Status<select id="status-filter"><option value="">All statuses</option><option>SUCCEEDED</option><option>FAILED</option><option>BLOCKED</option><option>SKIPPED</option><option>UNKNOWN</option></select></label><label>Component<input id="component-filter" placeholder="component id"></label><label>Operation<input id="operation-filter" placeholder="operation or event"></label><label>Project<input id="project-filter" placeholder="scope"></label><label>Turn<input id="turn-filter" placeholder="turn id"></label><label>Since<input id="since-filter" type="datetime-local"></label><label>Until<input id="until-filter" type="datetime-local"></label><button class="primary" id="refresh">Refresh</button></div></header><main>
 <section class="span-12" id="forensic-section" data-active-label="FORENSIC CLASSIFICATION ACTIVE"><h2 id="forensic-heading">FORENSIC CLASSIFICATION CHECKING</h2><div id="forensic">Loading...</div></section>
<section class="span-4" id="health-section"><h2>System Health</h2><pre id="health">Loading...</pre></section>
<section class="span-4" id="identity-section"><h2>Database Identity</h2><pre id="identity">Loading...</pre></section>
<section class="span-4" id="diagnostics-section"><h2>Guided Diagnostics</h2><div id="diagnostics">Loading...</div></section>
<section class="span-4" id="profile-section"><h2>Lite / UI Consistency</h2><pre id="profile">Loading...</pre></section>
<section class="span-8" id="sessions-section"><h2>Sessions</h2><div id="sessions" class="table-wrap">Loading...</div></section>
<section class="span-12" id="matrix-section"><h2>Integration Matrix</h2><h3>Raw Telemetry</h3><div id="matrix" class="table-wrap">Loading...</div><h3>Trusted Operational Telemetry</h3><div id="trusted-matrix" class="table-wrap">Loading...</div></section><section class="span-12" id="usage-section"><h2>Component Usage</h2><div id="usage" class="table-wrap">Loading...</div></section>
<section class="span-6" id="coverage-section"><h2>Instrumentation Coverage</h2><pre id="coverage">Loading...</pre></section>
<section class="span-6" id="chain-section"><h2>Runtime Chain Audit</h2><pre id="chain">Loading...</pre></section>
<section class="span-6" id="architecture-section"><h2>Architecture Visualizer</h2><div id="architecture">Loading...</div></section>
<section class="span-6" id="detail-section"><h2>Selected Component / Event</h2><div id="detail"><div class="empty">Select a component or runtime event.</div></div></section>
<section class="span-12" id="timeline-section"><h2>Runtime Timeline</h2><div id="timeline" class="table-wrap">Loading...</div></section>
<section class="span-4" id="experience-section"><h2>Experience</h2><div id="experience">Loading...</div></section>
<section class="span-4" id="engineering-section"><h2>Engineering</h2><div id="engineering">Loading...</div></section>
<section class="span-4" id="maintenance-section"><h2>Maintenance</h2><div id="maintenance">Loading...</div></section>
<section class="span-4" id="brain-section"><h2>Brain Inspector</h2><div id="brain">Loading...</div></section>
<section class="span-4" id="memory-section"><h2>Memory Explorer</h2><div id="memory">Loading...</div></section>
<section class="span-4" id="investigation-section"><h2>Investigation Viewer</h2><div id="investigation">Loading...</div></section>
<section class="span-6" id="skills-section"><h2>Skill Manager</h2><div id="skills">Loading...</div></section>
<section class="span-6" id="coordination-section"><h2>Coordination Monitor</h2><div id="coordination">Loading...</div></section>
</main><script>
const token="${escaped}";
const state={health:null,identity:null,coverage:null,diagnostics:null,profile:null,chain:null,forensic:null,matrix:[],trustedMatrix:[],traces:[],usageRaw:[],usageTrusted:[],architecture:null,sessions:[],subsystems:null,selectedComponent:"",selectedEvent:null,loading:false};
const get=async(path)=>{const response=await fetch(path,{headers:{Authorization:"Bearer "+token}});if(!response.ok)throw new Error(response.status+" "+response.statusText);return response.json()};
const esc=(value)=>String(value??"").replace(/[&<>"']/g,(char)=>({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[char]));
const status=(value)=>"<span class=\"status "+esc(value)+"\">"+esc(value||"UNKNOWN")+"</span>";
const byId=(id)=>document.getElementById(id);
function query(){const params=new URLSearchParams();const fields=[["session","session-filter"],["status","status-filter"],["component","component-filter"],["project","project-filter"],["turn","turn-filter"],["operation","operation-filter"]];for(const [key,id] of fields){const value=byId(id).value.trim();if(value)params.set(key,value)}const profile=byId("profile-filter").value;if(profile)params.set("profile",profile);const category=byId("category-filter").value;if(category)params.set("category",category);for(const [key,id] of [["since","since-filter"],["until","until-filter"]]){const value=byId(id).value;if(value)params.set(key,new Date(value).toISOString())}params.set("limit","5000");return params.toString()}
 function renderForensic(){const body=state.forensic||{};const counts=body.counts||{};const classification=body.classificationCounts||{};const snapshot=body.snapshot||{};const diagnostics=body.diagnostics||[];const trusted=body.trustedOperational||{};const provenance=body.provenance||{};const label=body.active?"FORENSIC CLASSIFICATION ACTIVE":"FORENSIC CLASSIFICATION INACTIVE - RAW FALLBACK";byId("forensic-heading").textContent=label;byId("forensic").innerHTML="<p class=metric>"+esc(label)+"</p><div class=chips>"+[["raw",counts.raw],["confirmed test",counts.confirmedTest],["confirmed canary",classification.confirmedCanary],["confirmed production",counts.confirmedProduction],["production candidate",classification.productionCandidate],["maintenance",classification.maintenance],["ambiguous",counts.ambiguous],["unknown",counts.unknown],["unclassified",counts.unclassified],["duplicate",counts.duplicate]].map(([name,value])=>"<span class=chip>"+esc(name)+": "+esc(value===undefined?"NOT_MEASURED":value)+"</span>").join("")+"</div><p class=muted>Classification coverage: "+esc(Math.round(Number(counts.coverage||0)*100))+"% | cutoff: "+esc(snapshot.cutoff||"NOT_MEASURED")+" | SHA-256: "+esc(snapshot.sha256||"NOT_MEASURED")+" | Trusted production: "+esc(trusted.status||"NOT_MEASURED")+" | Provenance: "+esc(provenance.present||0)+" present / "+esc(provenance.missing||0)+" missing</p>"+(diagnostics.length?"<pre>"+esc(JSON.stringify(diagnostics,null,2))+"</pre>":"")}
function renderHealth(){byId("health").textContent=JSON.stringify(state.health,null,2);const runtime=state.health?.runtime_trace;byId("headline").textContent=(runtime?.state||"UNKNOWN")+" runtime trace · "+String(runtime?.checks?.event_count??"0")+" events"}
function renderIdentity(){byId("identity").textContent=JSON.stringify(state.identity||{status:"UNKNOWN",reason:"database identity unavailable"},null,2)}
function renderDiagnostics(){const checks=state.diagnostics?.checks||[];byId("diagnostics").innerHTML=checks.length?checks.map((check)=>"<p>"+status(check.status)+" <b>"+esc(check.name)+"</b><br><span class=muted>"+esc(check.reason)+"</span></p>").join(""):"<div class=empty>UNKNOWN: no diagnostics</div>"}
function renderProfile(){byId("profile").textContent=JSON.stringify(state.profile||{status:"UNKNOWN",reason:"profile consistency unavailable"},null,2)}
function renderCoverage(){const body=state.coverage||{};const raw=body.raw||body;const trusted=body.trustedOperational||{status:"NOT_MEASURED",summary:{}};byId("coverage").textContent=JSON.stringify({raw:{status:raw.status||"UNKNOWN",summary:raw.summary||{},blindSpots:(raw.discoveredModules||[]).flatMap((item)=>item.blindSpots||[]).slice(0,20)},trustedOperational:{status:trusted.status||"NOT_MEASURED",summary:trusted.summary||{}},forensic:body.forensic||{}},null,2)}
function renderChain(){const body=state.chain||{};byId("chain").textContent=JSON.stringify({raw:body.raw||body.audit||{status:"UNKNOWN"},trustedOperational:body.trustedOperational||{status:"NOT_MEASURED"},forensic:body.forensic||{}},null,2)}
function renderSessions(){const rows=state.sessions;const current=byId("session-filter").value;byId("session-filter").innerHTML="<option value=\"\">All sessions</option>"+rows.map((row)=>"<option value=\""+esc(row.session_id)+"\">"+esc(row.session_id)+" ("+esc(row.events)+")</option>").join("");const selected=current||new URLSearchParams(location.search).get("session")||"";byId("session-filter").value=selected;const list=(row,key)=>esc((row[key]||[]).join(", ")||"UNKNOWN");byId("sessions").innerHTML=rows.length?"<table><tr><th>Session</th><th>Events</th><th>Latest</th><th>Project</th><th>Turns</th><th>Tasks</th><th>Investigations</th><th>Skills</th><th>Components</th></tr>"+rows.map((row)=>"<tr data-session=\""+esc(row.session_id)+"\"><td>"+esc(row.session_id)+"</td><td>"+esc(row.events)+"</td><td>"+esc(row.latest)+"</td><td>"+list(row,"project_scopes")+"</td><td>"+list(row,"turn_ids")+"</td><td>"+list(row,"task_ids")+"</td><td>"+list(row,"investigation_ids")+"</td><td>"+list(row,"skill_ids")+"</td><td>"+esc((row.components||[]).join(", "))+"</td></tr>").join("")+"</table>":"<div class=empty>No observed sessions</div>"}
function renderMatrix(){const cols=["implemented","registered","exposed","wired","configured","trusted","invoked","executed","output_delivered","outcome_linked"];const render=(rows)=>rows.length?"<table><tr><th>Component</th><th>Category</th>"+cols.map((col)=>"<th>"+esc(col.replaceAll("_"," "))+"</th>").join("")+"<th>Known limitations</th><th>Last activity</th></tr>"+rows.map((row)=>"<tr data-id=\""+esc(row.componentId)+"\"><td>"+esc(row.component)+"<br><span class=muted>"+esc(row.componentId)+"</span></td><td>"+esc(row.category)+"</td>"+cols.map((col)=>"<td>"+status(row[col])+"</td>").join("")+"<td>"+esc(Array.isArray(row.knownLimitations)?row.knownLimitations.join("; "):"UNKNOWN")+"</td><td>"+esc(row.lastActivity||"UNKNOWN")+"</td></tr>").join("")+"</table>":"<div class=empty>NOT MEASURED: no component evidence</div>";byId("matrix").innerHTML=render(state.matrix);byId("trusted-matrix").innerHTML=render(state.trustedMatrix)}
function renderUsage(){const usage=new Map();const add=(row,key)=>{const component=String(row.component_id||"unknown");const current=usage.get(component)||{raw:0,trusted:0};current[key]+=1;usage.set(component,current)}for(const row of state.usageRaw)add(row,"raw");for(const row of state.usageTrusted)if(row.forensicStatus==="CONFIRMED_PRODUCTION")add(row,"trusted");const rows=[...usage.entries()].sort((a,b)=>a[0].localeCompare(b[0]));byId("usage").innerHTML=rows.length?"<table><tr><th>Component</th><th>Raw events</th><th>Trusted production events</th><th>Trusted status</th></tr>"+rows.map(([component,value])=>"<tr><td>"+esc(component)+"</td><td>"+esc(value.raw)+"</td><td>"+esc(value.trusted)+"</td><td>"+status(value.trusted>0?"MEASURED":"NOT_MEASURED")+"</td></tr>").join("")+"</table>":"<div class=empty>NOT MEASURED: no runtime events</div>"}
function renderArchitecture(){const graph=state.architecture||{};const nodes=(graph.nodes||[]).slice(0,80);const edges=(graph.edges||[]).slice(0,160);byId("architecture").innerHTML="<div class=arch-graph>"+nodes.map((node)=>"<button class=\"node "+(state.selectedComponent===node.id?"active":"")+" data-id=\""+esc(node.id)+"\"><strong>"+esc(node.name)+"</strong><br><span class=muted>"+esc(node.category)+"</span></button>").join("")+"</div><h3>Confirmed edges</h3><div class=edge-list>"+(edges.length?edges.map((edge)=>"<div class=\"edge "+esc(edge.type)+"\"><b>"+esc(edge.source)+" → "+esc(edge.target)+"</b> <span class=muted>"+esc(edge.type)+(edge.status?" · "+esc(edge.status):"")+"</span></div>").join(""):"<div class=empty>No static or runtime edges observed</div>")+"</div>"}
function renderTimeline(){const rows=state.traces;const provenanceLabel=(row)=>{const p=row.provenance||{};return p&&p.origin_kind?(String(p.origin_kind)+" / "+String(p.environment_class||"UNKNOWN")+" / "+String(p.attestation_level||"UNKNOWN")):"PROVENANCE_MISSING"};byId("timeline").innerHTML=rows.length?"<table><tr><th>Started</th><th>Component</th><th>Operation</th><th>Session</th><th>Status</th><th>Forensic category</th><th>Provenance</th><th>Duration</th><th>Rationale</th></tr>"+rows.map((row)=>"<tr data-event=\""+esc(row.event_id)+"\"><td>"+esc(row.started_at)+"</td><td>"+esc(row.component_id)+"</td><td>"+esc(row.operation)+"</td><td>"+esc(row.session_id||"UNKNOWN")+"</td><td>"+status(row.status)+"</td><td>"+status(row.forensicStatus||"UNCLASSIFIED")+"</td><td>"+esc(provenanceLabel(row))+"</td><td>"+esc(row.duration_ms??"UNKNOWN")+"</td><td>"+esc(row.forensicRationale||row.reason||"") +"</td></tr>").join("")+"</table>":"<div class=empty>No runtime events observed</div>"}
function componentRows(category){return state.matrix.filter((row)=>row.category===category||String(row.componentId).startsWith(category+"."))}
function mini(rows){return rows.length?"<div class=chips>"+rows.map((row)=>"<button class=chip data-id=\""+esc(row.componentId)+"\">"+esc(row.componentId)+" · "+esc(row.invoked)+"</button>").join("")+"</div>":"<div class=empty>No registered components</div>"}
function renderSubsystems(){const memory=state.matrix.filter((row)=>row.category==="memory");const intelligence=state.matrix.filter((row)=>row.category==="intelligence");const coordination=state.matrix.filter((row)=>row.category==="coordination");const data=state.subsystems||{};const view=(key,extra="")=>{const value=data[key];if(!value||value.status!=="OBSERVED")return "<div class=empty>UNKNOWN: "+esc(value?.reason||"no observable storage")+"</div>";const tables=(value.tables||[]);const latest=tables.flatMap((table)=>Array.isArray(table.latest)?table.latest.slice(0,3).map((row)=>({table:table.table,row})):[]).slice(0,8);const fields=(row)=>["id","event_id","record_id","trace_id","status","outcome","strategy","version","updated_at","created_at"].filter((key)=>row&&row[key]!==undefined&&row[key]!==null).map((key)=>esc(key)+"="+esc(row[key])).join(" ");return "<div class=metric>"+esc(tables.reduce((sum,row)=>sum+Number(row.count||0),0))+"</div><p>Observed rows across "+esc(tables.length)+" tables</p><div class=chips>"+tables.map((row)=>"<span class=chip>"+esc(row.table)+" "+esc(row.count)+"</span>").join("")+"</div><h3>Latest observed values</h3><div class=scroll>"+(latest.length?latest.map((item)=>"<p class=muted>"+esc(item.table)+": "+fields(item.row)+"</p>").join(""):"<div class=empty>No bounded latest rows</div>")+"</div>"+extra};byId("experience").innerHTML=view("experience");byId("engineering").innerHTML=view("engineering");byId("maintenance").innerHTML=view("maintenance")+view("archives")+view("compaction")+view("snapshots");byId("brain").innerHTML=view("brain");byId("memory").innerHTML=view("memory");byId("investigation").innerHTML=view("investigation");byId("skills").innerHTML=view("skills");byId("coordination").innerHTML=view("coordination")+mini(coordination)}
function renderDetail(){if(state.selectedEvent){const row=state.traces.find((event)=>event.event_id===state.selectedEvent);if(row){const refs=Array.isArray(row.forensicEvidenceRefs)?row.forensicEvidenceRefs:[];const provenance=row.provenance||null;byId("detail").innerHTML="<h3>Forensic rationale</h3><p>Category: "+status(row.forensicStatus||"UNCLASSIFIED")+"</p><p>"+esc(row.forensicRationale||"NOT_MEASURED: no classification rationale")+"</p>"+(refs.length?"<p>Sources: "+refs.map((ref)=>esc(ref)).join("; ")+"</p>":"<p class=muted>Sources: NOT_MEASURED</p>")+"<h3>Runtime provenance</h3><p>"+esc(provenance?JSON.stringify(provenance):"PROVENANCE_MISSING")+"</p><p class=muted>Context delivery is local hook output evidence; model consumption requires a separate behavioral reference.</p><pre>"+esc(JSON.stringify(row,null,2))+"</pre>"}return}if(state.selectedComponent){get("/api/component/"+encodeURIComponent(state.selectedComponent)).then((body)=>{byId("detail").innerHTML="<h3>"+esc(body.component.name)+"</h3><p class=muted>"+esc(body.component.id)+"</p><h3>Raw Telemetry</h3><pre>"+esc(JSON.stringify(body.events,null,2))+"</pre><h3>Trusted Operational Telemetry</h3><pre>"+esc(JSON.stringify(body.trustedOperationalEvents||[],null,2))+"</pre>"}).catch((error)=>{byId("detail").textContent=String(error)});return}byId("detail").innerHTML="<div class=empty>Select a component or runtime event.</div>"}
async function load(){if(state.loading)return;state.loading=true;try{const params=query();const usageRawParams=new URLSearchParams(params);usageRawParams.set("profile","raw");const usageTrustedParams=new URLSearchParams(usageRawParams);usageTrustedParams.set("profile","trusted");const [health,components,traces,usageRaw,usageTrusted,architecture,sessions,subsystems,identity,coverage,diagnostics,profile,chain,forensic]=await Promise.all([get("/api/health"),get("/api/components?"+params),get("/api/traces?"+params),get("/api/traces?"+usageRawParams),get("/api/traces?"+usageTrustedParams),get("/api/architecture?"+params),get("/api/sessions?"+params),get("/api/subsystems"),get("/api/db-identity"),get("/api/coverage?"+params),get("/api/diagnostics"),get("/api/profile-consistency"),get("/api/runtime-chain?"+params),get("/api/forensic")]);state.health=health;state.matrix=components.matrix||[];state.trustedMatrix=components.trustedOperationalMatrix||[];state.traces=traces.events||[];state.usageRaw=usageRaw.events||[];state.usageTrusted=usageTrusted.events||[];state.architecture=architecture;state.sessions=(byId("profile-filter").value==="trusted"?sessions.trustedOperational:sessions.raw)||sessions.sessions||[];state.subsystems=subsystems.subsystems||{};state.identity=identity;state.coverage=coverage;state.diagnostics=diagnostics;state.profile=profile;state.chain=chain;state.forensic=forensic;renderHealth();renderIdentity();renderDiagnostics();renderProfile();renderCoverage();renderChain();renderForensic();renderSessions();renderMatrix();renderUsage();renderArchitecture();renderTimeline();renderSubsystems();renderDetail()}catch(error){byId("health").textContent=String(error);byId("forensic").innerHTML="<p class=\"status UNKNOWN\">RAW FALLBACK</p><p class=muted>"+esc(error)+"</p>"}finally{state.loading=false}}
document.addEventListener("click",(event)=>{const target=event.target instanceof Element?event.target.closest("[data-id],[data-event],[data-session]"):null;if(!target)return;if(target.dataset.event){state.selectedEvent=target.dataset.event;state.selectedComponent="";renderDetail();return}if(target.dataset.session!==undefined){byId("session-filter").value=target.dataset.session;load();return}if(target.dataset.id){state.selectedComponent=target.dataset.id;state.selectedEvent=null;renderArchitecture();renderDetail()}});byId("refresh").addEventListener("click",()=>load());for(const id of ["profile-filter","category-filter","session-filter","status-filter","component-filter","operation-filter","project-filter","turn-filter","since-filter","until-filter"])byId(id).addEventListener("change",()=>load());load();document.addEventListener("visibilitychange",()=>{if(document.visibilityState==="visible")load()});setInterval(()=>{if(document.visibilityState==="visible")load()},5000);
</script></body></html>`;
}

export function createUiServer(options: UiServerOptions): UiServerHandle {
  const host = options.host ?? "127.0.0.1";
  if (host !== "127.0.0.1") throw new Error("BBDB UI only supports 127.0.0.1 bind");
  const token = safeToken(options.token ?? "");
  const env = options.env ?? process.env;
  const forensicConfigured = options.forensicManifestPath !== undefined
    || options.forensicSnapshotPath !== undefined
    || options.forensicClassificationPath !== undefined
    || options.forensicReportPath !== undefined
    || env.BLACKBIRD_FORENSIC_MANIFEST !== undefined
    || env.BLACKBIRD_FORENSIC_SNAPSHOT !== undefined
    || env.BLACKBIRD_FORENSIC_CLASSIFICATION !== undefined
    || env.BLACKBIRD_FORENSIC_REPORT !== undefined;
  // A forensic reporting instance is never allowed to open a writable store,
  // even when a caller passes the legacy mutation opt-in explicitly.
  const allowMutations = forensicConfigured ? false : (options.allowMutations ?? true);
  const maxTraceRows = Math.max(1, Math.min(5000, Math.trunc(options.maxTraceRows ?? 5000)));
  let store: Store | null = null;
  try {
    store = openStore({ path: options.dbPath, readonly: true, schemaCheck: "enforce", busyTimeoutMs: 250 });
  } catch {
    // The health endpoint reports the schema/open failure; UI startup remains inspectable.
  }
  const root = options.root ?? process.cwd();
  const withAgentStore = <T>(read: (agentStore: Store) => T): T => {
    if (store === null) throw new Error("AGENT_REGISTRY_UNAVAILABLE");
    return read(store);
  };
  const server = createHttpServer(async (req, res) => {
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : options.port ?? 0;
    const mutating = req.method !== "GET" && req.method !== "HEAD";
    if (!hostHeaderMatches(req.headers.host, port) || !originAllowed(req, port, mutating)) return json(res, 403, { error: "LOOPBACK_ORIGIN_REQUIRED" });
    const requestUrl = new URL(req.url ?? "/", `http://127.0.0.1:${port || 1}`);
    if ((requestUrl.pathname === "/" || requestUrl.pathname === "/agent-runs") && (req.method === "GET" || req.method === "HEAD")) {
      const presented = headerToken(req) ?? requestUrl.searchParams.get("token");
      if (!equalToken(presented, token)) return json(res, 401, { error: "AUTH_REQUIRED" });
      const body = requestUrl.pathname === "/agent-runs" ? agentRunsHtml(token) : html(token);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(req.method === "HEAD" ? undefined : body);
    }
    if (!equalToken(headerToken(req), token)) return json(res, 401, { error: "AUTH_REQUIRED" });
    if (mutating && !allowMutations) return json(res, 405, { error: "READ_ONLY_REPORTING", allowed: ["GET"] });
    if (req.method === "GET" && requestUrl.pathname === "/api/agent-runs") {
      try {
        return withAgentStore((agentStore) => agentRegistryReady(agentStore)
          ? json(res, 200, { state: "OBSERVED", runs: agentRunRows(agentStore, requestUrl), source: "primary.agent_runs" })
          : json(res, 200, { state: "UNKNOWN", detail: "Agent Runtime Registry V21 is unavailable", runs: [], source: "primary.sqlite" }));
      } catch { return json(res, 503, { state: "UNKNOWN", error: "AGENT_REGISTRY_UNAVAILABLE" }); }
    }
    if (req.method === "GET" && requestUrl.pathname === "/api/agent-processes") {
      try {
        return withAgentStore((agentStore) => agentRegistryReady(agentStore)
          ? json(res, 200, { state: "OBSERVED", processes: agentProcessRows(agentStore, requestUrl), source: "primary.agent_processes" })
          : json(res, 200, { state: "UNKNOWN", detail: "Agent Runtime Registry V21 is unavailable", processes: [], source: "primary.sqlite" }));
      } catch { return json(res, 503, { state: "UNKNOWN", error: "AGENT_REGISTRY_UNAVAILABLE" }); }
    }
    const runRoute = requestUrl.pathname.match(/^\/api\/agent-runs\/([^/]+)(?:\/(events|activity))?$/u);
    if (req.method === "GET" && runRoute !== null) {
      let runId: string;
      try { runId = decodeURIComponent(runRoute[1]).slice(0, 160); } catch { return json(res, 400, { error: "INVALID_RUN_ID" }); }
      const view = runRoute[2] ?? "detail";
      const limit = agentRunLimit(requestUrl);
      try {
        return withAgentStore((agentStore) => {
          if (!agentRegistryReady(agentStore)) return json(res, 200, { state: "UNKNOWN", detail: "Agent Runtime Registry V21 is unavailable", ...(view === "detail" ? { run: null } : { events: [] }), source: "primary.sqlite" });
          const run = agentStore.db.prepare("SELECT * FROM agent_runs WHERE run_id=?").get(runId) as Record<string, unknown> | undefined;
          if (run === undefined || listPrivateAgentRunIds(agentStore.db, [runId]).has(runId)) return json(res, 404, { error: "AGENT_RUN_NOT_FOUND" });
          if (view === "detail") {
            const processes = agentStore.db.prepare(`SELECT p.process_key,p.pid,p.process_created_at,p.ppid,p.executable_path,p.working_directory,
                p.last_seen_at,p.ended_at,p.exit_code,p.status,rp.process_role,rp.source AS association_source,rp.confidence AS association_confidence
              FROM agent_processes p JOIN agent_run_processes rp ON rp.process_key=p.process_key
              WHERE rp.run_id=? ORDER BY rp.created_at DESC LIMIT 100`).all(runId) as Array<Record<string, unknown>>;
            return json(res, 200, { state: "OBSERVED", run: { ...run, processes }, source: "primary.agent_runs" });
          }
          const activityClause = view === "activity" ? " AND (event_type LIKE 'FILE_%' OR event_type IN ('COMMAND_EXECUTED','TOOL_STARTED','TOOL_COMPLETED','TOOL_FAILED'))" : "";
          const events = agentStore.db.prepare(`SELECT event_id,run_id,event_type,timestamp,source,confidence,tool_name,file_path,operation,exit_code
            FROM agent_run_events WHERE run_id=?${activityClause} ORDER BY timestamp DESC,event_id DESC LIMIT ?`).all(runId, limit) as Array<Record<string, unknown>>;
          return json(res, 200, { state: "OBSERVED", events, source: "primary.agent_run_events" });
        });
      } catch { return json(res, 503, { state: "UNKNOWN", error: "AGENT_REGISTRY_UNAVAILABLE" }); }
    }
    if (req.method !== "GET") {
      const managementPath = requestUrl.pathname === "/api/maintenance/prune-trace" || requestUrl.pathname === "/api/management/rollback-policy" || requestUrl.pathname === "/api/management/accept-skill-evolution";
      if (req.method !== "POST" || !managementPath) return json(res, 405, { error: "READ_ONLY", allowed: ["GET", "POST /api/maintenance/prune-trace", "POST /api/management/rollback-policy", "POST /api/management/accept-skill-evolution"] });
      let body: Record<string, unknown>;
      try { body = await readJsonBody(req); } catch (error) { return json(res, 400, { error: error instanceof Error ? error.message : "INVALID_JSON" }); }
      if (requestUrl.pathname === "/api/management/rollback-policy" || requestUrl.pathname === "/api/management/accept-skill-evolution") {
        const isRollback = requestUrl.pathname.endsWith("rollback-policy");
        const expectedOperation = isRollback ? "rollback_policy" : "accept_skill_evolution";
        const expectedConfirmation = isRollback ? "CONFIRM-ROLLBACK-POLICY" : "CONFIRM-ACCEPT-SKILL-EVOLUTION";
        if (body.operation !== expectedOperation || body.confirmation !== expectedConfirmation) return json(res, 400, { error: "EXPLICIT_CONFIRMATION_REQUIRED", operation: expectedOperation });
        const project = typeof body.project === "string" ? body.project.trim().slice(0, 256) : "";
        const requestedRoot = typeof body.root === "string" ? body.root.trim() : root;
        if (project === "" || requestedRoot !== root) return json(res, 422, { error: "PROJECT_AND_ROOT_REQUIRED" });
        let writable: Store | null = null;
        let experienceStore: ReturnType<typeof openExperienceStore> | null = null;
        try {
          writable = openStore({ path: options.dbPath, readonly: false, schemaCheck: "enforce", busyTimeoutMs: 1_500 });
          let result: Record<string, unknown>;
          if (isRollback) {
            const task = typeof body.task === "string" && body.task.trim() !== "" ? body.task.trim().slice(0, 1_000) : "UI policy rollback";
            const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 500) : "confirmed UI policy rollback";
            const version = typeof body.version === "number" && Number.isInteger(body.version) ? body.version : undefined;
            result = rollbackExperienceBrainPolicy({ task, project, root, policyDb: writable.db, db: writable.db, reason, ...(version === undefined ? {} : { version }) });
          } else {
            const candidateId = typeof body.candidate_id === "string" ? body.candidate_id.trim().slice(0, 256) : "";
            if (candidateId === "") return json(res, 422, { error: "CANDIDATE_ID_REQUIRED" });
            experienceStore = openExperienceStore({ path: options.dbPath, root, allowPrimary: true });
            result = acceptSkillEvolutionCandidate(experienceStore, { candidate_id: candidateId, project, root });
          }
          const operationStatus = String(result.status ?? "UNKNOWN");
          const success = isRollback ? operationStatus === "OK" : operationStatus === "ACCEPTED";
          try {
            const auditEventId = `ui.management.${expectedOperation}.${Date.now()}`;
            createRuntimeTraceRecorder(writable.db).record({
              eventId: auditEventId,
              componentId: "ui.local-dashboard",
              operation: expectedOperation,
              projectScope: project,
              workspaceScope: root,
              source: "ui.management",
              status: success ? "SUCCEEDED" : "BLOCKED",
              reason: success ? null : operationStatus,
              safePreview: { operation: expectedOperation, status: operationStatus },
              provenance: uiRuntimeProvenance(options, root, project, auditEventId),
            });
          } catch { /* audit is best effort */ }
          return json(res, success ? 200 : operationStatus === "UNAVAILABLE" ? 503 : 409, { ...result, operation: expectedOperation, confirmation: "accepted" });
        } catch (error) {
          const unavailable = error instanceof Error && /SCHEMA|STORE|DATABASE|SQLITE|UNAVAILABLE/u.test(error.message);
          return json(res, unavailable ? 503 : 409, { error: unavailable ? "PRIMARY_DB_UNAVAILABLE" : "CORE_OPERATION_FAILED", operation: expectedOperation, error_type: error instanceof Error ? error.name : "UNKNOWN" });
        } finally { experienceStore?.close(); writable?.close(); }
      }
      if (body.operation !== "prune_trace" || body.confirmation !== "CONFIRM-PRUNE-TRACE") return json(res, 400, { error: "EXPLICIT_CONFIRMATION_REQUIRED", operation: "prune_trace" });
      let writable: Store | null = null;
      try {
        writable = openStore({ path: options.dbPath, readonly: false, schemaCheck: "enforce", busyTimeoutMs: 1_500 });
        const result = pruneRuntimeTrace(writable.db);
        return json(res, 200, { status: "SUCCEEDED", operation: "prune_trace", source: "core.runtime-trace", ...result });
      } catch (error) {
        return json(res, 409, { error: "MAINTENANCE_WRITE_FAILED", error_type: error instanceof Error ? error.name : "UNKNOWN" });
      } finally { writable?.close(); }
    }
    if (store === null) return json(res, 503, { error: "PRIMARY_DB_UNAVAILABLE" });
    try {
      if (requestUrl.pathname === "/api/forensic") {
        const overlay = forensicOverlay(options);
        return json(res, 200, { ...forensicSummary(overlay), source: "forensic-manifest-overlay" });
      }
      if (requestUrl.pathname === "/api/provenance") {
        const overlay = forensicOverlay(options);
        const events = traceRows(store, requestUrl, maxTraceRows);
        const rows = events.map((row) => ({
          event_id: String(row.event_id ?? "UNKNOWN"),
          trace_id: String(row.trace_id ?? "UNKNOWN"),
          forensicStatus: String((overlay.events.find((event) => event.event_id === row.event_id) as Record<string, unknown> | undefined)?.forensicStatus ?? "UNCLASSIFIED"),
          provenance: runtimeProvenanceForRow(row),
          provenanceStatus: runtimeProvenanceForRow(row) === null ? "PROVENANCE_MISSING" : "PRESENT",
        }));
        return json(res, 200, { ...forensicSummary(overlay), events: rows, source: "primary.runtime_trace_events" });
      }
      if (requestUrl.pathname === "/api/forensic/events") {
        const overlay = forensicOverlay(options);
        return json(res, 200, { events: forensicRowsForQuery(overlay, requestUrl, maxTraceRows), ...forensicSummary(overlay), source: overlay.active ? "forensic-manifest-overlay" : "primary.runtime_trace_events" });
      }
      if (requestUrl.pathname.startsWith("/api/forensic/event/")) {
        const eventId = decodeURIComponent(requestUrl.pathname.slice("/api/forensic/event/".length));
        const overlay = forensicOverlay(options);
        const rationale = overlay.rationale(eventId);
        return rationale === null ? json(res, 404, { error: "FORENSIC_EVENT_NOT_FOUND", ...forensicSummary(overlay) }) : json(res, 200, { event_id: eventId, ...rationale, ...forensicSummary(overlay) });
      }
      if (requestUrl.pathname === "/api/health") {
        const health = readHealthStatus({ dbPath: options.dbPath, mapRoot: root });
        const runtime = tableExists(store, "runtime_trace_events")
          ? { state: "HEALTHY", observed: true, detail: "primary runtime trace table is readable", checks: store.db.prepare("SELECT COUNT(*) AS event_count FROM runtime_trace_events").get() }
          : { state: "UNKNOWN", observed: false, detail: "runtime trace migration is not present", checks: {} };
        return json(res, 200, {
          ...health,
          runtime_trace: runtime,
          subsystem_storage: {
            experience: storagePresence(store, ["experience_meta", "experience_precedents", "experience_recommendations", "experience_feedback", "experience_ratings", "experience_rating_history"]),
            ai_panic: storagePresence(store, ["ai_panic_meta", "ai_panic_plans", "ai_panic_tasks", "ai_panic_evidence", "ai_panic_execution_events"]),
          },
        });
      }
      if (requestUrl.pathname === "/api/db-identity") return json(res, 200, databaseIdentitySnapshot(options.dbPath, root, options.env));
      if (requestUrl.pathname === "/api/diagnostics") {
        const identity = databaseIdentitySnapshot(options.dbPath, root, options.env);
        const report = runGuidedDiagnostics({ dbPath: options.dbPath, root, env: options.env, identities: identity.components as never[] });
        return json(res, 200, { ...report, observability: observabilityDiagnostics(options.runtimeObservability) });
      }
      if (requestUrl.pathname === "/api/coverage") {
        const events = traceRows(store, requestUrl, maxTraceRows);
        const overlay = forensicOverlay(options);
        const trusted = events.filter((row) => overlay.active && overlay.events.find((event) => event.event_id === row.event_id)?.forensicStatus === "CONFIRMED_PRODUCTION");
        const rawCoverage = auditInstrumentationCoverage(root, events as never[]);
        const trustedOperationalCoverage = trustedCoverage(root, trusted);
        return json(res, 200, {
          ...rawCoverage,
          raw: rawCoverage,
          trustedOperational: trustedOperationalCoverage,
          forensic: forensicSummary(overlay),
        });
      }
      if (requestUrl.pathname === "/api/runtime-chain") {
        const events = traceRows(store, requestUrl, maxTraceRows);
        const expected = requestUrl.searchParams.get("expected")?.split(",").map((key) => key.trim()).filter(Boolean).slice(0, 32).map((key) => ({ key, required: true })) ?? undefined;
        const overlay = forensicOverlay(options);
        const trusted = events.filter((row) => overlay.active && overlay.events.find((event) => event.event_id === row.event_id)?.forensicStatus === "CONFIRMED_PRODUCTION");
        const config = expected === undefined ? {} : { expectedStages: expected };
        const rawRuntimeChain = auditRuntimeChain(events as never[], config);
        const trustedOperationalRuntimeChain = trustedRuntimeChain(trusted, config);
        return json(res, 200, {
          ...rawRuntimeChain,
          raw: rawRuntimeChain,
          trustedOperational: trustedOperationalRuntimeChain,
          forensic: forensicSummary(overlay),
        });
      }
      if (requestUrl.pathname === "/api/profile-consistency") return json(res, 200, auditProfileConsistency(root));
      if (requestUrl.pathname === "/api/operational") {
        const events = traceRows(store, requestUrl, maxTraceRows);
        const identity = databaseIdentitySnapshot(options.dbPath, root, options.env);
        const overlay = forensicOverlay(options);
        const trustedEvents = events.filter((row) => overlay.active && overlay.events.find((event) => event.event_id === row.event_id)?.forensicStatus === "CONFIRMED_PRODUCTION");
        const rawCoverage = auditInstrumentationCoverage(root, events as never[]);
        const trustedCoverageResult = trustedCoverage(root, trustedEvents);
        const rawRuntimeChain = auditRuntimeChain(events as never[]);
        const trustedRuntimeChainResult = trustedRuntimeChain(trustedEvents);
        return json(res, 200, {
          health: readHealthStatus({ dbPath: options.dbPath, mapRoot: root }),
          identity,
          diagnostics: runGuidedDiagnostics({ dbPath: options.dbPath, root, env: options.env, identities: identity.components as never[] }),
          observability: observabilityDiagnostics(options.runtimeObservability),
          coverage: { raw: rawCoverage, trustedOperational: trustedCoverageResult },
          rawCoverage,
          trustedOperationalCoverage: trustedCoverageResult,
          profile: auditProfileConsistency(root),
          runtimeChain: { raw: rawRuntimeChain, trustedOperational: trustedRuntimeChainResult },
          rawRuntimeChain,
          trustedOperationalRuntimeChain: trustedRuntimeChainResult,
          subsystems: subsystemSnapshot(store),
          forensic: forensicSummary(overlay),
          reportingProfiles: { raw: "all source events", trustedOperational: "CONFIRMED_PRODUCTION only" },
          source: "primary.sqlite",
          forensicSource: "primary.sqlite+forensic-overlay",
        });
      }
      if (requestUrl.pathname === "/api/components") {
        const validation = validateComponentRegistry(root);
        const events = traceRows(store, requestUrl, maxTraceRows);
        const evidence = events.flatMap(runtimeEvidence);
        const overlay = forensicOverlay(options);
        const trusted = events.filter((row) => overlay.active && overlay.events.find((event) => event.event_id === row.event_id)?.forensicStatus === "CONFIRMED_PRODUCTION");
        return json(res, 200, { registry: COMPONENT_REGISTRY, validation, matrix: buildIntegrationMatrix({ root, events: evidence }), trustedOperationalMatrix: buildIntegrationMatrix({ root, events: trusted.flatMap(runtimeEvidence) }), forensic: forensicSummary(overlay) });
      }
      if (requestUrl.pathname === "/api/traces" || requestUrl.pathname === "/api/timeline") {
        const overlay = forensicOverlay(options);
        const events = requestUrl.searchParams.has("profile") || requestUrl.searchParams.has("category")
          ? forensicRowsForQuery(overlay, requestUrl, maxTraceRows)
          : traceRows(store, requestUrl, maxTraceRows).map((row) => annotateRuntimeRow({ ...row, ...(overlay.events.find((event) => event.event_id === row.event_id) ?? {}) }) as ForensicOverlayEvent);
        return json(res, 200, { events, forensic: forensicSummary(overlay), source: overlay.active ? "primary.runtime_trace_events+forensic-overlay" : "primary.runtime_trace_events" });
      }
      if (requestUrl.pathname === "/api/subsystems") return json(res, 200, { subsystems: subsystemSnapshot(store), source: "primary.sqlite" });
      if (requestUrl.pathname === "/api/sessions") {
        const rows = traceRows(store, requestUrl, maxTraceRows);
        const overlay = forensicOverlay(options);
        const trusted = rows.filter((row) => overlay.active && overlay.events.find((event) => event.event_id === row.event_id)?.forensicStatus === "CONFIRMED_PRODUCTION");
        const rawSessions = sessions(rows);
        return json(res, 200, { sessions: rawSessions, raw: rawSessions, trustedOperational: sessions(trusted), forensic: forensicSummary(overlay), source: "primary.runtime_trace_events" });
      }
      if (requestUrl.pathname === "/api/architecture") {
        const ids = new Set(COMPONENT_REGISTRY.map((component) => component.id));
        const staticEdges = COMPONENT_REGISTRY.flatMap((component) => component.dependencies
          .filter((target) => ids.has(target))
          .map((target) => ({ source: component.id, target, type: "static_dependency", provenance: "component_registry.dependencies" })));
        const runtimeRows = traceRows(store, requestUrl, maxTraceRows);
        const overlay = forensicOverlay(options);
        const trustedRuntimeRows = runtimeRows.filter((row) => overlay.active && overlay.events.find((event) => event.event_id === row.event_id)?.forensicStatus === "CONFIRMED_PRODUCTION");
        const byEvent = new Map(runtimeRows.map((row) => [String(row.event_id), row]));
        const runtimeEdges = runtimeRows.flatMap((row) => {
          const parentId = row.parent_event_id === null || row.parent_event_id === undefined ? null : String(row.parent_event_id);
          const parent = parentId === null ? undefined : byEvent.get(parentId);
          if (parent === undefined) return [];
          const source = String(parent.component_id ?? "unknown");
          const target = String(row.component_id ?? "unknown");
          return [{ source, target, type: "runtime_invocation", provenance: "primary.runtime_trace_events", event_id: String(row.event_id), trace_id: String(row.trace_id), status: String(row.status) }];
        });
        const typedRuntimeEdges = runtimeRows.flatMap((row) => {
          const component = String(row.component_id ?? "unknown");
          const operation = String(row.operation ?? "").toLowerCase();
          const sourceName = String(row.source ?? "").toLowerCase();
          const evidence = { event_id: String(row.event_id), trace_id: String(row.trace_id), status: String(row.status), provenance: "primary.runtime_trace_events" };
          const edges: Array<Record<string, unknown>> = [];
          if (component === "memory.context" || operation.includes("context") || operation.includes("additionalcontext") || sourceName.includes("context")) {
            edges.push({ source: component, target: "host.codex-hooks", type: "context_delivery", ...evidence });
          }
          if (component.startsWith("coordination.") || operation.includes("handoff") || operation.includes("claim") || operation.includes("presence") || sourceName.includes("coordination")) {
            edges.push({ source: component, target: "host.codex-hooks", type: "inter_agent_exchange", ...evidence });
          }
          if (component === "core.sqlite-store" || /(?:^|[^a-z])(sqlite|store|storage|database|db)(?:$|[^a-z])/iu.test(operation) || /(?:^|[^a-z])(sqlite|store|storage|database|db)(?:$|[^a-z])/iu.test(sourceName)) {
            edges.push({ source: component, target: "core.sqlite-store", type: "storage_interaction", ...evidence });
          }
          return edges;
        });
        const staticStorageEdges = COMPONENT_REGISTRY
          .filter((component) => component.id !== "core.sqlite-store" && component.dependencies.includes("core.sqlite-store"))
          .map((component) => ({ source: component.id, target: "core.sqlite-store", type: "storage_interaction", provenance: "component_registry.dependencies" }));
        const hosts = [...new Set(COMPONENT_REGISTRY.flatMap((component) => component.hostIntegrations))].map((host) => ({ id: `host.${host.toLowerCase().replace(/[^a-z0-9]+/gu, "-")}`, name: host, category: "external_host", provenance: "component_registry.hostIntegrations" }));
        return json(res, 200, {
          nodes: [...COMPONENT_REGISTRY, ...hosts],
          edges: [...staticEdges, ...runtimeEdges, ...staticStorageEdges, ...typedRuntimeEdges],
          runtime_events: runtimeRows,
          trusted_operational_events: trustedRuntimeRows,
          forensic: forensicSummary(overlay),
          limitations: ["unresolved descriptive dependencies are omitted", "runtime invocation edges require primary trace evidence", "model-side context consumption is not observable from local hooks"],
        });
      }
      if (requestUrl.pathname.startsWith("/api/component/")) {
        const id = decodeURIComponent(requestUrl.pathname.slice("/api/component/".length));
        const component = COMPONENT_REGISTRY.find((item) => item.id === id);
        if (component === undefined) return json(res, 404, { error: "COMPONENT_NOT_FOUND" });
        const events = traceRows(store, new URL(`http://local/?component=${encodeURIComponent(id)}`), maxTraceRows);
        const overlay = forensicOverlay(options);
        const annotated = events.map((row) => annotateRuntimeRow({ ...row, ...(overlay.events.find((event) => event.event_id === row.event_id) ?? {}) }) as ForensicOverlayEvent);
        const trustedOperationalEvents = annotated.filter((row) => row.forensicStatus === "CONFIRMED_PRODUCTION");
        return json(res, 200, {
          component,
          events: annotated,
          rawEvents: annotated,
          trustedOperationalEvents,
          reportingProfiles: { raw: "all source events", trustedOperational: "CONFIRMED_PRODUCTION only" },
          forensic: forensicSummary(overlay),
        });
      }
      return json(res, 404, { error: "NOT_FOUND" });
    } catch (error) {
      return json(res, 500, { error: "UI_READ_FAILED", error_type: error instanceof Error ? error.name : "UNKNOWN" });
    }
  });
  server.listen(options.port ?? 0, host);
  const address = server.address();
  return {
    server,
    host,
    token,
    get port() {
      const address = server.address();
      return typeof address === "object" && address !== null ? address.port : options.port ?? 0;
    },
    close: async () => {
      store?.close();
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
