import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { compareMemoryArchive, createMemoryArchive, listMemoryArchives, restoreMemoryArchive, verifyMemoryArchive } from "./memory-archive.ts";
import {
  applySemanticCompactionPlan,
  buildSemanticCompactionPlan,
  listSemanticCompactionVersions,
  readSemanticCompactionVersion,
  revertSemanticCompaction,
  type SemanticCompactionPlan,
} from "./semantic-compaction.ts";
import { currentGitRevision, loadTaskContext, restoreTaskContext, saveTaskContext, type TaskContextInput } from "./task-context.ts";
import { openExperienceStore } from "./experience.ts";
import { backupDatabase, verifyBackup } from "./migrate-v2.ts";
import { dbPathFromEnv, openStore } from "./store.ts";
import {
  inspectExperienceBrainPolicy,
  linkResolvedCausalInvestigationToExperienceBrain,
  recordExperienceBrainOutcome,
  recommendExperienceStrategy,
  resetExperienceBrainOutcomeCandidate,
  rollbackExperienceBrainPolicy,
  transferExperienceBrainPolicy,
  type ExperienceBrainOutcomeInput,
  type ExperienceBrainTaskInput,
} from "./experience-brain.ts";
import { openCoordinationStore, type CoordinationStore } from "./coordination-store.ts";
import { createCoordinationTask, deriveCoordinationProjectIdentity, listCoordinationTasks } from "./coordination-control-plane.ts";
import { BaeMemoryBridge, BaeMemoryOutbox } from "./bae-memory-outbox.ts";
import { reconcileProceduralSkillOutcomes } from "./procedural-memory-exchange.ts";
import {
  deprecateProceduralSkill,
  ensureProceduralSkillStorage,
  acceptSkillEvolutionCandidate,
  diffSkillEvolutionCandidate,
  evolveProceduralSkill,
  getProceduralSkill,
  getSkillEvolutionCandidate,
  listProceduralSkills,
  listSkillEvolutionCandidates,
  previewProceduralSkill,
  proposeProceduralSkill,
  recordSkillExecutionOutcome,
  rejectSkillEvolutionCandidate,
  revertProceduralSkill,
  rollbackProceduralSkillVersion,
  skillEvolutionHistory,
  validateSkillEvolutionCandidate,
  verifyProceduralSkill,
  type SkillEvolutionStatus,
  type ProceduralSkillStatus,
} from "./procedural-skills.ts";
import {
  addCausalLink,
  addHypothesis,
  addObservation,
  addProbe,
  completeProbe,
  loadInvestigation,
  loadInvestigationById,
  nextInvestigationProbe,
  resolveInvestigation,
  startInvestigation,
  updateHypothesis,
  type AddHypothesisInput,
  type AddLinkInput,
  type AddObservationInput,
  type AddProbeInput,
  type CompleteProbeInput,
  type InvestigationIdentity,
  type ResolveInvestigationInput,
  type UpdateHypothesisInput,
} from "./causal-investigation.ts";
import {
  acceptHandoff,
  acquireAdvisoryClaim,
  advisoryConflicts,
  completeHandoff,
  declineHandoff,
  deriveWorkspaceIdentity,
  inspectAdvisoryClaims,
  listCoordinationEvents,
  listHandoffs,
  listPresence,
  offerHandoff,
  releaseAdvisoryClaim,
  registerPresence,
  returnHandoff,
  type ClaimInput,
  type HandoffInput,
} from "./workspace-coordination.ts";

type Flags = Map<string, string>;

