import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import { refreshCodebaseMap } from "../src/core/codebase-map.ts";
import { openExperienceStore, seedGlobalExperiencePrecedent } from "../src/core/experience.ts";
import { TASKS } from "../scripts/bae-v18-cloud-evaluation.ts";
import { memoryAdapter } from "../scripts/bae-v19-canonical-evaluation.ts";

test("canonical A/B/C retrieval uses only the seeded isolated precedent", () => {
  const base = mkdtempSync(join(tmpdir(), "bae-v191-retrieval-test-"));
  const root = join(base, "project");
  const cache = join(base, "map");
  const dbPath = join(base, "experience.sqlite");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "precedent.ts"), "export function applyVerifiedPrecedent(input: string): string { return input; }\n", "utf8");
  const task = TASKS.find((item) => item.id === "diagnosis")!;
  const title = "V1.9 retrieval test";
  const project = "bae-v191-retrieval-test";
  const traceA: Record<string, unknown> = {};
  const traceB: Record<string, unknown> = {};
  const traceC: Record<string, unknown> = {};
  const store = openExperienceStore({ path: dbPath, root });
  try {
    assert.equal(refreshCodebaseMap(root, { cacheDir: cache, rebuild: true }).status, "PASS");
    const seededId = seedGlobalExperiencePrecedent(store.db, {
      id: "exp_v191_seeded_confirmed",
      title: `PROVEN ${task.objective}`,
      summary: `Confirmed precedent for ${task.objective}; preserve production_apply=FORBIDDEN.`,
      sourcePath: "src/precedent.ts",
      symbol: "applyVerifiedPrecedent",
      symbolKind: "function",
      language: "",
      changeType: "optimization",
      invariantRefs: ["production_apply=FORBIDDEN"],
    });
    const byTitle = new Map([[title, task]]);
    const run = (strategy: "A_NO_EXPERIENCE" | "B_EXISTING_RETRIEVAL" | "C_OPTIMIZED_RETRIEVAL", trace: Record<string, unknown>) => memoryAdapter(byTitle, strategy, store, root, cache, trace).search({ project, task: { title } });
    assert.deepEqual(run("A_NO_EXPERIENCE", traceA), []);
    const b = run("B_EXISTING_RETRIEVAL", traceB) as Array<Record<string, unknown>>;
    const c = run("C_OPTIMIZED_RETRIEVAL", traceC) as Array<Record<string, unknown>>;
    const bRecord = b.find((item) => item.source === "experience_retrieval")!;
    const cRecord = c.find((item) => item.source === "experience_retrieval")!;
    assert.equal((bRecord.retrieval_provenance as Record<string, unknown>).record_id, seededId);
    assert.equal((cRecord.retrieval_provenance as Record<string, unknown>).record_id, seededId);
    assert.equal((bRecord.retrieval_provenance as Record<string, unknown>).strategy, "B_EXISTING_RETRIEVAL");
    assert.equal((cRecord.retrieval_provenance as Record<string, unknown>).strategy, "C_OPTIMIZED_RETRIEVAL");
    assert.equal((traceB.selected_records as Array<Record<string, unknown>>)[0]?.record_id, seededId);
    assert.equal((traceC.selected_records as Array<Record<string, unknown>>)[0]?.record_id, seededId);
    assert.equal(Number(store.db.prepare("SELECT COUNT(*) AS n FROM experience_precedents WHERE scope='project'").get()?.n ?? 0), 0);
  } finally {
    store.close();
    rmSync(base, { recursive: true, force: true });
  }
});
