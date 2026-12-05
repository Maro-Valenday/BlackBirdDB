import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import test from "node:test";

import { inspectSqliteFileOwners } from "../src/core/sqlite-file-ownership.ts";

const PROTECTED_PIDS = new Set([4920, 5116, 5668, 9604, 9196, 10272, 12284, 13952, 20004]);
const ROOT_MARKER = "bbdb-owner-inventory-disposable-";
const HOLDER_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$stream = [IO.File]::Open($env:BBDB_OWNER_TEST_PATH, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)",
  "[Console]::WriteLine('READY')",
  "[Console]::Out.Flush()",
  "[Threading.Thread]::Sleep(120000)",
  "$stream.Dispose()",
].join("; ");

function within(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
}

function createHolder(filePath: string): ChildProcess {
  const environment: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    SystemRoot: process.env.SystemRoot ?? "C:\\Windows",
    BBDB_OWNER_TEST_PATH: filePath,
  };
  return spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", HOLDER_SCRIPT], {
    env: environment,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function waitUntilReady(child: ChildProcess): Promise<void> {
  await new Promise<void>((resolveReady, reject) => {
    let output = "";
    let errorOutput = "";
    const timer = setTimeout(() => reject(new Error("temporary handle holder did not become ready")), 10_000);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => { errorOutput = `${errorOutput}${chunk}`.slice(-500); });
    child.stdout?.on("data", (chunk: string) => {
      output += chunk;
      if (output.includes("READY")) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`temporary handle holder exited before readiness: code=${code} signal=${signal} stderr=${errorOutput}`));
    });
  });
}

async function stopHolder(child: ChildProcess): Promise<void> {
  if (child.pid === undefined) return;
  assert.equal(PROTECTED_PIDS.has(child.pid), false, "test child must never reuse a protected PID");
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill();
  await exited;
}

test("Restart Manager reports controlled shared disposable DB and sidecar handle owners", {
  skip: process.platform !== "win32" ? "Windows Restart Manager is only available on Windows" : false,
}, async () => {
  const tempRoot = realpathSync.native(tmpdir());
  const createdRoot = mkdtempSync(join(tempRoot, ROOT_MARKER));
  const canonicalRoot = realpathSync.native(createdRoot);
  const rootName = basename(canonicalRoot);
  assert.ok(rootName.startsWith(ROOT_MARKER), "cleanup target must be the unique root created by this test");
  assert.ok(within(tempRoot, canonicalRoot), "cleanup target must remain inside the OS temp directory");

  const dbPath = join(canonicalRoot, "inventory.db");
  const walPath = `${dbPath}-wal`;
  const database = new DatabaseSync(dbPath);
  try {
    database.exec("CREATE TABLE fixture(value TEXT NOT NULL); INSERT INTO fixture VALUES ('disposable');");
  } finally {
    database.close();
  }
  // This sidecar-shaped disposable file isolates path ownership from SQLite's
  // own last-connection cleanup of WAL files.
  writeFileSync(walPath, "disposable owner-inventory fixture\n", { flag: "wx" });
  assert.equal(existsSync(dbPath), true);
  assert.equal(existsSync(walPath), true);

  const dbHolderA = createHolder(dbPath);
  const dbHolderB = createHolder(dbPath);
  const walHolder = createHolder(walPath);
  const children = [dbHolderA, dbHolderB, walHolder];
  try {
    await Promise.all(children.map(waitUntilReady));
    const dbOwners = new Set([dbHolderA.pid, dbHolderB.pid]);
    const inventory = inspectSqliteFileOwners([dbPath, walPath]);

    assert.equal(inventory.complete, false, "Restart Manager must never claim exhaustive handle coverage");
    assert.equal(inventory.files.length, 2);
    const dbResult = inventory.files.find((file) => file.path.toLowerCase() === resolve(dbPath).toLowerCase());
    const walResult = inventory.files.find((file) => file.path.toLowerCase() === resolve(walPath).toLowerCase());
    assert.ok(dbResult);
    assert.ok(walResult);
    assert.equal(dbResult.status, "OWNERS_REPORTED", "open main DB handles should be reported by Restart Manager");
    assert.equal(walResult.status, "OWNERS_REPORTED", "open sidecar handles should be reported by Restart Manager");
    assert.deepEqual(new Set(dbResult.owners.map((owner) => owner.pid)), dbOwners);
    assert.ok(walResult.owners.some((owner) => owner.pid === walHolder.pid));
    assert.ok([...dbResult.owners, ...walResult.owners].every((owner) => owner.access === "UNKNOWN"));
  } finally {
    await Promise.all(children.map(stopHolder));
    assert.equal(basename(canonicalRoot).startsWith(ROOT_MARKER), true);
    assert.ok(within(tempRoot, canonicalRoot));
    rmSync(canonicalRoot, { recursive: true, force: true });
  }

  const afterExit = inspectSqliteFileOwners([dbPath, walPath]);
  assert.equal(afterExit.complete, false);
  assert.ok(afterExit.files.every((file) => file.owners.length === 0), "the exited test children must no longer be reported");
});
