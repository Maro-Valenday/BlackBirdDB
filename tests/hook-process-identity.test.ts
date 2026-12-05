import assert from "node:assert/strict";
import test from "node:test";

import { resolveHookProcessIdentity } from "../src/core/hook-process-identity.ts";

const hookTime = "2026-11-16T10:00:00.000Z";
const shellTime = "2026-11-16T09:59:59.000Z";
const runtimeTime = "2026-11-16T09:59:58.000Z";

function directParent(runtimePath = "C:\\Tools\\codex.exe") {
  return [
    {
      pid: 101,
      ppid: 202,
      executable_path: "C:\\Program Files\\nodejs\\node.exe",
      process_created_at: hookTime,
      parent_process_created_at: runtimeTime,
    },
    {
      pid: 202,
      ppid: 1,
      executable_path: runtimePath,
      process_created_at: runtimeTime,
      parent_process_created_at: "2026-11-16T09:00:00.000Z",
    },
  ];
}

test("verifies hook and direct Codex parent as separate process identities", async () => {
  const result = await resolveHookProcessIdentity({
    pid: 101,
    ppid: 202,
    runtime: "CODEX",
    platform: "win32",
    provider: async (_pid, depth) => {
      assert.equal(depth, 8);
      return directParent();
    },
  });

  assert.equal(result.hook?.pid, 101);
  assert.equal(result.hook?.executable_path, "C:\\Program Files\\nodejs\\node.exe");
  assert.equal(result.hook?.parent_process_created_at, runtimeTime);
  assert.equal(result.agent?.pid, 202);
  assert.equal(result.agent?.executable_path, "C:\\Tools\\codex.exe");
  assert.equal(result.agent?.parent_process_created_at, "2026-11-16T09:00:00.000Z");
});

test("recognizes OpenCode when the plugin runs inside its verified host process", async () => {
  const result = await resolveHookProcessIdentity({
    pid: 404,
    ppid: 77,
    runtime: "OPENCODE",
    platform: "win32",
    provider: async () => [{
      pid: 404,
      ppid: 77,
      executable_path: "C:\\Tools\\opencode.exe",
      process_created_at: hookTime,
      parent_process_created_at: "2026-11-16T09:00:00.000Z",
    }],
  });

  assert.equal(result.hook?.pid, 404);
  assert.equal(result.agent?.pid, 404);
});

test("finds a supported runtime through a verified intermediate parent", async () => {
  const result = await resolveHookProcessIdentity({
    pid: 101,
    ppid: 202,
    runtime: "CODEX",
    platform: "win32",
    provider: async () => [
      {
        pid: 101, ppid: 202, executable_path: "C:\\Program Files\\nodejs\\node.exe",
        process_created_at: hookTime, parent_process_created_at: shellTime,
      },
      {
        pid: 202, ppid: 303, executable_path: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
        process_created_at: shellTime, parent_process_created_at: runtimeTime,
      },
      {
        pid: 303, ppid: 1, executable_path: "C:\\Tools\\codex.exe",
        process_created_at: runtimeTime, parent_process_created_at: "2026-11-16T09:00:00.000Z",
      },
    ],
  });

  assert.equal(result.hook?.pid, 101);
  assert.equal(result.agent?.pid, 303);
});

test("does not assign an unsupported executable to the runtime", async () => {
  const result = await resolveHookProcessIdentity({
    pid: 101,
    ppid: 202,
    runtime: "CODEX",
    platform: "win32",
    provider: async () => directParent("C:\\Tools\\other.exe"),
  });

  assert.equal(result.hook?.pid, 101);
  assert.equal(result.agent, null);
});

test("PID reuse breaks the parent link and leaves runtime identity unknown", async () => {
  const chain = directParent();
  chain[0]!.parent_process_created_at = "2026-11-16T08:00:00.000Z";
  const result = await resolveHookProcessIdentity({
    pid: 101,
    ppid: 202,
    runtime: "CODEX",
    platform: "win32",
    provider: async () => chain,
  });

  assert.equal(result.hook?.pid, 101);
  assert.equal(result.agent, null);
});

test("missing hook process and missing ancestors remain unknown", async () => {
  const absent = await resolveHookProcessIdentity({
    pid: 101,
    ppid: 202,
    runtime: "CODEX",
    platform: "win32",
    provider: async () => [],
  });
  assert.deepEqual(absent, { hook: null, agent: null });

  const missingParent = await resolveHookProcessIdentity({
    pid: 101,
    ppid: 202,
    runtime: "CODEX",
    platform: "win32",
    provider: async () => [{
      pid: 101, ppid: 202, executable_path: "C:\\Program Files\\nodejs\\node.exe",
      process_created_at: hookTime, parent_process_created_at: null,
    }],
  });
  assert.equal(missingParent.hook?.pid, 101);
  assert.equal(missingParent.agent, null);
});

test("non-Windows platforms do not invoke the process provider", async () => {
  let called = false;
  const result = await resolveHookProcessIdentity({
    pid: 101,
    ppid: 202,
    runtime: "OPENCODE",
    platform: "linux",
    provider: async () => { called = true; return directParent("C:\\Tools\\opencode.exe"); },
  });

  assert.deepEqual(result, { hook: null, agent: null });
  assert.equal(called, false);
});

test("a changed parent PID reported by the host invalidates the hook identity", async () => {
  const result = await resolveHookProcessIdentity({
    pid: 101,
    ppid: 999,
    runtime: "CODEX",
    platform: "win32",
    provider: async () => directParent(),
  });

  assert.deepEqual(result, { hook: null, agent: null });
});
