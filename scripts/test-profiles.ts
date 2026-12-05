import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export type FilePrerequisite = {
  type: "file";
  path: string;
  reason: string;
};

export type CommandPrerequisite = {
  type: "command";
  command: string;
  reason: string;
};

export type PlatformPrerequisite = {
  type: "platform";
  platform: string;
  reason: string;
};

export type IntegrationPrerequisite = FilePrerequisite | CommandPrerequisite | PlatformPrerequisite;

export type IntegrationSuite = {
  path: string;
  reason: string;
  prerequisites: IntegrationPrerequisite[];
};

export type TestProfileManifest = {
  version: 1;
  public: string[];
  integration: IntegrationSuite[];
};

export type MissingPrerequisite = {
  prerequisite: IntegrationPrerequisite;
  message: string;
};

export type BlockedSuite = {
  path: string;
  missing: MissingPrerequisite[];
};

export type IntegrationPlan = {
  eligible: IntegrationSuite[];
  blocked: BlockedSuite[];
};

export type TestProfileName = "public" | "integration" | "all";

export const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const testRoot = join(repositoryRoot, "tests");
const manifestPath = join(testRoot, "test-profiles.json");
const isolatedRunnerPath = join(repositoryRoot, "scripts", "test-isolated.ts");
const testFilePattern = /^(?:test(?:[-_].*)?|.+(?:[-_.](?:test|spec)))\.(?:[cm]?[jt]s|tsx)$/iu;

function toPosixPath(value: string): string {
  return value.split(sep).join("/");
}

function isSafeRelativePath(value: string): boolean {
  if (value.length === 0 || value.includes("\\") || isAbsolute(value)) return false;
  const segments = value.split("/");
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

export function discoverNodeTests(root = repositoryRoot): string[] {
  const directory = join(root, "tests");
  const found: string[] = [];

  function visit(current: string): void {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        visit(path);
      } else if (entry.isFile() && testFilePattern.test(entry.name)) {
        found.push(toPosixPath(relative(root, path)));
      }
    }
  }

  visit(directory);
  return found.sort((left, right) => left.localeCompare(right));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeEntry(value: unknown): { path: string; prerequisites: unknown; reason: unknown } | undefined {
  if (!isRecord(value) || typeof value.path !== "string") return undefined;
  return {
    path: value.path,
    prerequisites: value.prerequisites,
    reason: value.reason,
  };
}

