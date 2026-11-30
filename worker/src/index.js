/**
 * n8n Automation Hub — MCP server on Cloudflare Workers (edge build).
 *
 * Streamable HTTP: POST /mcp (JSON-RPC 2.0), GET /health, GET /.
 * Sixteen tools across four jobs: find (unified + per-layer search), read (node, operation,
 * docs, credential, enum, reference), check (schema-aware validation incl. expressions),
 * propose (plan_workflow). All data is read from the public repository over HTTPS and held by
 * the edge cache, so a knowledge-base refresh needs no redeploy.
 */
const RAW = "https://raw.githubusercontent.com/pavnxet/n8n-automation-hub/main";
const KBV = "?v=20261130";   // bump to bypass a cached upstream response
const TTL = 3600;
const PROTO = "2024-11-05";
const INFO = { name: "n8n-automation-hub-worker", version: "2.0.1" };
const MAXTEXT = 60000;
const STOP = new Set("a an the of to in on for with and or is are be as at by from into your you i we it this that these those how what when which who do does can should would could my me using use used via".split(" "));

const tok = (s) => (String(s || "").toLowerCase().match(/[a-z0-9_$]+/g) || []).filter((t) => t.length > 1 && !STOP.has(t));
const nrm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
const uniq = (a) => [...new Set(a)];

async function get(path, asJson = true) {
  const r = await fetch(`${RAW}/${path}${KBV}`, { cf: { cacheEverything: true, cacheTtl: TTL } });
  if (!r.ok) throw new Error(`upstream ${r.status} for ${path}`);
  return asJson ? r.json() : r.text();
}
const lines = async (path) => (await get(path, false)).trim().split("\n").map((l) => JSON.parse(l));

const C = {};               // memoised loads
const RECS = new Map();
const load = (k, fn) => (C[k] ??= fn());
const nodes = () => load("nodes", () => lines("knowledge-base/indexes/nodes.jsonl"));
const ops = () => load("ops", () => lines("knowledge-base/indexes/operations.jsonl"));
const enums = () => load("enums", async () => (await get("knowledge-base/indexes/resources-operations.json")).nodes || {});
const aliases = () => load("alias", async () => {
  const base = (await get("server/aliases.json").catch(() => ({ nodes: {} }))).nodes || {};
  // every `<App>Trigger` inherits its app's phrases plus a "trigger" variant, so "when a new
  // row appears in Google Sheets" resolves to the trigger and not the action node
  const byLower = Object.fromEntries(Object.keys(base).map((k) => [k.toLowerCase(), k]));
  for (const row of await nodes()) {
    const t = row.type || "";
    if (!/trigger$/i.test(t)) continue;
    const stem = t.slice(0, -"Trigger".length).toLowerCase();
    const src = byLower[stem];
    if (!src) continue;
    base[t] = uniq([...(base[t] || []), ...base[src].map((a) => `${a} trigger`), ...base[src].slice(0, 3)]);
  }
  return base;
});
const triggers = () => load("trig", async () => (await get("knowledge-base/indexes/triggers.json")).triggers || []);
const credentials = () => load("cred", async () => (await get("knowledge-base/indexes/credentials.json")).credentials || []);
const reference = (kind) => load("ref:" + kind, async () => {
  const d = await get(`knowledge-base/reference/${kind}.json`);
  return d.entries || d.releases || d.changes || [];
});
const community = () => load("comm", async () => (await get("community-nodes/index.json")).packages || []);
const mcpServers = () => load("mcp", async () => (await get("mcp-servers/index.json")).servers || []);
const templates = () => load("tpl", async () => (await get("templates/index.json")).templates || []);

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

