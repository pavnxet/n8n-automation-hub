/**
 * n8n Automation Hub — MCP server on Cloudflare Workers.
 * Transport: Streamable HTTP (POST /mcp, JSON-RPC 2.0). Data is read from the public repo
 * over HTTPS and held by the edge cache, so a KB refresh needs no redeploy.
 * Subset of the Python server in ../server: search, node detail, enums, validation, reference.
 */
const RAW = "https://raw.githubusercontent.com/pavnxet/n8n-automation-hub/main";
const TTL = 3600;
const PROTO = "2024-11-05";
const INFO = { name: "n8n-automation-hub-worker", version: "1.0.0" };
const MAXTEXT = 60000;
const STOP = new Set("a an the of to in on for with and or is are be as at by from into your you i we it this that these those how what when which who do does can should would could my me using use used via".split(" "));

const tok = (s) => (String(s || "").toLowerCase().match(/[a-z0-9_$]+/g) || []).filter((t) => t.length > 1 && !STOP.has(t));
const nrm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");

async function get(path, asJson = true) {
  const url = `${RAW}/${path}`;
  const r = await fetch(url, { cf: { cacheEverything: true, cacheTtl: TTL } });
  if (!r.ok) throw new Error(`upstream ${r.status} for ${path}`);
  return asJson ? r.json() : r.text();
}
async function lines(path) {
  const t = await get(path, false);
  return t.trim().split("\n").map((l) => JSON.parse(l));
}

let NODES = null, OPS = null, ENUMS = null, ALIAS = null;
const RECS = new Map();
const nodes = async () => (NODES ??= await lines("knowledge-base/indexes/nodes.jsonl"));
const ops = async () => (OPS ??= await lines("knowledge-base/indexes/operations.jsonl"));
const enums = async () => (ENUMS ??= (await get("knowledge-base/indexes/resources-operations.json")).nodes || {});
const aliasMap = async () => (ALIAS ??= (await get("server/aliases.json").catch(() => ({ nodes: {} }))).nodes || {});
const rowFor = async (t) => {
  if (!t) return null;
  const k = String(t).toLowerCase();
  return (await nodes()).find((n) => (n.type || n.id).toLowerCase() === k || n.id.toLowerCase() === k) || null;
};
async function record(t) {
  if (!t) return null;
  const k = String(t).toLowerCase();
  if (RECS.has(k)) return RECS.get(k);
  const row = await rowFor(t);
  const rec = row ? await get(`knowledge-base/nodes/${row.category}/${row.id}.json`) : null;
  RECS.set(k, rec);
  return rec;
}
async function enumTable(...keys) {
  const t = await enums();
  for (const k of keys) {
    if (!k) continue;
    if (t[k]) return t[k];
    const hit = Object.keys(t).find((x) => x.toLowerCase() === String(k).toLowerCase());
    if (hit) return t[hit];
  }
  return null;
}

function lev(a, b, cap = 2) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let last = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, last + (a[i - 1] === b[j - 1] ? 0 : 1));
      last = tmp;
    }
  }
  return prev[b.length];
}
function covers(t, set) {
  if (set.has(t)) return 1;
  if (t.length < 5) return 0;
  for (const s of set) if (s.length >= 5 && Math.abs(s.length - t.length) <= 1 && lev(t, s, 1) <= 1) return 1;
  return 0;
}

const TCUE = ["trigger", "when", "whenever", "every", "schedule", "cron", "daily", "hourly", "weekly", "monthly", "webhook", "poll", "on new", "arrives", "appears", "receives", "morning", "midnight"];
const OCUE = ["send", "create", "get", "list", "update", "delete", "append", "upload", "download", "insert", "search", "post", "add", "remove", "fetch", "read", "write", "run", "call"];
function classify(q) {
  const low = ` ${q.toLowerCase()} `;
  const c = (a) => a.reduce((n, w) => n + (low.includes(w) ? 1 : 0), 0);
  const s = { trigger: c(TCUE), operation: c(OCUE) };
  const intent = s.trigger && s.trigger >= s.operation ? "trigger" : s.operation ? "operation" : "node";
  return { intent, scores: s, trig: s.trigger > 0 && s.trigger >= s.operation };
}