export function validateProfileManifest(manifest: unknown, discoveredTests: readonly string[]): string[] {
  const issues: string[] = [];
  if (!isRecord(manifest)) return ["PROFILE_MANIFEST_INVALID: expected an object"];
  if (manifest.version !== 1) issues.push("PROFILE_MANIFEST_INVALID: version must be 1");
  if (!Array.isArray(manifest.public)) issues.push("PROFILE_MANIFEST_INVALID: public must be an array");
  if (!Array.isArray(manifest.integration)) issues.push("PROFILE_MANIFEST_INVALID: integration must be an array");
  if (!Array.isArray(manifest.public) || !Array.isArray(manifest.integration)) return issues;

  const assignments = new Map<string, number>();
  const declaredPaths: string[] = [];

  function addPath(value: unknown, location: string): string | undefined {
    if (typeof value !== "string") {
      issues.push(`PROFILE_MANIFEST_INVALID: ${location} must name a test path`);
      return undefined;
    }
    if (!isSafeRelativePath(value) || !value.startsWith("tests/")) {
      issues.push(`PROFILE_MANIFEST_INVALID: ${location} has unsafe or non-canonical path ${JSON.stringify(value)}`);
      return undefined;
    }
    declaredPaths.push(value);
    assignments.set(value, (assignments.get(value) ?? 0) + 1);
    return value;
  }

  manifest.public.forEach((value, index) => {
    addPath(value, `public[${index}]`);
  });

  manifest.integration.forEach((value, index) => {
    const entry = describeEntry(value);
    if (entry === undefined) {
      issues.push(`PROFILE_MANIFEST_INVALID: integration[${index}] must be an object with a path`);
      return;
    }
    addPath(entry.path, `integration[${index}].path`);
    if (typeof entry.reason !== "string" || entry.reason.trim().length === 0) {
      issues.push(`PROFILE_MANIFEST_INVALID: integration[${index}].reason must not be empty`);
    }
    if (!Array.isArray(entry.prerequisites)) {
      issues.push(`PROFILE_MANIFEST_INVALID: integration[${index}].prerequisites must be an array`);
      return;
    }
    entry.prerequisites.forEach((candidate, prerequisiteIndex) => {
      if (!isRecord(candidate) || typeof candidate.reason !== "string" || candidate.reason.trim().length === 0) {
        issues.push(`PROFILE_MANIFEST_INVALID: integration[${index}].prerequisites[${prerequisiteIndex}] needs a reason`);
        return;
      }
      if (candidate.type === "file") {
        if (typeof candidate.path !== "string" || !isSafeRelativePath(candidate.path)) {
          issues.push(`PROFILE_MANIFEST_INVALID: integration[${index}].prerequisites[${prerequisiteIndex}] has an unsafe file path`);
        }
      } else if (candidate.type === "command") {
        if (typeof candidate.command !== "string" || candidate.command.trim().length === 0) {
          issues.push(`PROFILE_MANIFEST_INVALID: integration[${index}].prerequisites[${prerequisiteIndex}] has an empty command`);
        }
      } else if (candidate.type === "platform") {
        if (typeof candidate.platform !== "string" || candidate.platform.trim().length === 0) {
          issues.push(`PROFILE_MANIFEST_INVALID: integration[${index}].prerequisites[${prerequisiteIndex}] has an empty platform`);
        }
      } else {
        issues.push(`PROFILE_MANIFEST_INVALID: integration[${index}].prerequisites[${prerequisiteIndex}] has an unsupported type`);
      }
    });
  });

  for (const [path, count] of assignments) {
    if (count > 1) issues.push(`PROFILE_MANIFEST_DUPLICATE: ${path} is assigned ${count} times`);
  }

  const discovered = new Set(discoveredTests);
  const declared = new Set(declaredPaths);
  for (const path of discovered) {
    if (!declared.has(path)) issues.push(`PROFILE_MANIFEST_UNASSIGNED: ${path} has no profile`);
  }
  for (const path of declared) {
    if (!discovered.has(path)) issues.push(`PROFILE_MANIFEST_EXTRA: ${path} is not a discovered Node test file`);
  }

  return issues;
}

function commandExists(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const pathValue = env.PATH ?? env.Path ?? "";
  const extensions = process.platform === "win32"
    ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
    : [""];
  const hasExtension = extensions.some((extension) => command.toLocaleLowerCase().endsWith(extension.toLocaleLowerCase()));
  const candidates = hasExtension ? [command] : [command, ...extensions.map((extension) => `${command}${extension}`)];
  return pathValue.split(delimiter).some((directory) => candidates.some((candidate) => {
    try {
      return statSync(join(directory, candidate)).isFile();
    } catch {
      return false;
    }
  }));
}

export function missingPrerequisites(
  suite: IntegrationSuite,
  root: string,
  options: { platform?: string; commandAvailable?: (command: string) => boolean } = {},
): MissingPrerequisite[] {
  const platform = options.platform ?? process.platform;
  const hasCommand = options.commandAvailable ?? ((command) => commandExists(command));
  const missing: MissingPrerequisite[] = [];

  for (const prerequisite of suite.prerequisites) {
    let available = false;
    if (prerequisite.type === "file") {
      available = existsSync(resolve(root, ...prerequisite.path.split("/")));
    } else if (prerequisite.type === "command") {
      available = hasCommand(prerequisite.command);
    } else if (prerequisite.type === "platform") {
      available = platform === prerequisite.platform;
    }
    if (!available) {
      const label = prerequisite.type === "file"
        ? prerequisite.path
        : prerequisite.type === "command"
          ? `command:${prerequisite.command}`
          : `platform:${prerequisite.platform}`;
      missing.push({ prerequisite, message: `${label} — ${prerequisite.reason}` });
    }
  }

  return missing;
}