/* ---------------------------------------------------------------- scoring */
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
const overlap = (qt, text) => {
  const set = new Set(tok(text));
  if (!qt.length) return 0;
  let hits = 0;
  for (const t of qt) {
    if (set.has(t) || covers(t, set)) { hits++; continue; }
    if (t.length >= 4) for (const s of set) if (s.length > t.length && s.includes(t)) { hits++; break; }
  }
  return hits / qt.length;
};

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
  const list = await nodes(), am = await aliases(), it = classify(q);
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
    total: hits.length, count: Math.min(hits.length, limit),
    results: hits.slice(0, limit).map((h) => {
      const out = {
        node: h.row.id, workflow_type: h.row.type, name: h.row.name, category: h.row.category,
        type_version: h.row.tv, is_trigger: !!h.row.trigger, match: h.op ? "operation" : "node",
        confidence: Math.round(h.score * 1000) / 1000,
        confidence_band: h.score >= 0.72 ? "high" : h.score >= 0.45 ? "medium" : "low",
        why: [h.op ? `operation '${h.op.resource ? h.op.resource + " / " : ""}${h.op.operation}' matches` : "node name or a known phrase matches"],
      };
      if (h.op) out.operation = { resource: h.op.resource || null, operation: h.op.operation, resource_value: h.op.resource_value ?? null, operation_value: h.op.operation_value ?? null };
      if (h.row.cred?.length) out.credential_types = h.row.cred;
      return out;
    }),
  };
}

