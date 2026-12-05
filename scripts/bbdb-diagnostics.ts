import { dbPathFromEnv } from "../src/core/store.ts";
import { formatGuidedDiagnostics, runGuidedDiagnostics } from "../src/core/guided-diagnostics.ts";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
}

const root = arg("--root") ?? process.cwd();
const dbPath = arg("--db") ?? dbPathFromEnv(process.env, root);
const report = runGuidedDiagnostics({ root, dbPath });
if (process.argv.includes("--json")) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
else process.stdout.write(formatGuidedDiagnostics(report));
