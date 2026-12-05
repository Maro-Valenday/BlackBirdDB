import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";

import {
  COMPONENT_REGISTRY,
  type ComponentDefinition,
} from "./component-registry.ts";
import type { RuntimeTraceEvent } from "./runtime-trace.ts";

export const PRODUCTION_CATALOGS = [
  "src/core",
  "src/cluster",
  "src/central",
  "src/codex",
  "src/mcp",
  "src/plugin",
  "src/ui",
] as const;

export type CoverageStatus = "COVERED" | "PARTIAL" | "MISSING" | "UNKNOWN" | "NOT_OBSERVABLE";

export interface InstrumentationCoverageOptions {
  readonly sourceFiles?: readonly string[];
  readonly catalogs?: readonly string[];
}

export interface ModuleCoverage {
  readonly sourceFile: string;
  readonly catalog: string;
  readonly sourceDiscovered: true;
  readonly registryComponentIds: readonly string[];
  readonly registryCoverage: CoverageStatus;
  readonly registeredEntrypoints: readonly string[];
  readonly discoveredExports: readonly string[];
  readonly entrypointCoverage: CoverageStatus;
  readonly registeredCallers: readonly string[];
  readonly discoveredCallerFiles: readonly string[];
  readonly callerCoverage: CoverageStatus;
  readonly expectedEvents: readonly string[];
  readonly observedEvents: readonly string[];
  readonly instrumentationCoverage: CoverageStatus;
  readonly lastObservedExecution: string | null;
  readonly observedCalls: number;
  readonly blindSpots: readonly string[];
}

export interface InstrumentationCoverageReport {
  readonly status: "PASS" | "BLOCKED";
  readonly root: string;
  readonly catalogs: readonly string[];
  readonly invalidInputs: readonly string[];
  readonly discoveredModules: readonly ModuleCoverage[];
  readonly excludedLayers: readonly string[];
  readonly summary: {
    readonly discovered: number;
    readonly registered: number;
    readonly missingRegistry: number;
    readonly instrumented: number;
    readonly unknownInstrumentation: number;
    readonly notObservable: number;
  };
}

function normalized(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.\//u, "");
}

function isWithinRoot(root: string, candidate: string): boolean {
  const rootPath = resolve(root);
  const candidatePath = resolve(candidate);
  return candidatePath === rootPath || candidatePath.startsWith(`${rootPath}${sep}`);
}

function canonicalWithinRoot(root: string, candidate: string): boolean {
  if (!isWithinRoot(root, candidate)) return false;
  if (!existsSync(candidate)) return true;
  try {
    const canonicalRoot = realpathSync.native(resolve(root));
    const canonicalCandidate = realpathSync.native(candidate);
    return isWithinRoot(canonicalRoot, canonicalCandidate);
  } catch {
    return false;
  }
}

function safeRelativePath(root: string, value: string): string | null {
  const relative = normalized(value);
  if (relative === "" || isAbsolute(value) || relative.split("/").includes("..")) return null;
  const absolute = resolve(root, relative);
  return canonicalWithinRoot(root, absolute) ? relative : null;
}

function sourceFilesUnder(root: string, catalog: string): string[] {
  const relativeCatalog = safeRelativePath(root, catalog);
  if (relativeCatalog === null) return [];
  const absolute = resolve(root, relativeCatalog);
  if (!canonicalWithinRoot(root, absolute)) return [];
  if (!existsSync(absolute)) return [];
  const files: string[] = [];
  const walk = (directory: string, relative: string): void => {
    if (!canonicalWithinRoot(root, directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const nextAbsolute = resolve(directory, entry.name);
      const nextRelative = normalized(`${relative}/${entry.name}`);
      if (!canonicalWithinRoot(root, nextAbsolute)) continue;
      if (entry.isDirectory()) walk(nextAbsolute, nextRelative);
      else if (entry.isFile() && entry.name.endsWith(".ts")) files.push(nextRelative);
    }
  };
  walk(absolute, normalized(catalog));
  return files.sort();
}

function sourceText(root: string, sourceFile: string): string {
  const safe = safeRelativePath(root, sourceFile);
  if (safe === null) return "";
  try { return readFileSync(resolve(root, safe), "utf8"); } catch { return ""; }
}

function exportedSymbols(source: string): string[] {
  const symbols = new Set<string>();
  const patterns = [
    /export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gu,
    /export\s+(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/gu,
    /export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/gu,
    /export\s+(?:interface|type)\s+([A-Za-z_$][\w$]*)/gu,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) if (match[1] !== undefined) symbols.add(match[1]);
  }
  return [...symbols].sort();
}

function referencesIdentifier(source: string, identifier: string): boolean {
  if (identifier.length < 2) return false;
  const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`\\b${escaped}\\b`, "u").test(source);
}

function componentForFile(sourceFile: string): ComponentDefinition[] {
  return COMPONENT_REGISTRY.filter((component) => component.sourceFiles.some((file) => normalized(file) === sourceFile));
}

function catalogFor(sourceFile: string, catalogs: readonly string[]): string {
  return catalogs.find((catalog) => sourceFile === catalog || sourceFile.startsWith(`${catalog}/`)) ?? "unknown";
}

function statusForEntrypoints(components: readonly ComponentDefinition[], exports: readonly string[]): CoverageStatus {
  const entrypoints = components.flatMap((component) => component.entrypoints);
  if (components.length === 0 || entrypoints.length === 0) return "MISSING";
  const matched = entrypoints.filter((entrypoint) => exports.includes(entrypoint));
  return matched.length === entrypoints.length ? "COVERED" : matched.length > 0 ? "PARTIAL" : "MISSING";
}