async function search(q, o = {}) {
  const { limit = 8, category = null, triggerOnly = false, minC = 0.28, nodesOnly = false } = o;
  const list = await nodes(), am = await aliasMap(), it = classify(q);
  const qt = tok(q), qn = nrm(q), qs = new Set(qt);
  const byNode = new Map();
  if (!nodesOnly) for (const op of await ops()) {
    if (!byNode.has(op.node)) byNode.set(op.node, []);
    byNode.get(op.node).push(op);
  }
  const hits = [];
  for (const row of list) {
    if (category && row.category !== category) continue;
    if (triggerOnly && !row.trigger) continue;
    const nn = nrm(row.name), nt = new Set(tok(row.name));
    const dt = new Set([...tok(row.desc || ""), ...tok((row.ops || []).join(" "))]);
    const exact = nn === qn ? 1 : 0;
    let sub = 0;
    if (!exact && qn.length >= 4 && nn.length >= 4 && (qn.includes(nn) || nn.includes(qn)))
      sub = Math.min(qn.length, nn.length) / Math.max(qn.length, nn.length);
    const cov = qt.length ? qt.reduce((n, t) => n + covers(t, nt), 0) / qt.length : 0;
    let al = 0;
    for (const a of am[row.type] || []) {
      const an = nrm(a);
      if (!an) continue;
      if (an === qn) { al = 1; continue; }
      if (an.length >= 4 && (qn.includes(an) || an.includes(qn))) { al = Math.max(al, 0.9); continue; }
      const at = tok(a), ov = at.filter((t) => qs.has(t)).length;
      if (ov) al = Math.max(al, 0.45 * (ov / at.length));
    }
    const dh = qt.filter((t) => dt.has(t)).length;
    let score = (0.5 * exact + 0.45 * al + 0.3 * cov + 0.15 * sub + 0.1 * (qt.length ? dh / qt.length : 0)) / 1.5;
    if (it.trig) score *= row.trigger ? 1.25 : 0.85;
    score = Math.min(1, score);

    let bop = null, bscore = 0, bparts = {};
    const named = exact > 0 || al >= 0.6 || cov >= 0.5;
    if (!nodesOnly && named && exact < 1) {
      for (const op of byNode.get(row.id) || []) {
        const on = op.operation || "", ot = new Set([...tok(on), ...tok(op.resource || "")]);
        const ex = nrm(on) === qn ? 1 : 0;
        const cv = qt.length ? qt.reduce((n, t) => n + covers(t, ot), 0) / qt.length : 0;
        if (!cv && !ex) continue;
        const ont = new Set(tok(on));
        const prec = ont.size ? [...ont].filter((t) => qs.has(t)).length / ont.size : 0;
        const sc = (0.4 * ex + 0.3 * cv + 0.15 + 0.1 * prec) / 1.5;
        if (sc > bscore) { bop = op; bscore = sc; bparts = { ex, cv }; }
      }
    }
    const merged = Math.max(score, bscore * 0.9);
    if (merged < minC) continue;
    const show = bop && (bparts.ex >= 1 || bparts.cv >= 0.5) && bscore >= 0.2;
    hits.push({ row, score: merged, op: show ? bop : null });
  }
  hits.sort((a, b) => b.score - a.score);
  return {
    query: q, intent: { intent: it.intent, scores: it.scores, is_trigger_query: it.trig },
    count: Math.min(hits.length, limit),
    results: hits.slice(0, limit).map((h) => {
      const out = {
        node: h.row.id, workflow_type: h.row.type, name: h.row.name, category: h.row.category,
        type_version: h.row.tv, is_trigger: !!h.row.trigger,
        match: h.op ? "operation" : "node",
        confidence: Math.round(h.score * 1000) / 1000,
        confidence_band: h.score >= 0.72 ? "high" : h.score >= 0.45 ? "medium" : "low",
        why: [h.op ? `operation '${h.op.resource ? h.op.resource + " / " : ""}${h.op.operation}' matches the request` : "node name or a known phrase for this node matches"],
      };
      if (h.op) out.operation = { resource: h.op.resource || null, operation: h.op.operation, resource_value: h.op.resource_value ?? null, operation_value: h.op.operation_value ?? null };
      if (h.row.cred?.length) out.credential_types = h.row.cred;
      return out;
    }),
  };
}