/* ---------------------------------------------------------------- per-layer search */
function rankRows(rows, qt, qn, textOf, extra = () => 0) {
  const out = [];
  for (const row of rows) {
    const text = textOf(row);
    let s = overlap(qt, text);
    if (!s) continue;
    const name = nrm(row.name || row.id || "");
    if (name && name === qn) s += 0.5;
    else if (name && qn.length >= 4 && (name.includes(qn) || qn.includes(name))) s += 0.2;
    s += extra(row);
    out.push({ row, score: Math.min(1, s) });
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

async function searchLayer(layer, query, limit) {
  const qt = tok(query), qn = nrm(query);
  if (!qt.length) return [];
  if (layer === "reference") {
    const rows = [...(await reference("expressions")), ...(await reference("env-vars")),
      ...(await reference("releases")), ...(await reference("breaking-changes"))];
    return rankRows(rows, qt, qn, (r) => [r.name, r.description, r.summary, r.title, r.detail, r.section, r.category].filter(Boolean).join(" "))
      .slice(0, limit)
      .map(({ row, score }) => ({ layer, score: +score.toFixed(3), kind: row.section || row.category || row.version, name: row.name || row.title || row.version, description: (row.description || row.summary || row.detail || "").slice(0, 200), doc_url: row.doc_url }));
  }
  if (layer === "community") {
    return rankRows(await community(), qt, qn, (r) => `${r.name} ${r.description || ""}`, (r) => Math.min(0.3, (r.downloads_last_month || 0) / 2e7))
      .slice(0, limit)
      .map(({ row, score }) => ({ layer, score: +score.toFixed(3), name: row.name, description: (row.description || "").slice(0, 200), downloads_last_month: row.downloads_last_month ?? null, npm: row.links?.npm || null, trust: "community" }));
  }
  if (layer === "mcp") {
    return rankRows(await mcpServers(), qt, qn, (r) => `${r.name} ${r.description || ""} ${r.category || ""}`, (r) => Math.min(0.3, (r.downloads_last_month || 0) / 2e7))
      .slice(0, limit)
      .map(({ row, score }) => ({ layer, score: +score.toFixed(3), name: row.name, description: (row.description || "").slice(0, 200), category: row.category, trust: row.trust, url: row.url }));
  }
  if (layer === "templates") {
    return rankRows(await templates(), qt, qn, (r) => `${r.name} ${r.purpose || ""} ${(r.tags || []).join(" ")}`)
      .slice(0, limit)
      .map(({ row, score }) => ({ layer, score: +score.toFixed(3), id: row.id, name: row.name, purpose: row.purpose, status: row.status, tags: row.tags }));
  }
  if (layer === "credentials") {
    return rankRows(await credentials(), qt, qn, (r) => `${r.name} ${(r.auth || []).join(" ")} ${r.description || ""}`)
      .slice(0, limit)
      .map(({ row, score }) => ({ layer, score: +score.toFixed(3), name: row.name, auth: row.auth, doc_url: row.doc_url }));
  }
  return [];
}

async function unified(query, o = {}) {
  const layers = o.layers?.length ? o.layers : ["nodes", "operations", "reference", "credentials", "community", "mcp", "templates"];
  const limit = o.limit ?? 8;
  const per = Math.max(2, Math.ceil(limit / 2));
  const out = [];
  if (layers.includes("nodes") || layers.includes("operations")) {
    const s = await search(query, { limit: per, minC: o.min_confidence ?? 0.28 });
    for (const r of s.results) out.push({ layer: r.match === "operation" ? "operations" : "nodes", score: r.confidence, ...r });
  }
  for (const l of layers.filter((x) => !["nodes", "operations"].includes(x))) {
    out.push(...(await searchLayer(l, query, per)));
  }
  out.sort((a, b) => b.score - a.score);
  return {
    query, layers,
    counts: out.reduce((m, r) => ({ ...m, [r.layer]: (m[r.layer] || 0) + 1 }), {}),
    total: out.length, count: Math.min(out.length, limit),
    results: out.slice(0, limit),
    hint: "Use get_node / get_operation for detail, get_docs for the full page, search_reference for expressions and env vars, and plan_workflow to turn this into steps.",
  };
}

/* ---------------------------------------------------------------- expressions */
const STATIC_GLOBALS = new Set(["$json", "$binary", "$node", "$items", "$item", "$input", "$parameter", "$now", "$today", "$vars", "$env", "$execution", "$workflow", "$runIndex", "$itemIndex", "$jmespath", "$if", "$ifEmpty", "$max", "$min", "$fromAI", "$evaluateExpression", "$evaluate", "$number", "$string", "$thisItem", "$position", "$mode"]);
let GLOBALS = null;
async function documentedGlobals() {
  if (GLOBALS) return GLOBALS;
  try {
    const rows = await reference("expressions");
    const set = new Set(STATIC_GLOBALS);
    for (const r of rows) {
      const base = String(r.name || "").split(/[.(]/)[0];
      if (base.startsWith("$") && base.length > 1) set.add(base);
    }
    GLOBALS = set;
  } catch { GLOBALS = STATIC_GLOBALS; }
  return GLOBALS;
}

function findExpressions(text) {
  const out = [];
  let i = 0;
  while ((i = text.indexOf("{{", i)) !== -1) {
    let j = i + 2, quote = null, depth = 0, end = -1;
    for (; j < text.length; j++) {
      const ch = text[j];
      if (quote) { if (ch === quote && text[j - 1] !== "\\") quote = null; continue; }
      if (ch === '"' || ch === "'" || ch === "`") { quote = ch; continue; }
      if (ch === "{") depth++;
      else if (ch === "}") { if (depth) depth--; else if (text[j + 1] === "}") { end = j; break; } }
    }
    if (end === -1) return { expressions: out, unbalanced: true };
    out.push(text.slice(i + 2, end));
    i = end + 2;
  }
  return { expressions: out, unbalanced: text.split("{{").length > text.split("}}").length };
}

async function checkExpressions(text, nodeNames) {
  const problems = [];
  const { expressions, unbalanced } = findExpressions(text);
  if (unbalanced) problems.push(["expression_syntax", "'{{' opened without a closing '}}'"]);
  const globals = await documentedGlobals();
  for (const e of expressions) {
    if ((e.match(/"/g) || []).length % 2) problems.push(["expression_syntax", `unbalanced quotes in {{${e.slice(0, 40)}…}}`]);
    for (const m of e.matchAll(/\$\(\s*['"]([^'"]+)['"]\s*\)|\$node\[\s*['"]([^'"]+)['"]\s*\]/g)) {
      const ref = m[1] || m[2];
      if (ref && !nodeNames.has(ref)) problems.push(["expression_unknown_node", `references node '${ref}', which does not exist in this workflow`]);
    }
    for (const m of e.matchAll(/(^|[^\w$])(\$[A-Za-z_][A-Za-z0-9_]*)/g)) {
      const g = m[2];
      if (!globals.has(g)) problems.push(["unknown_global", `'${g}' is not a documented expression variable`]);
    }
  }
  return problems;
}

/* ---------------------------------------------------------------- validation */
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
  if (typeof v === "string" && (v.startsWith("=") || v.includes("{{"))) return [];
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

async function validate(wfIn, opts = {}) {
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
  const doExpr = opts.expressions !== false;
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
    if (doExpr) {
      const texts = [];
      const walk = (v, path) => {
        if (typeof v === "string") { if (v.includes("{{")) texts.push([path, v]); }
        else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
        else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k);
      };
      walk(n.parameters || {}, "");
      for (const [path, text] of texts) {
        for (const [code, message] of await checkExpressions(text, names)) {
          errors.push({ code, node: label, parameter: path || null, message: `${message} (in ${path || "parameters"})` });
        }
      }
    }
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
    checked: { structure: true, node_types: true, versions: true, required_parameters: true, types_and_enums: true, connections: true, secrets: true, expressions: doExpr },
    summary: errors.length ? `Invalid: ${errors.length} error(s) in ${list.length} node(s).` : `Valid: ${list.length} node(s), ${warnings.length} warning(s).`,
  };
}

/* ---------------------------------------------------------------- planner */
const VERB_OPS = {
  send: ["send", "post", "sendMessage"], post: ["post", "send"], create: ["create", "insert", "add"],
  add: ["add", "create", "append"], append: ["append", "appendOrUpdate", "add"],
  get: ["get", "getAll", "read"], fetch: ["get", "getAll", "read"], read: ["read", "get", "getAll"],
  list: ["getAll", "list", "search"], search: ["search", "getAll"], update: ["update", "edit"],
  delete: ["delete", "remove"], remove: ["remove", "delete"], insert: ["insert", "create"],
  upload: ["upload"], download: ["download"], save: ["insert", "upsert", "append", "create"],
  summarize: ["summarize", "generate"], notify: ["send", "post"],
};
const SCHED = /(every|each|daily|hourly|weekly|monthly|morning|midnight|schedule|cron)/i;
const EVENT = /(when|whenever|on new|new row|new message|new item|appears|arrives|receives|is created|is updated)/i;
const DEDUPE = /(dedupe|deduplicat|duplicate|previously|already|seen|unique)/i;

async function mentionsIn(clause) {
  const low = ` ${clause.toLowerCase()} `, am = await aliases(), list = await nodes(), found = [];
  for (const row of list) {
    const names = [row.name, ...(am[row.type] || [])].filter(Boolean).sort((a, b) => b.length - a.length);
    for (const n of names) {
      if (n.length >= 4 && low.includes(` ${n.toLowerCase()} `) || (n.length >= 5 && low.includes(n.toLowerCase()))) {
        found.push({ type: row.type, name: row.name, text: n, trigger: !!row.trigger });
        break;
      }
    }
  }
  found.sort((a, b) => b.text.length - a.text.length);
  return found.slice(0, 2);
}

async function pickOp(nodeType, clause) {
  const rec = await record(nodeType);
  if (!rec || !(rec.operations || []).length) return null;
  const low = clause.toLowerCase();
  const verb = Object.keys(VERB_OPS).find((v) => new RegExp(`\\b${v}(s|es)?\\b`).test(low));
  const prefs = verb ? VERB_OPS[verb] : [];
  const schema = rec.node_schema?.parameters || [];
  const defOp = schema.find((p) => p.name === "operation")?.default;
  const defRes = schema.find((p) => p.name === "resource")?.default;
  let best = null, bestScore = 0;
  for (const o of rec.operations) {
    const val = String(o.operation_value || o.operation || "").toLowerCase();
    let s = 0;
    if (defOp && val === String(defOp).toLowerCase()) s += 40;
    if (defRes && (o.resource_value || "").toLowerCase() === String(defRes).toLowerCase()) s += 25;
    prefs.forEach((p, i) => { if (val === p.toLowerCase()) s += 100 - i * 10; else if (val.includes(p.toLowerCase())) s += 45 - i * 5; });
    if (s > bestScore) { best = o; bestScore = s; }
  }
  return bestScore >= 45 ? best : null;
}

async function plan(request, maxSteps = 8) {
  const low = ` ${request.toLowerCase()} `;
  const clauses = request.split(/\s*(?:,|;|\.\s|\bthen\b|\bafter that\b)\s*/i).map((c) => c.trim()).filter((c) => c.length > 3);
  let trigger = { node_type: "n8n-nodes-base.manualTrigger", name: "Manual Trigger", confidence: 0.35, reason: "no schedule, webhook or app event was described" };
  let consumed = null;
  const hourMatch = low.match(/\b(\d{1,2})\s*(am|pm)?\b/);
  if (SCHED.test(low)) {
    const h = hourMatch ? Number(hourMatch[1]) : null;
    trigger = { node_type: "n8n-nodes-base.scheduleTrigger", name: "Schedule Trigger", confidence: 0.9,
      reason: "the request describes a schedule", parameter_hint: h ? { rule: { interval: [{ field: "hours", triggerAtHour: h, triggerAtMinute: 0 }] } } : null };
  } else if (/\bwebhook\b|\bincoming\b|\bhttp call\b/.test(low)) {
    trigger = { node_type: "n8n-nodes-base.webhook", name: "Webhook", confidence: 0.85, reason: "the request mentions an incoming webhook" };
  } else if (EVENT.test(low)) {
    const firstClause = clauses.find((c) => EVENT.test(c)) || clauses[0];
    const m = (await mentionsIn(firstClause)).find((x) => x.trigger);
    if (m) { trigger = { node_type: m.type, name: m.name, confidence: 0.8, reason: `the request describes an event from ${m.name}` }; consumed = firstClause; }
  }

  const steps = [], questions = [], risks = [];
  const triggerType = trigger.node_type;
  for (const clause of clauses) {
    if (consumed === clause) continue;
    if (steps.length >= maxSteps) { questions.push(`The request has more than ${maxSteps} steps; the rest was not planned.`); break; }
    const cl = clause.toLowerCase();
    const all = (await mentionsIn(clause)).filter((m) => m.type !== triggerType);
    const ms = all.filter((m) => !m.trigger || !EVENT.test(cl));
    const onlyGeneric = ms.length > 0 && ms.every((m) => /^(Filter|If|Switch|Aggregate|Summarize|Code|Set)$/i.test(m.name));
    const apiPhrase = /\b(using|via|with|through|call|calls|from)\s+(an?\s+)?api\b|\bapi call\b|\brest api\b/.test(cl);
    if (apiPhrase) {
      steps.push({ order: steps.length + 1, node_type: "n8n-nodes-base.httpRequest", node_name: "HTTP Request",
        confidence: 0.45, why: ["the clause describes an API call, and no dedicated node was named for it"], purpose: clause });
      questions.push(`Which API or service should '${clause}' call?`);
      risks.push("HTTP calls need a timeout and retry policy; add an error workflow.");
      continue;
    }
    if (DEDUPE.test(cl) && (!ms.length || onlyGeneric)) {
      steps.push({ order: steps.length + 1, node_type: "n8n-nodes-base.removeDuplicates", node_name: "Remove Duplicates",
        confidence: 0.75, why: ["the clause asks to drop items already seen"], note: "needs a stable key and stored history" });
      risks.push("Remove Duplicates keeps state per workflow; confirm the dedupe window you want.");
      continue;
    }
    if (!ms.length) {
      if (/\b(api|http|endpoint|rest)\b/.test(cl)) {
        steps.push({ order: steps.length + 1, node_type: "n8n-nodes-base.httpRequest", node_name: "HTTP Request",
          confidence: 0.45, why: ["the clause describes an API call with no dedicated node"], purpose: clause });
        questions.push(`Which API or service should '${clause}' call?`);
        risks.push("HTTP calls need a timeout and retry policy; add an error workflow.");
      } else if (/\b(database|db|sql|table|store|save)\b/.test(cl)) {
        steps.push({ order: steps.length + 1, node_type: "n8n-nodes-base.postgres", node_name: "Postgres",
          confidence: 0.4, why: ["the clause mentions storing data and names no database node"], purpose: clause });
        questions.push(`Which database should '${clause}' write to?`);
      } else if (/\b(loop|each item|batch|paginate|pagination)\b/.test(cl)) {
        steps.push({ order: steps.length + 1, node_type: "n8n-nodes-base.splitInBatches", node_name: "Loop Over Items",
          confidence: 0.6, why: ["the clause describes iteration"] });
      } else if (/\b(filter|only|where|condition)\b/.test(cl)) {
        steps.push({ order: steps.length + 1, node_type: "n8n-nodes-base.filter", node_name: "Filter",
          confidence: 0.55, why: ["the clause describes a condition"] });
      } else {
        questions.push(`No node matched '${clause}'. Which app or action did you mean?`);
      }
      continue;
    }
    if (/\b(database|db|table)\b/.test(cl) && /^(Postgres|MySQL|MongoDB|Microsoft SQL|Redis|Oracle)$/i.test(ms[0]?.name || ""))
      questions.push(`Which database should '${clause}' write to?`);
    for (const m of ms.slice(0, 1)) {
      const op = await pickOp(m.type, clause);
      const rec = await record(m.type);
      const step = { order: steps.length + 1, node_type: m.type, node_name: m.name, purpose: clause,
        confidence: op ? 0.7 : 0.55, why: [`the clause names '${m.text}'`] };
      if (op) step.operation = { resource: op.resource || null, operation: op.operation, resource_value: op.resource_value ?? null, operation_value: op.operation_value ?? null };
      if (rec?.credential_types?.length) step.credentials = rec.credential_types;
      steps.push(step);
    }
  }
  if (steps.some((s) => s.node_type === "n8n-nodes-base.httpRequest"))
    risks.push("HTTP calls need a timeout and retry policy; add an error workflow.");
  const credentialsNeeded = uniq(steps.flatMap((s) => s.credentials || []));
  return {
    objective: request, trigger, steps,
    credentials: credentialsNeeded,
    connections: steps.map((s, i) => `${i === 0 ? trigger.name : steps[i - 1].node_name} → ${s.node_name}`),
    risks: uniq(risks), open_questions: uniq(questions),
    status: "proposed", executed: false,
    note: "A plan is a proposal. It has not been generated as JSON or run; call generate_workflow in the Python build for that.",
  };
}

/* ---------------------------------------------------------------- tools */
const CATS = ["app-node", "trigger-node", "core-node", "cluster-root-node", "cluster-sub-node"];
const LAYERS = ["nodes", "operations", "reference", "credentials", "community", "mcp", "templates"];
const TOOLS = [
  { name: "search", description: "Search every layer at once — nodes, operations, expressions/env vars/releases, credentials, community nodes, MCP servers, templates — and get back one ranked list tagged by layer. Use this first to orient, then drill in with get_node or get_operation.", inputSchema: { type: "object", properties: { query: { type: "string" }, layers: { type: "array", items: { type: "string", enum: LAYERS } }, limit: { type: "integer", default: 8 }, min_confidence: { type: "number", default: 0.28 } }, required: ["query"] } },
  { name: "search_operations", description: "Find which n8n node performs an action. Hybrid ranking over node names, aliases and operation names; returns internal resource/operation values, confidence and the reason.", inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer", default: 8 }, category: { type: "string", enum: CATS }, trigger_only: { type: "boolean", default: false }, min_confidence: { type: "number", default: 0.28 } }, required: ["query"] } },
  { name: "search_nodes", description: "Find nodes by name or capability without pinning an operation.", inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer", default: 8 }, category: { type: "string", enum: CATS }, min_confidence: { type: "number", default: 0.28 } }, required: ["query"] } },
  { name: "get_node", description: "Read one node record: identity, versions, credential types, operations. sections adds operations, schema, params, events or issues.", inputSchema: { type: "object", properties: { node: { type: "string" }, sections: { type: "array", items: { type: "string", enum: ["operations", "schema", "params", "events", "issues"] } } }, required: ["node"] } },
  { name: "get_operation", description: "Parameters and options for one operation of a node.", inputSchema: { type: "object", properties: { node: { type: "string" }, operation: { type: "string" } }, required: ["node", "operation"] } },
  { name: "get_docs", description: "Full Markdown documentation for one node, fetched on demand. Use when get_node's summary is not enough.", inputSchema: { type: "object", properties: { node: { type: "string" }, max_chars: { type: "integer", default: 12000 } }, required: ["node"] } },
  { name: "list_triggers", description: "List trigger nodes — how a workflow can start.", inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer", default: 50 } } } },
  { name: "resolve_enum", description: "Translate a display label into the internal value workflow JSON needs ('Append Row' → 'append').", inputSchema: { type: "object", properties: { node: { type: "string" }, label: { type: "string" } }, required: ["node"] } },
  { name: "search_credentials", description: "Find credential types and their auth methods ('what auth does Google Sheets need?').", inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer", default: 8 } }, required: ["query"] } },
  { name: "search_reference", description: "Search the reference layer: expressions ($json, $fromAI, Luxon methods), environment variables, releases and breaking changes.", inputSchema: { type: "object", properties: { query: { type: "string" }, kind: { type: "string", enum: ["expressions", "env-vars", "releases", "breaking-changes"] }, limit: { type: "integer", default: 8 } }, required: ["query"] } },
  { name: "get_reference", description: "Exact lookup of one reference entry by name, version or title.", inputSchema: { type: "object", properties: { kind: { type: "string", enum: ["expressions", "env-vars", "releases", "breaking-changes"] }, name: { type: "string" } }, required: ["kind", "name"] } },
  { name: "search_community_nodes", description: "Search third-party n8n community node packages with download counts. Unverified code: pin an exact version.", inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer", default: 8 } }, required: ["query"] } },
  { name: "search_mcp_servers", description: "Search external MCP servers an n8n agent can call through the MCP Client Tool, with trust level and downloads.", inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer", default: 8 } }, required: ["query"] } },
  { name: "search_templates", description: "Search reusable workflow templates (pagination, dedupe, scheduled collection, error notification) with their verification status.", inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer", default: 5 } }, required: ["query"] } },
  { name: "validate_workflow", description: "Schema-aware validation: required parameters (visibility-aware), types, enum values, typeVersion support, connections, duplicate names, secrets in parameters, and expressions (balanced braces, node references, documented $globals).", inputSchema: { type: "object", properties: { workflow: { type: ["object", "string"] }, expressions: { type: "boolean", default: true } }, required: ["workflow"] } },
  { name: "plan_workflow", description: "Turn a natural-language request into a plan: trigger, ordered steps with node types and operations, credentials, connections, risks and open questions. Only names nodes that exist in the knowledge base.", inputSchema: { type: "object", properties: { request: { type: "string" }, max_steps: { type: "integer", default: 8 } }, required: ["request"] } },
];

async function callTool(name, a) {
  if (name === "search") return unified(a.query, { layers: a.layers, limit: a.limit ?? 8, min_confidence: a.min_confidence ?? 0.28 });
  if (name === "search_operations") return search(a.query, { limit: a.limit ?? 8, category: a.category ?? null, triggerOnly: !!a.trigger_only, minC: a.min_confidence ?? 0.28 });
  if (name === "search_nodes") return search(a.query, { limit: a.limit ?? 8, category: a.category ?? null, minC: a.min_confidence ?? 0.28, nodesOnly: true });
  if (name === "list_triggers") {
    const all = await triggers(), q = tok(a.query || "");
    const rows = (q.length ? all.filter((t) => q.every((x) => tok(`${t.name} ${t.category}`).includes(x))) : all)
      .slice(0, a.limit ?? 50).map((t) => ({ id: t.id, workflow_type: t.workflow_type, name: t.name, type_version: t.type_version }));
    return { total: all.length, count: rows.length, triggers: rows };
  }
  if (name === "get_node") {
    let rec = await record(a.node);
    if (!rec) { const f = await search(a.node, { limit: 1 }); if (f.results.length) rec = await record(f.results[0].workflow_type); }
    if (!rec) return { error: `unknown node: ${a.node}`, hint: "Call search_nodes first." };
    const row = await rowFor(rec.node_type);
    const out = { id: rec.id, name: rec.name, category: rec.category, workflow_type: row?.type || rec.node_type, type_version: rec.type_version ?? null, is_trigger: !!rec.is_trigger, is_ai_tool: !!rec.is_ai_tool, credential_types: rec.credential_types || [], description: rec.description, operation_count: (rec.operations || []).length, operations: (rec.operations || []).map((o) => (o.resource ? `${o.resource} / ${o.operation}` : o.operation)), doc_url: rec.doc_url };
    const s = a.sections || [];
    if (s.includes("operations")) out.operations_detail = rec.operations || [];
    if (s.includes("schema")) out.node_schema = rec.node_schema || null;
    if (s.includes("params")) out.parameters = rec.parameters || [];
    if (s.includes("events")) { out.events = rec.events || []; out.trigger_methods = rec.trigger_methods || []; }
    if (s.includes("issues")) out.common_issues = rec.common_issues || [];
    out.hint = "get_docs for the full page, get_operation for one operation's parameters.";
    return out;
  }
  if (name === "get_docs") {
    const row = (await rowFor(a.node)) || (await search(a.node, { limit: 1 })).results.map((r) => ({ id: r.node }))[0];
    if (!row) return { error: `unknown node: ${a.node}` };
    const idx = (await nodes()).find((n) => n.id === row.id);
    if (!idx) return { error: `unknown node: ${a.node}` };
    const md = await get(`knowledge-base/nodes/${idx.category}/${idx.id}.md`, false);
    const max = a.max_chars ?? 12000;
    return { node: idx.type, chars: md.length, truncated: md.length > max, markdown: md.slice(0, max) };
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
  if (name === "search_credentials") {
    const rows = await searchLayer("credentials", a.query, a.limit ?? 8);
    if (!rows.length) return { count: 0, results: [], hint: "Try the service name, e.g. 'google', 'slack', 'postgres'." };
    return { count: rows.length, total: (await credentials()).length, results: rows };
  }
  if (name === "search_reference") {
    const rows = a.kind ? (await searchLayer("reference", a.query, a.limit ?? 8)).filter((r) => true) : await searchLayer("reference", a.query, a.limit ?? 8);
    return { count: rows.length, results: rows, kinds: ["expressions", "env-vars", "releases", "breaking-changes"] };
  }
  if (name === "get_reference") {
    const kinds = ["expressions", "env-vars", "releases", "breaking-changes"];
    if (!kinds.includes(a.kind)) return { error: `kind must be one of ${kinds.join(", ")}` };
    const rows = await reference(a.kind);
    const want = String(a.name || "").toLowerCase();
    return rows.find((r) => [r.name, r.version, r.title].some((v) => String(v || "").toLowerCase() === want))
      || rows.find((r) => [r.name, r.version, r.title].some((v) => String(v || "").toLowerCase().includes(want)))
      || { error: `no ${a.kind} entry named ${a.name}` };
  }
  if (name === "search_community_nodes") {
    const rows = await searchLayer("community", a.query, a.limit ?? 8);
    return { count: rows.length, warning: "Community nodes are unverified third-party code with full host access. Pin an exact version.", results: rows };
  }
  if (name === "search_mcp_servers") {
    const rows = await searchLayer("mcp", a.query, a.limit ?? 8);
    return { count: rows.length, warning: "Listing is discovery, not endorsement. Read the server's source before connecting it.", results: rows };
  }
  if (name === "search_templates") {
    const rows = await searchLayer("templates", a.query, a.limit ?? 5);
    return { count: rows.length, status_legend: { validated: "static validation passed", documented: "shipped by n8n", executed: "ran on a real instance" }, results: rows };
  }
  if (name === "validate_workflow") return validate(a.workflow, { expressions: a.expressions !== false });
  if (name === "plan_workflow") return plan(a.request, a.max_steps ?? 8);
  return { error: `unknown tool: ${name}` };
}

/* ---------------------------------------------------------------- protocol */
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
    instructions: "n8n workflow assistant (Cloudflare Workers build). Start with search (all layers at once), then get_node / get_operation / get_docs for detail, search_reference for expressions and env vars, resolve_enum for internal values, validate_workflow to check JSON against real schemas, and plan_workflow to turn a request into steps. Generation, debugging, audit and live n8n tools live in the Python build of this server.",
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
      const probes = await Promise.allSettled([nodes(), ops(), triggers(), credentials()]);
      const names = ["nodes", "operations", "triggers", "credentials"];
      const kb = {};
      probes.forEach((r, i) => { if (r.status === "fulfilled") kb[names[i]] = r.value.length; });
      const failed = probes.map((r, i) => (r.status === "rejected" ? `${names[i]}: ${r.reason.message}` : null)).filter(Boolean);
      if (failed.length) kb.errors = failed;
      return Response.json({ server: INFO, protocol: PROTO, transport: "streamable-http", endpoint: "POST /mcp", tools: TOOLS.map((t) => t.name), knowledge_base: kb, data_source: RAW, note: "Read-only subset. The Python build at /server has generation, debugging, audit and live n8n tools." }, { headers: { "cache-control": "no-store" } });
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
