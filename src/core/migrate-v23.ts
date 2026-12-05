import type { DatabaseSync } from "node:sqlite";
import { ensureDurableDeliverySchema } from "./durable-delivery.ts";
import type { Migration } from "./store.ts";
import { revisionDependencySchema } from "./revision-dependencies.ts";

export const V23_SCHEMA_TABLES = {
  bb_context_dependency_revisions: ["project", "scope", "dependency_type", "dependency_id", "revision", "updated_at"],
  bb_context_mutation_events: ["event_id", "project", "scope", "dependency_type", "dependency_id", "revision", "operation", "payload_hash", "created_at"],
  bb_context_dirty_notifications: ["event_id", "project", "scope", "dependency_type", "dependency_id", "revision", "created_at", "processed_at"],
  bb_context_cache_entries: ["cache_key_hash", "project", "root", "session", "status", "source_digest", "created_at", "updated_at", "invalidated_at", "invalidation_reason"],
  bb_context_cache_dependencies: ["cache_key_hash", "project", "scope", "dependency_type", "dependency_id", "revision"],
  bb_context_cache_leases: ["cache_key_hash", "owner", "fencing_token", "lease_until"],
  bb_durable_deliveries: ["delivery_id", "idempotency_key", "project", "root", "session", "request_id", "snapshot_id", "memory_revision", "code_revision", "payload_digest", "status", "fencing_token", "lease_expires_at", "attempts", "prepared_at", "submitted_at", "accepted_at", "completed_at", "failed_at", "unknown_at", "failure_reason", "updated_at"],
} as const;

export const V23_SCHEMA_INDEXES = [
  { name: "bb_context_mutation_dependency_event", table: "bb_context_mutation_events", columns: ["project", "scope", "dependency_type", "dependency_id", "event_id"] },
  { name: "bb_context_dirty_ready", table: "bb_context_dirty_notifications", columns: ["processed_at", "created_at"] },
  { name: "bb_context_cache_entries_scope", table: "bb_context_cache_entries", columns: ["project", "root", "session", "status"] },
  { name: "bb_context_cache_dependencies_lookup", table: "bb_context_cache_dependencies", columns: ["project", "scope", "dependency_type", "dependency_id", "cache_key_hash"] },
  { name: "idx_bb_durable_deliveries_scope", table: "bb_durable_deliveries", columns: ["project", "root", "session", "updated_at"] },
  { name: "idx_bb_durable_deliveries_recovery", table: "bb_durable_deliveries", columns: ["status", "lease_expires_at", "updated_at"] },
] as const;

/** Additive cache dependency and delivery metadata; authoritative records are untouched. */
export const MIGRATION_V23: Migration = {
  version: 23,
  name: "revision_aware_context_dependencies_and_delivery",
  up(db: DatabaseSync) {
    revisionDependencySchema(db);
    ensureDurableDeliverySchema(db);
  },
};
