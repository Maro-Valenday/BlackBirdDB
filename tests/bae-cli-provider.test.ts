import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import { openMigratedStore } from "./support/migrated-store.ts";

const repoRoot = new URL("..", import.meta.url).pathname.replace(/^\/(?:[A-Za-z]):/u, (value) => value.slice(1));

function runCli(args: string[], env: NodeJS.ProcessEnv): Record<string, unknown> {
  const childEnv = { ...process.env, ...env };
  if (env.BLACKBIRD_BAE_DB === undefined) delete childEnv.BLACKBIRD_BAE_DB;
  const output = execFileSync(process.execPath, ["scripts/bae.ts", ...args], {
    cwd: repoRoot,
    env: childEnv,
    encoding: "utf8",
    windowsHide: true,
  });
  return JSON.parse(output) as Record<string, unknown>;
}

test("BAE CLI explicit provider overrides the environment and status reports it", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-cli-provider-"));
  try {
    const status = runCli(["status", "--provider", "codex", "--root", root, "--db", join(root, "bae.sqlite")], {
      BLACKBIRD_BAE_PROVIDER: "local",
      BLACKBIRD_BAE_LLM_ENABLED: "false",
    });
    assert.equal(status.provider, "codex");
    assert.equal(status.provider_id, "codex");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("BAE CLI health is read-only and reports the selected runtime database", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-cli-health-"));
  const db = join(root, "bae.sqlite");
  try {
    const report = runCli(["health", "--provider", "local", "--root", root, "--db", db], {
      BLACKBIRD_BAE_PROVIDER: "local",
      BLACKBIRD_BAE_LLM_ENABLED: "false",
    });
    assert.equal(report.read_only, true);
    assert.equal(typeof report.generated_at, "string");
    const primary = report.primary_db as Record<string, unknown>;
    assert.equal(primary.checks !== undefined, true);
    assert.equal(primary.checks && (primary.checks as Record<string, unknown>).path, db);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("BAE CLI default lock/runtime path is the primary DB, while explicit sidecars stay isolated", () => {
  const root = mkdtempSync(join(tmpdir(), "bbdb-bae-cli-primary-path-"));
  const primary = join(root, "primary.sqlite");
  const sidecar = join(root, "legacy-bae.sqlite");
  const migrated = openMigratedStore({ path: primary });
  migrated.close();
  try {
    const defaultStatus = runCli(["status", "--provider", "local", "--root", root], {
      BLACKBIRD_DB: primary,
      BLACKBIRD_BAE_PROVIDER: "local",
      BLACKBIRD_BAE_LLM_ENABLED: "false",
    });
    assert.equal(defaultStatus.db_path, primary);

    const sidecarStatus = runCli(["status", "--provider", "local", "--root", root], {
      BLACKBIRD_DB: primary,
      BLACKBIRD_BAE_DB: sidecar,
      BLACKBIRD_BAE_PROVIDER: "local",
      BLACKBIRD_BAE_LLM_ENABLED: "false",
    });
    assert.equal(sidecarStatus.db_path, sidecar);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

