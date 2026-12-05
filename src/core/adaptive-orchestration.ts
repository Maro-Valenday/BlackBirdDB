/** Explainable, bounded strategy selection for the AI Panic task DAG. */
import { canonicalJson, sha256Hex } from "./text.ts";

export const ADAPTIVE_ORCHESTRATION_SCHEMA_VERSION = 1;
export const ORCHESTRATION_STRATEGIES = ["SEQUENTIAL", "BOUNDED_PARALLEL", "STAGED"] as const;
export type OrchestrationStrategy = (typeof ORCHESTRATION_STRATEGIES)[number];

export interface OrchestrationInput {
  project: string;
  plan_id?: string;
  tasks: Array<Record<string, unknown>>;
  analysis?: Record<string, unknown>;
  available_parallelism?: number;
  history?: Record<string, unknown>;
}

function idOf(task: Record<string, unknown>): string { return String(task.task_id ?? task.id ?? ""); }
function dependenciesOf(task: Record<string, unknown>): string[] {
  const value = task.dependencies ?? task.depends_on;
  return Array.isArray(value) ? value.map(String) : [];
}
function scopeOf(task: Record<string, unknown>): string[] {
  const value = task.file_scope ?? task.allowed_changes;
  return Array.isArray(value) ? value.map(String) : [];
}
function scopesConflict(left: string[], right: string[]): boolean {
  if (left.length === 0 || right.length === 0) return false;
  const overlaps = (a: string, b: string): boolean => {
    const x = a.replace(/\\/g, "/").replace(/\*\*?/g, "");
    const y = b.replace(/\\/g, "/").replace(/\*\*?/g, "");
    return x === "" || y === "" || x.startsWith(y) || y.startsWith(x) || a === b;
  };
  return left.some((a) => right.some((b) => overlaps(a, b)));
}

function layers(tasks: Array<Record<string, unknown>>): string[][] {
  const ids = new Set(tasks.map(idOf).filter(Boolean));
  const remaining = new Map(tasks.map((task) => [idOf(task), new Set(dependenciesOf(task).filter((dependency) => ids.has(dependency)))]));
  const output: string[][] = [];
  while (remaining.size > 0) {
    const ready = [...remaining.entries()].filter(([, deps]) => deps.size === 0).map(([id]) => id).sort();
    if (ready.length === 0) return [...output, [...remaining.keys()].sort()];
    output.push(ready);
    for (const id of ready) remaining.delete(id);
    for (const deps of remaining.values()) for (const id of ready) deps.delete(id);
  }
  return output;
}

function bool(value: unknown): boolean { return value === true; }

export function recommendOrchestration(input: OrchestrationInput): Record<string, unknown> {
  const tasks = input.tasks.filter((task) => idOf(task) !== "");
  const maxAvailable = Number.isInteger(input.available_parallelism) && Number(input.available_parallelism) > 0 ? Math.min(16, Number(input.available_parallelism)) : 1;
  const groups = layers(tasks);
  const taskById = new Map(tasks.map((task) => [idOf(task), task]));
  const conflictPairs: string[][] = [];
  for (let i = 0; i < tasks.length; i += 1) for (let j = i + 1; j < tasks.length; j += 1) if (scopesConflict(scopeOf(tasks[i]!), scopeOf(tasks[j]!))) conflictPairs.push([idOf(tasks[i]!), idOf(tasks[j]!)].sort());
  const independentGroups = groups.filter((group) => group.length > 1).map((group) => group.filter((id) => {
    const task = taskById.get(id);
    return task !== undefined && !conflictPairs.some((pair) => pair.includes(id) && pair.some((other) => other !== id && group.includes(other)));
  })).filter((group) => group.length > 1);
  const analysisText = JSON.stringify(input.analysis ?? {}).toLowerCase();
  const stagedSignals = ["research", "preflight", "implementation", "verification", "исслед", "провер"].filter((signal) => analysisText.includes(signal));
  const history = input.history ?? {};
  const sample = Number(history.sample_size ?? history.observations ?? 0);
  const conflictRate = history.conflict_rate === null || history.conflict_rate === undefined ? null : Number(history.conflict_rate);
  const reworkRate = history.rework_rate === null || history.rework_rate === undefined ? null : Number(history.rework_rate);
  let strategy: OrchestrationStrategy = "SEQUENTIAL";
  let maxParallelism = 1;
  const rationale: string[] = [];
  const risks: string[] = [];
  if (independentGroups.length > 0 && maxAvailable > 1) {
    strategy = stagedSignals.length >= 2 && groups.length >= 3 ? "STAGED" : "BOUNDED_PARALLEL";
    maxParallelism = Math.min(maxAvailable, Math.max(...independentGroups.map((group) => group.length)));
    rationale.push("The DAG contains independent branches with no overlapping file scopes.");
    if (strategy === "STAGED") rationale.push("Research/preflight, implementation, verification and acceptance form distinct dependency stages.");
  } else if (tasks.length > 1) {
    rationale.push("Dependencies or resource scopes prevent safe concurrent work; use the deterministic topological order.");
  } else {
    rationale.push("There is no independent branch to parallelize.");
  }
  if (sample >= 3 && conflictRate !== null && conflictRate > 0.25) {
    strategy = "SEQUENTIAL";
    maxParallelism = 1;
    rationale.push("Historical conflict rate exceeded 0.25 over at least three observations; concurrency was bounded conservatively.");
  } else if (sample > 0 && sample < 3) {
    risks.push("History sample is too small to change the baseline strategy.");
  }
  if (sample >= 3 && reworkRate !== null && reworkRate > 0.5) risks.push("Rework rate is high; require verification before opening another implementation branch.");
  if (maxAvailable === 1) risks.push("The host reports one available worker; this recommendation cannot create external subagents.");
  const resourceOwners = tasks.map((task) => ({ task_id: idOf(task), owner_role: task.owner_role ?? null, file_scope: scopeOf(task) }));
  const conditions = [
    "Do not start a task until every dependency is COMPLETED.",
    "Do not run tasks with overlapping file scopes concurrently.",
    "Keep the independent acceptance gate outside the implementation owner.",
    `Stop after the current bounded attempt budget; do not create an unbounded retry loop.`,
  ];
  const recommendation = { schema_version: ADAPTIVE_ORCHESTRATION_SCHEMA_VERSION, project: input.project, plan_id: input.plan_id ?? null, strategy, order: groups, max_parallelism: maxParallelism, conflict_pairs: conflictPairs, resource_owners: resourceOwners, rationale, expected_benefits: strategy === "SEQUENTIAL" ? ["avoids resource conflicts", "preserves dependency order"] : ["overlaps independent read or review work", "keeps a bounded integration point"], risks, conditions, history: { sample_size: sample, conflict_rate: conflictRate, rework_rate: reworkRate, used_for_adaptation: sample >= 3 }, reproducibility_hash: sha256Hex(canonicalJson({ project: input.project, plan_id: input.plan_id ?? null, tasks, analysis: input.analysis ?? null, available_parallelism: maxAvailable, history: sample >= 3 ? { conflictRate, reworkRate, sample } : null })) };
  return recommendation;
}
