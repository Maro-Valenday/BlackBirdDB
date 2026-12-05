/**
 * Bounded structural language adapters used by the existing Codebase Map.
 *
 * These adapters deliberately parse declaration/import grammar at line level;
 * they do not claim a complete AST or runtime call graph. Their imported edges
 * and resolved calls are marked heuristic by the map integration, while
 * unsupported syntax is left unknown instead of being guessed from arbitrary
 * identifiers.
 */
import { createHash } from "node:crypto";

export const LANGUAGE_ADAPTER_SCHEMA_VERSION = 1;
export const SUPPORTED_ADAPTER_LANGUAGES = ["python", "rust", "go"] as const;
export type AdapterLanguage = (typeof SUPPORTED_ADAPTER_LANGUAGES)[number];

export interface LanguageAdapterSymbol {
  id: string;
  name: string;
  kind: "module" | "class" | "function" | "method" | "struct" | "enum" | "trait" | "interface" | "type" | "variable";
  lineStart: number;
  lineEnd: number;
  exported: boolean;
  parentId: string | null;
  searchTerms: string;
  signature?: string | null;
  qualifiedName?: string | null;
  contentFingerprint?: string | null;
  parserVersion?: string | null;
  relations?: Array<{ type: "extends" | "implements"; targetName: string; evidence: string }>;
}

export interface LanguageAdapterImport {
  specifier: string;
  relation: "imports" | "reexports";
  importedName?: string;
  localName?: string;
  line: number;
}

export interface LanguageAdapterCall {
  calleeName: string;
  qualifier?: string;
  callerName?: string;
  line: number;
  evidence: string;
}

export interface LanguageAdapterResult {
  language: AdapterLanguage;
  symbols: LanguageAdapterSymbol[];
  imports: LanguageAdapterImport[];
  calls: LanguageAdapterCall[];
  parseStatus: "ok" | "partial";
  parser: "bounded-grammar-v1";
  limitations: string[];
}

function languageForPath(path: string): AdapterLanguage | null {
  const lower = path.toLowerCase();
  if (lower.endsWith(".py")) return "python";
  if (lower.endsWith(".rs")) return "rust";
  if (lower.endsWith(".go")) return "go";
  return null;
}

function id(path: string, kind: string, name: string, ordinal: number): string {
  return `sym:${path}#${kind}:${name}:${ordinal}`;
}

