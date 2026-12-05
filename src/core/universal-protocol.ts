/** Provider-neutral AI Panic contracts and deterministic validation. */
import { canonicalJson, isPlainObject, sha256Hex } from "./text.ts";

export const AI_PANIC_PROTOCOL_SCHEMA_VERSION = "1.0.0";

export const PROTOCOL_CONTRACT_TYPES = ["task", "agent_profile", "work_package", "result", "acceptance"] as const;
export type ProtocolContractType = (typeof PROTOCOL_CONTRACT_TYPES)[number];

const STATUS_VALUES = ["PENDING", "READY", "RUNNING", "BLOCKED", "FAILED", "COMPLETED"] as const;
const VERDICT_VALUES = ["PASS", "NO_PASS", "BLOCKED", "INCONCLUSIVE"] as const;

type ContractDefinition = {
  required: readonly string[];
  optional: readonly string[];
  criticalEnums: Record<string, readonly string[]>;
};

const DEFINITIONS: Record<ProtocolContractType, ContractDefinition> = {
  task: {
    required: ["schema_version", "task_id", "plan_id", "goal", "deliverables", "acceptance_criteria", "constraints", "dependencies", "file_scope", "status", "revision"],
    optional: ["owner_role", "project", "risks", "context_id", "execution_state", "task_brief"],
    criticalEnums: { status: STATUS_VALUES },
  },
  agent_profile: {
    required: ["schema_version", "agent_id", "specialization", "prompt_version", "prompt_hash", "input_contract", "result_contract", "allowed_tools", "forbidden_actions", "verification_requirements"],
    optional: ["access_scope", "readiness_checks"],
    criticalEnums: {},
  },
  work_package: {
    required: ["schema_version", "plan_id", "task_id", "plan_revision", "context_id", "required_context", "code_precedents", "related_tests", "verification_plan"],
    optional: ["dependencies", "constraints", "allowed_changes", "warnings"],
    criticalEnums: {},
  },
  result: {
    required: ["schema_version", "plan_id", "task_id", "agent_id", "revision", "status", "summary", "changes", "checks", "warnings", "blockers", "evidence_ids"],
    optional: ["changed_files", "verification", "integration_required", "execution_proof"],
    criticalEnums: { status: STATUS_VALUES },
  },
  acceptance: {
    required: ["schema_version", "plan_id", "revision", "acceptance_criteria", "tests", "analyzer_id", "verdict", "remarks", "evidence_ids"],
    optional: ["analyzer_version", "result_id", "result_version", "independent", "independent_receipt"],
    criticalEnums: { verdict: VERDICT_VALUES },
  },
};

function typeName(value: unknown): string {
  if (Array.isArray(value)) return "array";
  if (value === null) return "null";
  return typeof value;
}

