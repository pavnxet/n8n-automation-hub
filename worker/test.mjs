/** Local harness: runs the Worker against the repo's own files, no network. */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);

globalThis.fetch = async (input) => {
  const url = String(input);
  const i = url.indexOf("/main/");
  if (i === -1) throw new Error(`unexpected fetch ${url}`);
  const rel = url.slice(i + 6).split("?")[0];
  try {
    return new Response(await readFile(path.join(ROOT, rel), "utf8"), { status: 200 });
  } catch {
    return new Response("not found", { status: 404 });
  }
};

const worker = (await import("./src/index.js")).default;
let pass = 0, fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`PASS  ${name}`); } else { fail++; console.log(`FAIL  ${name} ${detail}`); }
};

async function rpc(method, params) {
  const res = await worker.fetch(new Request("https://w.example/mcp", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }));
  return { status: res.status, body: await res.json() };
}
async function call(name, args) {
  const r = await rpc("tools/call", { name, arguments: args });
  const res = r.body.result;
  return { payload: JSON.parse(res.content[0].text), isError: res.isError };
}

// ---- health / protocol
const hb = await (await worker.fetch(new Request("https://w.example/health"))).json();
check("health responds", hb.server?.name === "n8n-automation-hub-worker");
check("health reports knowledge base", hb.knowledge_base?.nodes === 531, JSON.stringify(hb.knowledge_base));
check("health reports credentials index", hb.knowledge_base?.credentials === 322);
check("health lists sixteen tools", hb.tools.length === 16, String(hb.tools.length));

const init = await rpc("initialize", { protocolVersion: "2024-11-05" });
check("initialize returns serverInfo", init.body.result?.serverInfo?.version === "2.0.0");
const list = await rpc("tools/list");
check("tools/list returns sixteen tools", list.body.result.tools.length === 16);
check("every tool declares a schema", list.body.result.tools.every((t) => t.inputSchema?.type === "object"));
check("unknown method errors", (await rpc("nope", {})).body.error?.code === -32601);
check("unknown tool errors", (await rpc("tools/call", { name: "nope", arguments: {} })).body.error?.code === -32602);

// ---- search regressions
for (const [q, want] of [
  ["HTTP Request GET JSON API", "n8n-nodes-base.httpRequest"],
  ["Filter items based on conditions", "n8n-nodes-base.filter"],
  ["Schedule Trigger", "n8n-nodes-base.scheduleTrigger"],
  ["append row to a spreadsheet", "n8n-nodes-base.googleSheets"],
  ["Telegram Send Message", "n8n-nodes-base.telegram"],
  ["remove duplicates", "n8n-nodes-base.removeDuplicates"],
]) {
  const { payload } = await call("search_operations", { query: q, limit: 3 });
  check(`search: ${q}`, payload.results?.[0]?.workflow_type === want, `got ${payload.results?.[0]?.workflow_type}`);
}

// ---- unified search across layers
const uni = await call("search", { query: "postgres", limit: 10 });
const layers = new Set((uni.payload.results || []).map((r) => r.layer));
check("unified search spans layers", layers.size >= 3, [...layers].join(","));
check("unified search tags every result", (uni.payload.results || []).every((r) => r.layer && r.score >= 0));
check("unified search reports counts", typeof uni.payload.counts === "object");
check("unified search suggests next steps", /get_node/.test(uni.payload.hint || ""));
const refOnly = await call("search", { query: "$fromAI", layers: ["reference"], limit: 5 });
check("unified search honours the layers filter",
  (refOnly.payload.results || []).every((r) => r.layer === "reference"),
  JSON.stringify((refOnly.payload.results || []).map((r) => r.layer)));

// ---- read tools
const node = await call("get_node", { node: "Gmail", sections: ["operations"] });
check("get_node by display name", node.payload.workflow_type === "n8n-nodes-base.gmail");
check("get_node lists operations", (node.payload.operations || []).length > 10);
const docs = await call("get_docs", { node: "n8n-nodes-base.gmail", max_chars: 500 });
check("get_docs returns markdown", /Gmail/.test(docs.payload.markdown || ""));
check("get_docs honours max_chars", (docs.payload.markdown || "").length <= 500);
const cred = await call("search_credentials", { query: "google" });
check("search_credentials finds google", (cred.payload.results || []).some((r) => /google/i.test(r.name)));
check("credentials expose auth methods", (cred.payload.results || []).some((r) => (r.auth || []).length > 0));
const en = await call("resolve_enum", { node: "n8n-nodes-base.googleSheets", label: "Append Row" });
check("resolve_enum maps a label", en.payload.matched?.some((m) => m.value === "append"));
const trig = await call("list_triggers", { limit: 200 });
check("list_triggers returns all triggers", trig.payload.total === 108, String(trig.payload.total));

