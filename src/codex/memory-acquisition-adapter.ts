import type { DatabaseSync } from "node:sqlite";

import { MemoryBrainCore } from "../memory-brain/core.ts";
import {
  MemoryAcquisitionLedger,
  type MemoryAcquisitionReceipt,
} from "../memory-brain/acquisition-event.ts";
import type { MemoryAcquisitionEvent, MemoryIdentity } from "../memory-brain/contracts.ts";
import { redactCredentials, hardTruncate } from "../core/telemetry.ts";
import { sha256Hex } from "../core/text.ts";

export type CodexAcquisitionInput =
  | {
      event: "UserPromptSubmit";
      prompt: string;
      session_id: string;
      cwd: string;
      turn_id?: string;
      agent_id?: string;
      agent_type?: string;
    }
  | {
      event: "PostToolUse";
      session_id: string;
      cwd: string;
      tool_name: string;
      tool_use_id: string;
      tool_input: unknown;
      tool_response: unknown;
      turn_id?: string;
      agent_id?: string;
      agent_type?: string;
    }
  | {
      event: "SessionStart";
      source: string;
      session_id: string;
      cwd: string;
    };

export interface CodexMemoryAcquisitionAdapterOptions {
  readonly db: DatabaseSync;
  readonly identity: MemoryIdentity;
  readonly enabled?: boolean;
  readonly autoCreateSchema?: boolean;
  readonly now?: () => Date;
}

function bounded(value: string, max: number): string {
  return hardTruncate(redactCredentials(value.replace(/[\u0000-\u001f\u007f]/gu, " ").trim()), max);
}

function jsonPreview(value: unknown, max = 600): string {
  try {
    return bounded(JSON.stringify(value), max);
  } catch {
    return "[unserializable]";
  }
}

function usefulTool(name: string, response: unknown): boolean {
  const signal = `${name} ${jsonPreview(response, 500)}`;
  return /(?:test|verify|benchmark|error|failed|failure|decision|architecture|migration|diagnos|success|passed|blocked)/iu.test(signal);
}

function eventId(input: CodexAcquisitionInput): string {
  if (input.event === "UserPromptSubmit") return `codex:prompt:${input.session_id}:${input.turn_id ?? sha256Hex(input.prompt).slice(0, 32)}`;
  if (input.event === "PostToolUse") return `codex:tool:${input.session_id}:${input.tool_use_id}`;
  return `codex:session:${input.session_id}:${input.source}`;
}

function rawEvent(input: CodexAcquisitionInput, identity: MemoryIdentity, now: string): MemoryAcquisitionEvent {
  if (input.event === "UserPromptSubmit") {
    const original = bounded(input.prompt, 6_000);
    const question = /[?؟]\s*$/u.test(original)
      || /^(?:what|why|how|can|could|do|does|did|is|are|where|when|which|who|should)\b/iu.test(original);
    // A question that mentions a durable-sounding word is still a question.
    // Only an explicit save command is allowed through this prompt channel.
    const explicitSave = /^(?:(?:please|can you|could you|пожалуйста)\s+)?(?:remember|memorize|save|store|keep|запомни|сохрани)(?:\b|\s|:)/iu.test(original)
      || /(?:remember|memorize|save|store|запомни|сохрани)\s*:/iu.test(original);
    const text = question && !explicitSave ? "question" : original;
    return {
      api_version: "memory-brain.v1",
      event_id: eventId(input), event_type: "codex.user_prompt_submit", source: "codex", source_version: "codex-hook.v1",
      trusted: { project: identity.project, root: identity.root, session: identity.session, adapter: "codex-hook" },
      timestamp: now, payload_type: "user_prompt", payload: { text, ...(input.turn_id === undefined ? {} : { turn_id: bounded(input.turn_id, 200) }) },
      evidence_metadata: { kind: "user_statement", source: "user", summary: "Codex UserPromptSubmit" },
      correlation_id: input.turn_id ?? eventId(input), origin_brain: "host", consumer: "memory-brain",
      idempotency_key: eventId(input),
    };
  }
  if (input.event === "PostToolUse") {
    const useful = usefulTool(input.tool_name, input.tool_response);
    const text = useful
      ? `Codex tool ${bounded(input.tool_name, 200)} result: ${jsonPreview(input.tool_response, 900)}`
      : "tool";
    return {
      api_version: "memory-brain.v1",
      event_id: eventId(input), event_type: "codex.post_tool_use", source: "codex", source_version: "codex-hook.v1",
      trusted: { project: identity.project, root: identity.root, session: identity.session, adapter: "codex-hook" },
      timestamp: now, payload_type: "tool_observation", payload: { text, tool_name: bounded(input.tool_name, 200), tool_use_id: bounded(input.tool_use_id, 200) },
      ...(useful ? { evidence_metadata: { kind: "command_output", source: "tool", references: [bounded(input.tool_use_id, 200)], summary: "Codex PostToolUse result" } } : {}),
      correlation_id: input.tool_use_id, origin_brain: "host", consumer: "memory-brain",
      idempotency_key: eventId(input),
    };
  }
  return {
    api_version: "memory-brain.v1",
    event_id: eventId(input), event_type: "codex.session_start", source: "codex", source_version: "codex-hook.v1",
    trusted: { project: identity.project, root: identity.root, session: identity.session, adapter: "codex-hook" },
    timestamp: now, payload_type: "session_lifecycle", payload: { text: "session" },
    evidence_metadata: { source: "system", summary: `Codex SessionStart ${bounded(input.source, 40)}` },
    correlation_id: eventId(input), origin_brain: "host", consumer: "memory-brain", idempotency_key: eventId(input),
  };
}

/** Adapter owns trusted scope and delegates persistence/idempotency to the shared ledger. */
export class CodexMemoryAcquisitionAdapter {
  private readonly db: DatabaseSync;
  private readonly identity: MemoryIdentity;
  private readonly enabled: boolean;
  private readonly now: () => Date;
  private readonly ledger: MemoryAcquisitionLedger;
  private readonly brain: MemoryBrainCore;

  constructor(options: CodexMemoryAcquisitionAdapterOptions) {
    this.db = options.db;
    this.identity = options.identity;
    this.enabled = options.enabled !== false;
    this.now = options.now ?? (() => new Date());
    // Production hooks fail closed until the additive runtime schema has been
    // migrated. Disposable setup must opt in explicitly.
    this.ledger = new MemoryAcquisitionLedger(this.db, { autoCreateSchema: options.autoCreateSchema === true });
    this.brain = new MemoryBrainCore({ identity: this.identity, db: this.db }).start();
  }

  ingest(input: CodexAcquisitionInput): MemoryAcquisitionReceipt | null {
    if (!this.enabled) return null;
    // The hook derives `identity.root` from the trusted selected workspace.
    // `cwd` may legitimately be a subdirectory of that workspace.
    if (input.session_id !== this.identity.session) return null;
    const event = rawEvent(input, this.identity, this.now().toISOString());
    return this.ledger.ingest(event, {
      identity: this.identity, adapter: "codex-hook", source: "codex", source_version: "codex-hook.v1",
      consumer: "memory-brain", origin_brain: "host",
    }, (memoryEvent) => this.brain.acquire(memoryEvent, { persistCanonical: false }));
  }

  close(): void { this.brain.stop(); }
}

export function codexMemoryAcquisitionEnabled(env: Record<string, string | undefined>): boolean {
  const value = env.BBDB_MEMORY_BRAIN_ACQUISITION?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "on" || value === "yes";
}

