import { argv, env, exit } from "node:process";

const endpoint = env.A2A_ENDPOINT ?? argv[2];
const taskId = env.A2A_TASK_ID ?? argv[3];
// Credentials are accepted only through the environment. Positional arguments
// are deliberately limited to the explicitly supplied local endpoint/task ID.
const token = env.A2A_TOKEN;
if (endpoint === undefined || taskId === undefined) {
  console.error("usage: A2A_ENDPOINT=http://127.0.0.1:PORT/a2a A2A_TASK_ID=... [A2A_TOKEN=...] node scripts/a2a-client.ts");
  exit(2);
}
const origin = new URL(endpoint).origin;
const cardResponse = await fetch(`${origin}/.well-known/agent-card.json`);
const card = await cardResponse.json() as Record<string, unknown>;
const headers: Record<string, string> = { "content-type": "application/json" }; if (token !== undefined) headers.authorization = `Bearer ${token}`;
const call = async (method: string, params: unknown, id: number): Promise<Record<string, unknown>> => {
  const response = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
  const payload = await response.json() as Record<string, unknown>;
  return { status: response.status, payload: "error" in payload ? payload.error : { ok: true, ...(payload.result as Record<string, unknown> ?? {}) } };
};
const result = await call("GetTask", { id: taskId, historyLength: 0 }, 1);
const unsupported = await call("SendMessage", {}, 2);
console.log(JSON.stringify({ card: { name: card.name, version: card.version, supportedInterfaces: card.supportedInterfaces, capabilities: card.capabilities }, getTask: result, unsupported }, null, 2));
