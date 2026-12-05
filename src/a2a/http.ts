import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { A2A_CARD_PATH, A2A_CONTENT_TYPE_NOT_SUPPORTED, A2A_JSONRPC_PATH, A2AAdapter } from "./adapter.ts";

export interface A2AHttpOptions { adapter: A2AAdapter; enabled?: boolean; env?: Record<string, string | undefined>; host?: string; port?: number; path?: string; maxBodyBytes?: number; maxConcurrency?: number; requestTimeoutMs?: number; }
export interface A2AHttpHandle { enabled: boolean; host: string | null; port: number | null; url: string | null; server?: Server; close(): Promise<void>; }
const truthy = (value: string | undefined): boolean => ["1", "true", "yes", "on"].includes((value ?? "").trim().toLowerCase());
const loopback = (host: string): boolean => ["127.0.0.1", "localhost", "::1", "[::1]"].includes(host.toLowerCase());
function boundedNumber(value: unknown, fallback: number, minimum: number, maximum: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? Math.min(maximum, Math.max(minimum, Math.trunc(parsed))) : fallback;
}
function json(res: ServerResponse, status: number, body: unknown, traceparent?: string): void { if (res.writableEnded) return; res.statusCode = status; res.setHeader("content-type", "application/json"); if (traceparent) res.setHeader("traceparent", traceparent); if (status === 204) { res.end(); return; } res.end(JSON.stringify(body)); }
function contentTypeError(): Record<string, unknown> {
  return { jsonrpc: "2.0", id: null, error: { code: A2A_CONTENT_TYPE_NOT_SUPPORTED, message: "content type not supported", data: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "CONTENT_TYPE_NOT_SUPPORTED", domain: "a2a-protocol.org" }] } };
}
async function body(req: IncomingMessage, max: number): Promise<string> {
  const declared = Number(req.headers["content-length"] ?? 0); if (declared > max) throw new Error("A2A_BODY_TOO_LARGE");
  const chunks: Buffer[] = []; let total = 0;
  for await (const chunk of req) { const part = Buffer.from(chunk as Buffer); total += part.length; if (total > max) throw new Error("A2A_BODY_TOO_LARGE"); chunks.push(part); }
  return Buffer.concat(chunks).toString("utf8");
}

export async function startA2AHttpServer(options: A2AHttpOptions): Promise<A2AHttpHandle> {
  const env = options.env ?? process.env; const enabled = options.enabled ?? truthy(env.A2A_ENABLED);
  const host = options.host ?? env.A2A_BIND_HOST ?? "127.0.0.1"; const path = options.path ?? A2A_JSONRPC_PATH;
  if (!enabled) return { enabled: false, host: null, port: null, url: null, close: async () => { await options.adapter.shutdown(); } };
  if (!loopback(host)) throw new Error("A2A_REMOTE_BIND_FORBIDDEN");
  const maxBody = boundedNumber(options.maxBodyBytes ?? env.A2A_MAX_BODY_BYTES, 65_536, 1_024, 1024 * 1024);
  const maxConcurrency = boundedNumber(options.maxConcurrency ?? env.A2A_MAX_CONCURRENCY, 8, 1, 64);
  const timeoutMs = boundedNumber(options.requestTimeoutMs ?? env.A2A_REQUEST_TIMEOUT_MS, 2_000, 50, 30_000);
  let active = 0; let addressUrl: string | null = null;
  const server = createServer(async (req, res) => {
    if (active >= maxConcurrency) { json(res, 429, { error: "A2A_CONCURRENCY_LIMIT" }); return; }
    active += 1; let timer: ReturnType<typeof setTimeout> | undefined; let finished = false; let released = false;
    const release = (): void => { if (released) return; released = true; active -= 1; };
    const finish = (status: number, result: unknown, trace?: string): void => { if (finished) return; finished = true; if (timer) clearTimeout(timer); json(res, status, result, trace); };
    timer = setTimeout(() => {
      // Abort an unread request body when the transport deadline expires. The
      // adapter itself remains read-only and does not claim in-flight storage
      // cancellation; the request boundary is still released safely.
      req.destroy();
      finish(504, { error: "A2A_REQUEST_TIMEOUT" });
    }, timeoutMs);
    try {
      if (req.method === "GET" && req.url === A2A_CARD_PATH) { finish(200, options.adapter.agentCard(addressUrl ?? `http://${host}:${options.port ?? 0}${path}`)); return; }
      if (req.method !== "POST" || req.url !== path) { finish(404, { error: "not found" }); return; }
      const contentType = String(req.headers["content-type"] ?? "").split(";", 1)[0]!.trim().toLowerCase();
      if (contentType !== "application/json") { finish(400, contentTypeError()); return; }
      const raw = await body(req, maxBody);
      const result = await options.adapter.handleMessage(raw, { headers: Object.fromEntries(Object.entries(req.headers).map(([key, value]) => [key, Array.isArray(value) ? value[0] : value])), remoteAddress: req.socket.remoteAddress });
      finish(result.statusCode, result.body, result.traceparent);
    } catch (error) { finish(error instanceof Error && error.message === "A2A_BODY_TOO_LARGE" ? 413 : 400, { error: error instanceof Error && error.message === "A2A_BODY_TOO_LARGE" ? "A2A_BODY_TOO_LARGE" : "A2A_BAD_REQUEST" }); }
    finally { release(); }
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(options.port ?? Number(env.A2A_PORT ?? 0), host, () => { server.removeListener("error", reject); resolve(); }); });
  const address = server.address(); const port = typeof address === "object" && address !== null ? address.port : options.port ?? 0; addressUrl = `http://${host}:${port}${path}`;
  return { enabled: true, host, port, url: addressUrl, server, close: async () => { await new Promise<void>((resolve) => server.close(() => resolve())); await options.adapter.shutdown(); } };
}