const NON_INPUT = new Set(["notice", "hidden", "informational", "callout"]);
function visible(p, vals) {
  const d = p.displayOptions;
  if (!d) return true;
  const m = (rules) => Object.entries(rules || {}).every(([k, allowed]) => {
    const v = vals[k];
    if (v === undefined || v === null) return false;
    const arr = Array.isArray(allowed) ? allowed : [allowed];
    return Array.isArray(v) ? v.some((x) => arr.includes(x)) : arr.includes(v);
  });
  if (d.show && !m(d.show)) return false;
  if (d.hide && m(d.hide)) return false;
  return true;
}
const empty = (v) => v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length) || (typeof v === "object" && !Array.isArray(v) && !Object.keys(v).length);

function checkVal(p, v) {
  if (typeof v === "string" && v.startsWith("=")) return [];
  const t = p.type, label = p.displayName || p.name, opts = (p.options || []).map((o) => (o && typeof o === "object" ? o.value : o));
  if (t === "options" && opts.length && !opts.includes(v)) {
    const hit = (p.options || []).find((o) => o && typeof o === "object" && nrm(o.name) === nrm(v));
    return [["invalid_enum", `${label} does not accept ${JSON.stringify(v)}` + (hit ? ` — '${hit.name}' is the display label; the value n8n expects is '${hit.value}'` : ` (allowed: ${opts.slice(0, 8).join(", ")})`)]];
  }
  if (t === "multiOptions" && Array.isArray(v)) {
    const bad = v.filter((x) => !opts.includes(x));
    return bad.length ? [["invalid_enum", `${label} has unsupported values: ${bad.join(", ")}`]] : [];
  }
  if (t === "string" && typeof v !== "string") return [["wrong_type", `${label} expects a string`]];
  if (t === "number" && (typeof v !== "number" || Number.isNaN(v))) return [["wrong_type", `${label} expects a number`]];
  if (t === "boolean" && typeof v !== "boolean") return [["wrong_type", `${label} expects true or false`]];
  if (t === "collection" && (typeof v !== "object" || Array.isArray(v))) return [["wrong_type", `${label} expects an object`]];
  if (t === "resourceLocator" && (typeof v !== "object" || v === null)) return [["wrong_type", `${label} expects a resource locator object`]];
  return [];
}

async function validate(wfIn) {
  const wf = typeof wfIn === "string" ? JSON.parse(wfIn) : wfIn;
  if (!wf || typeof wf !== "object") throw new Error("workflow must be an object");
  const list = wf.nodes || [], errors = [], warnings = [];
  if (!list.length) errors.push({ code: "empty_workflow", message: "the workflow has no nodes" });
  const names = new Set(), ids = new Set();
  for (const n of list) {
    if (!n.name) { errors.push({ code: "node_without_name", message: "a node has no name" }); continue; }
    if (names.has(n.name)) errors.push({ code: "duplicate_node_name", node: n.name, message: `Two nodes are named '${n.name}'.` });
    names.add(n.name);
    if (n.id) { if (ids.has(n.id)) errors.push({ code: "duplicate_node_id", node: n.name, message: "Two nodes share an id." }); ids.add(n.id); }
  }
  let trig = false;
  for (const n of list) {
    const label = n.name || "(unnamed)", ntype = n.type || "";
    if (ntype === "n8n-nodes-base.stickyNote") continue;
    const rec = await record(ntype);
    if (!rec) { errors.push({ code: "unknown_node_type", node: label, node_type: ntype, message: `'${ntype}' is not in the knowledge base.` }); continue; }
    if (rec.is_trigger) trig = true;
    if (n.typeVersion === undefined) errors.push({ code: "missing_type_version", node: label, message: "typeVersion is required." });
    else if (rec.type_version != null && n.typeVersion > rec.type_version)
      errors.push({ code: "unsupported_type_version", node: label, message: `typeVersion ${n.typeVersion} is newer than ${rec.type_version}.` });
    else if (Array.isArray(rec.type_versions) && rec.type_versions.length && n.typeVersion < Math.min(...rec.type_versions))
      warnings.push({ code: "deprecated_type_version", node: label, message: `typeVersion ${n.typeVersion} is older than ${Math.min(...rec.type_versions)}.` });

    const schema = rec.node_schema?.parameters || [], vals = { ...(n.parameters || {}) };
    for (const p of schema) if (!NON_INPUT.has(p.type) && p.default !== undefined && p.default !== null && vals[p.name] === undefined) vals[p.name] = p.default;
    for (const p of schema) {
      if (NON_INPUT.has(p.type) || !visible(p, vals)) continue;
      const v = vals[p.name];
      if (p.required && empty(v)) {
        errors.push({ code: "missing_required_parameter", node: label, node_type: ntype, parameter: p.name,
          message: `${p.displayName || p.name} is required.`,
          suggestion: p.description ? `Provide a value — ${p.description}` : `Provide a value for ${p.name}.`, doc: rec.doc_url });
        continue;
      }
      if (v === undefined || empty(v)) continue;
      for (const [code, message] of checkVal(p, v)) errors.push({ code, node: label, node_type: ntype, parameter: p.name, message, doc: rec.doc_url });
    }
    for (const [k, v] of Object.entries(n.parameters || {}))
      if (/api[_-]?key|token|password|secret|private[_-]?key/i.test(k) && typeof v === "string" && v.trim())
        errors.push({ code: "secret_in_parameters", node: label, parameter: k, message: `'${k}' holds a literal value; secrets belong in a credential.` });
  }
  for (const [src, outs] of Object.entries(wf.connections || {})) {
    if (!names.has(src)) errors.push({ code: "connection_unknown_source", message: `connections reference unknown node '${src}'.` });
    for (const branches of Object.values(outs || {}))
      for (const b of branches || [])
        for (const t of b || [])
          if (!names.has(t.node)) errors.push({ code: "connection_unknown_target", message: `'${src}' connects to unknown node '${t.node}'.` });
  }
  const connected = new Set(Object.keys(wf.connections || {}));
  for (const n of list) {
    if (n.type === "n8n-nodes-base.stickyNote") continue;
    const tg = Object.values(wf.connections?.[n.name] || {}).flat(2).map((t) => t.node);
    if (!connected.has(n.name) && !tg.length && list.length > 1) warnings.push({ code: "orphan_node", node: n.name, message: "node is not connected to anything." });
  }
  if (!trig) warnings.push({ code: "no_trigger", message: "no trigger node found; the workflow cannot start on its own." });
  return {
    valid: !errors.length, errors, warnings,
    stats: { nodes: list.length, errors: errors.length, warnings: warnings.length },
    checked: { structure: true, node_types: true, versions: true, required_parameters: true, types_and_enums: true, connections: true, secrets: true, expressions: false },
    summary: errors.length ? `Invalid: ${errors.length} error(s) in ${list.length} node(s).` : `Valid: ${list.length} node(s), ${warnings.length} warning(s).`,
  };
}

