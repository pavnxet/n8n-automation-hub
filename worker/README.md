# Worker build (Cloudflare)

The same knowledge base, served from the edge over **Streamable HTTP** instead of stdio.

```
GET  /            liveness + tool list + knowledge-base counts
GET  /health      same, for probes
POST /mcp         JSON-RPC 2.0 (MCP): initialize, tools/list, tools/call, resources/*
```

Live at **https://n8n-automation-hub-mcp.0019.workers.dev** (script `n8n-automation-hub-mcp`,
account `4c4f3b018032e29c5c8c954dfed03e2d`).

---

## What it is, honestly

A **subset** of `../server`. Eight tools, chosen because they are the ones that need no state and
no Python:

| Tool | Ported | Notes |
|---|---|---|
| `search_operations` | yes | same hybrid ranking: exact name → aliases → token coverage → operation name/precision |
| `search_nodes` | yes | node-level results only |
| `get_node` | yes | summary, plus `sections` for operations / schema / params / events / issues |
| `get_operation` | yes | parameters and options for one operation |
| `list_triggers` | yes | 107 trigger nodes |
| `resolve_enum` | yes | display label → internal value |
| `validate_workflow` | yes | required parameters (visibility-aware), types, enums, `typeVersion`, connections, duplicate names, secrets |
| `get_reference` | yes | expressions, env vars, releases, breaking changes |

**Not here** — they need the Python modules and stay in `../server`: `plan_workflow`,
`generate_workflow`, `debug_workflow`, `analyze_data_flow`, `audit_workflow`,
`search_community_nodes`, `search_mcp_servers`, and the five live-n8n tools. Expression parsing
inside the validator is also Python-only; `checked.expressions` reports `false` so a caller can
see the gap rather than assume coverage.

---

## Why the data is not bundled

The knowledge base is ~17 MB and a Worker bundle is 3 MB compressed. The Worker instead reads the
committed JSON over HTTPS and lets Cloudflare's edge cache hold it for an hour:

```js
const RAW = "https://raw.githubusercontent.com/pavnxet/n8n-automation-hub/main";
const r = await fetch(`${RAW}/${path}`, { cf: { cacheEverything: true, cacheTtl: 3600 } });
```

Consequences, both ways:

- **Good:** the deploy is ~26 KB, and refreshing the knowledge base needs no redeploy.
- **Cost:** the repository must be **publicly readable**. `raw.githubusercontent.com` returns 404
  for a private repository, and `/health` reports `upstream 404` when that happens. If the repo
  goes private, point `RAW` at a public mirror (a data-only repository works) or move the files
  into R2 and bind the bucket.

---

## Deploying

Through the Cloudflare connector (what was used for the live deployment — the sandbox cannot
reach `api.cloudflare.com`, so `wrangler` cannot run here):

```
CLOUDFLARE_DEPLOY_WORKER_SCRIPT(
  account_id      = "<account id>",
  script_name     = "n8n-automation-hub-mcp",
  script_content  = <contents of src/index.js>,
  compatibility_date = "2026-11-01")
CLOUDFLARE_UPDATE_WORKER_SCRIPT_SUBDOMAIN(account_id, script_name, enabled=true)
```

From a machine with network access, `wrangler` does the same:

```bash
cd worker && npx wrangler deploy          # reads wrangler.toml
```

---

## Testing

```bash
node worker/test.mjs      # 22 checks: protocol, the three original search regressions,
                          # operation values, enum labels, the missing-URL validation case
```

The harness shims `fetch` to read the repository's own files, so it runs offline and asserts the
same behaviours as `server/test_server.py` for the tools that were ported.

---

## Client configuration

```json
{
  "mcpServers": {
    "n8n-hub-edge": {
      "type": "http",
      "url": "https://n8n-automation-hub-mcp.0019.workers.dev/mcp"
    }
  }
}
```

n8n's **MCP Client Tool** node takes the same URL. Nothing is authenticated: the endpoint is
read-only and returns public documentation data only. Add a Cloudflare Access policy if you want
it restricted.
