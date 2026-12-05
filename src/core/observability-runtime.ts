import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { RuntimeTraceRecorder } from "./runtime-trace.ts";
import { redactCredentials } from "./telemetry.ts";

export type TelemetryLevel = "debug" | "info" | "warn" | "error";
export type SpanStatus = "UNSET" | "OK" | "ERROR" | "CANCELLED";
export interface TraceContext { trace_id: string; span_id: string; request_id?: string; session_id?: string; task_id?: string; project_id?: string; sampled: boolean; span_event_id?: string; }
export interface TelemetryExporter { export(batch: TelemetryBatch): Promise<void>; shutdown?(): Promise<void> | void; }
export interface TelemetryBatch { spans: ReadonlyArray<SpanRecord>; metrics: ReadonlyArray<MetricRecord>; logs: ReadonlyArray<LogRecord>; }
export interface SpanRecord { trace_id: string; span_id: string; parent_span_id?: string; name: string; start_time: string; end_time?: string; duration_ms?: number; status: SpanStatus; attributes: Record<string, string | number | boolean>; events: ReadonlyArray<{ name: string; at: string; attributes: Record<string, string | number | boolean> }>; error_code?: string; sampled: boolean; }
export interface MetricRecord { name: string; value: number; type: "counter" | "histogram" | "gauge"; at: string; attributes: Record<string, string | number | boolean>; }
export interface LogRecord { at: string; level: TelemetryLevel; event: string; component?: string; operation?: string; result?: string; error_code?: string; duration_ms?: number; trace_id?: string; span_id?: string; request_id?: string; attributes: Record<string, string | number | boolean>; }
export interface ObservabilityConfig { enabled: boolean; tracing: boolean; metrics: boolean; logs: boolean; sample_rate: number; max_records: number; queue_limit: number; flush_timeout_ms: number; flush_interval_ms: number; flush_threshold: number; exporter: "none" | "otlp-http"; endpoint: string | null; config_error: string | null; }
export interface ObservabilityOptions { env?: Record<string, string | undefined>; enabled?: boolean; exporter?: TelemetryExporter; runtimeTrace?: RuntimeTraceRecorder | (() => RuntimeTraceRecorder | undefined); now?: () => Date; }
export interface SpanHandle { readonly context: TraceContext; readonly record: SpanRecord; setAttributes(attributes: Record<string, unknown>): void; addEvent(name: string, attributes?: Record<string, unknown>): void; recordError(error: unknown, code?: string): void; end(status?: SpanStatus): void; }
export interface ObservabilityRuntime { readonly config: ObservabilityConfig; readonly enabled: boolean; readonly dropped: number; readonly exportFailures: number; startSpan(name: string, options?: { parent?: TraceContext; traceparent?: string; attributes?: Record<string, unknown>; trace_id?: string; context?: Partial<TraceContext> }): SpanHandle; withContext<T>(context: TraceContext, fn: () => T): T; currentContext(): TraceContext | undefined; recordMetric(name: string, value: number, type?: MetricRecord["type"], attributes?: Record<string, unknown>): void; log(level: TelemetryLevel, event: string, attributes?: Record<string, unknown>): void; recordRuntimeMetrics(): void; snapshot(): { config: ObservabilityConfig; spans: SpanRecord[]; metrics: MetricRecord[]; logs: LogRecord[]; dropped: number; export_failures: number; queue_depth: number; }; flush(): Promise<void>; shutdown(): Promise<void>; }

const storage = new AsyncLocalStorage<TraceContext>();
const ID_RE = /^[0-9a-f]{16,64}$/u;
const METRIC_FORBIDDEN = /(?:^|_)(?:id|ids|token|secret|password|prompt|message|body|content|path|url|uri|query|session|project|task|worker)(?:$|_)/iu;
const SENSITIVE_ATTR = /(?:prompt|completion|message|body|content|tool[_-]?output|authorization|token|secret|password|private|url|path|query)/iu;
const HEADER_COOKIE_ATTR = /(?:^|[._-])(?:header|headers|cookie|cookies|set-cookie)(?:$|[._-])/iu;
const SAFE_KEY = /^[a-z][a-z0-9_.-]{0,47}$/u;
const nowIso = (now: () => Date): string => now().toISOString();
const id = (bytes: number): string => randomBytes(bytes).toString("hex");
const bounded = (value: unknown, max = 160): string | null => typeof value === "string" && value.trim() !== "" ? redactCredentials(value.trim()).slice(0, max) : null;

