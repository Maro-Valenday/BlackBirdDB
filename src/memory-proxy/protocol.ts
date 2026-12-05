import type { IncomingHttpHeaders } from "node:http";

/** Protocol-owned lifecycle hooks for adding another provider wire format. */
export interface MemoryProxyProtocolAdapter<TRequest = unknown, TResponse = unknown> {
  readonly name: string;
  matches(path: string, headers: IncomingHttpHeaders, body: TRequest): boolean;
  classify(path: string, headers: IncomingHttpHeaders, body: TRequest): "MAIN" | "AUXILIARY" | "INTERNAL" | "UNKNOWN";
  sessionId(headers: IncomingHttpHeaders, body: TRequest): string | null;
  userText(body: TRequest): string;
  inject(body: TRequest, context: string, correlationId: string): TRequest;
  observeResponse(response: TResponse): { completed: boolean; text: string; responseId?: string };
}

/** Deterministic registry used by future Chat Completions and provider adapters. */
export class MemoryProxyProtocolRegistry {
  private readonly adapters: MemoryProxyProtocolAdapter[];

  constructor(adapters: readonly MemoryProxyProtocolAdapter[] = []) {
    this.adapters = [...adapters];
  }

  register(adapter: MemoryProxyProtocolAdapter): void {
    if (this.adapters.some((item) => item.name === adapter.name)) throw new Error("MEMORY_PROXY_PROTOCOL_DUPLICATE");
    this.adapters.push(adapter);
  }

  resolve(path: string, headers: IncomingHttpHeaders, body: unknown): MemoryProxyProtocolAdapter | null {
    return this.adapters.find((adapter) => adapter.matches(path, headers, body)) ?? null;
  }

  names(): readonly string[] { return this.adapters.map((adapter) => adapter.name); }
}
