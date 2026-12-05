import { dbPathFromEnv } from "../src/core/store.ts";
import { createUiServer } from "../src/ui/server.ts";
import { createObservabilityRuntime } from "../src/core/observability-runtime.ts";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

const dbPath = arg("--db") ?? dbPathFromEnv();
const portValue = Number(arg("--port") ?? "8787");
if (!Number.isInteger(portValue) || portValue < 0 || portValue > 65535) throw new Error("--port must be an integer from 0 to 65535");
const runtimeObservability = createObservabilityRuntime({ env: process.env });
const ui = createUiServer({
  dbPath,
  port: portValue,
  token: arg("--token"),
  root: arg("--root") ?? process.cwd(),
  forensicManifestPath: arg("--forensic-manifest"),
  forensicSnapshotPath: arg("--forensic-snapshot"),
  forensicClassificationPath: arg("--forensic-classification"),
  forensicReportPath: arg("--forensic-report"),
  forensicArtifactRoot: arg("--forensic-root"),
  runtimeObservability,
});
const printAddress = (): void => {
  process.stdout.write(`BBDB UI listening on http://${ui.host}:${ui.port}/?token=${encodeURIComponent(ui.token)}\n`);
  process.stdout.write(`BBDB UI token: ${ui.token}\n`);
};
if (ui.server.listening) printAddress();
else ui.server.once("listening", printAddress);
const shutdown = (): void => { void ui.close().finally(() => runtimeObservability.shutdown()).finally(() => process.exit(0)); };
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