const CATS = ["app-node", "trigger-node", "core-node", "cluster-root-node", "cluster-sub-node"];
const TOOLS = [
  { name: "search_operations", description: "Find which n8n node performs an action. Hybrid ranking over node names, aliases and operation names; returns internal resource/operation values, a confidence and the reason.", inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer", default: 8 }, category: { type: "string", enum: CATS }, trigger_only: { type: "boolean", default: false }, min_confidence: { type: "number", default: 0.28 } }, required: ["query"] } },
  { name: "search_nodes", description: "Find nodes by name or capability without pinning an operation.", inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer", default: 8 }, category: { type: "string", enum: CATS }, min_confidence: { type: "number", default: 0.28 } }, required: ["query"] } },
  { name: "get_node", description: "Read one node record: identity, versions, credential types, operations. sections adds operations, schema, params, events or issues.", inputSchema: { type: "object", properties: { node: { type: "string" }, sections: { type: "array", items: { type: "string", enum: ["operations", "schema", "params", "events", "issues"] } } }, required: ["node"] } },
  { name: "get_operation", description: "Parameters and options for one operation of a node.", inputSchema: { type: "object", properties: { node: { type: "string" }, operation: { type: "string" } }, required: ["node", "operation"] } },
  { name: "list_triggers", description: "List trigger nodes — how a workflow can start.", inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer", default: 50 } } } },
  { name: "resolve_enum", description: "Translate a display label into the internal value workflow JSON needs ('Append Row' → 'append').", inputSchema: { type: "object", properties: { node: { type: "string" }, label: { type: "string" } }, required: ["node"] } },
  { name: "validate_workflow", description: "Schema-aware validation: required parameters (visibility-aware), types, enum values, typeVersion support, connections, duplicate names, secrets in parameters. Expressions are not parsed in this build.", inputSchema: { type: "object", properties: { workflow: { type: ["object", "string"] } }, required: ["workflow"] } },
  { name: "get_reference", description: "Look up one reference entry. kind: expressions, env-vars, releases or breaking-changes.", inputSchema: { type: "object", properties: { kind: { type: "string", enum: ["expressions", "env-vars", "releases", "breaking-changes"] }, name: { type: "string" } }, required: ["kind", "name"] } },
];

async function callTool(name, a) {
  if (name === "search_operations") return search(a.query, { limit: a.limit ?? 8, category: a.category ?? null, triggerOnly: !!a.trigger_only, minC: a.min_confidence ?? 0.28 });
  if (name === "search_nodes") return search(a.query, { limit: a.limit ?? 8, category: a.category ?? null, minC: a.min_confidence ?? 0.28, nodesOnly: true });
  if (name === "list_triggers") {
    const all = (await nodes()).filter((n) => n.trigger), q = tok(a.query || "");
    const rows = (q.length ? all.filter((n) => q.every((t) => tok(`${n.name} ${n.desc}`).includes(t))) : all)
      .slice(0, a.limit ?? 50).map((n) => ({ id: n.id, workflow_type: n.type, name: n.name, type_version: n.tv }));
    return { count: rows.length, triggers: rows };
  }
  if (name === "get_node") {
    let rec = await record(a.node);
    if (!rec) { const f = await search(a.node, { limit: 1 }); if (f.results.length) rec = await record(f.results[0].workflow_type); }
    if (!rec) return { error: `unknown node: ${a.node}` };
    const row = await rowFor(rec.node_type);
    const out = { id: rec.id, name: rec.name, category: rec.category, workflow_type: row?.type || rec.node_type, type_version: rec.type_version ?? null, is_trigger: !!rec.is_trigger, is_ai_tool: !!rec.is_ai_tool, credential_types: rec.credential_types || [], description: rec.description, operation_count: (rec.operations || []).length, operations: (rec.operations || []).map((o) => (o.resource ? `${o.resource} / ${o.operation}` : o.operation)), doc_url: rec.doc_url };
    const s = a.sections || [];
    if (s.includes("operations")) out.operations_detail = rec.operations || [];
    if (s.includes("schema")) out.node_schema = rec.node_schema || null;
    if (s.includes("params")) out.parameters = rec.parameters || [];
    if (s.includes("events")) { out.events = rec.events || []; out.trigger_methods = rec.trigger_methods || []; }
    if (s.includes("issues")) out.common_issues = rec.common_issues || [];
    return out;
  }
  if (name === "get_operation") {
    const rec = await record(a.node);
    if (!rec) return { error: `unknown node: ${a.node}` };
    const want = String(a.operation || "").toLowerCase();
    const m = (rec.operations || []).filter((o) => String(o.operation).toLowerCase() === want || String(o.operation).toLowerCase().includes(want));
    if (!m.length) return { error: `no operation '${a.operation}' on ${rec.name}`, available: (rec.operations || []).map((o) => o.operation) };
    return { node: (await rowFor(rec.node_type))?.type || rec.node_type, matches: m };
  }
  if (name === "resolve_enum") {
    const rec = await record(a.node), row = rec ? await rowFor(rec.node_type) : null;
    const table = await enumTable(row?.type, rec?.node_type, a.node);
    if (!rec && !table) return { error: `unknown node: ${a.node}` };
    const want = nrm(a.label || ""), flat = [];
    if (table) {
      for (const r of table.resources || []) flat.push({ kind: "resource", name: r.name, value: r.value });
      for (const [res, list] of Object.entries(table.operations || {})) for (const o of list) flat.push({ kind: "operation", resource: res, name: o.name, value: o.value });
      for (const x of table.authentication || []) flat.push({ kind: "authentication", name: x.name, value: x.value });
    }
    return { node: row?.type || a.node, matched: want ? flat.filter((f) => nrm(f.name) === want || nrm(f.name).includes(want)) : [], table: { resources: table?.resources || [], operations: table?.operations || {} } };
  }
  if (name === "validate_workflow") return validate(a.workflow);
  if (name === "get_reference") {
    const kinds = ["expressions", "env-vars", "releases", "breaking-changes"];
    if (!kinds.includes(a.kind)) return { error: `kind must be one of ${kinds.join(", ")}` };
    const doc = await get(`knowledge-base/reference/${a.kind}.json`);
    const rows = doc.entries || doc.releases || doc.changes || [];
    const want = String(a.name || "").toLowerCase();
    return rows.find((r) => [r.name, r.version, r.title].some((v) => String(v || "").toLowerCase() === want))
      || rows.find((r) => [r.name, r.version, r.title].some((v) => String(v || "").toLowerCase().includes(want)))
      || { error: `no ${a.kind} entry named ${a.name}` };
  }
  return { error: `unknown tool: ${name}` };
}

const ok = (id, result) => ({ jsonrpc: "2.0", id, result });
const bad = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
function envelope(p, isError = false) {
  const text = typeof p === "string" ? p : JSON.stringify(p, null, 2);
  const out = { content: [{ type: "text", text: text.length > MAXTEXT ? text.slice(0, MAXTEXT) + "\n\n[truncated]" : text }], isError };
  if (!isError && typeof p === "object") out.structuredContent = p;
  return out;
}

async function handle(msg) {
  const { id, method, params = {} } = msg;
  if (method === "initialize") return ok(id, {
    protocolVersion: params.protocolVersion || PROTO,
    capabilities: { tools: { listChanged: false }, resources: {} },
    serverInfo: INFO,
    instructions: "n8n workflow assistant (Cloudflare Workers build). search_operations finds a node and its internal values; get_node/get_operation give detail; resolve_enum maps labels; validate_workflow checks JSON against real schemas; get_reference covers expressions, env vars, releases and breaking changes. Planning, generation, audit, data-flow and live n8n tools live in the Python build of this server.",
  });
  if (method === "notifications/initialized" || method === "notifications/cancelled") return null;
  if (method === "ping") return ok(id, {});
  if (method === "tools/list") return ok(id, { tools: TOOLS });
  if (method === "tools/call") {
    if (!TOOLS.find((t) => t.name === params.name)) return bad(id, -32602, `unknown tool: ${params.name}`);
    try {
      const p = await callTool(params.name, params.arguments || {});
      return ok(id, envelope(p, Boolean(p && p.error)));
    } catch (e) {
      return ok(id, envelope({ error: `${e.name || "Error"}: ${e.message}` }, true));
    }
  }
  if (method === "resources/list") return ok(id, { resources: [
    { uri: "n8n://guide/agent", name: "AGENT-GUIDE.md", mimeType: "text/markdown" },
    { uri: "n8n://guide/mcp-tools", name: "mcp-tools.md", mimeType: "text/markdown" }] });
  if (method === "resources/read") {
    const map = { "n8n://guide/agent": "knowledge-base/AGENT-GUIDE.md", "n8n://guide/mcp-tools": "docs/mcp-tools.md" };
    const p = map[params.uri || ""];
    if (!p) return bad(id, -32602, `unknown resource: ${params.uri}`);
    return ok(id, { contents: [{ uri: params.uri, mimeType: "text/markdown", text: (await get(p, false)).slice(0, MAXTEXT) }] });
  }
  if (method === "prompts/list") return ok(id, { prompts: [] });
  return bad(id, -32601, `method not found: ${method}`);
}

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      let kb = {};
      try {
        const list = await nodes();
        kb = { nodes: list.length, operations: (await ops()).length, triggers: list.filter((n) => n.trigger).length };
      } catch (e) { kb = { error: e.message }; }
      return Response.json({ server: INFO, protocol: PROTO, transport: "streamable-http", endpoint: "POST /mcp", tools: TOOLS.map((t) => t.name), knowledge_base: kb, data_source: RAW, note: "Read-only subset. The Python build at /server has the full tool set." }, { headers: { "cache-control": "no-store" } });
    }
    if (url.pathname !== "/mcp") return Response.json({ error: "not found", endpoints: ["GET /", "GET /health", "POST /mcp"] }, { status: 404 });
    if (request.method === "GET") return Response.json({ transport: "streamable-http", method: "POST", protocol: PROTO }, { headers: { allow: "POST, GET" } });
    if (request.method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405, headers: { allow: "POST, GET" } });
    let body;
    try { body = await request.json(); } catch { return Response.json(bad(null, -32700, "parse error"), { status: 400 }); }
    if (Array.isArray(body)) {
      const replies = (await Promise.all(body.map((m) => handle(m).catch((e) => bad(m?.id, -32603, String(e)))))).filter(Boolean);
      return replies.length ? Response.json(replies) : new Response(null, { status: 202 });
    }
    try {
      const reply = await handle(body);
      return reply ? Response.json(reply) : new Response(null, { status: 202 });
    } catch (e) {
      return Response.json(bad(body?.id, -32603, `${e.name || "Error"}: ${e.message}`), { status: 500 });
    }
  },
};