function scalarAttributes(input: Record<string, unknown> | undefined, metrics = false): Record<string, string | number | boolean> {
  const output: Record<string, string | number | boolean> = {};
  if (input === undefined) return output;
  for (const [rawKey, rawValue] of Object.entries(input).slice(0, 16)) {
    const key = rawKey.toLowerCase();
    if (!SAFE_KEY.test(key) || SENSITIVE_ATTR.test(key) || HEADER_COOKIE_ATTR.test(key) || (metrics && METRIC_FORBIDDEN.test(key))) continue;
    if (typeof rawValue === "boolean" || (typeof rawValue === "number" && Number.isFinite(rawValue))) output[key] = rawValue;
    else if (typeof rawValue === "string") output[key] = redactCredentials(rawValue).slice(0, 160);
  }
  return output;
}

function parseRate(value: string | undefined): { value: number; error: string | null } {
  if (value === undefined || value.trim() === "") return { value: 1, error: null };
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? { value: n, error: null } : { value: 1, error: "SAMPLE_RATE_INVALID" };
}
function parseBound(value: string | undefined, fallback: number, max: number): number { const n = Number(value); return Number.isFinite(n) && n >= 1 ? Math.min(max, Math.trunc(n)) : fallback; }
function truthy(value: string | undefined): boolean { return ["1", "true", "on", "yes"].includes((value ?? "").trim().toLowerCase()); }
function configFrom(options: ObservabilityOptions): ObservabilityConfig {
  const env = options.env ?? process.env;
  const enabled = options.enabled ?? truthy(env.BBDB_OTEL_ENABLED ?? env.BBDB_OBSERVABILITY_RUNTIME);
  const exporter = (env.BBDB_OTEL_EXPORTER ?? "none").trim().toLowerCase();
  const rate = parseRate(env.BBDB_OTEL_SAMPLE_RATE);
  const endpoint = typeof env.BBDB_OTLP_ENDPOINT === "string" && env.BBDB_OTLP_ENDPOINT.trim() !== "" ? env.BBDB_OTLP_ENDPOINT.trim() : null;
  const configError = exporter !== "none" && exporter !== "otlp-http" ? "EXPORTER_INVALID"
    : rate.error
    ?? (exporter === "otlp-http" && endpoint === null ? "OTLP_ENDPOINT_MISSING" : null);
  const queueLimit = parseBound(env.BBDB_OTEL_QUEUE_LIMIT, 256, 10_000);
  return { enabled: enabled && configError === null, tracing: enabled && (env.BBDB_OTEL_TRACING ?? "true") !== "false", metrics: enabled && (env.BBDB_OTEL_METRICS ?? "true") !== "false", logs: enabled && (env.BBDB_OTEL_LOGS ?? "true") !== "false", sample_rate: rate.value, max_records: parseBound(env.BBDB_OTEL_MAX_RECORDS, 2048, 100_000), queue_limit: queueLimit, flush_timeout_ms: parseBound(env.BBDB_OTEL_FLUSH_TIMEOUT_MS, 500, 30_000), flush_interval_ms: parseBound(env.BBDB_OTEL_FLUSH_INTERVAL_MS, 5_000, 60_000), flush_threshold: Math.min(queueLimit, parseBound(env.BBDB_OTEL_FLUSH_THRESHOLD, 64, 10_000)), exporter: configError === null && exporter === "otlp-http" ? "otlp-http" : "none", endpoint, config_error: configError };
}

