import type { DatabaseSync } from "node:sqlite";

import { createMemoryBrain, deliverContext as deliverMemoryContext } from "./index.ts";

export type MemoryBrainHostEvent = "SessionStart" | "UserPromptSubmit" | "PostToolUse";

export interface MemoryBrainHostRequest {
  db: DatabaseSync | null;
  event: MemoryBrainHostEvent;
  project: string;
  root: string;
  session: string;
  prompt?: string;
  source?: "startup" | "resume" | "clear" | "compact" | "fork";
  maxChars: number;
  maxRecords: number;
  /** Global recall requires an explicit trusted host policy. */
  allowGlobal?: boolean;
}

export interface MemoryBrainHostResult {
  context: string;
  included_ids: string[];
  diagnostics: Array<{ source: string; id?: string; included: boolean; reason: string }>;
  budget: { max_chars: number; used_chars: number; max_records: number };
  decision?: unknown;
}

function truthy(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "on" || normalized === "yes";
}

/** The new brain is opt-in until its host and provider gates are accepted. */
export function memoryBrainEnabled(env: Record<string, string | undefined>): boolean {
  return truthy(env.BBDB_MEMORY_BRAIN);
}

/**
 * Build context through the Memory Brain boundary. The adapter intentionally
 * accepts only host-derived identity fields; no model or prompt field can
 * override project, root, or session scope.
 */
export function deliverMemoryBrainContext(input: MemoryBrainHostRequest): MemoryBrainHostResult | null {
  if (input.db === null || input.project.trim() === "" || input.root.trim() === "" || input.session.trim() === "") return null;
  try {
    const brain = createMemoryBrain({
      db: input.db,
      identity: { project: input.project, root: input.root, session: input.session },
      // Global memory is opt-in at the trusted host boundary.
      allowGlobal: input.allowGlobal === true,
    });
    if (!brain.ready()) brain.start();
    try {
      const delivered = deliverMemoryContext({
        db: input.db,
        identity: { project: input.project, root: input.root, session: input.session },
        event: input.event,
        // SessionStart has no user prompt. A bounded stable query keeps the
        // startup lane useful without scanning the archive.
        prompt: input.prompt ?? (input.event === "SessionStart" ? "architecture decision constraint" : ""),
        source: input.source,
        maxChars: input.maxChars,
        maxRecords: input.maxRecords,
        allowGlobal: input.allowGlobal === true,
      });
      return {
        context: delivered.context,
        included_ids: [...delivered.includedIds],
        diagnostics: delivered.diagnostics.map((reason) => ({ source: "memory_brain", included: false, reason })),
        budget: {
          max_chars: input.maxChars,
          used_chars: Array.from(delivered.context).length,
          max_records: input.maxRecords,
        },
        decision: delivered.decision,
      };
    } finally {
      brain.stop();
    }
  } catch {
    // Memory delivery is optional. A failed brain must not block the host hook.
    return null;
  }
}

