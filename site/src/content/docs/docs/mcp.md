---
title: MCP for coding agents
description: tablewalk speaks the Model Context Protocol on stdio, giving a coding agent the schema, the rows and the walk between them, under the same read-only rules as the page.
---

Connect a coding agent to tablewalk through the Model Context Protocol (MCP). The agent can inspect the schema, query records, and return links you can open in the browser. Connections are read-only by default.

## Try a tool in the terminal

Run the `record` tool directly against the demo database. This lets you check the answer before configuring a client.

```sh
npx tablewalk --demo --tools explore --call record --args '{"table":"customer","key":{"id":1}}'
```

Look for **Harbour Freight** in the response. The `pointedAtBy` list shows six invoices and three work orders. The `link` field gives you the same [customer record](/docs/getting-started/#find-a-customer) in a running demo.

## Connecting an agent

### Start a separate process

For clients that launch servers over standard input and output (stdio), add a command like this to your MCP configuration. Replace the path with the absolute path to your database. The [explore profile](/docs/mcp/#fewer-tools-for-one-job) leaves out write tools.

```json
{
  "mcpServers": {
    "tablewalk": {
      "command": "npx",
      "args": ["tablewalk", "--mcp", "--db", "/path/to/app.db", "--tools", "explore"]
    }
  }
}
```

For multiple connections, replace `"--db", "/path/to/app.db"` with `"--config", "/path/to/tablewalk.json"`. For Claude Code with a local PostgreSQL database, use this command.

```sh
claude mcp add tablewalk -- npx tablewalk --mcp --db postgres://localhost/app --tools explore
```

### Share a running browser session

Point a Streamable HTTP client at `http://localhost:4111/mcp` to share the browser’s connection pool, Undo stack, and activity history. If your client requires stdio, launch this bridge instead.

```sh
TABLEWALK_MCP_URL=http://localhost:4111/mcp npx tablewalk --mcp
```

Open **Agent console** from the **MCP · N** indicator, the `···` menu, or `⌘K`. Search for a tool by name or browse the five workflow sections.

- Turn on **Follow agent** to open the records the agent visits. Results report rows read and elapsed time.
- Select **All envs** to run supported reads across sibling environments.
- Use **Copy brief for agent** to share the current view, or run `npx tablewalk ./app.db --export agent` to print a summary of connections, guardrails, and common lookups.

![The Agent console running the record tool on customer 1, with searchable categorized tools, Follow agent toggle, the answer and its cost](/shots/agent.webp?v=6)

### Vault configs, leases and fast agent lookups

When credentials live in a secret vault, pipe a JSON config straight into `tablewalk` so secrets stay in memory and connections close automatically when the agent finishes:

```sh
# MCP session over a vault config with lazy startup, a 5-minute lease, and zero-PII JSONL audit receipts
{ vault get db/billing-staging; cat; } | npx tablewalk --mcp --config - --env staging --lease 5m --audit-log stderr

# Process substitution, compact TSV/Markdown one-shot lookups, cross-env fan-out, or multi-call NDJSON batch
npx tablewalk --config <(vault get db/billing) --env staging --query "invoice status = open limit 10" --format tsv
npx tablewalk --config <(vault get db/billing) --call breakdown --args '{"q":"invoice count by status"}' --all-envs --format md
{ vault get db/billing; cat calls.jsonl; } | npx tablewalk --config - --batch - --redact --max-rows 5000
```

Piped JSON configs can include `"secrets"` (or `.env` text under `"dotenv"`), `"credentialCommand"` to mint short-lived tokens on open and after idle eviction, `"environments"` tier defaults (`"local"`, `"staging"`, `"prod"`), `"active": "billing@staging"`, `"only": true` to expose only the selected target, `"lazy": true` (default for piped `--mcp` configs so `initialize` and `tools/list` answer before dialing the database), `"lease": { "idleSeconds": 30, "maxSeconds": 300 }`, `"timeoutMs"`, `"focus"` / `"focusHops"`, `"redact": true` / `"redactColumns"`, `"maxRows"`, and `"blocklist": { "tables": ["audit_*"], "fields": { "*": ["*_token"], "customer": ["tax_id"] } }`.

## The tools

Twenty-eight tools: twenty-two read-only, and six writes. Write tools appear only when a connection has `"writable": true`. A [tool profile](/docs/mcp/#fewer-tools-for-one-job) can further limit the list.

| Target | Argument |
| --- | --- |
| One connection | `connection` accepts an ID, `"billing@staging"`, or `"@staging"` relative to the active database. |
| One environment | Use `env` with `"local"`, `"staging"`, or `"prod"`. |
| Multiple environments | For single-connection reads, use `envs: "all"` or `envs: ["local", "staging"]`. Each tier keeps its own access rules. |

Set `database` and `env` in [tablewalk.json](/docs/connections/) or name connections like `billing-local`, `billing_staging`, and `billing [prod]`. When production is active, write tools require an explicit `connection` or `env: "prod"`.

### Reading

| Tool | What it answers | Example arguments |
| --- | --- | --- |
| `connections` | The configured connections: name, dialect, table count, environments, redaction posture and session row budget. The call to start with. | `{}` |
| `refresh` | Re-reads a connection's schema after a migration. | `{}` |
| `schema_summary` | Orientation in one call: the hubs, the event tables, the join tables, the deepest chain of references. | `{}` |
| `tables` | Every table with its column count, approximate rows, and whether it is a view. | `{}` |
| `table` | One table in full: columns, keys, DDL, and its foreign keys in both directions. | `{"table": "invoice"}` |
| `path` | Shortest foreign-key paths between two tables across `to-one` and `to-many` hops, flagging unindexed reverse joins with `CREATE INDEX` DDL and `queryHint`. | `{"from": "invoice_line", "to": "country"}` |
| `find` | Where a name or a value lives, across every table and column. | `{"value": "Harbour Freight"}` |
| `query` | Rows from the [query language](/docs/query/) or a named `view` in `tablewalk.json`, a total, and the SQL it compiled to. | `{"q": "invoice total > 500 sort total desc", "limit": 10}` |
| `breakdown` | Counts and sums grouped by something. | `{"q": "invoice count by status"}` |
| `record` | One row, its human name, and everything that points at it. | `{"table": "customer", "key": {"id": 1}}` |
| `sql` | A read-only `SELECT` or a named `saved` query (from `tablewalk.json` or a `.sql` file under `--sql-dir` / `"sqlDir"`), with optional `params` for `:param` / `{{param}}` placeholders. | `{"saved": "reports/monthly_orders.sql", "params": {"status": "paid", "min_total": 100}}` |
| `export` | A `query`, `view`, `sql` or `saved` query (including workspace `.sql` files with `params`) written to a file (`csv`, `xlsx`, `ndjson` or `json`; optionally gzipped and `redact: true`). | `{"saved": "reports/monthly_orders.sql", "params": {"status": "paid"}, "format": "xlsx"}` |
| `explain` | The planner's account of a statement, without running it. | `{"statement": "select * from invoice where customer_id = 1"}` |
| `profile` | What a table's columns hold: null share, distinct count, range, common values. | `{"table": "invoice"}` |
| `diff` | How two connections' shapes differ: tables, columns, types, keys, delete rules. | `{"from": "staging", "to": "production"}` |
| `order` | What has to exist first: tables in insert order, and the reverse for teardown. | `{"tables": ["invoice_line", "customer"]}` |
| `fixture` | One real row and everything it needs to exist (with optional `redact: true` masking), ready for `insert_graph`. | `{"table": "invoice", "key": {"id": 1001}, "children": true, "redact": true}` |
| `lint` | What the shape will cost: keyless tables, unindexed foreign keys, naive timestamps. | `{"severity": "high"}` |
| `perf` | Live index, scan, bloat, planner-statistics, connection-pool saturation (`pool` utilization metrics), and lock/session contention diagnostics (`pg_stat_user_tables`, `pg_stat_user_indexes`, `pg_stat_activity`, `pg_locks` and `pg_blocking_pids` on PostgreSQL; `PRAGMA index_list`, `EXPLAIN QUERY PLAN` and `sqlite_stat1` on SQLite) with ready-to-run remediation SQL. | `{"severity": "medium"}` |
| `anomalies` | Data-level counterpart to `lint`: temporal inversions, dangling soft-delete lifecycles, negative unsigned business measures (`total`, `quantity < 0`), future-dated audit timestamps (`> tomorrow`), and >=95%-populated nullable FKs with null outliers. | `{"severity": "high"}` |
| `change_impact` | What breaks if a table or column changes, asked before writing the migration. | `{"table": "customer", "column": "email"}` |
| `verify_ddl` | Runs candidate DDL in an isolated SQLite copy or rolled-back PostgreSQL transaction and returns `diff` plus newly introduced `lint` findings. | `{"sql": "ALTER TABLE invoice ADD COLUMN po_number text"}` |

### Writing

Listed only when a connection is `"writable": true`, and refused on any other connection.

| Tool | What it does | Example arguments |
| --- | --- | --- |
| `update` | Sets columns on exactly one row; numeric columns also accept atomic deltas (`{"add": 500}` → `COALESCE(col, 0) + 500`), and `dryRun: true` checks inside `BEGIN … ROLLBACK`. | `{"table": "invoice", "key": {"id": 1001}, "set": {"status": "paid", "total": {"add": 25}}}` |
| `insert` | Adds one row and answers with what the database stored (`dryRun: true` rolls back after inspecting defaults and keys). | `{"table": "country", "values": {"code": "IS", "name": "Iceland"}}` |
| `delete` | Removes one row in two calls: the first reports what points at it, the second confirms. | `{"table": "invoice", "key": {"id": 1001}, "confirm": true}` |
| `insert_graph` | Inserts related rows in one transaction, all or none (`dryRun: true` validates and rolls back). A row names its parent by label. | `{"rows": [{"table": "customer", "as": "c1", "values": {"name": "Dry Creek"}}, {"table": "invoice", "values": {"customer_id": {"ref": "c1"}, "invoice_date": "2026-11-02", "total": 99.5}}]}` |
| `delete_graph` | Removes several rows in one transaction, children first. | `{"rows": [{"table": "invoice", "key": {"id": 1908}}], "confirm": true}` |
| `revert` | Shows the last write, then undoes it when confirmed with that preview's id. | `{"confirm": true, "expectedId": 12}` |

`delete` and `delete_graph` ask the person directly when the client supports it (MCP elicitation), and then ignore a `confirm` the model supplies. `insert_graph` and `delete_graph` are not journaled, so `revert` cannot undo them; `delete_graph` with the `teardown` an insert returned is the way back. A raw SQL write has no undo.

## Exporting data

`export` is for more rows than fit in a reply. It streams the result to a file and answers with the file's absolute path, row and byte counts, the columns, five sample rows, and a line on how to load it, so the rows never pass through the agent's context. The agent then reads the file with its own tools: DuckDB, Python, `head`, or Excel.

- Files land in `tablewalk-exports` under the system temp directory, named `<connection>-<name or table>-<yyyyMMdd-HHmmss>.<ext>` (UTC). An existing file is never overwritten, and a caller cannot choose the directory.
- Give exactly one of `query` (the [query language](/docs/query/)), `view` (a named view from `tablewalk.json`), `sql` (a read-only `SELECT`), or `saved` (a named query from `tablewalk.json` or a relative `.sql` path inside the connection's `--sql-dir` / `"sqlDir"` workspace). Pass `params` (a JSON object of strings, numbers, booleans or `null`) to bind `:param` or `{{param}}` placeholders; missing placeholders are refused with `invalid_argument` naming the missing keys. `format` is `csv` (default), `xlsx` (native OOXML workbook, capped at 50,000 rows), `ndjson` or `json`; `limit` caps the rows; `name` sets the file stem; `compress: "gzip"` writes `.csv.gz` or `.ndjson.gz` (not applicable to `xlsx`); `redact: true` deterministically masks emails, phones, names, addresses and secrets in both the file and the sample.
- A `query` export pages through the whole result by key in batches of 5,000 rows on SQLite and 25,000 rows on PostgreSQL (prefetching the next batch while writing), with no ceiling beyond `limit`. A query that cannot page by key (a view over references, a union) reads by position and stops at 100,000 rows, and says so. A `sql` or `saved` export is one read capped at 100,000 rows; the answer says when it stopped short.
- Ids past 2^53 stay strings, dates are ISO, and an empty CSV field is `null`. At most two exports run at once.

```json
{
  "saved": "reports/monthly_orders.sql",
  "params": { "status": "paid", "min_total": 100 },
  "format": "csv",
  "compress": "gzip",
  "name": "paid-orders"
}
```

Outside of MCP, the same parameterized `.sql` export works directly from the [CLI](/docs/cli/#running-and-exporting-sql-files) with `--sql-file`, `--param`, and `--out`.

## Fewer tools for one job

`--tools` lists one job's worth of tools, which makes the listing an agent pays for on connect smaller. A profile only removes tools, and is enforced on every call, not only in the listing.

| Profile | Tools |
| --- | --- |
| `explore` | connections, refresh, schema_summary, tables, table, path, find, query, breakdown, sql, export, record, explain, profile, perf, anomalies |
| `migrate` | connections, refresh, schema_summary, tables, table, path, change_impact, lint, perf, anomalies, verify_ddl, order, diff, profile, explain |
| `seed` | connections, refresh, schema_summary, tables, table, path, order, fixture, record, query, insert, insert_graph, delete_graph, revert |
| `full` | all of them (the default) |

`--output-schema` adds each tool's output shape to the listing. It is off by default because it doubles the listing's size, and the answers carry the same fields either way.

## Prompts and resources

Four prompts: `orient` (schema brief + `perf` and `anomalies` pointers), `pre-migration-check` (takes `tables`, runs `change_impact` and guides `verify_ddl`), `investigate-row` (takes `table` and `key`, guides `record` with `expand` and `fixture` with `redact: true`), and `compare-environments` (takes `from` and `to`, pre-computing `diff` across tiers). Resources an agent can read without running anything:

- `tablewalk://{connection}/schema`, the schema brief
- `tablewalk://{connection}/table/{table}`, one table
- `tablewalk://{connection}/views`, the named multi-table views in your config file
- `tablewalk://{connection}/queries`, named SQL from your config file and `.sql` files in the connection's workspace (`sqlDir` / `--sql-dir`), including each file's required `:param` names
- `tablewalk://{connection}/pages`, page definitions from the config file and pages saved from the browser
- `tablewalk://{connection}/page/{page}`, one record page in full (root table, sections, fields, related lists and filters)

## When a call fails

A failed call is a normal result with `isError: true` and a sentence a model can act on. The sentence is for reading; to branch on it, read the `_meta` of the result, where `tablewalk/code` is one of:

| Code | Means | Usually |
| --- | --- | --- |
| `read_only` | the connection is not `"writable": true` | the operator's to change |
| `not_found` | a table, connection or tool that does not exist | ask `tables` or `connections` |
| `timeout` | the statement ran into its 30-second cap | ask a narrower question |
| `cancelled` | the client withdrew the call | nothing; it is over |
| `invalid_argument` | an argument is wrong, missing or contradicts another | fix the call |
| `forbidden` | not allowed here: a tool outside `--tools`, one of tablewalk's own tables, a capability the dialect lacks | do not retry |
| `limit` | past a bound the tool or session sets, such as more than 20 keys in one call or an exhausted `maxRows` session budget | take less |
| `internal` | anything else, the database's or the server's | read the sentence |

```json
{ "isError": true, "content": [{ "type": "text", "text": "Cancelled: …" }], "_meta": { "tablewalk/code": "cancelled" } }
```

## Limits

- Rows that enter an agent's context leave your machine. Point agents at development databases, enable `"redact": true` (`--redact`) and `"maxRows"` (`--max-rows`), or mark a connection `"rows": false` so only the shape and bounded counts (`lint`, `anomalies`) answer. When every connection is shape-only, `query`, `sql`, `record`, `breakdown` and `export` are not listed at all. When every connection [hides or redacts columns](/docs/connections/#a-connections-fields), `sql`, `explain` and `verify_ddl` are not listed.
- A statement runs under a 30-second cap; `sql` takes `timeout_ms` to lower it (at least 100). A client that cancels a call stops its statement.
- Totals from `query` and `breakdown`, and counts on `record`, stop at 10,000 and say so.
- `sql`, `explain` and `verify_ddl` refuse statements that touch tablewalk's own tables (`__mistri_*`, the `mistri` schema, `__tablewalk_*`, `tablewalk_auth`).
