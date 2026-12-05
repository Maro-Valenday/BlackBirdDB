export const ENGINEERING_INVARIANTS_VERSION = 1;
export const ENGINEERING_INVARIANT_CONFLICT_POLICY =
  "Confirmed rules in this checkout are authoritative over historical memory. When they conflict, follow the current rule and report the conflict.";

export interface EngineeringInvariant {
  id: string;
  status: "CONFIRMED";
  severity: "critical" | "high";
  scope: string;
  statement: string;
  rationale: string;
  verification: {
    command: string;
    tests: string[];
    positive_case: string;
    violation_case: string;
    limitations: string;
  };
  references: {
    implementation: string[];
    tests: string[];
    documentation: string[];
  };
}

const catalog: EngineeringInvariant[] = [
  {
    id: "BBDB-MCP-001",
    status: "CONFIRMED",
    severity: "critical",
    scope: "All model-visible MCP tool arguments and runtime handlers.",
    statement: "The runtime must reject arguments that are absent from the tool's advertised schema before invoking the handler.",
    rationale: "Silently ignored arguments can make an agent believe an operation stored or applied data that BBDB never received.",
    verification: {
      command: "node --test tests/mcp.test.ts tests/error-memory.test.ts tests/codebase-map.test.ts",
      tests: ["tests/mcp.test.ts", "tests/error-memory.test.ts", "tests/codebase-map.test.ts", "tests/engineering-invariants.test.ts"],
      positive_case: "A valid tool call follows its registered handler and returns the documented result.",
      violation_case: "An undeclared top-level or nested argument returns ARG_UNKNOWN before the handler runs.",
      limitations: "Tests cover representative tool schemas and nested objects; they do not exhaust every JSON Schema keyword.",
    },
    references: {
      implementation: ["src/mcp/tools.ts:assertDeclaredProperties", "src/mcp/tools.ts:callTool"],
      tests: ["tests/mcp.test.ts", "tests/error-memory.test.ts", "tests/codebase-map.test.ts", "tests/engineering-invariants.test.ts"],
      documentation: ["docs/BBDB-MCP-CONTRACT.md"],
    },
  },
  {
    id: "BBDB-CONTRACT-001",
    status: "CONFIRMED",
    severity: "high",
    scope: "The generated MCP contract artifact.",
    statement: "The checked-in generated MCP contract must byte-match the contract derived from current runtime schemas and handlers.",
    rationale: "Agents and maintainers must not consume a schema description that has drifted from the running server.",
    verification: {
      command: "node scripts/generate-contract.ts --check",
      tests: ["tests/contract-conformance.test.ts", "tests/engineering-invariants.test.ts"],
      positive_case: "The generator check accepts the current artifact.",
      violation_case: "A temporary artifact with one changed byte is rejected with BBDB-CONTRACT-001.",
      limitations: "The generator proves consistency with the implemented runtime surface, not that every behavior is fully documented.",
    },
    references: {
      implementation: ["scripts/generate-contract.ts", "src/mcp/tools.ts:MCP_TOOLS"],
      tests: ["tests/contract-conformance.test.ts", "tests/engineering-invariants.test.ts"],
      documentation: ["docs/BBDB-MCP-CONTRACT.md"],
    },
  },
  {
    id: "BBDB-ERROR-001",
    status: "CONFIRMED",
    severity: "critical",
    scope: "Error Memory verification state and provenance.",
    statement: "Only confirm may set an Error Memory fix to VERIFIED, and only with a passing result matched in evidence; record credibility remains UNPROVEN and the caller remains the evidence source.",
    rationale: "A caller-provided test report is not an independent execution or proof by BBDB.",
    verification: {
      command: "node --test tests/error-memory.test.ts",
      tests: ["tests/error-memory.test.ts", "tests/engineering-invariants.test.ts"],
      positive_case: "Matching passing evidence can confirm a FIXED_UNVERIFIED record while retaining caller provenance and UNPROVEN record status.",
      violation_case: "Missing, failed, incomplete, mismatched evidence and direct VERIFIED updates are rejected without adding a record version.",
      limitations: "The validator cannot prove that caller-provided command output is authentic or that BBDB ran the command.",
    },
    references: {
      implementation: ["src/core/error-memory.ts:confirmErrorMemory", "src/core/error-memory.ts:updateErrorMemory"],
      tests: ["tests/error-memory.test.ts", "tests/engineering-invariants.test.ts"],
      documentation: ["docs/ERROR-MEMORY-V1.md"],
    },
  },
  {
    id: "BBDB-CODEBASE-001",
    status: "CONFIRMED",
    severity: "critical",
    scope: "Codebase Map root selection, filesystem traversal, and cache placement.",
    statement: "Codebase Map must use an explicitly selected absolute project root, exclude links and paths escaping that root, and keep its cache outside the indexed project.",
    rationale: "An MCP server may be launched from BBDB while an agent works in another checkout; guessing or following links can index the wrong or unauthorized files.",
    verification: {
      command: "node --test tests/codebase-map.test.ts",
      tests: ["tests/codebase-map.test.ts", "tests/engineering-invariants.test.ts"],
      positive_case: "A selected temporary project indexes supported files and serves results from its isolated external cache.",
      violation_case: "A missing or relative root and a file symlink to outside the temporary project are rejected or excluded.",
      limitations: "Symlink creation may be unavailable on some Windows configurations; the test reports that case as skipped.",
    },
    references: {
      implementation: ["src/core/codebase-map.ts:resolveCodebaseMapRoot", "src/core/codebase-map.ts:configFor", "src/core/codebase-map.ts:scanProject"],
      tests: ["tests/codebase-map.test.ts", "tests/engineering-invariants.test.ts"],
      documentation: ["docs/CODEBASE-MAP-V1.md"],
    },
  },
  {
    id: "BBDB-TEST-DB-001",
    status: "CONFIRMED",
    severity: "critical",
    scope: "Automated tests, quality labs, and MCP scenario stores.",
    statement: "Test and lab database paths must be temporary, and the scenario-store guard must refuse the configured live database path before invoking a migrator or SQLite open.",
    rationale: "A regression suite must never write fixtures, apply experimental migrations, or delete data in the user's memory database.",
    verification: {
      command: "node --test tests/engineering-invariants.test.ts tests/memory-mcp-quality.test.ts",
      tests: ["tests/support/scenario-store.ts", "tests/engineering-invariants.test.ts"],
      positive_case: "Temporary test paths pass the guard and all lab fixtures are created under the OS temp directory.",
      violation_case: "The configured live database path is refused by a pure path check before any database operation.",
      limitations: "This guard covers the shared scenario-store helper and the new lab; it cannot prove every third-party script is harmless.",
    },
    references: {
      implementation: ["tests/support/scenario-store.ts:createScenarioStore", "tests/support/scenario-db-guard.ts:assertScenarioDbPathIsNotLive"],
      tests: ["tests/engineering-invariants.test.ts", "tests/memory-mcp-quality.test.ts"],
      documentation: ["docs/ENGINEERING-INVARIANTS-V1.md"],
    },
  },
  {
    id: "BBDB-EXPERIENCE-001",
    status: "CONFIRMED",
    severity: "critical",
    scope: "Codebase Experience prepare operation and target repositories.",
    statement: "Preparing an experience recommendation must never modify source files, Git state, or the primary BBDB database.",
    rationale: "A review proposal must remain reversible and must not silently apply model-facing code changes.",
    verification: {
      command: "node --test tests/engineering-invariants.test.ts tests/experience.test.ts",
      tests: ["tests/engineering-invariants.test.ts", "tests/experience.test.ts"],
      positive_case: "prepare returns a bounded review-only unified diff when no sanitization is needed, otherwise returns NO_SAFE_TEMPLATE, leaves the target file hash unchanged, and refuses the configured primary DB path.",
      violation_case: "A prepare implementation that writes the target file, emits an unbounded or unredacted diff, or opens BLACKBIRD_DB would fail the safety assertions.",
      limitations: "The invariant does not prove that an agent will refrain from applying a returned diff later.",
    },
    references: {
      implementation: ["src/core/experience.ts:prepareExperience"],
      tests: ["tests/engineering-invariants.test.ts", "tests/experience.test.ts"],
      documentation: ["docs/ENGINEERING-INVARIANTS-V1.md", "docs/CODEBASE-EXPERIENCE.md"],
    },
  },
  {
    id: "BBDB-EXPERIENCE-002",
    status: "CONFIRMED",
    severity: "critical",
    scope: "Codebase Experience project and global precedent, recommendation, and feedback scopes.",
    statement: "Project-specific precedents, recommendations, and feedback remain scoped to their project and root; global transfer references are explicit and lower-confidence.",
    rationale: "Project source details, prepared proposals, and outcomes must not silently become global knowledge or leak across repositories.",
    verification: {
      command: "node --test tests/engineering-invariants.test.ts tests/experience.test.ts",
      tests: ["tests/engineering-invariants.test.ts", "tests/experience.test.ts"],
      positive_case: "Feedback and reads for one project are accepted only for precedents and recommendations in that project and root.",
      violation_case: "Feedback or get carrying a different project is rejected with EXPERIENCE_SCOPE_MISMATCH.",
      limitations: "The check covers the experience store API and not arbitrary external database copies.",
    },
    references: {
      implementation: ["src/core/experience.ts:getExperience", "src/core/experience.ts:recordExperienceFeedback", "src/core/experience.ts:storedGlobalCandidates"],
      tests: ["tests/engineering-invariants.test.ts", "tests/experience.test.ts"],
      documentation: ["docs/ENGINEERING-INVARIANTS-V1.md", "docs/CODEBASE-EXPERIENCE.md"],
    },
  },
  {
    id: "BBDB-EXPERIENCE-003",
    status: "CONFIRMED",
    severity: "critical",
    scope: "Codebase Experience references to Codebase Map source.",
    statement: "Stale or changed source fingerprints are never returned as current recommendations or prepared patches.",
    rationale: "A precedent whose source moved or changed cannot safely explain or reproduce the old implementation.",
    verification: {
      command: "node --test tests/engineering-invariants.test.ts tests/experience.test.ts",
      tests: ["tests/engineering-invariants.test.ts", "tests/experience.test.ts"],
      positive_case: "Current map freshness and matching source hash permit get and prepare.",
      violation_case: "Changing the source after search makes prepare fail with STALE_SOURCE.",
      limitations: "Static hashes do not prove semantic equivalence or runtime behavior.",
    },
    references: {
      implementation: ["src/core/experience.ts:currentSourceState", "src/core/experience.ts:searchExperience"],
      tests: ["tests/engineering-invariants.test.ts", "tests/experience.test.ts"],
      documentation: ["docs/ENGINEERING-INVARIANTS-V1.md", "docs/CODEBASE-EXPERIENCE.md"],
    },
  },
  {
    id: "BBDB-EXPERIENCE-004",
    status: "CONFIRMED",
    severity: "high",
    scope: "Codebase Experience feedback evidence and outcome learning.",
    statement: "Feedback preserves reaction, implementation outcome, evidence level, and source provenance; acceptance is not test success and caller evidence is not independent proof.",
    rationale: "Conflating model reaction with implementation correctness corrupts future ranking and hides uncertainty.",
    verification: {
      command: "node --test tests/engineering-invariants.test.ts tests/experience.test.ts",
      tests: ["tests/engineering-invariants.test.ts", "tests/experience.test.ts"],
      positive_case: "A feedback response retains separate reaction/outcome fields and proof_promoted=false.",
      violation_case: "A duplicate or missing-provenance event is rejected or deduplicated instead of silently increasing evidence.",
      limitations: "The engine validates the supplied evidence shape but does not execute the supplied test command.",
    },
    references: {
      implementation: ["src/core/experience.ts:recordExperienceFeedback", "src/core/experience.ts:recalculateRating"],
      tests: ["tests/engineering-invariants.test.ts", "tests/experience.test.ts"],
      documentation: ["docs/ENGINEERING-INVARIANTS-V1.md", "docs/CODEBASE-EXPERIENCE.md"],
    },
  },
  {
    id: "BBDB-EXPERIENCE-005",
    status: "CONFIRMED",
    severity: "high",
    scope: "Codebase Experience V3 rating calculation.",
    statement: "Experience ratings are deterministic, history-backed, smoothed, and bounded so a single observation cannot dominate the V1 baseline.",
    rationale: "Ranking changes must be reproducible and robust to sparse or repeated feedback.",
    verification: {
      command: "node --test tests/engineering-invariants.test.ts tests/experience.test.ts",
      tests: ["tests/engineering-invariants.test.ts", "tests/experience.test.ts"],
      positive_case: "Repeated identical feedback is deduplicated and score_v3 remains within [0,1] with a formula version.",
      violation_case: "An unbounded vote implementation would fail the duplicate and bounded-score assertions.",
      limitations: "The small fixture does not establish production ranking quality or model token savings.",
    },
    references: {
      implementation: ["src/core/experience.ts:recalculateRating", "src/core/experience.ts:experience_rating_history"],
      tests: ["tests/engineering-invariants.test.ts", "tests/experience.test.ts"],
      documentation: ["docs/ENGINEERING-INVARIANTS-V1.md", "docs/CODEBASE-EXPERIENCE.md"],
    },
  },
];

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

