/** Local test harness: runs the Worker against the repo's own files, no network. */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);

// shim fetch: raw.githubusercontent.com/<repo>/main/<path>  →  local file
globalThis.fetch = async (input, init) => {
  const url = String(input);
  const marker = "/main/";
  const i = url.indexOf(marker);
  if (i === -1) throw new Error(`unexpected fetch ${url}`);
  const rel = url.slice(i + marker.length);
  try {
    const text = await readFile(path.join(ROOT, rel), "utf8");
    return new Response(text, { status: 200, headers: { "content-type": rel.endsWith(".json") ? "application/json" : "text/plain" } });
  } catch (e) {
    return new Response("not found", { status: 404 });
  }
};
globalThis.caches = undefined;

const worker = (await import("./src/index.js")).default;

let pass = 0, fail = 0;
function check(name, cond, detail = "") {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name} ${detail}`); }
}

async function rpc(method, params) {
  const res = await worker.fetch(new Request("https://w.example/mcp", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }), {}, {});
  return { status: res.status, body: await res.json() };
}
async function call(name, args) {
  const r = await rpc("tools/call", { name, arguments: args });
  const payload = JSON.parse(r.body.result.content[0].text);
  return { payload, isError: r.body.result.isError };
}

// health
const health = await worker.fetch(new Request("https://w.example/health"), {}, {});
const hb = await health.json();
check("health responds", health.status === 200);
check("health reports the knowledge base", hb.knowledge_base?.nodes === 531, JSON.stringify(hb.knowledge_base));
check("health lists eight tools", hb.tools.length === 8);

// protocol
const init = await rpc("initialize", { protocolVersion: "2024-11-05" });
check("initialize returns serverInfo", init.body.result?.serverInfo?.name === "n8n-automation-hub-worker");
const list = await rpc("tools/list");
check("tools/list returns 8 tools", list.body.result.tools.length === 8);
check("tools declare input schemas", list.body.result.tools.every((t) => t.inputSchema));
const bad = await rpc("nope/method", {});
check("unknown method errors", bad.body.error?.code === -32601);

// the three original search regressions
for (const [q, want] of [
  ["HTTP Request GET JSON API", "n8n-nodes-base.httpRequest"],
  ["Filter items based on conditions", "n8n-nodes-base.filter"],
  ["Schedule Trigger", "n8n-nodes-base.scheduleTrigger"],
  ["append row to a spreadsheet", "n8n-nodes-base.googleSheets"],
  ["Telegram Send Message", "n8n-nodes-base.telegram"],
]) {
  const { payload } = await call("search_operations", { query: q, limit: 3 });
  check(`search: ${q}`, payload.results?.[0]?.workflow_type === want, `got ${payload.results?.[0]?.workflow_type}`);
}

// operation values surface
const app = await call("search_operations", { query: "append row to a spreadsheet", limit: 3 });
const withOp = app.payload.results.find((r) => r.operation);
check("operation values surfaced", withOp?.operation?.operation_value === "append", JSON.stringify(withOp?.operation));

// node detail
const node = await call("get_node", { node: "Gmail", sections: ["operations"] });
check("get_node by display name", node.payload.workflow_type === "n8n-nodes-base.gmail");
check("get_node includes operations", (node.payload.operations || []).length > 10);

// enum
const en = await call("resolve_enum", { node: "n8n-nodes-base.googleSheets", label: "Append Row" });
check("resolve_enum maps a label", en.payload.matched?.some((m) => m.value === "append"));

// validation: the reported bug
const missing = await call("validate_workflow", { workflow: { name: "t", nodes: [
  { parameters: {}, id: "1", name: "HTTP Request", type: "n8n-nodes-base.httpRequest", typeVersion: 4.4, position: [0, 0] },
], connections: {} } });
check("validator rejects a missing URL", missing.payload.valid === false);
check("validator names the parameter", missing.payload.errors.some((e) => e.parameter === "url"));

const good = await call("validate_workflow", { workflow: { name: "t", nodes: [
  { parameters: { url: "https://example.com", method: "GET" }, id: "1", name: "HTTP Request", type: "n8n-nodes-base.httpRequest", typeVersion: 4.4, position: [0, 0] },
], connections: {} } });
check("validator accepts a configured node", good.payload.valid === true, JSON.stringify(good.payload.errors));

const label = await call("validate_workflow", { workflow: { name: "t", nodes: [
  { parameters: { resource: "Sheet Within Document", operation: "append" }, id: "1", name: "Sheets", type: "n8n-nodes-base.googleSheets", typeVersion: 4.7, position: [0, 0] },
], connections: {} } });
check("validator catches a display label used as a value",
  label.payload.errors.some((e) => e.code === "invalid_enum" && /display label/.test(e.message)),
  JSON.stringify(label.payload.errors.map((e) => e.code)));

// reference
const ref = await call("get_reference", { kind: "expressions", name: "$fromAI()" });
check("reference lookup works", ref.payload.name === "$fromAI()");

// 404 shape
const nf = await worker.fetch(new Request("https://w.example/nope"), {}, {});
check("unknown path is 404", nf.status === 404);

console.log(`\n${pass}/${pass + fail} checks passed`);
process.exit(fail ? 1 : 0);