export function planIntegration(
  suites: readonly IntegrationSuite[],
  root: string,
  options: { platform?: string; commandAvailable?: (command: string) => boolean } = {},
): IntegrationPlan {
  const eligible: IntegrationSuite[] = [];
  const blocked: BlockedSuite[] = [];
  for (const suite of suites) {
    const missing = missingPrerequisites(suite, root, options);
    if (missing.length === 0) eligible.push(suite);
    else blocked.push({ path: suite.path, missing });
  }
  return { eligible, blocked };
}

export function selectProfileSuites(
  profile: TestProfileName,
  publicSuites: readonly string[],
  integration: IntegrationPlan,
): string[] {
  if (profile === "public") return [...publicSuites];
  const eligibleIntegration = integration.eligible.map((suite) => suite.path);
  return profile === "integration" ? eligibleIntegration : [...publicSuites, ...eligibleIntegration];
}

export function exitCodeForProfile(testExitCode: number, blockedSuiteCount: number): number {
  if (testExitCode !== 0) return testExitCode;
  return blockedSuiteCount > 0 ? 1 : 0;
}

export function formatBlockedSuites(blocked: readonly BlockedSuite[]): string[] {
  return blocked.flatMap((suite) => [
    `[BLOCKED] ${suite.path}`,
    ...suite.missing.map(({ message }) => `  missing prerequisite: ${message}`),
  ]);
}

function readManifest(): unknown {
  return JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
}

function manifestTyped(manifest: unknown): TestProfileManifest {
  return manifest as TestProfileManifest;
}

function executeTests(paths: readonly string[]): number {
  if (paths.length === 0) return 0;
  const result = spawnSync(process.execPath, [isolatedRunnerPath, ...paths], {
    cwd: repositoryRoot,
    env: process.env,
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.error !== undefined) {
    process.stderr.write(`TEST_PROFILE_RUNNER_ERROR: ${result.error.message}\n`);
    return 1;
  }
  return result.status ?? 1;
}

function printUsage(): void {
  process.stderr.write("Usage: node scripts/test-profiles.ts <public|integration|all>\n");
}

export function main(args: readonly string[] = process.argv.slice(2)): number {
  const profile = args[0];
  if (args.length !== 1 || (profile !== "public" && profile !== "integration" && profile !== "all")) {
    printUsage();
    return 2;
  }

  let manifest: unknown;
  try {
    manifest = readManifest();
  } catch (error) {
    process.stderr.write(`TEST_PROFILE_MANIFEST_READ_ERROR: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  const discovered = discoverNodeTests();
  const validationIssues = validateProfileManifest(manifest, discovered);
  if (validationIssues.length > 0) {
    process.stderr.write(`${validationIssues.join("\n")}\n`);
    return 2;
  }

  const typed = manifestTyped(manifest);
  const publicSuites = typed.public;
  const integrationPlan = planIntegration(typed.integration, repositoryRoot);
  const selected = selectProfileSuites(profile, publicSuites, integrationPlan);

  process.stdout.write(`Test profile: ${profile}\n`);
  process.stdout.write(`Node test files: ${discovered.length}\n`);
  process.stdout.write(`Selected suites: ${selected.length}\n`);
  if (profile !== "public") {
    process.stdout.write(`Integration eligible: ${integrationPlan.eligible.length}/${typed.integration.length}\n`);
    process.stdout.write(`Integration blocked: ${integrationPlan.blocked.length}\n`);
  }

  const testExitCode = executeTests(selected);
  if (integrationPlan.blocked.length > 0 && profile !== "public") {
    process.stdout.write("Blocked integration suites:\n");
    process.stdout.write(`${formatBlockedSuites(integrationPlan.blocked).join("\n")}\n`);
  }
  return exitCodeForProfile(testExitCode, profile === "public" ? 0 : integrationPlan.blocked.length);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
