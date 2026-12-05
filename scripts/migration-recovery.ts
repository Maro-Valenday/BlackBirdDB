import { runMigrationRecovery, type MigrationRecoveryOptions } from "../src/core/migration-recovery.ts";

interface CliOptions extends MigrationRecoveryOptions {
  json: boolean;
}

function usage(): string {
  return [
    "BlackBirdDB explicit migration recovery (disposable scope only)",
    "  node scripts/migration-recovery.ts --db <target> --backup <backup> --scope disposable --backup-sha256 <hex> [--dry-run]",
    "  node scripts/migration-recovery.ts --db <target> --backup <backup> --scope disposable --backup-sha256 <hex> --apply --confirm-target <canonical-target> --confirm-backup-sha256 <hex> --expected-target-sha256 <hex>",
    "Dry-run is the default. Production scope, force flags, and caller-supplied ownership evidence are unsupported.",
  ].join("\n");
}

function parseArgs(argv: readonly string[]): CliOptions {
  const values = new Map<string, string>();
  let dryRun = false;
  let apply = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--dry-run") { dryRun = true; continue; }
    if (arg === "--apply") { apply = true; continue; }
    if (arg === "--help" || arg === "-h") throw new Error("HELP");
    const equal = arg.indexOf("=");
    const name = equal < 0 ? arg : arg.slice(0, equal);
    if (!["--db", "--backup", "--scope", "--backup-sha256", "--confirm-target", "--confirm-backup-sha256", "--expected-target-sha256"].includes(name)) {
      throw new Error(`UNKNOWN_ARGUMENT:${name}`);
    }
    const value = equal < 0 ? argv[++index] : arg.slice(equal + 1);
    if (value === undefined || value.startsWith("--")) throw new Error(`ARGUMENT_VALUE_REQUIRED:${name}`);
    if (values.has(name)) throw new Error(`DUPLICATE_ARGUMENT:${name}`);
    values.set(name, value);
  }
  if (dryRun && apply) throw new Error("DRY_RUN_AND_APPLY_ARE_MUTUALLY_EXCLUSIVE");
  for (const name of ["--db", "--backup", "--scope", "--backup-sha256"]) {
    if (!values.has(name)) throw new Error(`ARGUMENT_REQUIRED:${name}`);
  }
  if (apply) {
    for (const name of ["--confirm-target", "--confirm-backup-sha256", "--expected-target-sha256"]) {
      if (!values.has(name)) throw new Error(`APPLY_CONFIRMATION_REQUIRED:${name}`);
    }
  }
  return {
    dbPath: values.get("--db")!,
    backupPath: values.get("--backup")!,
    scope: values.get("--scope")!,
    expectedBackupSha256: values.get("--backup-sha256")!,
    apply,
    ...(values.has("--confirm-target") ? { confirmTargetPath: values.get("--confirm-target")! } : {}),
    ...(values.has("--confirm-backup-sha256") ? { confirmBackupSha256: values.get("--confirm-backup-sha256")! } : {}),
    ...(values.has("--expected-target-sha256") ? { expectedTargetSha256: values.get("--expected-target-sha256")! } : {}),
    json: true,
  };
}

function main(argv: readonly string[]): number {
  let options: CliOptions;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (error instanceof Error && error.message === "HELP") {
      process.stdout.write(`${usage()}\n`);
      return 0;
    }
    process.stderr.write(`${error instanceof Error ? error.message : "INVALID_ARGUMENTS"}\n${usage()}\n`);
    return 2;
  }
  try {
    const report = runMigrationRecovery(options, {
      inspectWorkerState: () => ({ status: "NOT_MEASURED", detail: "the CLI has no trusted worker-process inventory; apply is blocked" }),
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    if (report.status === "RECOVERY_READY" || report.status === "RECOVERY_COMPLETED") return 0;
    return report.status === "RECOVERY_FAILED" ? 1 : 2;
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ status: "RECOVERY_FAILED", error: error instanceof Error ? error.message : "RECOVERY_FAILED" }, null, 2)}\n`);
    return 1;
  }
}

process.exitCode = main(process.argv.slice(2));
