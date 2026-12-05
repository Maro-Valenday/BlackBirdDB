import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import test from "node:test";

const ROOT_MARKER = "bbdb-migration-interrupt-disposable-";
const PROTECTED_PIDS = new Set([4920, 5116, 5668, 9604, 9196, 10272, 12284, 13952, 20004]);

function within(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function waitForMarker(child: ChildProcess, marker: string, timeoutMs: number): Promise<void> {
  return new Promise((resolveMarker, reject) => {
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => reject(new Error(`child did not report ${marker}; stderr=${stderr.slice(-500)}`)), timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.includes(marker)) {
        clearTimeout(timer);
        resolveMarker();
      }
    });
    child.stderr?.on("data", (chunk: string) => { stderr = `${stderr}${chunk}`.slice(-500); });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`child exited before ${marker}: code=${code} signal=${signal}; stderr=${stderr.slice(-500)}`));
    });
  });
}

async function stopOnlyOwnedChild(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (PROTECTED_PIDS.has(child.pid)) {
    await once(child, "exit");
    assert.fail("spawned test child unexpectedly received a protected PID; it was allowed to exit naturally");
  }
  const exited = once(child, "exit");
  assert.equal(child.kill(), true, "the test must terminate only its live child process");
  await exited;
}

test("an interrupted disposable SQLite migration transaction leaves no partial DDL", async () => {
  const osTempRoot = realpathSync.native(tmpdir());
  const createdRoot = mkdtempSync(join(osTempRoot, ROOT_MARKER));
  const root = realpathSync.native(createdRoot);
  assert.ok(basename(root).startsWith(ROOT_MARKER));
  assert.ok(within(osTempRoot, root));

  const target = join(root, "target.db");
  const backup = join(root, "pre-migration.db");
  const initial = new DatabaseSync(target);
  try {
    initial.exec("PRAGMA journal_mode=WAL; CREATE TABLE baseline(value TEXT NOT NULL); INSERT INTO baseline VALUES ('preserved');");
    initial.exec(`VACUUM INTO '${backup.replaceAll("'", "''")}'`);
  } finally {
    initial.close();
  }
  const backupDigest = sha256(backup);

  const childCode = [
    "import { DatabaseSync } from 'node:sqlite';",
    "const db = new DatabaseSync(process.argv[1]);",
    "db.exec(\"PRAGMA journal_mode=WAL; BEGIN IMMEDIATE; CREATE TABLE interrupted_ddl(value TEXT NOT NULL); INSERT INTO interrupted_ddl VALUES ('must roll back'); INSERT INTO baseline VALUES ('must also roll back');\");",
    "process.stdout.write('MIGRATION_TRANSACTION_OPEN\\n');",
    "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);",
  ].join("\n");
  const child = spawn(process.execPath, ["--input-type=module", "-e", childCode, target], {
    cwd: root,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    await waitForMarker(child, "MIGRATION_TRANSACTION_OPEN", 10_000);
    assert.ok(child.pid !== undefined);
    assert.equal(PROTECTED_PIDS.has(child.pid), false, "the test child must not reuse a protected PID");
    await stopOnlyOwnedChild(child);

    const recovered = new DatabaseSync(target, { readOnly: true });
    try {
      recovered.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=0;");
      assert.equal(String((recovered.prepare("PRAGMA integrity_check").get() as { integrity_check?: unknown } | undefined)?.integrity_check ?? ""), "ok");
      assert.equal(recovered.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='interrupted_ddl'").get(), undefined);
      const baselineValues = recovered.prepare("SELECT value FROM baseline ORDER BY rowid").all() as Array<{ value?: unknown }>;
      assert.deepEqual(baselineValues.map((row) => row.value), ["preserved"]);
    } finally {
      recovered.close();
    }
    assert.equal(sha256(backup), backupDigest, "the pre-migration backup must remain byte-identical");
  } finally {
    if (child.exitCode === null && child.signalCode === null && child.pid !== undefined && !PROTECTED_PIDS.has(child.pid)) {
      await stopOnlyOwnedChild(child);
    }
    const cleanupRoot = realpathSync.native(root);
    assert.ok(basename(cleanupRoot).startsWith(ROOT_MARKER));
    assert.ok(within(osTempRoot, cleanupRoot));
    rmSync(cleanupRoot, { recursive: true, force: true });
  }
});
