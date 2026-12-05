import { execFileSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";

import {
  LLAMA_SERVER_RUNTIME_MARKER_PATTERN,
  OLLAMA_RUNTIME_MARKER_PATTERN,
  parseWindowsProcessList,
} from "../src/core/local-process-discovery.ts";

const CREATED = "2026-11-17T09:00:00.000Z";

test("PowerShell runtime marker expressions recognize standard inference server arguments", {
  skip: process.platform !== "win32",
}, () => {
  const script = [
    "$ollama = 'ollama serve' -match '" + OLLAMA_RUNTIME_MARKER_PATTERN + "'",
    "$llamaShort = 'llama-server.exe -m model.gguf' -match '" + LLAMA_SERVER_RUNTIME_MARKER_PATTERN + "'",
    "$llamaLong = 'llama-server.exe --model model.gguf' -match '" + LLAMA_SERVER_RUNTIME_MARKER_PATTERN + "'",
    "$ollamaOther = 'ollama run qwen' -match '" + OLLAMA_RUNTIME_MARKER_PATTERN + "'",
    "$llamaMissing = 'llama-server.exe --port 8080' -match '" + LLAMA_SERVER_RUNTIME_MARKER_PATTERN + "'",
    "[Console]::Out.WriteLine((@($ollama,$llamaShort,$llamaLong,$ollamaOther,$llamaMissing) -join ',').ToLowerInvariant())",
  ].join("; ");
  const output = execFileSync("powershell.exe", [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script,
  ], { encoding: "utf8", windowsHide: true });

  assert.equal(output.trim(), "true,true,true,false,false");
});

test("local inference executables require a derived runtime marker", () => {
  const processes = parseWindowsProcessList([
    { pid: 5101, executable_path: "C:\\Tools\\ollama.exe", process_created_at: CREATED },
    { pid: 5102, executable_path: "C:\\Tools\\ollama.exe", process_created_at: CREATED, runtime_marker: false },
    { pid: 5103, executable_path: "C:\\Tools\\ollama.exe", process_created_at: CREATED, runtime_marker: "true" },
    { pid: 5104, executable_path: "C:\\Tools\\ollama.exe", process_created_at: CREATED, runtime_marker: true },
    { pid: 5105, executable_path: "C:\\Tools\\llama-server.exe", process_created_at: CREATED, runtime_marker: true },
    { pid: 5106, executable_path: "C:\\Tools\\renamed.exe", process_created_at: CREATED, runtime_marker: true },
  ], "2026-11-17T10:00:00.000Z");

  assert.deepEqual(processes.map((process) => process.runtime), [
    "UNKNOWN", "UNKNOWN", "UNKNOWN", "OLLAMA", "LLAMA_SERVER", "UNKNOWN",
  ]);
  assert.deepEqual(processes.slice(0, 3).map((process) => process.confidence), ["UNKNOWN", "UNKNOWN", "UNKNOWN"]);
});

test("discovery does not retain command-line fields or infer a model or working directory", () => {
  const secretLikeCommandLine = "ollama.exe serve --api-key example-secret";
  const [process] = parseWindowsProcessList([{
    pid: 5201,
    ppid: 5000,
    executable_path: "C:\\Tools\\ollama.exe",
    process_created_at: CREATED,
    runtime_marker: true,
    command_line: secretLikeCommandLine,
    CommandLine: secretLikeCommandLine,
  }], "2026-11-17T10:00:00.000Z");

  assert.ok(process);
  assert.equal(process.runtime, "OLLAMA");
  assert.equal(process.model, null);
  assert.equal(process.working_directory, null);
  assert.equal(Object.hasOwn(process, "command_line"), false);
  assert.equal(Object.hasOwn(process, "CommandLine"), false);
  assert.equal(JSON.stringify(process).includes("example-secret"), false);
});

test("Codex and OpenCode executable matching remains available without an inference marker", () => {
  const processes = parseWindowsProcessList([
    { pid: 5301, executable_path: "C:\\Tools\\codex.exe", process_created_at: CREATED },
    { pid: 5302, executable_path: "C:\\Tools\\opencode.exe", process_created_at: CREATED },
  ]);

  assert.deepEqual(processes.map((process) => process.runtime), ["CODEX", "OPENCODE"]);
});