export const ENGINEERING_INVARIANTS: readonly EngineeringInvariant[] = deepFreeze(catalog);

export function getEngineeringInvariant(id: string): EngineeringInvariant | null {
  const normalized = id.trim().toUpperCase();
  const found = ENGINEERING_INVARIANTS.find((invariant) => invariant.id === normalized);
  return found === undefined ? null : structuredClone(found);
}

export function listEngineeringInvariants(query?: string, limit = 8): EngineeringInvariant[] {
  const normalized = query?.trim().toLowerCase() ?? "";
  const tokens = normalized.split(/[^\p{L}\p{N}_-]+/u).filter(Boolean);
  const matches = ENGINEERING_INVARIANTS.filter((invariant) => {
    if (tokens.length === 0) return true;
    const text = [
      invariant.id, invariant.scope, invariant.statement, invariant.rationale,
      invariant.verification.command, ...invariant.verification.tests,
      ...invariant.references.implementation, ...invariant.references.documentation,
    ].join(" ").toLowerCase();
    return tokens.every((token) => text.includes(token));
  });
  return matches.slice(0, limit).map((invariant) => structuredClone(invariant));
}

export function currentInvariantContext(ids: readonly string[]): Array<Pick<EngineeringInvariant, "id" | "status" | "severity" | "statement" | "references">> {
  return ids.flatMap((id) => {
    const invariant = getEngineeringInvariant(id);
    return invariant === null ? [] : [{
      id: invariant.id,
      status: invariant.status,
      severity: invariant.severity,
      statement: invariant.statement,
      references: invariant.references,
    }];
  });
}