function contractHash(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

const STRING_FIELDS = new Set([
  "task_id", "plan_id", "goal", "summary", "agent_id", "specialization", "prompt_version", "prompt_hash",
  "context_id", "contract_type", "analyzer_id", "analyzer_version", "result_id", "result_version",
]);
const ARRAY_FIELDS = new Set([
  "deliverables", "acceptance_criteria", "constraints", "dependencies", "file_scope", "allowed_tools",
  "forbidden_actions", "verification_requirements", "readiness_checks", "required_context", "code_precedents",
  "related_tests", "verification_plan", "changes", "checks", "warnings", "blockers", "evidence_ids", "tests", "remarks",
]);
const OBJECT_FIELDS = new Set(["input_contract", "result_contract", "verification"]);

export function protocolDescriptor(): Record<string, unknown> {
  return {
    schema_version: AI_PANIC_PROTOCOL_SCHEMA_VERSION,
    provider_neutral: true,
    contracts: Object.fromEntries(PROTOCOL_CONTRACT_TYPES.map((type) => {
      const definition = DEFINITIONS[type];
      return [type, { required: [...definition.required], optional: [...definition.optional], critical_enums: Object.fromEntries(Object.entries(definition.criticalEnums).map(([key, values]) => [key, [...values]])) }];
    })),
    task_statuses: [...STATUS_VALUES],
    task_execution_states: ["PLANNED", "DISPATCH_REQUESTED", "DISPATCH_BLOCKED", "ASSIGNED", "ACCEPTED", "EXECUTING", "RESULT_CLAIMED", "VERIFIED", "INTEGRATED", "FAILED", "UNKNOWN", "CANCEL_REQUESTED", "CANCELLED"],
    acceptance_verdicts: [...VERDICT_VALUES],
    guarantees: [
      "The protocol describes contracts and validation only; it does not start a model or client.",
      "Independent PASS remains revision-bound and must be supplied by a distinct acceptance source.",
      "Optional fields may be added by compatible clients, while unknown critical statuses are rejected.",
      "A task plan, lease or caller result is not execution proof; dispatched tasks require registered verification and integration before PASS.",
    ],
    limitations: ["A compatible client must execute work and tests itself; the BBDB core records supplied results and evidence."],
  };
}

export function validateProtocolContract(type: string, value: unknown): Record<string, unknown> {
  if (!(PROTOCOL_CONTRACT_TYPES as readonly string[]).includes(type)) return { valid: false, contract_type: type, errors: [`unknown contract_type; use ${PROTOCOL_CONTRACT_TYPES.join(", ")}`], warnings: [], hash: null };
  if (!isPlainObject(value)) return { valid: false, contract_type: type, errors: ["contract must be a JSON object"], warnings: [], hash: null };
  const definition = DEFINITIONS[type as ProtocolContractType];
  const errors: string[] = [];
  const warnings: string[] = [];
  for (const field of definition.required) if (!(field in value)) errors.push(`missing required field ${field}`);
  for (const [field, allowed] of Object.entries(definition.criticalEnums)) {
    if (field in value && !(allowed as readonly unknown[]).includes(value[field])) errors.push(`unknown critical ${field} ${JSON.stringify(value[field])}`);
  }
  const known = new Set([...definition.required, ...definition.optional]);
  for (const key of Object.keys(value)) if (!known.has(key)) warnings.push(`ignored optional field ${key}`);
  if ("schema_version" in value && String(value.schema_version) !== AI_PANIC_PROTOCOL_SCHEMA_VERSION) errors.push(`unsupported schema_version ${JSON.stringify(value.schema_version)}; expected ${AI_PANIC_PROTOCOL_SCHEMA_VERSION}`);
  for (const field of STRING_FIELDS) if (field in value && (typeof value[field] !== "string" || String(value[field]).trim() === "")) errors.push(`${field} must be a non-empty string`);
  for (const field of ARRAY_FIELDS) if (field in value && !Array.isArray(value[field])) errors.push(`${field} must be an array`);
  for (const field of OBJECT_FIELDS) if (field in value && !isPlainObject(value[field])) errors.push(`${field} must be an object`);
  if ("independent" in value && typeof value.independent !== "boolean") errors.push("independent must be a boolean");
  if ("revision" in value && (!Number.isInteger(value.revision) || Number(value.revision) < 1)) errors.push("revision must be a positive integer");
  if ("plan_revision" in value && (!Number.isInteger(value.plan_revision) || Number(value.plan_revision) < 1)) errors.push("plan_revision must be a positive integer");
  const normalized = structuredClone(value);
  return { valid: errors.length === 0, contract_type: type, errors, warnings, normalized, hash: errors.length === 0 ? contractHash(normalized) : null, schema_version: AI_PANIC_PROTOCOL_SCHEMA_VERSION };
}

export function protocolStats(): Record<string, unknown> {
  return { schema_version: AI_PANIC_PROTOCOL_SCHEMA_VERSION, contract_types: [...PROTOCOL_CONTRACT_TYPES], provider_neutral: true, deterministic_hash: "SHA-256 over canonical JSON", status_values: [...STATUS_VALUES], verdict_values: [...VERDICT_VALUES] };
}