// ---- per-layer searches
const ref = await call("search_reference", { query: "$jmespath" });
check("search_reference finds an expression", (ref.payload.results || []).some((r) => /jmespath/i.test(r.name || "")));
const env = await call("search_reference", { query: "N8N_ENFORCE_SETTINGS" });
check("search_reference finds an env var", (env.payload.results || []).length >= 1);
const comm = await call("search_community_nodes", { query: "whatsapp" });
check("search_community_nodes returns packages", (comm.payload.results || []).length >= 1);
check("community search warns", /unverified/i.test(comm.payload.warning || ""));
const mcp = await call("search_mcp_servers", { query: "postgres" });
check("search_mcp_servers returns servers", (mcp.payload.results || []).length >= 1);
const tpl = await call("search_templates", { query: "pagination" });
check("search_templates returns templates", (tpl.payload.results || []).length >= 1);

// ---- validation
const missing = await call("validate_workflow", { workflow: { name: "t", nodes: [
  { parameters: {}, id: "1", name: "HTTP Request", type: "n8n-nodes-base.httpRequest", typeVersion: 4.4, position: [0, 0] }], connections: {} } });
check("validator rejects a missing URL", missing.payload.valid === false);
check("validator names the parameter", missing.payload.errors.some((e) => e.parameter === "url"));

const good = await call("validate_workflow", { workflow: { name: "t", nodes: [
  { parameters: { url: "https://example.com", method: "GET" }, id: "1", name: "HTTP Request", type: "n8n-nodes-base.httpRequest", typeVersion: 4.4, position: [0, 0] }], connections: {} } });
check("validator accepts a configured node", good.payload.valid === true, JSON.stringify(good.payload.errors));

const label = await call("validate_workflow", { workflow: { name: "t", nodes: [
  { parameters: { resource: "Sheet Within Document", operation: "append" }, id: "1", name: "Sheets", type: "n8n-nodes-base.googleSheets", typeVersion: 4.7, position: [0, 0] }], connections: {} } });
check("validator catches a display label as a value", label.payload.errors.some((e) => /display label/.test(e.message)));

const exprBad = await call("validate_workflow", { workflow: { name: "t", nodes: [
  { parameters: { assignments: { assignments: [{ name: "x", value: "={{ $('Missing Node').item.json.id }}", type: "string" }] } },
    id: "1", name: "Set", type: "n8n-nodes-base.set", typeVersion: 3.4, position: [0, 0] }], connections: {} } });
check("validator catches an unknown node reference",
  exprBad.payload.errors.some((e) => e.code === "expression_unknown_node"),
  JSON.stringify(exprBad.payload.errors.map((e) => e.code)));

const exprUnbalanced = await call("validate_workflow", { workflow: { name: "t", nodes: [
  { parameters: { assignments: { assignments: [{ name: "x", value: "={{ $json.a ", type: "string" }] } },
    id: "1", name: "Set", type: "n8n-nodes-base.set", typeVersion: 3.4, position: [0, 0] }], connections: {} } });
check("validator catches an unterminated expression",
  exprUnbalanced.payload.errors.some((e) => e.code === "expression_syntax"));

const exprOk = await call("validate_workflow", { workflow: { name: "t", nodes: [
  { parameters: { assignments: { assignments: [{ name: "x", value: "={{ $json.title }}", type: "string" }] } },
    id: "1", name: "Set", type: "n8n-nodes-base.set", typeVersion: 3.4, position: [0, 0] }], connections: {} } });
check("validator accepts a documented expression", exprOk.payload.valid === true, JSON.stringify(exprOk.payload.errors));

// ---- planner
const plan = await call("plan_workflow", { request: "Get Hacker News stories, filter out previously processed stories, summarize new stories using an API, save them to a database, and send the results to Telegram." });
check("planner returns steps", (plan.payload.steps || []).length >= 4, String((plan.payload.steps || []).length));
check("planner picks dedupe for 'previously processed'",
  (plan.payload.steps || []).some((s) => s.node_type === "n8n-nodes-base.removeDuplicates"));
check("planner adds HTTP for an unnamed API",
  (plan.payload.steps || []).some((s) => s.node_type === "n8n-nodes-base.httpRequest"));
check("planner finds Telegram", (plan.payload.steps || []).some((s) => s.node_type === "n8n-nodes-base.telegram"));
check("planner asks open questions", (plan.payload.open_questions || []).length >= 1);
check("planner is honest about not executing", plan.payload.executed === false);

const plan2 = await call("plan_workflow", { request: "When a new row appears in Google Sheets, send it to Telegram" });
check("planner uses the app trigger", plan2.payload.trigger?.node_type === "n8n-nodes-base.googleSheetsTrigger", JSON.stringify(plan2.payload.trigger));
const plan3 = await call("plan_workflow", { request: "Run every morning at 8 and post a message to Slack" });
check("planner reads the schedule hour", plan3.payload.trigger?.parameter_hint?.rule?.interval?.[0]?.triggerAtHour === 8);
check("planner picks Slack send", (plan3.payload.steps || []).some((s) => s.node_type === "n8n-nodes-base.slack"));

// ---- misc
check("unknown path is 404", (await worker.fetch(new Request("https://w.example/nope"))).status === 404);
check("GET /mcp describes the transport", (await (await worker.fetch(new Request("https://w.example/mcp"))).json()).method === "POST");

console.log(`\n${pass}/${pass + fail} checks passed`);
process.exit(fail ? 1 : 0);