function statusForCallers(components: readonly ComponentDefinition[], callerFiles: readonly string[], exports: readonly string[]): CoverageStatus {
  const registered = components.flatMap((component) => component.callers);
  if (components.length === 0 || (registered.length === 0 && exports.length === 0)) return "NOT_OBSERVABLE";
  if (registered.length > 0 || callerFiles.length > 0) return "COVERED";
  return "MISSING";
}

function statusForInstrumentation(components: readonly ComponentDefinition[], events: readonly RuntimeTraceEvent[]): CoverageStatus {
  if (components.length === 0) return "NOT_OBSERVABLE";
  const expected = [...new Set(components.flatMap((component) => component.expectedObservabilityEvents))];
  if (expected.length === 0) return "NOT_OBSERVABLE";
  const observed = new Set(events.map((event) => event.operation));
  const matched = expected.filter((operation) => observed.has(operation)).length;
  if (matched === 0) return "UNKNOWN";
  return matched === expected.length ? "COVERED" : "PARTIAL";
}

export function auditInstrumentationCoverage(
  root: string = process.cwd(),
  events: readonly RuntimeTraceEvent[] = [],
  options: InstrumentationCoverageOptions = {},
): InstrumentationCoverageReport {
  const base = resolve(root);
  const invalidInputs: string[] = [];
  const requestedCatalogs = options.catalogs ?? PRODUCTION_CATALOGS;
  const catalogs = requestedCatalogs.flatMap((catalog) => {
    const normalizedCatalog = normalized(catalog);
    if (!PRODUCTION_CATALOGS.includes(normalizedCatalog as (typeof PRODUCTION_CATALOGS)[number]) || safeRelativePath(base, normalizedCatalog) === null) {
      invalidInputs.push(`catalog:${catalog}`);
      return [];
    }
    return [normalizedCatalog];
  });
  const discovered = options.sourceFiles === undefined
    ? catalogs.flatMap((catalog) => sourceFilesUnder(base, catalog))
    : options.sourceFiles.flatMap((sourceFile) => {
      const safe = safeRelativePath(base, sourceFile);
      if (safe === null) {
        invalidInputs.push(`sourceFile:${sourceFile}`);
        return [];
      }
      return [safe];
    });
  const uniqueFiles = [...new Set(discovered)].sort();
  const allSources = uniqueFiles.map((file) => ({ file, source: sourceText(base, file) }));
  const modules = uniqueFiles.map((sourceFile): ModuleCoverage => {
    const components = componentForFile(sourceFile);
    const source = allSources.find((item) => item.file === sourceFile)?.source ?? "";
    const exports = exportedSymbols(source);
    const componentExports = [...new Set(components.flatMap((component) => component.sourceFiles.flatMap((file) => {
      const item = allSources.find((candidate) => candidate.file === normalized(file));
      return item === undefined ? [] : exportedSymbols(item.source);
    })))];
    const registeredEntrypoints = components.flatMap((component) => component.entrypoints);
    const registeredCallers = components.flatMap((component) => component.callers);
    const callerFiles = allSources
      .filter((item) => item.file !== sourceFile && exports.some((symbol) => referencesIdentifier(item.source, symbol)))
      .map((item) => item.file);
    const componentIds = components.map((component) => component.id);
    const relevantEvents = events.filter((event) => componentIds.includes(event.component_id));
    const expectedEvents = components.flatMap((component) => component.expectedObservabilityEvents);
    const observedEvents = [...new Set(relevantEvents.map((event) => event.operation))].sort();
    const lastObservedExecution = relevantEvents.reduce<string | null>((latest, event) => {
      const candidate = event.finished_at ?? event.started_at ?? event.created_at;
      return latest === null || candidate > latest ? candidate : latest;
    }, null);
    const blindSpots: string[] = [];
    if (components.length === 0) blindSpots.push("source is not represented by a registered component");
    if (registeredEntrypoints.length === 0) blindSpots.push("no registered entrypoint");
    if (registeredCallers.length === 0 && callerFiles.length === 0) blindSpots.push("no registered or discovered caller relation");
    if (exports.length > 0) blindSpots.push("caller scan is lexical and not a complete call graph");
    if (expectedEvents.length === 0) blindSpots.push("no declared runtime boundary");
    else if (relevantEvents.length === 0) blindSpots.push("no observed runtime event; execution may be unobserved");
    return {
      sourceFile, catalog: catalogFor(sourceFile, catalogs), sourceDiscovered: true,
      registryComponentIds: componentIds, registryCoverage: components.length > 0 ? "COVERED" : "MISSING",
      registeredEntrypoints, discoveredExports: exports,
      entrypointCoverage: statusForEntrypoints(components, componentExports),
      registeredCallers, discoveredCallerFiles: callerFiles,
      callerCoverage: statusForCallers(components, callerFiles, exports),
      expectedEvents, observedEvents,
      instrumentationCoverage: statusForInstrumentation(components, relevantEvents),
      lastObservedExecution, observedCalls: relevantEvents.length, blindSpots,
    };
  });
  return {
    status: invalidInputs.length === 0 ? "PASS" : "BLOCKED",
    root: base,
    catalogs,
    invalidInputs,
    discoveredModules: modules,
    excludedLayers: ["tests", "docs", "generated files", "scripts (CLI entrypoints audited separately)"],
    summary: {
      discovered: modules.length,
      registered: modules.filter((module) => module.registryCoverage === "COVERED").length,
      missingRegistry: modules.filter((module) => module.registryCoverage === "MISSING").length,
      instrumented: modules.filter((module) => module.instrumentationCoverage === "COVERED").length,
      unknownInstrumentation: modules.filter((module) => module.instrumentationCoverage === "UNKNOWN").length,
      notObservable: modules.filter((module) => module.instrumentationCoverage === "NOT_OBSERVABLE").length,
    },
  };
}

