import test from "node:test";
import assert from "node:assert/strict";
import { buildIntegrationMatrix, COMPONENT_REGISTRY, getComponent, validateComponentRegistry } from "../src/core/component-registry.ts";

test("component registry is grounded in the checkout", () => {
  const issues = validateComponentRegistry(process.cwd());
  assert.deepEqual(issues, []);
  assert.equal(getComponent("integration.bae")?.sourceFiles.includes("scripts/bae.ts"), false);
  assert.equal(getComponent("integration.cli")?.sourceFiles.includes("scripts/bae.ts"), false);
  assert.ok(COMPONENT_REGISTRY.length >= 20);
  assert.equal(new Set(COMPONENT_REGISTRY.map((component) => component.id)).size, COMPONENT_REGISTRY.length);
  for (const source of [
    "src/core/bae-self-evolution.ts",
    "src/core/cluster-meta.ts",
    "src/core/conflict.ts",
    "src/core/freshness.ts",
    "src/core/language-adapters.ts",
    "src/core/normalize.ts",
    "src/core/text.ts",
    "src/core/rrf-experiment.ts",
    "src/core/experience-rrf-experiment.ts",
    "src/cluster/context.ts",
    "src/cluster/provider/router.ts",
    "src/cluster/prompt/canonical.ts",
    "src/cluster/eval/harness.ts",
    "src/core/bae-v17-experiment.ts",
    "src/core/database-identity.ts",
    "src/core/guided-diagnostics.ts",
    "src/core/instrumentation-coverage.ts",
    "src/core/profile-consistency.ts",
    "src/core/runtime-chain-audit.ts",
    "src/central/content.ts",
  ]) assert.ok(COMPONENT_REGISTRY.some((component) => component.sourceFiles.includes(source)), source);
  assert.ok(COMPONENT_REGISTRY.some((component) => component.category === "cluster"));
  assert.ok(COMPONENT_REGISTRY.some((component) => component.id === "observability.database-identity"));
  assert.ok(COMPONENT_REGISTRY.some((component) => component.id === "observability.instrumentation-coverage"));
});

test("registry detects a newly added core module instead of hiding it", () => {
  const issues = validateComponentRegistry(process.cwd());
  assert.equal(issues.some((issue) => issue.kind === "UNREGISTERED_SOURCE"), false);
});

test("registry tracks the current V23 migration and storage limitations", () => {
  const migrations = getComponent("core.migrations");
  assert.ok(migrations);
  assert.ok(migrations.sourceFiles.includes("src/core/migrate-v22.ts"));
  assert.ok(migrations.sourceFiles.includes("src/core/migrate-v23.ts"));
  assert.ok(migrations.sourceFiles.includes("src/core/migrate-v21.ts"));
  assert.ok(migrations.sourceFiles.includes("src/core/migrate-v20.ts"));
  assert.ok(migrations.sourceFiles.includes("src/core/migrate-v18.ts"));
  assert.ok(migrations.entrypoints.includes("MIGRATION_V22"));
  assert.ok(migrations.entrypoints.includes("MIGRATION_V23"));
  assert.ok(migrations.entrypoints.includes("MIGRATION_V21"));
  assert.ok(migrations.entrypoints.includes("MIGRATION_V20"));
  assert.ok(migrations.entrypoints.includes("MIGRATION_V19"));

  const experience = getComponent("memory.experience");
  assert.ok(experience);
  assert.match(experience.limitations.join(" "), /V19 primary storage is the default/i);
  assert.match(experience.limitations.join(" "), /legacy sidecar/i);

  const telemetry = getComponent("core.telemetry");
  assert.ok(telemetry);
  assert.match(telemetry.limitations.join(" "), /runtime_trace_events/i);
});

test("integration matrix keeps runtime stages unknown until observed", () => {
  const matrix = buildIntegrationMatrix({ root: process.cwd() });
  const mcp = matrix.find((row) => row.componentId === "integration.mcp");
  assert.ok(mcp);
  assert.equal(mcp.invoked, "UNKNOWN");
  assert.equal(mcp.executed, "UNKNOWN");
  assert.equal(mcp.outcome_linked, "UNKNOWN");
  assert.equal(mcp.implemented, "IMPLEMENTED");
  assert.equal(mcp.registered, "REGISTERED");
});

test("runtime evidence updates only the measured stages", () => {
  const matrix = buildIntegrationMatrix({
    root: process.cwd(),
    events: [
      { componentId: "integration.mcp", stage: "invoked", status: "INVOKED", observedAt: "2026-11-13T00:00:00.000Z" },
      { componentId: "integration.mcp", stage: "executed", status: "EXECUTED", observedAt: "2026-11-13T00:00:01.000Z" },
    ],
  });
  const mcp = matrix.find((row) => row.componentId === "integration.mcp");
  assert.ok(mcp);
  assert.equal(mcp.invoked, "INVOKED");
  assert.equal(mcp.executed, "EXECUTED");
  assert.equal(mcp.output_delivered, "UNKNOWN");
  assert.equal(mcp.outcome_linked, "UNKNOWN");
  assert.equal(mcp.lastActivity, "2026-11-13T00:00:01.000Z");
});

test("matrix stages follow the latest observed component outcome", () => {
  const matrix = buildIntegrationMatrix({
    root: process.cwd(),
    events: [
      { componentId: "integration.mcp", stage: "executed", status: "EXECUTED", observedAt: "2026-11-13T00:00:01.000Z" },
      { componentId: "integration.mcp", stage: "output_delivered", status: "OUTPUT_DELIVERED", observedAt: "2026-11-13T00:00:01.000Z" },
      { componentId: "integration.mcp", stage: "executed", status: "UNKNOWN", observedAt: "2026-11-13T00:00:02.000Z", reason: "later failure" },
      { componentId: "integration.mcp", stage: "output_delivered", status: "UNKNOWN", observedAt: "2026-11-13T00:00:02.000Z", reason: "later failure" },
    ],
  });
  const mcp = matrix.find((row) => row.componentId === "integration.mcp");
  assert.ok(mcp);
  assert.equal(mcp.executed, "UNKNOWN");
  assert.equal(mcp.output_delivered, "UNKNOWN");
});
