import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import type { CodexAppServerTransport } from "../memory-runtime/adapters/codex-app-server-adapter.ts";

export type StdioClientStatus = "BLOCKED" | "NOT_MEASURED" | "TRANSPORT_ERROR";
export type StdioClientResult<T> = { ok: true; value: T } | { ok: false; status: StdioClientStatus; reason: string };

export interface CodexAppServerStdioOptions {
  executable: string;
  argv?: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  clientName: string;
  clientVersion: string;
  timeoutMs?: number;
}

export interface CodexThreadStartResult { threadId: string; raw: unknown; }
export interface CodexAppServerNotification { method: string; params?: unknown; }
interface JsonRpcResponse { jsonrpc?: string; id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { code?: number; message?: string; data?: unknown }; }

const timeout = (value: number | undefined): number => Number.isFinite(value) ? Math.max(100, Math.min(30_000, Math.trunc(value!))) : 10_000;

function validateWindowsCommandToken(value: string): void {
  // .cmd/.bat entrypoints require cmd.exe on Windows. Reject command syntax
  // rather than allowing caller-controlled executable/argv values to become
  // a second command in that wrapper.
  if (!value || /[\u0000\r\n"&|<>^%!]/u.test(value)) throw new Error("Unsafe Windows App Server executable or argument.");
}

function spawnAppServer(executable: string, args: readonly string[], options: { cwd?: string; env?: NodeJS.ProcessEnv }): ChildProcessWithoutNullStreams {
  if (process.platform !== "win32") return spawn(executable, args, { ...options, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false });
  validateWindowsCommandToken(executable);
  for (const arg of args) validateWindowsCommandToken(arg);
  const comspec = process.env.ComSpec ?? "cmd.exe";
  return spawn(comspec, ["/d", "/c", executable, ...args], { ...options, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: false });
}

export class CodexAppServerStdioClient implements CodexAppServerTransport {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly lines: Interface;
  private readonly waitMs: number;
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<number | string, { resolve: (v: StdioClientResult<unknown>) => void; timer: NodeJS.Timeout }>();
  private readonly observedNotifications: CodexAppServerNotification[] = [];

  private constructor(child: ChildProcessWithoutNullStreams, waitMs: number) {
    this.child = child; this.waitMs = waitMs; this.lines = createInterface({ input: child.stdout });
    this.lines.on("line", (line) => this.onLine(line));
    child.on("error", (error) => this.failPending("TRANSPORT_ERROR", error.message));
    child.on("exit", (code, signal) => this.failPending("TRANSPORT_ERROR", `App Server exited (${signal ?? code ?? "unknown"}).`));
  }

  static async connect(options: CodexAppServerStdioOptions): Promise<StdioClientResult<CodexAppServerStdioClient>> {
    if (!options.executable.trim() || !options.clientName.trim() || !options.clientVersion.trim()) return { ok: false, status: "BLOCKED", reason: "Executable, client name, and client version are required." };
    let child: ChildProcessWithoutNullStreams;
    try { child = spawnAppServer(options.executable, ["app-server", "--stdio", ...(options.argv ?? [])], { cwd: options.cwd, env: options.env }); }
    catch (error) {
      const reason = error instanceof Error ? error.message : "Unable to launch Codex App Server.";
      return { ok: false, status: /Unsafe Windows App Server executable or argument/u.test(reason) ? "BLOCKED" : "TRANSPORT_ERROR", reason };
    }
    const client = new CodexAppServerStdioClient(child, timeout(options.timeoutMs));
    const initialized = await client.handshake(options.clientName, options.clientVersion);
    if (!initialized.ok) { await client.close(); return initialized; }
    return { ok: true, value: client };
  }

  async request(method: string, params: unknown): Promise<unknown> {
    if (this.closed) throw new Error("App Server client is closed.");
    const id = this.nextId++;
    const response = await new Promise<StdioClientResult<unknown>>((resolve) => {
      const timer = setTimeout(() => { this.pending.delete(id); resolve({ ok: false, status: "TRANSPORT_ERROR", reason: `Timed out waiting for ${method}.` }); }, this.waitMs);
      this.pending.set(id, { resolve, timer });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
    if (!response.ok) throw new Error(response.reason);
    return response.value;
  }

  async startThread(params: Record<string, unknown> = {}): Promise<StdioClientResult<CodexThreadStartResult>> {
    try {
      const raw = await this.request("thread/start", params) as { thread?: { id?: unknown }; threadId?: unknown };
      const threadId = typeof raw?.thread?.id === "string" ? raw.thread.id : typeof raw?.threadId === "string" ? raw.threadId : "";
      if (!threadId.trim()) return { ok: false, status: "TRANSPORT_ERROR", reason: "thread/start response did not contain a real thread ID." };
      return { ok: true, value: { threadId, raw } };
    } catch (error) { return { ok: false, status: "TRANSPORT_ERROR", reason: error instanceof Error ? error.message : "thread/start failed." }; }
  }

  /** Recovery-safe raw protocol helpers. They never fabricate IDs or translate
   * an unsupported method into a different operation. */
  async readThread(threadId: string): Promise<StdioClientResult<unknown>> {
    return this.requestResult("thread/read", { threadId });
  }

  async listTurns(threadId: string, cursor?: string, limit?: number): Promise<StdioClientResult<unknown>> {
    return this.requestResult("thread/turns/list", { threadId, ...(cursor === undefined ? {} : { cursor }), ...(limit === undefined ? {} : { limit }) });
  }

  async listItems(threadId: string, turnId?: string, cursor?: string, limit?: number): Promise<StdioClientResult<unknown>> {
    return this.requestResult("thread/items/list", { threadId, ...(turnId === undefined ? {} : { turnId }), ...(cursor === undefined ? {} : { cursor }), ...(limit === undefined ? {} : { limit }) });
  }

  async resumeThread(threadId: string, params: Record<string, unknown> = {}): Promise<StdioClientResult<unknown>> {
    return this.requestResult("thread/resume", { threadId, ...params });
  }

  async startTurn(threadId: string, input: readonly unknown[], params: Record<string, unknown> = {}): Promise<StdioClientResult<unknown>> {
    return this.requestResult("turn/start", { threadId, input, ...params });
  }

  async steerTurn(threadId: string, turnId: string, input: readonly unknown[], params: Record<string, unknown> = {}): Promise<StdioClientResult<unknown>> {
    return this.requestResult("turn/steer", { threadId, turnId, input, ...params });
  }

  async interruptTurn(threadId: string, turnId: string): Promise<StdioClientResult<unknown>> {
    return this.requestResult("turn/interrupt", { threadId, turnId });
  }

  notifications(): readonly CodexAppServerNotification[] { return this.observedNotifications.slice(); }

  async close(): Promise<void> { if (this.closed) return; this.closed = true; this.failPending("TRANSPORT_ERROR", "App Server client closed."); this.lines.close(); this.child.kill(); }

  private async handshake(name: string, version: string): Promise<StdioClientResult<true>> {
    try {
      await this.request("initialize", { clientInfo: { name, title: null, version }, capabilities: { experimentalApi: true } });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} })}\n`);
      return { ok: true, value: true };
    } catch (error) {
      const reason = error instanceof Error ? error.message : "initialize failed.";
      return { ok: false, status: /auth|login|credential|unauthori[sz]ed/i.test(reason) ? "BLOCKED" : "TRANSPORT_ERROR", reason };
    }
  }

  private onLine(line: string): void {
    let message: JsonRpcResponse;
    try { message = JSON.parse(line) as JsonRpcResponse; } catch { this.failPending("TRANSPORT_ERROR", "Malformed App Server JSON response."); return; }
    if (message.id === undefined) {
      if (typeof message.method === "string") this.observedNotifications.push({ method: message.method, ...(message.params === undefined ? {} : { params: message.params }) });
      return;
    }
    const waiter = this.pending.get(message.id); if (!waiter) return;
    clearTimeout(waiter.timer); this.pending.delete(message.id);
    if (message.error) waiter.resolve({ ok: false, status: /auth|login|credential|unauthori[sz]ed/i.test(message.error.message ?? "") ? "BLOCKED" : "TRANSPORT_ERROR", reason: message.error.message ?? "App Server request failed." });
    else waiter.resolve({ ok: true, value: message.result });
  }

  private failPending(status: StdioClientStatus, reason: string): void { for (const [id, waiter] of this.pending) { clearTimeout(waiter.timer); waiter.resolve({ ok: false, status, reason }); this.pending.delete(id); } }

  private async requestResult(method: string, params: unknown): Promise<StdioClientResult<unknown>> {
    try { return { ok: true, value: await this.request(method, params) }; }
    catch (error) { return { ok: false, status: "TRANSPORT_ERROR", reason: error instanceof Error ? error.message : `${method} failed.` }; }
  }
}

export async function connectCodexAppServerStdio(options: CodexAppServerStdioOptions): Promise<StdioClientResult<CodexAppServerStdioClient>> { return CodexAppServerStdioClient.connect(options); }

