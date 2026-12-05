import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";

import type { A2AIdentity, A2ATaskStatus, A2ATaskStatusReader } from "./adapter.ts";

const ID_RE = /^[A-Za-z0-9._:-]{1,200}$/u;

function safeId(value: unknown): string | null {
  return typeof value === "string" && ID_RE.test(value) ? value : null;
}

/**
 * Strict, read-only view over the canonical coordination_tasks table.
 *
 * Session and event helpers are deliberately not used here: some of them
 * expire leases while reading. This adapter must not mutate BBDB state.
 */
export function createCoordinationTaskStatusReader(db: DatabaseSync): A2ATaskStatusReader {
  return {
    read(taskId: string, identity: A2AIdentity): A2ATaskStatus | null {
      const id = safeId(taskId);
      const projectId = safeId(identity.projectId);
      const sessionId = safeId(identity.sessionId);
      if (id === null || projectId === null || sessionId === null) return null;
      const row = db.prepare(
        "SELECT task_id, status, created_at, updated_at FROM coordination_tasks WHERE task_id=? AND project_id=? AND owner_session_id=? LIMIT 1",
      ).get(id, projectId, sessionId) as Record<string, unknown> | undefined;
      if (row === undefined) return null;
      const rawStatus = String(row.status);
      const state = rawStatus === "COMPLETED" ? "TASK_STATE_COMPLETED"
        : rawStatus === "FAILED" ? "TASK_STATE_FAILED"
          : rawStatus === "BLOCKED" ? "TASK_STATE_INPUT_REQUIRED"
            : "TASK_STATE_WORKING";
      const createdAt = typeof row.created_at === "string" ? row.created_at.slice(0, 64) : "";
      const updatedAt = typeof row.updated_at === "string" ? row.updated_at.slice(0, 64) : createdAt;
      const contextId = createHash("sha256").update(`${projectId}:${sessionId}`).digest("hex").slice(0, 32);
      return {
        taskId: String(row.task_id),
        contextId,
        state,
        createdAt,
        updatedAt,
        category: "coordination_status",
        ...(rawStatus === "FAILED" ? { errorCategory: "task_failed" } : {}),
      };
    },
  };
}
