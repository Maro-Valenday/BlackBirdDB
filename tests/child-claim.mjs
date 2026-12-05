import { openCoordinationStore } from "../src/core/coordination-store.ts";
import { acquireAdvisoryClaim } from "../src/core/workspace-coordination.ts";

const [, , dbPath, identityJson, sessionId] = process.argv;
// Each child opens its own connection to the same migrated primary database.
const store = openCoordinationStore({ env: { ...process.env, BLACKBIRD_DB: dbPath } });
try {
  const result = acquireAdvisoryClaim(store.db, JSON.parse(identityJson), {
    session_id: sessionId,
    task_id: `task-${sessionId}`,
    work_type: "parallel-process-test",
    paths: ["src/core/concurrent.ts"],
    ttl_ms: 30_000,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
} finally {
  store.close();
}
