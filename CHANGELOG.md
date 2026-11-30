# Changelog

All notable changes to this repository. Format follows [Keep a Changelog](https://keepachangelog.com/),
versioning follows [Semantic Versioning](https://semver.org/).

---

## [1.7.1] — 2026-11-30

Two edge-build fixes found by deploying it.

### Fixed

- **`.gitignore` hid a data file.** The secret guard lists `credentials.json`, which also matched
  the generated `knowledge-base/indexes/credentials.json`, so the index was never committed and
  the Worker fetched a 404 for the file it depends on. The rule is now narrowed with a negation.
- **A cached 404 outlived the fix.** The failed response sat in the edge cache for the full hour
  TTL. Every upstream fetch now carries `?v=<KBV>`, so bumping one constant bypasses a poisoned
  entry instead of waiting it out.
- **`/health` was all-or-nothing.** One unreachable file blanked the whole report. It now probes
  the four indexes with `Promise.allSettled` and lists failures under `kb.errors` alongside the
  counts that did resolve.

### Verified

- 52/52 worker checks after the changes.
- Live `GET /health` reports `{nodes: 531, operations: 3848, triggers: 108, credentials: 322}`
  on edge build 2.0.1.
- Deployed script is byte-identical to `worker/src/index.js`.

---

## [1.7.0] — 2026-11-30

The edge build became an assistant rather than a lookup table, and gained the knowledge it was
missing.

### Added — edge build 2.0 (`worker/`)

- **`search`** — one query across seven layers (nodes, operations, reference, credentials,
  community nodes, MCP servers, templates), every hit tagged with `layer` and `score`, plus a
  hint naming the next tool to call. Replaces five orientation calls with one.
- **`plan_workflow`** at the edge — request → trigger (schedule hour, webhook, app event),
  ordered steps with node types and operations, credentials, connections, risks and open
  questions. Only names nodes that exist; says so when a capability has no dedicated node.
- **Expression validation** inside `validate_workflow`: balanced `{{ }}`, unknown
  `$('Node')` references, and `$globals` checked against the documented expression reference.
  `checked.expressions` is now `true`.
- **`get_docs`** — the full Markdown page for a node, fetched on demand.
- **`search_credentials`**, **`search_reference`**, **`search_community_nodes`**,
  **`search_mcp_servers`**, **`search_templates`** — the three catalogues and the reference layer
  are now reachable at the edge, not just in Python.
- Trigger aliases are derived at load time, so "when a new row appears in Google Sheets" resolves
  to the trigger rather than the action node.

### Added — knowledge

- `knowledge-base/indexes/credentials.json` — 322 credential types with their auth methods. The
  READMEs have promised this file since 1.0.0; it never existed until now, and the edge build
  needed one small file to answer auth questions.
- `tools/rebuild_indexes.py` also rebuilds that index, from the credential records alone.

### Fixed

- `rankRows` matched whole tokens only, so `N8N_ENFORCE_SETTINGS` never found
  `N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS`. Substring matching now applies to tokens of four
  characters or more.
- The planner treated "filter out previously processed" as a Filter node instead of
  Remove Duplicates, and "summarize using an API" as the Summarize node instead of an HTTP call.

### Verified

- 52/52 checks in `worker/test.mjs` (up from 22), offline against the repository's own files.
- 114 unit tests, 63 protocol checks, doc checker, validator and security scan all clean.
- **Not verified:** a live `POST /mcp` against the edge — the sandbox cannot reach
  `*.workers.dev`. Tool behaviour at the edge is proven by the local harness plus the deployed
  script being byte-identical to the tested source.

---

## [1.6.1] — 2026-11-30

Fixed a data bug the edge deployment exposed: the trigger index disagreed with the records.

### Fixed

- `indexes/triggers.json` listed **107** triggers while `indexes/nodes.jsonl` — and therefore the
  Worker's `/health` — reported **108**. Cause: `build_kb.py` writes the trigger index *before*
  enrichment, when `is_trigger` is still derived from the node name; Webhook is only recognised
  from the package's `trigger` group, so it was dropped. Enrichment now owns the index, and
  `tools/rebuild_indexes.py` regenerates it from the records alone (no docs clone, no npm), so the
  two cannot diverge again.
- Docs corrected 107 → 108 in `README.md`, `knowledge-base/README.md`, `server/README.md` and
  `worker/README.md`; `tools/check_docs.py` now asserts 108.

### Note on a full rebuild

`build_kb.py` against today's docs clone yields **3,905** operations rather than the committed
3,848 — the n8n docs have moved since the 2026-11-17 snapshot. That is a separate, deliberate
refresh, so this release changes only the derived index rather than silently absorbing 13 days of
upstream edits.

### Verified

- `tools/rebuild_indexes.py` → 108 triggers, Webhook present.
- 114 unit tests, 63 protocol checks, validator and security scan clean, doc checker clean.
- Live `GET /health` on the Worker reports `{nodes: 531, operations: 3848, triggers: 108}`.

---

## [1.6.0] — 2026-11-29

Cloudflare Workers build of the MCP server: the same knowledge base over Streamable HTTP.

### Added — `worker/`

- `src/index.js`: a port of the stdio server to the Workers runtime. `POST /mcp` speaks MCP
  (initialize, tools/list, tools/call, resources/*), `GET /health` reports counts.
- Eight tools ported: `search_operations`, `search_nodes`, `get_node`, `get_operation`,
  `list_triggers`, `resolve_enum`, `validate_workflow`, `get_reference`. Same hybrid ranking and
  the same schema-aware validation as the Python build, including the missing-URL case.
- `wrangler.toml` for `wrangler deploy`, `test.mjs` (22 checks, offline), `README.md`.
- Deployed as `n8n-automation-hub-mcp` and live on workers.dev.

### Deliberately not ported

`plan_workflow`, `generate_workflow`, `debug_workflow`, `analyze_data_flow`, `audit_workflow`,
the community and MCP catalogues, and the live-n8n tools. They depend on Python modules with no
Workers equivalent; the Worker advertises the gap in `checked.expressions: false` and in its
`/health` note rather than pretending to cover it.

### Architecture note

The data is **not** bundled: 17 MB does not fit a 3 MB bundle. The Worker reads the committed
JSON from the repository over HTTPS and relies on the edge cache. This makes the repository's
public readability a runtime dependency — `/health` surfaces an `upstream 404` when it is not.

### Verified

- 22/22 checks in `worker/test.mjs`, offline against the repository's own files.
- Deployed script byte-identical to `worker/src/index.js` (verified by downloading it back).
- `GET /health` returns the tool list and protocol version from the live edge endpoint.
- **Not verified:** a `POST /mcp` call against the live endpoint — the sandbox cannot POST to
  `*.workers.dev`, so tool behaviour at the edge is proven only by the local harness.
- **Blocked:** the knowledge base returns 404 at the edge because the repository is private;
  see the README for the three ways to fix that.

---

## [1.5.1] — 2026-11-17

Documentation audit. The docs had drifted behind three releases of features, and nothing was
catching it.

### Fixed — stale documentation

- Root README quoted **52 protocol checks** and **79 unit tests**; the real numbers are 63 and
  114. Also corrected in `server/README.md`.
- `server/README.md` still said "Twenty tools" and its tables were missing four tools:
  `search_reference`, `get_reference`, `search_mcp_servers`, `get_mcp_server`.
- `server/README.md` module map was missing `reference.py` and `mcp_catalog.py`.
- Root README's inventory table had no `templates/` row and undercounted `docs/` (5 → 6 files).
- Root README described `indexes/triggers.json` as "all 91 trigger nodes" — it holds **107**
  (91 in the trigger-node category plus core triggers such as Webhook). The category breakdown
  elsewhere legitimately says 91, so both numbers are now explained rather than reconciled by
  accident.
- `knowledge-base/README.md` and `CONTRIBUTING.md` did not mention `build_reference.py` or
  `build_mcp_index.py` in their rebuild instructions.
- `docs/roadmap.md` still listed the templates index as "blocked" and did not record the
  reference layer or the MCP catalogue as shipped.

### Added — so it cannot drift again

- `tools/check_docs.py`: reads the numeric claims out of seven Markdown files and compares them
  with the repository — tool and resource counts, sources, nodes, operations, credentials,
  templates, reference-layer counts, MCP catalogue counts, trigger-index size, protocol checks
  and unit tests. `--fix` rewrites the numbers it can.
- `tests/test_docs.py`: the same check inside the normal test run (3 tests).
- CI step "Documentation matches the repository", which fails a pull request that ships a tool
  without updating the docs.

### Verified

- `tools/check_docs.py` passes: 24 tools · 7 resources · 20 sources · 531 nodes · 3,848
  operations · 322 credentials · 9 templates · 243 expressions · 364 env vars · 609 releases ·
  46 breaking changes · 4,978 MCP servers · 107 triggers · 63 protocol checks · 114 unit tests.
- 114 unit tests and 63 protocol checks pass; validator and security scan clean.
- **Not verified:** prose accuracy. The checker compares numbers, not sentences — a paragraph
  that describes the wrong behaviour is still wrong and still needs a human.

---

## [1.5.0] — 2026-11-17

Added the missing half of the MCP story: a catalogue of the servers an n8n agent can actually
call, plus the sources behind it.

### Added — `mcp-servers/`

- `index.json`: **4,978** external MCP servers merged from three sources by repository slug, so
  one server appears once with every list that carried it.
  - 7 official reference servers (`modelcontextprotocol/servers`)
  - 4,971 entries from `punkpeye/awesome-mcp-servers`, the largest curated community list
  - 141 with an npm package and a 30-day download count
- `keyword_only_packages`: **802** npm packages that only *claim* the `mcp-server` keyword.
  Kept separate because the keyword is self-declared — `yahoo-finance2` and `agent-device` carry
  it and are libraries — and excluded from search unless explicitly requested.
- `README.md`: what the two n8n MCP nodes do in each direction, how to use the index, and a
  five-point trust model for connecting a server to an agent.
- `tools/build_mcp_index.py`: the builder, with `--official` / `--curated` / `--pages` /
  `--enrich` / `--offline`.

### Added — tools

- `search_mcp_servers` and `get_mcp_server` (24 tools total): search by query, category and
  download floor, with `include_keyword_only` to widen; `trust`, `sources` and `keyword_only`
  are returned per result so the caller can judge provenance.
- Resource `n8n://mcp-servers`.

### Added — sources

- `modelcontextprotocol/servers` (official), `punkpeye/awesome-mcp-servers`
  (community-curated), `npm mcp-server keyword` (official metadata). Registry is now 20 sources.

### Verified

- 111 unit and integration tests (12 new for the catalogue), 63 protocol checks.
- `tools/validate_repo.py` and `tools/security_scan.py` clean.
- **Not verified:** that any listed server works, or that it speaks the transport you need. The
  curated list does not record transport or auth, and no server was installed or run. Listing is
  discovery, not endorsement.

---

## [1.4.0] — 2026-11-17

Widened the knowledge base beyond nodes: expressions, environment variables, release history and
breaking changes are now first-class data, and two of them feed the validator.

### Added — reference layer (`knowledge-base/reference/`)

- `expressions.json` — 243 documented variables, properties and methods, each with description,
  syntax and returns, parsed from the expression reference (String, Array, Date, DateTime,
  Object, Number, Root, Item, Node input/output, Workflow, Execution data, …).
- `env-vars.json` — 364 self-hosting environment variables with type, default, description and
  category.
- `releases.json` — 609 releases (1.x and 2.x) with dates and one-line summaries.
- `breaking-changes.json` — 46 categorised entries from the v2 and v3 breaking-change pages.
- `tools/build_reference.py` — the parser, with `--docs-repo` / `--out` and environment
  fallbacks, matching the other builders.

### Added — tools

- `search_reference` and `get_reference` (22 tools total): search across the four reference
  files or one of them, fetch an entry by name, version or title.
- Resource `n8n://reference/index` with counts and file map.

### Changed — data now drives behaviour

- Expression validation checks unknown `$globals` against the documented reference instead of a
  hardcoded list, so a helper added in a future release is recognised without a code change
  (`$fromAI`, `$jmespath`, `$ifEmpty`, … all resolve).
- The validator matches unknown node types against documented removals and fails with
  `node_removed_in_version`, naming the version that removed the node — instead of the vaguer
  "unknown type".

### Added — sources

- `n8n-expression-reference`, `n8n-environment-variables`, `n8n-changelog` (all `official`).
  Registry is now 17 sources.

### Verified

- 99 unit and integration tests (20 new for the reference layer), 57 protocol checks.
- Search benchmark unchanged: top-1 97.9%, top-3 100%, 0 false positives.
- `tools/validate_repo.py` and `tools/security_scan.py` clean.
- **Not verified:** that every parsed entry is complete — the parsers are structural, so a page
  that changes shape would silently yield fewer rows. Counts are asserted in tests to catch that.

---

## [1.3.0] — 2026-11-17

The MCP server became a workflow engineering assistant: better search, schema-aware validation,
planning, generation, data-flow analysis, debugging, auditing and optional live execution.

### Fixed — the two reported defects

- **Search returned unrelated nodes.** `HTTP Request GET JSON API` matched a Facebook node whose
  *operation* is called "HTTP Request Method / GET"; `Filter items based on conditions` matched a
  database "Combine Conditions"; `Schedule Trigger` matched a CI "Trigger a pipeline". Root cause:
  the operation index was the only index, and core nodes with no operations (HTTP Request,
  Filter, Schedule Trigger, Webhook) were invisible to it. Replaced with hybrid ranking over
  nodes *and* operations, a 69-node alias lexicon, intent routing, an explicit fallback path and
  a confidence floor that drops weak results instead of padding the list. Measured on a
  47-query benchmark: **top-1 97.9%, top-3 100%, 0 confident false positives, 76 ms mean**.
- **The validator accepted an HTTP Request with no URL.** It only checked structure and secrets.
  It now validates against the node schemas: required parameters (visibility-aware, so hidden
  conditional fields are not flagged), value types, enum values (and display-label-vs-value
  mistakes, with the correct value in the suggestion), `typeVersion` support, connections,
  expressions and credential references.

### Added — workflow intelligence

- `plan_workflow`: request → trigger, ordered steps, operations, credentials, data flow, error
  handling, risks, open questions. Only names nodes that exist; says so when a capability has no
  dedicated node.
- `generate_workflow`: plan → importable JSON with real types, `typeVersion`, internal enum
  values, schema defaults, marked placeholders, sticky note and connections; validates and
  repairs mechanical errors; never fabricates credentials and never claims execution.
- `analyze_data_flow`: per-node input/output fields, expression references, fixture resolution,
  and findings such as `field_not_upstream` and `loop_without_close`. Unknowable shapes are
  marked unknown rather than guessed.
- `debug_workflow`: classifies authentication, rate limit, network, expression, data format,
  query and file failures; returns root cause, evidence, fix and a proposed corrected workflow
  with `requires_approval: true`.
- `audit_workflow`: secrets (redacted), dangerous nodes and code, plain HTTP, unauthenticated
  webhooks, disabled TLS, PII, third-party packages, log leakage, missing error handling.

### Added — optional live n8n

- `test_workflow`, `execute_workflow`, `get_execution_status`, `get_execution_data`,
  `get_execution_error`, backed by a defensive client: off by default, never activates, never
  deletes, strips credentials before upload, redacts the API key, requires
  `N8N_ALLOW_EXECUTE=1` plus `confirm: true` to run anything, and explains itself when the
  instance's public API has no execute endpoint.

### Added — templates and data

- `templates/` with a searchable index: validated patterns (scheduled collection, pagination,
  dedupe-and-store, error notifier) and documented n8n examples, each labelled `validated`,
  `documented` or `executed`.
- `knowledge-base/indexes/package-types.json`: every node type the pinned packages ship, so the
  validator can tell "real but undocumented" from "does not exist".
- Trigger detection now trusts the package's `trigger` group over name heuristics — Webhook was
  previously not flagged as a trigger.

### Changed

- `validate_workflow` returns **structured** findings (`errors[]` are objects with `code`,
  `node`, `parameter`, `suggestion`, `doc`) instead of strings. Compatibility note: clients that
  stringified errors should read `error.message`; `summary` provides a human paragraph.
- Tool results now also carry `structuredContent`.
- Search is ~20× faster (1552 ms → 76 ms mean) through precomputed token sets, cached edit
  distance and skipping operation scans that cannot matter.
- `server/test_server.py` grew from 24 to 52 checks; new `tests/` suite adds 79 tests.

### Verified

- 79/79 unit and integration tests, 52/52 protocol checks.
- 47-query search benchmark: top-1 97.9%, top-3 100%, false-positive rate 0.
- `tools/validate_repo.py` and `tools/security_scan.py` clean over 17 workflows and 853 records.
- **Not verified:** live execution against a real n8n instance (none is configured here). The
  client is covered by mocked-transport tests only.

---

## [1.2.0] — 2026-11-17

Two more sources ingested into the provenance registry, a popularity ranking computed from
npm, and community nodes made searchable over MCP.

### Added — community nodes

- `community-nodes/top-100.json`: the hundred community packages with the highest last-30-day
  npm downloads, with version, author, repository and npm link per row. Ranked by
  `tools/build_top_nodes.py` from npm data — computed here, not quoted from a third-party list.
- `tools/build_top_nodes.py`: refreshes download counts, re-ranks, writes the file.
  `--offline` re-ranks on stored counts; `--candidates` / `--top` control depth.
- `search_community_nodes` MCP tool: name, description, downloads and top-100 rank for
  third-party packages, with an explicit warning that they are unverified. Tool count is now 8,
  protocol tests 24.

### Added — sources

- `awesome-n8n-restyler` (community-curated): a README ranking community nodes by npm
  downloads, plus a crawler history of ecosystem growth. No licence file, affiliate links, and
  an author column that miscredits CI bots — so it is used only as a cross-check.
- `ncnodes` (community-curated): a directory that separates 30-day from all-time downloads and
  flags AI-generated packages. No licence stated and its API is unreachable from the build
  environment, so it is cited, not ingested.
- Registry is now 14 sources.

### Changed

- `community-nodes/index.json` download coverage grew from 329 to 401 packages.
- Documentation updated across the root README, `community-nodes/README.md`,
  `server/README.md`, `docs/roadmap.md` and `sources/README.md`.

### Verified

- `server/test_server.py`: 24/24 checks, including three new community-search assertions.
- `tools/security_scan.py`: 13 workflows and 853 records, clean apart from the one waived
  documentation webhook.
- The top-100 ranking was cross-checked against both new sources; the leaders agree.

---

## [1.1.0] — 2026-11-17

The repository went public, gained an MCP server, and grew a security gate in CI.

### Added — MCP server (`server/`)

- `server/mcp_server.py`: Model Context Protocol server over stdio (newline-delimited
  JSON-RPC 2.0), standard library only, no runtime dependencies.
- Seven tools: `search_operations`, `search_nodes`, `get_node`, `get_operation`,
  `list_triggers`, `resolve_enum`, `validate_workflow`. The validator imports
  `tools/validate_repo.py` directly, so the agent's check and CI's check cannot diverge.
- Five resources: `n8n://guide/{agent,knowledge-base,workflow-conventions,security}` and the
  template `n8n://node/{id}`.
- Tool results capped at 60 000 characters so a greedy call cannot flood a context window.
- `server/kb.py`: shared BM25 data layer, the same scorer as `tools/search.py`.
- `server/test_server.py`: 20 protocol and tool assertions, run in CI.
- `pyproject.toml`: `pip install -e .` exposes the `n8n-hub-mcp` command.
- `server/README.md`: client configuration for Claude Desktop, Cursor, VS Code and n8n's MCP
  Client Tool node.

### Added — security scanning (`tools/security_scan.py`)

- Workflow rules: secret-shaped parameter fields (SEC001), real credential shapes — `sk-`,
  `sk-ant-`, `ghp_`, `github_pat_`, `xoxb-`, `AKIA`, `AIza`, `ya29.`, JWT, PEM, Stripe live
  keys (SEC002), live Slack and Discord webhook URLs (SEC003), dangerous nodes such as
  `executeCommand` and `ssh` (SEC004), dangerous Code-node APIs (SEC005), SSRF-shaped HTTP
  targets (SEC006), unauthenticated webhooks (SEC007), embedded emails (SEC008), disabled TLS
  verification (SEC009), high-entropy strings (SEC011), community nodes missing from the
  shortlist (SEC012).
- Record rule: credential shapes pasted into a knowledge-base record (SEC101).
- Package rules against npm: unpinned version (SEC202), typosquat distance (SEC203), missing
  repository or licence (SEC205), brand-new package (SEC206), unmaintained package (SEC207).
- `--changed --base <ref>` scans only what a branch adds, so pull requests get a fast,
  focused gate. `--json` and `--fail-on <severity>` for machine use and stricter gates.
- `security/waivers.json`: accepted risks with reason, owner and expiry. Expired waivers stop
  applying automatically.
- `community-nodes/shortlist.json`: approved packages as data, machine-checked, replacing the
  hand-maintained table.

### Added — CI

- Three jobs: `workflows` (structure, registry freshness, JSON integrity, search smoke test),
  `security` (full scan on push, changed-files scan on pull requests, findings in the job
  summary), `mcp-server` (protocol tests plus a packaging install check).

### Changed

- **Repository is now public.** The n8n-derived material is redistributed free and
  non-commercially with notices intact, which is what the Sustainable Use License permits;
  `NOTICE.md` and the README licensing section state the terms and the commercial-use boundary.
- `tools/` is the single home for scripts. The duplicate `knowledge-base/tools/` directory is
  gone; the knowledge base points at `../tools/`.
- `tools/build_kb.py` and `tools/enrich_kb.py` no longer hard-code absolute paths. Both take
  `--docs-repo` / `--out` / `--kb` / `--base-nodes` / `--langchain-nodes`, with
  `N8N_DOCS_REPO`, `N8N_KB_OUT`, `N8N_BASE_NODES_JSON` and `N8N_LC_NODES_JSON` as environment
  fallbacks, and fail with an actionable message when an input is missing.
- `tools/search.py` resolves `knowledge-base/indexes` correctly when run from the repository
  root (it previously assumed it sat inside the knowledge base).
- Documentation restructured: the README documents the MCP server, the security model and the
  public-licensing boundary; `SECURITY.md` carries the full rule table.

### Verified

- A fresh `build_kb.py` + `enrich_kb.py` run from the refactored scripts reproduces the
  committed catalog exactly: 531 nodes, identical `workflow_type` and `type_version` per node.
- `tools/security_scan.py` over the repository: 13 workflows and 853 records, one medium
  finding (a documentation webhook with no auth), waived explicitly with a reason and expiry.
- `server/test_server.py`: 20/20 checks pass.

### Known limitations

- 10 documented nodes have no package schema (`node_schema: null`): `confluence`,
  `kitemaker`, `microsoftdataverse`, `microsoftexcelSharePoint`, `databricksTrigger`,
  `microsoftSharePointTrigger`, `activationTrigger`, `messageAnAgent`,
  `n8n-mcp-registry.databricksGenie`, `embeddingsGooglePalm`.
- The MCP server is stdio-only, read-only, and does not index community nodes.
- Community nodes are indexed but not merged into node records.
- `typeVersion` values track the pinned package versions and drift with each n8n release.

---

## [1.0.0] — 2026-11-17

First version of the hub. Consolidated the standalone n8n node knowledge base into a
repository that also carries automations, a community node index and a source registry.

### Added — knowledge base

- 531 node records (275 app, 91 trigger, 69 core, 24 AI cluster root, 72 AI cluster sub),
  each as a structured `.json` and a cleaned `.md`.
- 3,848 parsed operations with documented parameters and options.
- 322 credential type records with authentication methods.
- Exact parameter schemas for 521 nodes, merged from `n8n-nodes-base@2.15.1` and
  `@n8n/n8n-nodes-langchain@2.48.3`: parameter names, types, defaults, option values,
  `displayOptions`, `typeVersion`, credential type names.
- Indexes: `operations.jsonl`, `nodes.jsonl`, `keywords.json` (2,604 keywords),
  `resources-operations.json` (internal enum values for 521 nodes), `triggers.json`,
  `ai-tools.json`, `by-category.json`, `credentials.json`.
- `schema.json` (JSON Schema for a node record) and `AGENT-GUIDE.md` (KB → workflow JSON).

### Added — automations

- 12 seed workflows from the n8n docs bundle, grouped as `ai/`, `integrations/`, `core/`
  and `patterns/`.
- `automations/registry.json`, generated by the validator.
- `automations/_template/` for new workflows.

### Added — community nodes

- `community-nodes/index.json`: 1,500 npm packages tagged `n8n-community-node-package`,
  ranked by last-month downloads where available (329 enriched). npm reports 14,543 total
  matches for the keyword.

### Added — sources

- `sources/sources.json`: 12 sources across `official`, `community-curated` and
  `aggregator` tiers, each with licence, quality notes and check date.
- `docs/research-2026-11.md`: findings, including the placeholder-node quality problem
  documented in the largest workflow aggregator.

### Added — tooling and CI

- `tools/validate_repo.py`: workflow lint, secret-shaped value scan, node-type check against
  the knowledge base, registry regeneration.
- `tools/build_kb.py`, `tools/enrich_kb.py`, `tools/build_community_index.py`,
  `tools/search.py` (BM25, stdlib only).
- GitHub Actions workflow running validation on push and pull request.
