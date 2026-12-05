import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { applyMaintenancePatch, prepareMaintenancePatch, previewMaintenancePatch } from "../src/core/maintenance-apply.ts";

function arg(name: string): string | undefined { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; }
const root = arg("--root");
const relativePath = arg("--path");
const beforeFile = arg("--before-file");
const afterFile = arg("--after-file");
if (root === undefined || relativePath === undefined || beforeFile === undefined || afterFile === undefined) throw new Error("usage: --root ROOT --path RELATIVE --before-file FILE --after-file FILE [--apply --confirm TOKEN]");
const before = readFileSync(resolve(beforeFile), "utf8");
const after = readFileSync(resolve(afterFile), "utf8");
const patch = prepareMaintenancePatch({ root, relativePath, before, after, recommendationId: arg("--recommendation") ?? "cli-recommendation" });
console.log(JSON.stringify({ patch, diff: previewMaintenancePatch(patch, before, after) }, null, 2));
if (process.argv.includes("--apply")) {
  const confirmation = arg("--confirm");
  if (confirmation === undefined) throw new Error("--apply requires --confirm with the exact preview confirmation_token");
  console.log(JSON.stringify(applyMaintenancePatch(patch, before, confirmation, after), null, 2));
}