function flags(argv: string[], allowed: readonly string[]): Flags {
  const result = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index]!;
    if (!name.startsWith("--") || !allowed.includes(name)) throw new Error(`unknown argument ${name}`);
    if (result.has(name)) throw new Error(`duplicate argument ${name}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`${name} requires a value`);
    result.set(name, value);
    index += 1;
  }
  return result;
}

function required(values: Flags, name: string): string {
  const value = values.get(name);
  if (value === undefined || value.trim() === "") throw new Error(`${name} is required`);
  return value;
}

function writeExclusive(path: string, data: string): void {
  const target = resolve(path);
  if (existsSync(target)) throw new Error(`output already exists: ${target}`);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, data, { encoding: "utf8", flag: "wx" });
}

function ensurePlanOutputIsSeparateFromDatabase(database: string, output: string | undefined): void {
  if (output === undefined) return;
  const db = resolve(database).toLowerCase();
  const candidate = resolve(output).toLowerCase();
  if ([db, `${db}-wal`, `${db}-shm`, `${db}-journal`].includes(candidate)) {
    throw new Error(`output path must not replace the audited database or its SQLite sidecars: ${output}`);
  }
}

function taskIdentity(values: Flags): Pick<TaskContextInput, "root" | "project" | "session_id"> {
  return { root: required(values, "--root"), project: required(values, "--project"), session_id: required(values, "--session") };
}

function parseTaskInput(path: string, identity: ReturnType<typeof taskIdentity>): TaskContextInput {
  const raw = JSON.parse(readFileSync(resolve(path), "utf8")) as Record<string, unknown>;
  return { ...raw, ...identity } as TaskContextInput;
}

function investigationIdentity(values: Flags): InvestigationIdentity {
  return { root: required(values, "--root"), project: required(values, "--project"), session_id: required(values, "--session") };
}

function investigationOptions(values: Flags): { stateDir?: string } {
  const stateDir = values.get("--state-dir");
  return stateDir === undefined ? {} : { stateDir };
}

function parseInvestigationInput<T extends object>(path: string, identity: InvestigationIdentity): T & InvestigationIdentity {
  const raw = JSON.parse(readFileSync(resolve(path), "utf8")) as Record<string, unknown>;
  return { ...raw, ...identity } as T & InvestigationIdentity;
}

function skillIdentity(values: Flags): { root: string; project: string } {
  return { root: required(values, "--root"), project: required(values, "--project") };
}

function skillStore(values: Flags, root: string) {
  return openExperienceStore({ root, ...(values.get("--experience-db") === undefined ? {} : { path: values.get("--experience-db") }) });
}

function brainStore(values: Flags, root: string) {
  return openExperienceStore({ root, ...(values.get("--experience-db") === undefined ? {} : { path: values.get("--experience-db") }) });
}

function brainInput(values: Flags, includeTask = false): ExperienceBrainTaskInput {
  const root = required(values, "--root");
  const project = required(values, "--project");
  const inputPath = values.get("--input");
  const parsed = inputPath === undefined ? {} : parseJsonInput(inputPath);
  const task = values.get("--task") ?? (typeof parsed.task === "string" ? parsed.task : "");
  if (includeTask && task.trim() === "") throw new Error("--task or --input with task is required");
  return {
    ...parsed,
    root,
    project,
    ...(task.trim() === "" ? {} : { task }),
    ...(values.get("--path") === undefined ? {} : { path: values.get("--path") }),
    ...(values.get("--symbol") === undefined ? {} : { symbol: values.get("--symbol") }),
    ...(values.get("--category") === undefined ? {} : { category: values.get("--category") }),
    ...(values.get("--scope") === undefined ? {} : { scope: values.get("--scope") as "GLOBAL" | "PROJECT" }),
    ...(values.get("--now") === undefined ? {} : { now: new Date(values.get("--now")!) }),
  } as ExperienceBrainTaskInput;
}

/** Publish only policy-accepted Experience outcomes through the existing durable exchange. */
export function publishBrainOutcomeMemoryExchange(
  primaryDb: DatabaseSync,
  identity: { project: string; root: string; session?: string },
  input: ExperienceBrainOutcomeInput,
  outcomeResult: Record<string, unknown>,
): Record<string, unknown> {
  const status = outcomeResult.status;
  if (status !== "QUEUED" && status !== "UPDATED") {
    return { status: "NOT_PUBLISHED", reason: `outcome_status_${typeof status === "string" ? status.toLowerCase() : "unknown"}` };
  }
  const outcomeId = typeof outcomeResult.outcome_id === "string" ? outcomeResult.outcome_id : undefined;
  const traceId = typeof outcomeResult.trace_id === "string" ? outcomeResult.trace_id : undefined;
  const strategy = typeof outcomeResult.strategy === "string" ? outcomeResult.strategy : input.strategy;
  const outcome = typeof outcomeResult.outcome === "string" ? outcomeResult.outcome : input.outcome;
  const sourceRef = typeof input.source_ref === "string" && input.source_ref.trim() !== ""
    ? input.source_ref
    : outcomeId ?? traceId ?? "maintenance-outcome";
  const signal = outcomeResult.learning_signal !== null && typeof outcomeResult.learning_signal === "object" && !Array.isArray(outcomeResult.learning_signal)
    ? outcomeResult.learning_signal as Record<string, unknown>
    : {};
  const evidenceRefs = [...new Set([
    ...(Array.isArray(input.evidence_refs) ? input.evidence_refs.filter((item): item is string => typeof item === "string") : []),
    ...(typeof input.evidence_ref === "string" ? [input.evidence_ref] : []),
    ...(typeof outcomeResult.evidence_ref === "string" ? [outcomeResult.evidence_ref] : []),
    ...(typeof signal.evidence_ref === "string" ? [signal.evidence_ref] : []),
  ])].slice(0, 16);
  const session = typeof input.session_id === "string" && input.session_id.trim() !== ""
    ? input.session_id.trim()
    : identity.session ?? "memory-maintenance-cli";
  try {
    const bridge = new BaeMemoryBridge({
      outbox: new BaeMemoryOutbox(primaryDb, { autoCreateSchema: false }),
      identity: { project: identity.project, root: identity.root, session },
    });
    const receipt = bridge.publishExperienceOutcome({
      outcomeId,
      traceId,
      strategy,
      outcome,
      sourceRef,
      correlationId: traceId ?? outcomeId ?? sourceRef,
      evidenceRefs,
      text: `Experience Brain outcome ${outcome ?? "UNKNOWN"}${strategy === undefined ? "" : ` for ${strategy}`}`,
    });
    return {
      status: "ENQUEUED",
      event_id: receipt.eventId,
      idempotency_key: receipt.idempotencyKey,
      outbox_status: receipt.status,
      evidence_count: evidenceRefs.length,
    };
  } catch (error) {
    return { status: "FAILED", reason: "experience_memory_exchange_failed", error_code: error instanceof Error ? error.name : "EXCHANGE_ERROR" };
  }
}

/** Publish a verified causal-investigation link as an evidence-bearing observation. */
export function publishResolvedInvestigationMemoryExchange(
  primaryDb: DatabaseSync,
  identity: { project: string; root: string; session: string },
  linkage: Record<string, unknown>,
): Record<string, unknown> {
  if (linkage.status !== "LINKED") return { status: "NOT_PUBLISHED", reason: "investigation_link_not_verified" };
  const traceId = typeof linkage.trace_id === "string" ? linkage.trace_id : undefined;
  const sourceRef = `causal-investigation:${traceId ?? "resolved"}`;
  const evidenceRefs = Array.isArray(linkage.evidence_refs)
    ? linkage.evidence_refs.filter((item): item is string => typeof item === "string").slice(0, 16)
    : [];
  try {
    const bridge = new BaeMemoryBridge({
      outbox: new BaeMemoryOutbox(primaryDb, { autoCreateSchema: false }),
      identity,
    });
    const receipt = bridge.publishExperienceOutcome({
      outcome: "OBSERVATION",
      strategy: typeof linkage.actual_strategy === "string" ? linkage.actual_strategy : typeof linkage.recommended_strategy === "string" ? linkage.recommended_strategy : undefined,
      traceId,
      sourceRef,
      correlationId: traceId ?? sourceRef,
      causationId: traceId,
      evidenceRefs,
      text: `Resolved causal investigation linked to Experience Brain${traceId === undefined ? "" : ` (${traceId})`}`,
    });
    return { status: "ENQUEUED", event_id: receipt.eventId, idempotency_key: receipt.idempotencyKey, outbox_status: receipt.status, evidence_count: evidenceRefs.length };
  } catch (error) {
    return { status: "FAILED", reason: "experience_memory_exchange_failed", error_code: error instanceof Error ? error.name : "EXCHANGE_ERROR" };
  }
}

function createVerifiedDatabaseBackup(db: DatabaseSync, path: string): Record<string, unknown> {
  const backup = backupDatabase(db, path);
  const verificationDb = new DatabaseSync(backup.path, { readOnly: true });
  try {
    const verification = verifyBackup(db, verificationDb);
    if (!verification.ok) throw new Error(`backup verification failed: ${verification.mismatches.join("; ")}`);
    return { path: backup.path, bytes: backup.bytes, method: backup.method, checks: verification.checks };
  } finally {
    verificationDb.close();
  }
}

function parseJsonInput(path: string): Record<string, unknown> {
  const raw = JSON.parse(readFileSync(resolve(path), "utf8")) as unknown;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("skill input must be a JSON object");
  return raw as Record<string, unknown>;
}

function optionalInteger(values: Flags, name: string, minimum = 1): number | undefined {
  const raw = values.get(name);
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < minimum) throw new Error(`${name} must be an integer >= ${minimum}`);
  return parsed;
}

function coordinationIdentity(values: Flags) {
  return deriveWorkspaceIdentity(required(values, "--root"), required(values, "--project"));
}

function coordinationDb(values: Flags): CoordinationStore {
  const primaryPath = required(values, "--db");
  return openCoordinationStore({
    env: {
      ...process.env,
      BLACKBIRD_DB: resolve(primaryPath),
    },
  });
}

function coordinationInput<T extends object>(path: string, session: string): T {
  return { ...parseJsonInput(path), session_id: session } as T;
}

export function memoryMaintenanceCommandUsage(): string {
  return [
    "Usage:",
    "  node scripts/memory-maintenance.ts archive create --db DB --out FILE.zip",
    "  node scripts/memory-maintenance.ts archive list --dir DIRECTORY",
    "  node scripts/memory-maintenance.ts archive verify --archive FILE.zip",
    "  node scripts/memory-maintenance.ts archive restore --archive FILE.zip --to NEW_DIRECTORY",
    "  node scripts/memory-maintenance.ts archive compare --db DB --archive FILE.zip",
    "  node scripts/memory-maintenance.ts semantic plan --db DB [--out PLAN.json]",
    "  node scripts/memory-maintenance.ts semantic apply --db DB --plan PLAN.json [--dir STATE_DIRECTORY]",
    "  node scripts/memory-maintenance.ts semantic list [--dir STATE_DIRECTORY]",
    "  node scripts/memory-maintenance.ts semantic show --version VERSION [--dir STATE_DIRECTORY]",
    "  node scripts/memory-maintenance.ts semantic revert --version VERSION [--dir STATE_DIRECTORY]",
    "  node scripts/memory-maintenance.ts task save --root ROOT --project NAME --session ID --input TASK.json [--state-dir DIR]",
    "  node scripts/memory-maintenance.ts task show --root ROOT --project NAME --session ID [--state-dir DIR]",
    "  node scripts/memory-maintenance.ts task restore --root ROOT --project NAME --session ID --id TASK_ID [--state-dir DIR]",
    "  node scripts/memory-maintenance.ts investigation status --root ROOT --project NAME --session ID [--state-dir DIR]",
    "  node scripts/memory-maintenance.ts investigation start --root ROOT --project NAME --session ID --input START.json [--state-dir DIR]",
    "  node scripts/memory-maintenance.ts investigation show --root ROOT --project NAME --session ID [--id INVESTIGATION_ID] [--state-dir DIR]",
    "  node scripts/memory-maintenance.ts investigation next --root ROOT --project NAME --session ID [--id INVESTIGATION_ID] [--state-dir DIR]",
    "  node scripts/memory-maintenance.ts investigation observation --root ROOT --project NAME --session ID --input OBSERVATION.json [--state-dir DIR]",
    "  node scripts/memory-maintenance.ts investigation hypothesis --root ROOT --project NAME --session ID --input HYPOTHESIS.json [--state-dir DIR]",
    "  node scripts/memory-maintenance.ts investigation update-hypothesis --root ROOT --project NAME --session ID --input UPDATE.json [--state-dir DIR]",
    "  node scripts/memory-maintenance.ts investigation probe --root ROOT --project NAME --session ID --input PROBE.json [--state-dir DIR]",
    "  node scripts/memory-maintenance.ts investigation link --root ROOT --project NAME --session ID --input LINK.json [--state-dir DIR]",
    "  node scripts/memory-maintenance.ts investigation complete-probe --root ROOT --project NAME --session ID --input RESULT.json [--state-dir DIR]",
    "  node scripts/memory-maintenance.ts investigation resolve --root ROOT --project NAME --session ID --input RESOLUTION.json [--state-dir DIR] [--db DB]",
    "  node scripts/memory-maintenance.ts skill list --root ROOT --project NAME [--status STATUS] [--limit N] [--experience-db DB]",
    "  node scripts/memory-maintenance.ts skill show --root ROOT --project NAME --id SKILL_ID [--version N] [--experience-db DB]",
    "  node scripts/memory-maintenance.ts skill propose --root ROOT --project NAME --session ID [--id INVESTIGATION_ID] [--state-dir DIR] [--experience-db DB]",
    "  node scripts/memory-maintenance.ts skill preview --root ROOT --project NAME --id SKILL_ID [--version N] [--experience-db DB]",
    "  node scripts/memory-maintenance.ts skill verify --root ROOT --project NAME --id SKILL_ID --input VERIFY.json [--session ID] [--experience-db DB]",
    "  node scripts/memory-maintenance.ts skill deprecate --root ROOT --project NAME --id SKILL_ID --reason REASON [--version N] [--experience-db DB]",
    "  node scripts/memory-maintenance.ts skill revert --root ROOT --project NAME --id SKILL_ID --reason REASON [--version N] [--experience-db DB]",
    "  node scripts/memory-maintenance.ts skill outcome --root ROOT --project NAME --id SKILL_ID --version N --input OUTCOME.json [--session ID] [--experience-db DB]",
    "  node scripts/memory-maintenance.ts skill evolve --root ROOT --project NAME --id SKILL_ID [--version N] [--input EVOLVE.json] [--allow-reconsideration true] [--experience-db DB]",
    "  node scripts/memory-maintenance.ts skill candidates --root ROOT --project NAME [--id SKILL_ID] [--status STATUS] [--limit N] [--experience-db DB]",
    "  node scripts/memory-maintenance.ts skill diff --root ROOT --project NAME --id CANDIDATE_ID [--experience-db DB]",
    "  node scripts/memory-maintenance.ts skill validate --root ROOT --project NAME --id CANDIDATE_ID [--input SCENARIOS.json] [--experience-db DB]",
    "  node scripts/memory-maintenance.ts skill accept --root ROOT --project NAME --id CANDIDATE_ID [--experience-db DB]",
    "  node scripts/memory-maintenance.ts skill reject --root ROOT --project NAME --id CANDIDATE_ID --reason REASON [--experience-db DB]",
    "  node scripts/memory-maintenance.ts skill history --root ROOT --project NAME --id SKILL_ID [--limit N] [--experience-db DB]",
    "  node scripts/memory-maintenance.ts skill rollback --root ROOT --project NAME --id SKILL_ID --version N --reason REASON [--experience-db DB]",
    "  node scripts/memory-maintenance.ts brain status|inspect|policy|outcomes --root ROOT --project NAME [--experience-db DB]",
    "  node scripts/memory-maintenance.ts brain recommend|explain --root ROOT --project NAME --task TASK [--path PATH] [--symbol SYMBOL] [--experience-db DB]",
    "  node scripts/memory-maintenance.ts brain outcome --root ROOT --project NAME --input OUTCOME.json [--experience-db DB]",
    "  node scripts/memory-maintenance.ts brain reset-candidate --root ROOT --project NAME --id OUTCOME_ID --reason REASON [--scope GLOBAL|PROJECT] [--db DB] [--experience-db DB]",
    "  node scripts/memory-maintenance.ts brain rollback --root ROOT --project NAME --version N --reason REASON [--experience-db DB]",
    "  node scripts/memory-maintenance.ts brain transfer --root ROOT --project NAME --primary-backup DB --experience-backup DB [--db DB] [--experience-db DB]",
    "  node scripts/memory-maintenance.ts agents status|show|tasks --db DB --root ROOT --project NAME --session ID [--id ID] [--limit N]",
    "  node scripts/memory-maintenance.ts coordination status --db DB --root ROOT --project NAME --session ID",
    "  node scripts/memory-maintenance.ts coordination feed --db DB --root ROOT --project NAME --session ID",
    "  node scripts/memory-maintenance.ts coordination claim --db DB --root ROOT --project NAME --session ID --input CLAIM.json",
    "  node scripts/memory-maintenance.ts coordination release --db DB --root ROOT --project NAME --session ID --id CLAIM_ID [--reason REASON]",
    "  node scripts/memory-maintenance.ts coordination conflicts --db DB --root ROOT --project NAME --session ID",
    "  node scripts/memory-maintenance.ts coordination handoff --db DB --root ROOT --project NAME --session ID --input HANDOFF.json",
    "  node scripts/memory-maintenance.ts coordination accept|decline|complete|return --db DB --root ROOT --project NAME --session ID --id HANDOFF_ID",
    "  node scripts/memory-maintenance.ts coordination decisions --db DB --root ROOT --project NAME --session ID [--limit N]",
  ].join("\n");
}

export function runMemoryMaintenanceCommand(argv: string[]): number {
  const [group, action, ...rest] = argv;
  if (action === "--help" || action === "-h" || group === undefined) {
    process.stdout.write(`${memoryMaintenanceCommandUsage()}\n`);
    return 0;
  }
  try {
    let result: unknown;
    if (group === "archive") {
      if (action === "create") {
        const values = flags(rest, ["--db", "--out"]);
        result = createMemoryArchive(required(values, "--db"), required(values, "--out"));
      } else if (action === "list") {
        const values = flags(rest, ["--dir"]);
        result = listMemoryArchives(required(values, "--dir"));
      } else if (action === "verify") {
        const values = flags(rest, ["--archive"]);
        result = verifyMemoryArchive(required(values, "--archive"));
      } else if (action === "restore") {
        const values = flags(rest, ["--archive", "--to"]);
        result = restoreMemoryArchive(required(values, "--archive"), required(values, "--to"));
      } else if (action === "compare") {
        const values = flags(rest, ["--db", "--archive"]);
        result = compareMemoryArchive(required(values, "--db"), required(values, "--archive"));
      } else throw new Error(`unknown archive action ${action}`);
    } else if (group === "semantic") {
      if (action === "plan") {
        const values = flags(rest, ["--db", "--out"]);
        const dbPath = required(values, "--db");
        ensurePlanOutputIsSeparateFromDatabase(dbPath, values.get("--out"));
        const plan = buildSemanticCompactionPlan(dbPath);
        if (values.has("--out")) writeExclusive(values.get("--out")!, `${JSON.stringify(plan, null, 2)}\n`);
        result = plan;
      } else if (action === "apply") {
        const values = flags(rest, ["--db", "--plan", "--dir"]);
        const plan = JSON.parse(readFileSync(resolve(required(values, "--plan")), "utf8")) as SemanticCompactionPlan;
        result = applySemanticCompactionPlan(required(values, "--db"), plan, values.get("--dir"));
      } else if (action === "list") {
        const values = flags(rest, ["--dir"]);
        result = listSemanticCompactionVersions(values.get("--dir"));
      } else if (action === "show") {
        const values = flags(rest, ["--version", "--dir"]);
        result = readSemanticCompactionVersion(values.get("--dir"), required(values, "--version"));
      } else if (action === "revert") {
        const values = flags(rest, ["--version", "--dir"]);
        result = revertSemanticCompaction(values.get("--dir"), required(values, "--version"));
      } else throw new Error(`unknown semantic action ${action}`);
    } else if (group === "task") {
      if (action === "save") {
        const values = flags(rest, ["--root", "--project", "--session", "--input", "--state-dir"]);
        const input = parseTaskInput(required(values, "--input"), taskIdentity(values));
        result = saveTaskContext(input, { stateDir: values.get("--state-dir") });
      } else if (action === "show") {
        const values = flags(rest, ["--root", "--project", "--session", "--state-dir"]);
        result = loadTaskContext(taskIdentity(values), { stateDir: values.get("--state-dir") });
      } else if (action === "restore") {
        const values = flags(rest, ["--root", "--project", "--session", "--id", "--state-dir"]);
        result = restoreTaskContext(required(values, "--id"), taskIdentity(values), { stateDir: values.get("--state-dir") });
      } else throw new Error(`unknown task action ${action}`);
    } else if (group === "investigation") {
      const values = flags(rest, ["--root", "--project", "--session", "--id", "--input", "--state-dir", "--db"]);
      const identity = investigationIdentity(values);
      const options = investigationOptions(values);
      if (action === "status") {
        result = loadInvestigation(identity, options);
      } else if (action === "start") {
        result = startInvestigation({ ...parseInvestigationInput<{ objective: string }>(required(values, "--input"), identity) }, options);
      } else if (action === "show") {
        const id = values.get("--id");
        result = id === undefined ? loadInvestigation(identity, options) : loadInvestigationById(identity, id, options);
      } else if (action === "next") {
        result = nextInvestigationProbe(identity, options, values.get("--id"));
      } else if (action === "observation") {
        result = addObservation(parseInvestigationInput<AddObservationInput>(required(values, "--input"), identity), options);
      } else if (action === "hypothesis") {
        result = addHypothesis(parseInvestigationInput<AddHypothesisInput>(required(values, "--input"), identity), options);
      } else if (action === "update-hypothesis") {
        result = updateHypothesis(parseInvestigationInput<UpdateHypothesisInput>(required(values, "--input"), identity), options);
      } else if (action === "probe") {
        result = addProbe(parseInvestigationInput<AddProbeInput>(required(values, "--input"), identity), options);
      } else if (action === "link") {
        result = addCausalLink(parseInvestigationInput<AddLinkInput>(required(values, "--input"), identity), options);
      } else if (action === "complete-probe") {
        result = completeProbe(parseInvestigationInput<CompleteProbeInput>(required(values, "--input"), identity), options);
      } else if (action === "resolve") {
        const resolved = resolveInvestigation(parseInvestigationInput<ResolveInvestigationInput>(required(values, "--input"), identity), options);
        result = resolved;
        if (resolved.state.status === "RESOLVED") {
          const configuredDb = values.get("--db");
          const policyDbPath = configuredDb === undefined ? dbPathFromEnv(process.env, identity.root) : resolve(configuredDb);
          if (!existsSync(policyDbPath)) {
            result = { ...resolved, experience_brain_linkage: { operation: "causal_investigation_brain_bridge", status: "NOT_LINKED", reason: "primary policy store is unavailable" } };
          } else {
            let policyStore: ReturnType<typeof openStore> | undefined;
            try {
              policyStore = openStore({ path: policyDbPath, cwd: identity.root, busyTimeoutMs: 500 });
              const linkage = linkResolvedCausalInvestigationToExperienceBrain({
                policyDb: policyStore.db,
                state: resolved.state,
                current_revision: currentGitRevision(identity.root),
              });
              result = {
                ...resolved,
                experience_brain_linkage: {
                  ...linkage,
                  memory_exchange: publishResolvedInvestigationMemoryExchange(policyStore.db, identity, linkage),
                },
              };
            } catch {
              result = { ...resolved, experience_brain_linkage: { operation: "causal_investigation_brain_bridge", status: "NOT_LINKED", reason: "primary policy store is unavailable or not current" } };
            } finally {
              policyStore?.close();
            }
          }
        }
      } else throw new Error(`unknown investigation action ${action}`);
    } else if (group === "skill") {
      const values = flags(rest, ["--root", "--project", "--session", "--id", "--investigation-id", "--input", "--state-dir", "--version", "--status", "--limit", "--reason", "--mode", "--edit-budget", "--min-observations", "--min-failures", "--allow-reconsideration", "--experience-db", "--db"]);
      const identity = skillIdentity(values);
      const store = skillStore(values, identity.root);
      try {
        ensureProceduralSkillStorage(store);
        const versionRaw = values.get("--version");
        const version = versionRaw === undefined ? undefined : Number(versionRaw);
        if (version !== undefined && (!Number.isInteger(version) || version < 1)) throw new Error("--version must be a positive integer");
        if (action === "list") {
          const status = values.get("--status") as ProceduralSkillStatus | undefined;
          if (status !== undefined && !["DRAFT", "CANDIDATE", "VERIFIED", "STALE", "SUPERSEDED", "DEPRECATED"].includes(status)) throw new Error("--status is not a procedural skill status");
          result = listProceduralSkills(store, { ...identity, status, limit: optionalInteger(values, "--limit") });
        } else if (action === "show" || action === "preview") {
          const skillId = required(values, "--id");
          result = action === "show"
            ? getProceduralSkill(store, { ...identity, skill_id: skillId, version })
            : previewProceduralSkill(store, { ...identity, skill_id: skillId, version });
        } else if (action === "propose") {
          const session = required(values, "--session");
          result = proposeProceduralSkill(store, { ...identity, session_id: session, ...(values.get("--id") === undefined && values.get("--investigation-id") === undefined ? {} : { investigation_id: values.get("--id") ?? values.get("--investigation-id") }), ...(values.get("--state-dir") === undefined ? {} : { state_dir: values.get("--state-dir") }) });
        } else if (action === "verify") {
          const input = parseJsonInput(required(values, "--input"));
          const session = values.get("--session") ?? String(input.session_id ?? "maintenance");
          result = verifyProceduralSkill(store, { ...input, ...identity, session_id: session, skill_id: required(values, "--id"), ...(version === undefined ? {} : { version }) } as never);
        } else if (action === "outcome") {
          const input = parseJsonInput(required(values, "--input"));
          const session = values.get("--session") ?? String(input.session_id ?? "maintenance");
          result = recordSkillExecutionOutcome(store, { ...input, ...identity, session_id: session, skill_id: required(values, "--id"), version: version ?? Number(input.version) } as never);
          const memoryDbPath = values.get("--db");
          if (memoryDbPath === undefined) {
            result = { ...result, memory_exchange: { status: "NOT_PUBLISHED", reason: "primary_memory_db_not_explicit" } };
          } else {
            let primary: ReturnType<typeof openStore> | undefined;
            try {
              primary = openStore({ path: memoryDbPath, cwd: identity.root });
              const bridge = new BaeMemoryBridge({
                outbox: new BaeMemoryOutbox(primary.db, { autoCreateSchema: false }),
                identity: { project: identity.project, root: identity.root, session },
              });
              result = { ...result, memory_exchange: reconcileProceduralSkillOutcomes(store, bridge, { project: identity.project, root: identity.root, session }) };
            } catch (error) {
              result = { ...result, memory_exchange: { status: "BLOCKED", reason: error instanceof Error ? error.message : "memory_exchange_unavailable" } };
            } finally { primary?.close(); }
          }
        } else if (action === "deprecate") {
          result = deprecateProceduralSkill(store, { ...identity, skill_id: required(values, "--id"), version, reason: required(values, "--reason") });
        } else if (action === "revert") {
          result = revertProceduralSkill(store, { ...identity, skill_id: required(values, "--id"), version, reason: required(values, "--reason") });
        } else if (action === "evolve") {
          const input = values.get("--input") === undefined ? {} : parseJsonInput(values.get("--input")!);
          const session = values.get("--session") ?? String(input.session_id ?? "maintenance");
          const mode = values.get("--mode");
          if (mode !== undefined && mode !== "deterministic" && mode !== "model-assisted") throw new Error("--mode must be deterministic or model-assisted");
          const parsedBudget = optionalInteger(values, "--edit-budget");
          const parsedMinObservations = optionalInteger(values, "--min-observations", 2);
          const parsedMinFailures = optionalInteger(values, "--min-failures", 2);
          result = evolveProceduralSkill(store, {
            ...input, ...identity, session_id: session, skill_id: required(values, "--id"),
            ...(version === undefined ? {} : { version }),
            ...(mode === undefined ? {} : { mode }),
            ...(parsedBudget === undefined ? {} : { edit_budget: parsedBudget }),
            ...(parsedMinObservations === undefined ? {} : { min_observations: parsedMinObservations }),
            ...(parsedMinFailures === undefined ? {} : { min_failures: parsedMinFailures }),
            ...(values.get("--allow-reconsideration") === "true" ? { allow_reconsideration: true } : {}),
          } as never);
        } else if (action === "candidates") {
          const status = values.get("--status") as SkillEvolutionStatus | undefined;
          if (status !== undefined && !["PROPOSED", "VALIDATING", "ACCEPTED", "REJECTED", "SUPERSEDED", "ABORTED"].includes(status)) throw new Error("--status is not a skill evolution status");
          result = listSkillEvolutionCandidates(store, { ...identity, ...(values.get("--id") === undefined ? {} : { skill_id: values.get("--id") }), status, limit: optionalInteger(values, "--limit") });
        } else if (action === "diff") {
          result = diffSkillEvolutionCandidate(store, { ...identity, candidate_id: required(values, "--id") });
        } else if (action === "validate") {
          const input = values.get("--input") === undefined ? {} : parseJsonInput(values.get("--input")!);
          result = validateSkillEvolutionCandidate(store, { ...identity, candidate_id: required(values, "--id"), scenarios: Array.isArray(input.scenarios) ? input.scenarios as never : undefined });
        } else if (action === "accept") {
          result = acceptSkillEvolutionCandidate(store, { ...identity, candidate_id: required(values, "--id") });
        } else if (action === "reject") {
          result = rejectSkillEvolutionCandidate(store, { ...identity, candidate_id: required(values, "--id"), reason: required(values, "--reason") });
        } else if (action === "history") {
          result = skillEvolutionHistory(store, { ...identity, skill_id: required(values, "--id"), limit: optionalInteger(values, "--limit") });
        } else if (action === "rollback") {
          if (version === undefined) throw new Error("--version is required for rollback");
          result = rollbackProceduralSkillVersion(store, { ...identity, skill_id: required(values, "--id"), target_version: version, reason: required(values, "--reason") });
        } else throw new Error(`unknown skill action ${action}`);
      } finally {
        store.close();
      }
    } else if (group === "brain") {
      const values = flags(rest, ["--root", "--project", "--task", "--path", "--symbol", "--category", "--scope", "--input", "--id", "--version", "--reason", "--experience-db", "--primary-backup", "--experience-backup", "--db", "--now"]);
      const root = required(values, "--root");
      const project = required(values, "--project");
      let store: ReturnType<typeof brainStore> | undefined;
      let primary: ReturnType<typeof openStore> | undefined;
      try {
        store = brainStore(values, root);
        primary = openStore({ ...(values.get("--db") === undefined ? {} : { path: values.get("--db") }), cwd: root });
        const experienceStore = store;
        const primaryStore = primary;
        const withPolicyDb = (input: ExperienceBrainTaskInput): ExperienceBrainTaskInput => ({ ...input, db: primaryStore.db, policyDb: primaryStore.db });
        if (action === "transfer") {
          if (resolve(primaryStore.path).toLowerCase() === resolve(experienceStore.path).toLowerCase()) throw new Error("primary and experience databases must be different files");
          const primaryBackup = createVerifiedDatabaseBackup(primaryStore.db, required(values, "--primary-backup"));
          const experienceBackup = createVerifiedDatabaseBackup(experienceStore.db, required(values, "--experience-backup"));
          result = {
            ...transferExperienceBrainPolicy(experienceStore.db, primaryStore.db),
            primary_db: primaryStore.path,
            experience_db: experienceStore.path,
            backups: { primary: primaryBackup, experience: experienceBackup },
          };
        } else if (["status", "inspect", "policy", "outcomes"].includes(action)) {
          const policy = inspectExperienceBrainPolicy(withPolicyDb({ root, project, scope: values.get("--scope") as "GLOBAL" | "PROJECT" | undefined, now: values.get("--now") === undefined ? undefined : new Date(values.get("--now")!) }), experienceStore);
          if (action === "outcomes") {
            // Keep the existing `brain outcomes` command stable while exposing
            // the V1.1 attribution evidence returned by the read-only policy
            // inspection.  The central API owns filtering and redaction.
            result = {
              operation: "outcomes",
              status: policy.status,
              project: policy.project,
              root_key: policy.root_key,
              outcomes: policy.outcomes ?? [],
              decision_traces: policy.decision_traces ?? [],
              attribution_diagnostics: policy.attribution_diagnostics ?? [],
            };
          } else {
            result = policy;
          }
        } else if (action === "recommend" || action === "explain") {
          const input = withPolicyDb(brainInput(values, true));
          const recommendation = recommendExperienceStrategy(input, experienceStore);
          result = action === "explain"
            ? {
              ...recommendation,
              explanation: recommendation.strategies,
              attribution: {
                recommendation_id: recommendation.recommendation_id,
                recommended_strategy: recommendation.recommended_strategy,
                policy_version: recommendation.policy_version,
                method: "OBSERVED_OR_EXPLICIT_ONLY",
                limitations: [
                  "The recommendation is advisory and is not evidence of the strategy actually executed.",
                  "Actual strategy attribution is produced only from structured completion or bounded tool observations.",
                ],
              },
            }
            : recommendation;
        } else if (action === "outcome") {
          const input = withPolicyDb(brainInput(values, false)) as ExperienceBrainOutcomeInput;
          if (input.strategy === undefined || input.outcome === undefined) throw new Error("--input must contain strategy and outcome");
          const outcomeResult = recordExperienceBrainOutcome(input, experienceStore);
          result = {
            ...outcomeResult,
            memory_exchange: publishBrainOutcomeMemoryExchange(primaryStore.db, { project, root }, input, outcomeResult),
          };
        } else if (action === "rollback") {
          const version = optionalInteger(values, "--version");
          result = rollbackExperienceBrainPolicy({ ...withPolicyDb(brainInput(values, false)), version, reason: required(values, "--reason") }, experienceStore);
        } else if (action === "reset-candidate") {
          result = resetExperienceBrainOutcomeCandidate({
            ...withPolicyDb(brainInput(values, false)),
            outcome_id: required(values, "--id"),
            reason: required(values, "--reason"),
          });
        } else throw new Error(`unknown brain action ${action}`);
      } finally {
        primary?.close();
        store?.close();
      }
    } else if (group === "agents") {
      const values = flags(rest, ["--db", "--root", "--project", "--session", "--id", "--limit"]);
      const session = required(values, "--session");
      const identity = coordinationIdentity(values);
      const coordinationStore = coordinationDb(values);
      const db = coordinationStore.db;
      try {
        const limit = optionalInteger(values, "--limit") ?? 50;
        if (limit < 1 || limit > 200) throw new Error("--limit must be between 1 and 200");
        const presence = listPresence(db, identity);
        const claims = inspectAdvisoryClaims(db, identity);
        const handoffs = listHandoffs(db, identity);
        const id = values.get("--id");
        if (action === "status") {
          result = { identity, agents: presence.slice(0, limit), claims: claims.slice(0, limit), handoffs: handoffs.slice(0, limit) };
        } else if (action === "show") {
          if (id === undefined) throw new Error("--id is required for agents show");
          result = {
            identity,
            presence: presence.filter((row) => row.session_id === id || row.agent_id === id),
            claims: claims.filter((row) => row.session_id === id || row.agent_id === id),
            handoffs: handoffs.filter((row) => row.from_session_id === id || row.to_session_id === id || row.from_agent_id === id || row.to_agent_id === id),
          };
        } else if (action === "tasks") {
          const taskIdentity = deriveCoordinationProjectIdentity(required(values, "--root"), required(values, "--project"));
          const tasks = listCoordinationTasks(db, { project_id: taskIdentity.project_id, limit })
            .filter((row) => row["owner_session_id"] === session)
            .slice(0, limit);
          result = { identity, session_id: session, tasks, claims: claims.filter((row) => row.session_id === session).slice(0, limit), handoffs: handoffs.filter((row) => row.from_session_id === session || row.to_session_id === session).slice(0, limit) };
        } else throw new Error(`unknown agents action ${action}`);
      } finally {
        coordinationStore.close();
      }
    } else if (group === "coordination") {
      const values = flags(rest, ["--db", "--root", "--project", "--session", "--input", "--id", "--limit", "--reason"]);
      const session = required(values, "--session");
      const identity = coordinationIdentity(values);
      const coordinationStore = coordinationDb(values);
      const db = coordinationStore.db;
      try {
        if (action === "status") {
          result = { identity, presence: listPresence(db, identity), claims: inspectAdvisoryClaims(db, identity), handoffs: listHandoffs(db, identity) };
        } else if (action === "feed") {
          const limit = optionalInteger(values, "--limit") ?? 50;
          if (limit < 1 || limit > 200) throw new Error("--limit must be between 1 and 200");
          // The CLI's --session is a filter/label, not authenticated proof of
          // ownership. Read the shared feed only; SESSION_PRIVATE rows require
          // a host-bound session context through the MCP/Codex paths.
          result = listCoordinationEvents(db, identity).slice(-limit);
        } else if (action === "decisions") {
          const limit = optionalInteger(values, "--limit") ?? 50;
          if (limit < 1 || limit > 200) throw new Error("--limit must be between 1 and 200");
          result = listCoordinationEvents(db, identity).filter((event) => event.event_type === "DECISION").slice(-limit);
        } else if (action === "claim") {
          result = acquireAdvisoryClaim(db, identity, coordinationInput<ClaimInput>(required(values, "--input"), session));
        } else if (action === "release") {
          result = releaseAdvisoryClaim(db, identity, required(values, "--id"), session, values.get("--reason"));
        } else if (action === "conflicts") {
          result = advisoryConflicts(db, identity);
        } else if (action === "handoff") {
          result = offerHandoff(db, identity, { ...coordinationInput<HandoffInput>(required(values, "--input"), session), from_session: session });
        } else if (action === "accept") {
          // A direct maintenance invocation is itself an activity event. Ensure
          // the accepting CLI session has a live presence before the core
          // handoff transition enforces its registered-target invariant.
          if (!listPresence(db, identity, session, session).some((row) => row.session_id === session && (row.status === "ACTIVE" || row.status === "IDLE"))) {
            registerPresence(db, identity, { session_id: session, ttl_ms: 30_000, metadata: { source: "memory-maintenance" } });
          }
          result = acceptHandoff(db, identity, required(values, "--id"), session);
        } else if (action === "decline") {
          result = declineHandoff(db, identity, required(values, "--id"), session);
        } else if (action === "complete") {
          result = completeHandoff(db, identity, required(values, "--id"), session);
        } else if (action === "return") {
          result = returnHandoff(db, identity, required(values, "--id"), session);
        } else throw new Error(`unknown coordination action ${action}`);
      } finally {
        coordinationStore.close();
      }
    } else throw new Error(`unknown maintenance command ${group}`);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (group === "archive" && action === "verify" && (result as Record<string, unknown>).status !== "VALID") return 1;
    return 0;
  } catch (error) {
    const code = error instanceof Error ? error.message : "MEMORY_MAINTENANCE_COMMAND_FAILED";
    process.stderr.write(`[MEMORY_MAINTENANCE_COMMAND] ${code}\n`);
    return 1;
  }
}
