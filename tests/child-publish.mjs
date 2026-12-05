import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const [, , dbPath, identityJson, sourcePath] = process.argv;
const { publishCoordinationEvent } = await import(pathToFileURL(sourcePath).href);
const db = new DatabaseSync(dbPath);
try {
  publishCoordinationEvent(db, JSON.parse(identityJson), {
    session_id: `child-${process.pid}`,
    event_type: "DISCOVERY",
    dedup_key: `child-${process.pid}`,
    payload: { source: "child-process" },
    confidence: "UNMEASURED",
  });
} finally {
  db.close();
}
