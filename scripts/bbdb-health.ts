import { readFileSync } from "node:fs";
import { dbPathFromEnv } from "../src/core/store.ts";
import { formatHealthStatus, readHealthStatus, type HealthOptions } from "../src/core/health-status.ts";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}

const evaluationPath = arg("--evaluation");
let evaluationStatus: HealthOptions["evaluationStatus"];
if (evaluationPath !== undefined) {
  try { evaluationStatus = JSON.parse(readFileSync(evaluationPath, "utf8")).status; }
  catch { evaluationStatus = "INCONCLUSIVE"; }
}
const options: HealthOptions = {
  dbPath: arg("--db") ?? dbPathFromEnv(),
  mapRoot: arg("--map-root"),
  mapCacheDir: arg("--map-cache"),
  observabilityPath: arg("--telemetry"),
  experiencePath: arg("--experience"),
  aiPanicPath: arg("--ai-panic"),
  evaluationStatus,
};
const report = readHealthStatus(options);
if (process.argv.includes("--json")) console.log(JSON.stringify(report, null, 2));
else process.stdout.write(formatHealthStatus(report));
