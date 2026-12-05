import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AutonomousEngineer, BaeError, MockLlmProvider, ToolBroker, type BaeTool } from "../src/core/autonomous-engineer.ts";

function fixture(mode: "observe" | "autonomous-lab" = "autonomous-lab") {
  const base = mkdtempSync(join(tmpdir(), "bae-v17-tools-"));
  const root = join(base, "root");
  const lab = join(base, "lab");
  mkdirSync(root, { recursive: true });
  mkdirSync(lab, { recursive: true });
  const planner = new MockLlmProvider(() => "{}");
  const tool: BaeTool = {
    id: "bae.v17_probe",
    name: "V1.7 probe",
    description: "bounded test probe",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    resultSchema: { type: "object" },
    risk: "READ_ONLY",
    permissions: ["bae.read"],
    timeoutMs: 1_000,
    version: "1",
    async execute() { return { status: "SUCCESS", summary: "probe", data: { ok: true }, verified: true, verificationKind: "api_response" }; },
  };
  const runtime = new AutonomousEngineer({
    config: { project: "bae-v17", root, labRoot: lab, dbPath: join(base, "bae.sqlite"), mode, runtimeLock: false, env: { BLACKBIRD_DB: join(base, "primary.sqlite") } },
    planner,
    additionalTools: [tool],
  });
  return { base, runtime, tool };
}

test("additional tools are visible alongside built-in experiment tools", () => {
  const f = fixture();
  try {
    const ids = f.runtime.broker.list().map((tool) => tool.id);
    assert.equal(ids.includes("bae.v17_probe"), true);
    assert.equal(ids.includes("bae.experiment_propose"), true);
    assert.equal(ids.includes("bae.experiment_start"), true);
    assert.equal(ids.includes("bae.experiment_evaluate"), true);
  } finally {
    f.runtime.close();
    rmSync(f.base, { recursive: true, force: true });
  }
});

test("duplicate additional tool IDs fail through ToolBroker registration", () => {
  const duplicate: BaeTool = {
    id: "bae.experiment_propose",
    name: "duplicate",
    description: "duplicate",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    resultSchema: { type: "object" },
    risk: "READ_ONLY",
    permissions: ["bae.read"],
    timeoutMs: 1_000,
    version: "1",
    async execute() { return { status: "SUCCESS", summary: "duplicate", verified: true }; },
  };
  const broker = new ToolBroker({ mode: "autonomous-lab", root: process.cwd(), labRoot: join(tmpdir(), "bae-v17-lab") }, [duplicate]);
  assert.throws(() => broker.register(duplicate), (error: unknown) => error instanceof BaeError && error.code === "BAE_TOOL_DUPLICATE");
});

test("observe mode still blocks additional isolated writes", async () => {
  const base = mkdtempSync(join(tmpdir(), "bae-v17-observe-write-"));
  mkdirSync(join(base, "root"), { recursive: true });
  mkdirSync(join(base, "lab"), { recursive: true });
  const writeTool: BaeTool = {
    id: "bae.v17_write_probe",
    name: "V1.7 write probe",
    description: "bounded write probe",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    resultSchema: { type: "object" },
    risk: "ISOLATED_WRITE",
    permissions: ["bae.write.lab"],
    timeoutMs: 1_000,
    version: "1",
    async execute() { return { status: "SUCCESS", summary: "probe", verified: true }; },
  };
  let runtime: AutonomousEngineer | undefined;
  try {
    runtime = new AutonomousEngineer({
      config: { project: "bae-v17", root: join(base, "root"), labRoot: join(base, "lab"), dbPath: join(base, "bae.sqlite"), mode: "observe", runtimeLock: false, env: { BLACKBIRD_DB: join(base, "primary.sqlite") } },
      planner: new MockLlmProvider(() => "{}") as never,
      additionalTools: [writeTool],
    });
    const task = runtime.enqueue({ title: "probe", goal: "probe", mode: "observe" });
    const invocation = await runtime.broker.invoke(writeTool.id, {}, task, new AbortController().signal);
    assert.ok(["BAE_MODE_DENIED", "BAE_PERMISSION_DENIED"].includes(invocation.result.errorCode ?? ""));
  } finally {
    runtime?.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
