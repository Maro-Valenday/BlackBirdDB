import { parentPort } from "node:worker_threads";

import { buildContextBridge, type ContextBridgeOptions, type ContextBridgeResult } from "./context-bridge.ts";
import { openStore } from "./store.ts";

interface ContextBridgeWorkerRequest {
  kind: "retrieve";
  requestId: number;
  dbPath: string;
  query: string;
  project: ContextBridgeOptions["project"];
  maxRecords?: number;
  maxTokens: number;
  timeoutMs: number;
  now?: string;
}

function reply(message: ContextBridgeWorkerReply): void {
  parentPort?.postMessage(message);
}

interface ContextBridgeWorkerReply {
  kind: "ready" | "result" | "failure";
  requestId?: number;
  result?: ContextBridgeResult;
  reason?: "source-unavailable" | "retrieval-failed";
}

function retrieve(request: ContextBridgeWorkerRequest): void {
  let store: ReturnType<typeof openStore> | null = null;
  let response: ContextBridgeWorkerReply;
  try {
    store = openStore({
      path: request.dbPath,
      readonly: true,
      busyTimeoutMs: Math.min(request.timeoutMs, 100),
    });
    if (!store.readonly) {
      response = { kind: "failure", requestId: request.requestId, reason: "retrieval-failed" };
    } else {
      const result = buildContextBridge(store.db, {
        query: request.query,
        project: request.project,
        maxRecords: request.maxRecords,
        maxTokens: request.maxTokens,
        timeoutMs: request.timeoutMs,
        now: request.now,
      });
      response = { kind: "result", requestId: request.requestId, result };
    }
  } catch {
    response = { kind: "failure", requestId: request.requestId, reason: "source-unavailable" };
  } finally {
    try {
      store?.close();
    } catch {
      // Worker teardown must not expose a read-only connection error to the host.
    }
  }
  // Publish only after the SQLite handle is closed so the host cannot race a
  // follow-up operation against the worker's read transaction.
  reply(response);
}

parentPort?.on("message", (message: ContextBridgeWorkerRequest) => {
  if (message?.kind === "retrieve") retrieve(message);
});
parentPort?.postMessage({ kind: "ready" } satisfies ContextBridgeWorkerReply);