function parsePython(source: string, path: string): LanguageAdapterResult {
  const symbols: LanguageAdapterSymbol[] = [];
  const imports: LanguageAdapterImport[] = [];
  const calls: LanguageAdapterCall[] = [];
  const lines = source.split(/\r?\n/u);
  const counts = new Map<string, number>();
  const stack: Array<{ indent: number; id: string; name: string; kind: LanguageAdapterSymbol["kind"] }> = [];
  const trimStack = (indent: number): void => {
    while (stack.length > 0 && stack.at(-1)!.indent >= indent) stack.pop();
  };
  const relativePythonImport = (value: string): string => {
    const dots = (value.match(/^\.+/u)?.[0].length ?? 0);
    const rest = value.slice(dots).replace(/\./gu, "/");
    return dots === 0 ? value : `${"../".repeat(Math.max(0, dots - 1))}./${rest}`.replace(/\/\.\//u, "/");
  };
  const add = (name: string, kind: LanguageAdapterSymbol["kind"], line: number, indent: number, exported: boolean): void => {
    trimStack(indent);
    const parentId = stack.at(-1)?.id ?? null;
    const ordinal = counts.get(`${kind}|${name}`) ?? 0;
    counts.set(`${kind}|${name}`, ordinal + 1);
    const symbolId = id(path, kind, name, ordinal);
    symbols.push({ id: symbolId, name, kind, lineStart: line, lineEnd: line, exported, parentId, searchTerms: "" });
    if (kind === "class" || kind === "function" || kind === "method") stack.push({ indent, id: symbolId, name, kind });
  };
  lines.forEach((raw, index) => {
    const line = index + 1;
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) return;
    const indent = raw.length - raw.trimStart().length;
    trimStack(indent);
    let match = /^((?:async)\s+)?def\s+([A-Za-z_]\w*)\s*\(/u.exec(trimmed);
    if (match !== null) { add(match[2]!, stack.at(-1)?.kind === "class" ? "method" : "function", line, indent, !match[2]!.startsWith("_")); return; }
    match = /^class\s+([A-Za-z_]\w*)\b/u.exec(trimmed);
    if (match !== null) { add(match[1]!, "class", line, indent, !match[1]!.startsWith("_")); return; }
    match = /^from\s+([.A-Za-z_][\w.]*)\s+import\s+(.+)$/u.exec(trimmed);
    if (match !== null) {
      const first = match[2]!.split(",")[0]!.trim();
      const alias = /^([A-Za-z_]\w*)\s+as\s+([A-Za-z_]\w*)$/u.exec(first);
      imports.push({ specifier: relativePythonImport(match[1]!), relation: "imports", importedName: alias?.[1] ?? first, localName: alias?.[2] ?? first, line });
      return;
    }
    match = /^import\s+([.A-Za-z_][\w.]*)/u.exec(trimmed);
    if (match !== null) imports.push({ specifier: relativePythonImport(match[1]!), relation: "imports", line });
    const callPattern = /\b([A-Za-z_]\w*)(?:\.([A-Za-z_]\w*))?\s*\(/gu;
    let call: RegExpExecArray | null;
    while ((call = callPattern.exec(trimmed)) !== null) {
      if (["if", "for", "while", "with", "except", "print", "range", "len", "super"].includes(call[1]!)) continue;
      const calleeName = call[2] ?? call[1]!;
      const qualifier = call[2] === undefined ? undefined : call[1]!;
      calls.push({ calleeName, qualifier, callerName: stack.at(-1)?.name, line, evidence: qualifier === undefined ? "bounded_python_call" : "bounded_python_qualified_call" });
    }
  });
  return { language: "python", symbols, imports, calls, parseStatus: "ok", parser: "bounded-grammar-v1", limitations: ["decorators, comprehensions, dynamic imports and runtime calls are not parsed", "package resolution beyond relative modules is unknown"] };
}

function parseRust(source: string, path: string): LanguageAdapterResult {
  const symbols: LanguageAdapterSymbol[] = [];
  const imports: LanguageAdapterImport[] = [];
  const counts = new Map<string, number>();
  const add = (name: string, kind: LanguageAdapterSymbol["kind"], line: number, exported: boolean): void => {
    const ordinal = counts.get(`${kind}|${name}`) ?? 0;
    counts.set(`${kind}|${name}`, ordinal + 1);
    symbols.push({ id: id(path, kind, name, ordinal), name, kind, lineStart: line, lineEnd: line, exported, parentId: null, searchTerms: "" });
  };
  const lines = source.split(/\r?\n/u);
  for (const [index, raw] of lines.entries()) {
    const line = index + 1;
    const text = raw.trim();
    const pub = text.startsWith("pub ");
    let match = /^(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/u.exec(text);
    if (match !== null) { add(match[1]!, "function", line, pub); continue; }
    match = /^(?:pub\s+)?(struct|enum|trait|type)\s+([A-Za-z_]\w*)/u.exec(text);
    if (match !== null) { add(match[2]!, match[1] as LanguageAdapterSymbol["kind"], line, pub); continue; }
    match = /^(?:pub\s+)?mod\s+([A-Za-z_]\w*)/u.exec(text);
    if (match !== null) { add(match[1]!, "module", line, pub); continue; }
    match = /^use\s+(crate|self|super)(::[A-Za-z_][\w:]*)?(?:\s+as\s+([A-Za-z_]\w*))?/u.exec(text);
    if (match !== null) {
      const pathParts = (match[2] ?? "").replace(/^::/u, "").split("::").filter(Boolean);
      const importedName = pathParts.at(-1);
      imports.push({ specifier: `./${(match[1] === "super" ? "../" : "")}${pathParts.slice(0, -1).join("/")}`, relation: "imports", importedName, localName: match[3] ?? importedName, line });
    }
  }
  const calls: LanguageAdapterCall[] = [];
  const callPattern = /\b((?:(?:[A-Za-z_]\w*::)|(?:[A-Za-z_]\w*\.))*)([A-Za-z_]\w*)\s*\(/gu;
  for (const [index, raw] of lines.entries()) {
    const line = index + 1;
    const caller = [...symbols].reverse().find((item) => (item.kind === "function" || item.kind === "method") && item.lineStart <= line)?.name;
    let call: RegExpExecArray | null;
    while ((call = callPattern.exec(raw)) !== null) {
      const calleeName = call[2]!;
      if (["if", "for", "while", "match", "loop", "fn", "Some", "Ok", "Err"].includes(calleeName)) continue;
      if (symbols.some((item) => item.lineStart === line && item.name === calleeName)) continue;
      const qualifier = call[1] === "" ? undefined : call[1]!.replace(/(?:::|\.)$/u, "");
      calls.push({ calleeName, qualifier, callerName: caller, line, evidence: qualifier === undefined ? "bounded_rust_call" : "bounded_rust_qualified_call" });
    }
  }
  return { language: "rust", symbols, imports, calls, parseStatus: "ok", parser: "bounded-grammar-v1", limitations: ["macro expansion, trait resolution, generics and crate metadata are not parsed", "use paths are only bounded relative hints"] };
}

function parseGo(source: string, path: string): LanguageAdapterResult {
  const symbols: LanguageAdapterSymbol[] = [];
  const imports: LanguageAdapterImport[] = [];
  const counts = new Map<string, number>();
  const add = (name: string, kind: LanguageAdapterSymbol["kind"], line: number): void => {
    const ordinal = counts.get(`${kind}|${name}`) ?? 0;
    counts.set(`${kind}|${name}`, ordinal + 1);
    symbols.push({ id: id(path, kind, name, ordinal), name, kind, lineStart: line, lineEnd: line, exported: /^[A-Z]/u.test(name), parentId: null, searchTerms: "" });
  };
  const lines = source.split(/\r?\n/u);
  for (const [index, raw] of lines.entries()) {
    const line = index + 1;
    const text = raw.trim();
    let match = /^func\s+(?:\([^)]*\)\s+)?([A-Za-z_]\w*)/u.exec(text);
    if (match !== null) { add(match[1]!, "function", line); continue; }
    match = /^type\s+([A-Za-z_]\w*)\s+(struct|interface)/u.exec(text);
    if (match !== null) { add(match[1]!, match[2] as "struct" | "interface", line); continue; }
    match = /^import\s+(?:(\w+)\s+)?"([^"]+)"/u.exec(text);
    if (match !== null && (match[2]!.startsWith(".") || match[2]!.includes("/"))) imports.push({ specifier: match[2]!, relation: "imports", importedName: "*", localName: match[1] ?? undefined, line });
  }
  const calls: LanguageAdapterCall[] = [];
  const callPattern = /\b((?:[A-Za-z_]\w*\.)*)([A-Za-z_]\w*)\s*\(/gu;
  for (const [index, raw] of lines.entries()) {
    const line = index + 1;
    const caller = [...symbols].reverse().find((item) => item.kind === "function" && item.lineStart <= line)?.name;
    let call: RegExpExecArray | null;
    while ((call = callPattern.exec(raw)) !== null) {
      const calleeName = call[2]!;
      if (["if", "for", "switch", "select", "func", "make", "len", "cap", "append", "panic", "recover"].includes(calleeName)) continue;
      if (symbols.some((item) => item.lineStart === line && item.name === calleeName)) continue;
      const qualifier = call[1] === "" ? undefined : call[1]!.replace(/\.$/u, "");
      calls.push({ calleeName, qualifier, callerName: caller, line, evidence: qualifier === undefined ? "bounded_go_call" : "bounded_go_qualified_call" });
    }
  }
  return { language: "go", symbols, imports, calls, parseStatus: "ok", parser: "bounded-grammar-v1", limitations: ["Go build tags, embedded interfaces, method receivers and module graph are not resolved", "non-relative package imports remain unknown"] };
}

export function languageAdapterForPath(path: string): AdapterLanguage | null { return languageForPath(path); }

export function parseLanguageSource(source: string, path: string): LanguageAdapterResult | null {
  const language = languageForPath(path);
  if (language === "python") return parsePython(source, path);
  if (language === "rust") return parseRust(source, path);
  if (language === "go") return parseGo(source, path);
  return null;
}

export function adapterContract(): Record<string, unknown> {
  return { schema_version: LANGUAGE_ADAPTER_SCHEMA_VERSION, languages: [...SUPPORTED_ADAPTER_LANGUAGES], parser: "bounded-grammar-v1", edge_confidence: "heuristic", runtime_calls: "unknown", source_bodies_stored: false, adapter_hash: createHash("sha256").update("bounded-grammar-v1").digest("hex") };
}
