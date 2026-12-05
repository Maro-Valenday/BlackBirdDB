export * from "./contracts.ts";
export * from "./classifier.ts";
export * from "./acquisition.ts";
export * from "./consolidation.ts";
export * from "./retrieval.ts";
export * from "./delivery.ts";
export * from "./core.ts";
export * from "./experience-adapter.ts";
export * from "./acquisition-event.ts";
import { MemoryBrainCore } from "./core.ts";
import { deliverMemory, planMemoryDelivery } from "./delivery.ts";

/** Stable synchronous host-adapter seam. The host owns the DatabaseSync handle and identity. */
export function createMemoryBrain(options: { db?: import("node:sqlite").DatabaseSync | null; identity: import("./contracts.ts").MemoryIdentity; enabled?: boolean; includeGlobal?: boolean; allowGlobal?: boolean }): import("./core.ts").MemoryBrainCore {
  const brain = new MemoryBrainCore(options);
  if (options.enabled !== false) brain.start();
  return brain;
}

export function deliverContext(input: {
  db?: import("node:sqlite").DatabaseSync | null;
  identity: import("./contracts.ts").MemoryIdentity;
  layer?: import("./contracts.ts").MemoryLayer;
  query?: string;
  prompt?: string;
  event?: string;
  source?: string;
  maxChars?: number;
  maxRecords?: number;
  includeGlobal?: boolean;
  allowGlobal?: boolean;
}): import("./contracts.ts").MemoryDeliveryResult & { included_ids: readonly string[] } {
  const decision = planMemoryDelivery(input.identity, input.query ?? input.prompt ?? "", { layer: input.layer, maxChars: input.maxChars, maxRecords: input.maxRecords, includeGlobal: input.includeGlobal === true || input.allowGlobal === true });
  const result = deliverMemory(input.db, decision);
  return { ...result, included_ids: result.includedIds };
}
