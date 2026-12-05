import type { AcquisitionResult, ExperienceObservation, ExperienceOutcome, MemoryEvent, MemoryIdentity } from "./contracts.ts";
import { acquireMemory, type MemoryAcquisitionOptions } from "./acquisition.ts";

type ExperienceEvent = ExperienceObservation | ExperienceOutcome;

function toMemoryEvent(identity: MemoryIdentity, event: ExperienceEvent): MemoryEvent {
  const evidenceRef = event.evidenceRefs?.find((value) => typeof value === "string" && value.trim() !== "");
  return {
    text: event.text,
    source: "experience",
    project: identity.project,
    root: identity.root,
    session: identity.session,
    ...(evidenceRef === undefined ? {} : { evidence: { source: "experience", reference: evidenceRef } }),
    metadata: { outcome: event.outcome },
  };
}

/** One-way bridge: Experience Brain emits data; Memory Brain decides retention. */
export function acceptExperienceEvent(
  db: import("node:sqlite").DatabaseSync,
  identity: MemoryIdentity,
  event: ExperienceEvent,
  options: MemoryAcquisitionOptions = {},
): AcquisitionResult {
  if (event.apiVersion !== "memory-brain.v1" || event.source !== "experience") throw new TypeError("EXPERIENCE_CONTRACT_INVALID");
  if (event.identity.project !== identity.project || event.identity.root !== identity.root || event.identity.session !== identity.session) {
    throw new Error("EXPERIENCE_IDENTITY_MISMATCH");
  }
  return acquireMemory(db, identity, toMemoryEvent(identity, event), options);
}

export class ExperienceMemoryAdapter {
  accept(
    db: import("node:sqlite").DatabaseSync,
    identity: MemoryIdentity,
    event: ExperienceEvent,
    options: MemoryAcquisitionOptions = {},
  ): AcquisitionResult {
    return acceptExperienceEvent(db, identity, event, options);
  }
}
