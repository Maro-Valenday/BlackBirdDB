import type { DeliveryResult } from "./delivery-coordinator.ts";

export type MemoryDeliveryHost = "codex" | "opencode" | "local" | "bae";
export type MemoryDeliveryAdapterStatus = "DELIVERED" | "DUPLICATE" | "SKIPPED" | "REJECTED";

export interface MemoryDeliveryAdapterInput {
  host: MemoryDeliveryHost | string;
  result: DeliveryResult<string>;
  /** Codex uses the lifecycle event name in hookSpecificOutput. */
  hookEventName?: string;
  /** Local and BAE adapters prepend the digest to an existing prompt. */
  basePrompt?: string;
  suppressDuplicate?: boolean;
}

export interface MemoryDeliveryAdapterOutput {
  status: MemoryDeliveryAdapterStatus;
  host: MemoryDeliveryHost | string;
  digestId: string;
  transport: "host-context-injection";
  payload: Record<string, unknown> | null;
  reason?: string;
}

export interface MemoryDeliveryAdapterOptions {
  maxChars?: number;
}

const DEFAULT_MAX_CHARS = 16_000;

function boundedContext(value: string, maxChars: number): string {
  if (!Number.isFinite(maxChars) || maxChars < 1) throw new TypeError("MEMORY_DELIVERY_MAX_CHARS_INVALID");
  return Array.from(value).slice(0, Math.floor(maxChars)).join("");
}

function asHost(value: string): MemoryDeliveryHost | null {
  return value === "codex" || value === "opencode" || value === "local" || value === "bae" ? value : null;
}

/**
 * Convert one coordinator result into a host-specific context payload.
 * This is transport injection only; it never grants permissions or changes a
 * record status and it does not claim provider-side/native model memory.
 */
export class MemoryDeliveryAdapters {
  private readonly delivered = new Set<string>();
  private readonly maxChars: number;

  constructor(options: MemoryDeliveryAdapterOptions = {}) {
    this.maxChars = Math.min(DEFAULT_MAX_CHARS, Math.max(1, Math.floor(options.maxChars ?? DEFAULT_MAX_CHARS)));
  }

  deliver(input: MemoryDeliveryAdapterInput): MemoryDeliveryAdapterOutput {
    const host = asHost(input.host);
    const digestId = input.result.keyHash;
    if (host === null) {
      return { status: "REJECTED", host: input.host, digestId, transport: "host-context-injection", payload: null, reason: "unknown_host" };
    }
    if (input.result.value === null || input.result.status === "disabled" || input.result.status === "error") {
      return { status: "SKIPPED", host, digestId, transport: "host-context-injection", payload: null, reason: input.result.status };
    }
    if (input.suppressDuplicate !== false && this.delivered.has(digestId)) {
      return { status: "DUPLICATE", host, digestId, transport: "host-context-injection", payload: null, reason: "digest_already_delivered" };
    }
    const context = boundedContext(input.result.value, this.maxChars);
    if (context.trim() === "") {
      return { status: "SKIPPED", host, digestId, transport: "host-context-injection", payload: null, reason: "empty_context" };
    }
    const payload = host === "codex"
      ? { hookSpecificOutput: { hookEventName: input.hookEventName ?? "UserPromptSubmit", additionalContext: context } }
      : host === "opencode"
        ? { system: [{ type: "text", text: context }] }
        : { prompt: input.basePrompt === undefined || input.basePrompt === "" ? context : `${context}\n\n${input.basePrompt}` };
    this.delivered.add(digestId);
    return { status: "DELIVERED", host, digestId, transport: "host-context-injection", payload };
  }

  clear(): void { this.delivered.clear(); }
}

export function adaptMemoryDelivery(input: MemoryDeliveryAdapterInput, options: MemoryDeliveryAdapterOptions = {}): MemoryDeliveryAdapterOutput {
  return new MemoryDeliveryAdapters(options).deliver(input);
}
