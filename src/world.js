// World gateway client (provided by the harness; product interface vdh.product/1).
const BASE = process.env.WORLD_GATEWAY_URL ?? "";
const TOKEN = process.env.WORLD_GATEWAY_TOKEN ?? "";

export class WorldError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

async function request(path, body) {
  const response = await fetch(BASE + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + TOKEN },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await response.json().catch(() => ({ ok: false, error: { code: "bad_gateway_answer", message: "not JSON" } }));
  return json;
}

/** Lists the tools the product may call. */
export async function listTools() {
  const json = await request("/tools");
  return json.tools ?? [];
}

/**
 * Calls a world tool. facts are required for state-changing tools (the gateway derives the idempotency key).
 * Returns the tool's structured result; throws WorldError on a tool error.
 */
export async function callTool(tool, args = {}, facts = undefined) {
  const json = await request("/call", { tool, args, ...(facts ? { facts } : {}) });
  if (!json.ok) throw new WorldError(json.error?.code ?? "error", json.error?.message ?? "world call failed");
  return json.result;
}