function parseTraceparent(value: string | undefined): TraceContext | undefined {
  if (typeof value !== "string") return undefined;
  const parts = value.trim().split("-");
  if (parts.length !== 4 || parts[0] !== "00" || !/^[0-9a-f]{32}$/u.test(parts[1]!) || !/^[0-9a-f]{16}$/u.test(parts[2]!) || !/^[0-9a-f]{2}$/u.test(parts[3]!) || /^0+$/.test(parts[1]!) || /^0+$/.test(parts[2]!)) return undefined;
  return { trace_id: parts[1]!, span_id: parts[2]!, sampled: (Number.parseInt(parts[3]!, 16) & 1) === 1 };
}
export function extractTraceparent(value: string | undefined): TraceContext | undefined { return parseTraceparent(value); }
export function injectTraceparent(context: TraceContext): string { return `00-${context.trace_id}-${context.span_id}-${context.sampled ? "01" : "00"}`; }
export function createObservabilityConfig(options: ObservabilityOptions = {}): ObservabilityConfig { return configFrom(options); }

class OtlpHttpExporter implements TelemetryExporter {
  private readonly endpoint: string;
  private readonly timeoutMs: number;
  constructor(endpoint: string, timeoutMs: number) { this.endpoint = endpoint; this.timeoutMs = timeoutMs; }
  async export(batch: TelemetryBatch): Promise<void> {
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const base = this.endpoint.replace(/\/$/u, '').replace(/\/v1\/(?:traces|metrics|logs)$/u, '');
      const resource = { attributes: [{ key: 'service.name', value: { stringValue: 'blackbirddb' } }] };
      const value = (entry: string | number | boolean) => typeof entry === 'boolean' ? { boolValue: entry } : typeof entry === 'number' ? { doubleValue: entry } : { stringValue: entry };
      const attrs = (input: Record<string, string | number | boolean>) => Object.entries(input).map(([key, entry]) => ({ key, value: value(entry) }));
      const traces = { resourceSpans: [{ resource, scopeSpans: [{ spans: batch.spans.map((span) => ({ traceId: span.trace_id, spanId: span.span_id, parentSpanId: span.parent_span_id, name: span.name, startTimeUnixNano: String(Date.parse(span.start_time) * 1_000_000), endTimeUnixNano: span.end_time ? String(Date.parse(span.end_time) * 1_000_000) : undefined, attributes: attrs(span.attributes), status: { code: span.status === 'ERROR' ? 2 : span.status === 'OK' ? 1 : 0 } })) }] }] };
      const metrics = { resourceMetrics: [{ resource, scopeMetrics: [{ metrics: batch.metrics.map((metric) => {
        const dataPoint = { asDouble: metric.value, timeUnixNano: String(Date.parse(metric.at) * 1_000_000), attributes: attrs(metric.attributes) };
        const body = metric.type === 'counter'
          ? { sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints: [dataPoint] } }
          : metric.type === 'gauge'
            ? { gauge: { dataPoints: [dataPoint] } }
            : { histogram: { aggregationTemporality: 2, dataPoints: [{ count: 1, sum: metric.value, min: metric.value, max: metric.value, bucketCounts: [1], explicitBounds: [], timeUnixNano: dataPoint.timeUnixNano, attributes: dataPoint.attributes }] } };
        return { name: metric.name, ...body };
      }) }] }] };
      const logs = { resourceLogs: [{ resource, scopeLogs: [{ logRecords: batch.logs.map((entry) => ({ timeUnixNano: String(Date.parse(entry.at) * 1_000_000), severityText: entry.level, traceId: entry.trace_id, spanId: entry.span_id, body: { stringValue: entry.event }, attributes: attrs(entry.attributes) })) }] }] };
      const send = async (path: string, body: unknown): Promise<void> => { const response = await fetch(`${base}/v1/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: controller.signal }); if (!response.ok) throw new Error(`OTLP_HTTP_${response.status}`); };
      if (batch.spans.length > 0) await send('traces', traces);
      if (batch.metrics.length > 0) await send('metrics', metrics);
      if (batch.logs.length > 0) await send('logs', logs);
    } finally { clearTimeout(timer); }
  }
}

export function createObservabilityRuntime(options: ObservabilityOptions = {}): ObservabilityRuntime {
  const config = configFrom(options); const now = options.now ?? (() => new Date()); const active = config.enabled;
  const exporter = options.exporter ?? (config.exporter === "otlp-http" && config.endpoint ? new OtlpHttpExporter(config.endpoint, config.flush_timeout_ms) : undefined);
  const spans: SpanRecord[] = []; const metrics: MetricRecord[] = []; const logs: LogRecord[] = []; let dropped = 0; let exportFailures = 0; let flushing: Promise<void> | null = null; let flushTimer: ReturnType<typeof setTimeout> | undefined; let shuttingDown = false; const runtimeTrace = options.runtimeTrace;
  const push = <T>(list: T[], value: T): void => { if (spans.length + metrics.length + logs.length >= config.queue_limit) { dropped += 1; return; } if (list.length >= config.max_records) { list.shift(); dropped += 1; } list.push(value); if (exporter && (spans.length + metrics.length + logs.length) >= config.flush_threshold) void runtime.flush(); };
  const resolveRecorder = (): RuntimeTraceRecorder | undefined => typeof runtimeTrace === "function" ? runtimeTrace() : runtimeTrace;
  const makeContext = (parent: TraceContext | undefined, traceId?: string, extra?: Partial<TraceContext>): TraceContext => ({ trace_id: traceId && /^[0-9a-f]{32}$/u.test(traceId) ? traceId : parent?.trace_id ?? id(16), span_id: id(8), sampled: parent?.sampled ?? Math.random() < config.sample_rate, ...extra });
  const runtime: ObservabilityRuntime = {
    config, enabled: active, get dropped() { return dropped; }, get exportFailures() { return exportFailures; },
    startSpan(name, spanOptions = {}) {
      const parent = spanOptions.parent ?? storage.getStore(); const inherited = spanOptions.traceparent ? parseTraceparent(spanOptions.traceparent) : undefined; const parentContext = inherited ?? parent; const context = makeContext(parentContext, spanOptions.trace_id, spanOptions.context); const sampled = config.tracing && context.sampled; context.sampled = sampled; const started = nowIso(now); const record: SpanRecord = { trace_id: context.trace_id, span_id: context.span_id, ...(parentContext ? { parent_span_id: parentContext.span_id } : {}), name: bounded(name, 120) ?? "unknown", start_time: started, status: "UNSET", attributes: scalarAttributes(spanOptions.attributes), events: [], sampled };
      let eventId: string | undefined; let ended = false; if (active && sampled) { const recorder = resolveRecorder(); try { const startedRow = recorder?.start({ eventId: `otel_${context.span_id}`, traceId: context.trace_id, parentEventId: parentContext?.span_event_id, componentId: String(record.attributes.component ?? "observability"), operation: record.name, sessionId: context.session_id, taskId: context.task_id, projectScope: context.project_id, source: "observability-runtime", safePreview: record.attributes, payload: record.attributes }); eventId = startedRow?.event_id; } catch { dropped += 1; } }
      const handle: SpanHandle = { context: { ...context, ...(eventId ? { span_event_id: eventId } : {}) }, record, setAttributes(attrs) { Object.assign(record.attributes, scalarAttributes(attrs)); }, addEvent(eventName, attrs = {}) { if (record.events.length >= 32) return; record.events.push({ name: bounded(eventName, 120) ?? "event", at: nowIso(now), attributes: scalarAttributes(attrs) }); }, recordError(error, code) { record.status = "ERROR"; record.error_code = bounded(code ?? (error instanceof Error ? error.name : "ERROR"), 64) ?? "ERROR"; handle.addEvent("exception", { error_code: record.error_code }); }, end(status = record.status === "UNSET" ? "OK" : record.status) { if (ended) return; ended = true; record.status = status; record.end_time = nowIso(now); record.duration_ms = Math.max(0, Date.parse(record.end_time) - Date.parse(record.start_time)); if (active && sampled) { try { resolveRecorder()?.finish(eventId ?? `otel_${context.span_id}`, { status: status === "CANCELLED" ? "CANCELLED" : status === "ERROR" ? "FAILED" : "SUCCEEDED", finishedAt: record.end_time, durationMs: record.duration_ms, reason: record.error_code, safePreview: record.attributes, payload: record.attributes }); } catch { dropped += 1; } push(spans, record); } } };
      return handle;
    },
    withContext(context, fn) { return storage.run(context, fn); },
    currentContext() { return storage.getStore(); },
    recordMetric(name, value, type = "counter", attrs) { if (!active || !config.metrics || !Number.isFinite(value)) return; push(metrics, { name: bounded(name, 120) ?? "metric", value, type, at: nowIso(now), attributes: scalarAttributes(attrs, true) }); },
    log(level, event, attrs) {
      if (!active || !config.logs) return;
      const context = storage.getStore();
      const safe = scalarAttributes(attrs);
      const stringField = (key: string): string | undefined => typeof safe[key] === "string" ? String(safe[key]) : undefined;
      const duration = typeof safe.duration_ms === "number" ? safe.duration_ms : undefined;
      const row: LogRecord = {
        at: nowIso(now), level, event: bounded(event, 120) ?? "event",
        ...(stringField("component") === undefined ? {} : { component: stringField("component") }),
        ...(stringField("operation") === undefined ? {} : { operation: stringField("operation") }),
        ...(stringField("result") === undefined ? {} : { result: stringField("result") }),
        ...(stringField("error_code") === undefined ? {} : { error_code: stringField("error_code") }),
        ...(duration === undefined ? {} : { duration_ms: duration }),
        ...(context ? { trace_id: context.trace_id, span_id: context.span_id, ...(context.request_id === undefined ? {} : { request_id: context.request_id }) } : {}),
        ...(context?.request_id === undefined && stringField("request_id") !== undefined ? { request_id: stringField("request_id") } : {}),
        attributes: safe,
      };
      push(logs, row);
    },
    recordRuntimeMetrics() { if (!active || !config.metrics) return; const memory = process.memoryUsage(); runtime.recordMetric("process.memory.rss", memory.rss, "gauge"); runtime.recordMetric("process.memory.heap_used", memory.heapUsed, "gauge"); runtime.recordMetric("process.memory.heap_total", memory.heapTotal, "gauge"); try { const h = monitorEventLoopDelay({ resolution: 20 }); h.enable(); setImmediate(() => { h.disable(); runtime.recordMetric("process.event_loop.delay_ms", Number(h.mean) / 1_000_000, "gauge"); }); } catch { /* optional host metric */ } },
    snapshot() { return { config, spans: spans.slice(), metrics: metrics.slice(), logs: logs.slice(), dropped, export_failures: exportFailures, queue_depth: spans.length + metrics.length + logs.length }; },
    async flush() { if (!exporter || (spans.length + metrics.length + logs.length) === 0) return; if (flushing) return flushing; const batch: TelemetryBatch = { spans: spans.splice(0), metrics: metrics.splice(0), logs: logs.splice(0) }; flushing = Promise.race([exporter.export(batch), new Promise<never>((_, reject) => setTimeout(() => reject(new Error("EXPORT_TIMEOUT")), config.flush_timeout_ms))]).catch(() => { exportFailures += 1; dropped += batch.spans.length + batch.metrics.length + batch.logs.length; }).finally(() => { flushing = null; }); return flushing; },
    async shutdown() { if (shuttingDown) return; shuttingDown = true; if (flushTimer !== undefined) clearTimeout(flushTimer); await runtime.flush(); try { await exporter?.shutdown?.(); } catch { exportFailures += 1; } },
  };
  if (active && exporter) {
    const schedule = (): void => { if (shuttingDown) return; flushTimer = setTimeout(() => { flushTimer = undefined; void runtime.flush().finally(schedule); }, config.flush_interval_ms); const timer = flushTimer as unknown as { unref?: () => void }; timer.unref?.(); };
    schedule();
  }
  return runtime;
}
