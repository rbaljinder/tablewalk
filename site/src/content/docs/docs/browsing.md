---
title: Browsing records
description: Tables, records and the walk between them. Every foreign key is a link, in both directions, and every place has an address you can share.
---

Follow a foreign key from an invoice to its customer, then see every other invoice for that customer. [Try it with the sample database](/docs/getting-started/#find-a-customer).

![A customer record: its fields, its invoices listed under them, and a Related rail counting every table that points at it](/shots/record.webp?v=7)

## A table

Click a table in the sidebar, or type its name in the query bar. The grid shows its rows, newest first where an indexed column allows it, and the sidebar scope bar above the table list filters between **All**, **Tables** and **Views** (plus **Focused** when `--focus` is active).

![The invoice table queried as "invoice total >= 500 sort total desc", with the query's parts as chips, inline quick filters, and sticky numeric aggregates below the grid](/shots/query.webp?v=7)

### Find and inspect rows

- **Filters** toggles the quick filters above the grid. The chips show your current conditions. **+ Save this filter** keeps the query as a [saved filter](/docs/pages/#saved-filters).
- Choose a page size in the pager. Expand a row with **▸** or click the row to open its full record.
- Right-click or `Shift+Click` a cell to open **Cell Inspector**. Read formatted JSON, inspect a UUID, compare local and UTC timestamps, or copy a multiline value. Use `=`, `!=`, or `is empty` to filter by that cell.

![Inspecting a cell in the invoice grid with the Cell Inspector popover, 1-click quick cell filters, and sticky numeric aggregates below](/shots/cell-inspector.webp?v=6)

### Work with columns

Use **Columns** to jump to a field in a wide table. Select a column header to pin, sort, or filter it by value or range. A **masked** label means the connection redacts that column.

| Choose | What you can do |
| --- | --- |
| **Show from** | Add a field from the table a single-column foreign key points to. |
| **Profile column…** | Check the null share, distinct count, range, and most common values. Click a value to filter by it. |
| **Change impact…** | Review indexes, nulls, incoming references, delete rules, and migration consequences before altering a column. |
| **Grid aggregates** | See numeric sums, averages, minima, and maxima beneath the grid. |

![Profiling the status column on invoice: null percentage, distinct values, and clickable top value chips](/shots/profile.webp?v=6)

### Copy or export results

**Copy…** puts visible rows on the clipboard as CSV, TSV, JSON, Markdown, `INSERT` statements, or an SQL `IN (…)` list. **Agent: Copy this position** shares the current view with a coding agent.

**Export** downloads the current page or all matching rows as CSV, Excel (`.xlsx`), or JSON. You can choose which columns to include before downloading.

### Inspect the schema

**Rows** is the grid. **Definition** shows the table's stored DDL as the database holds it. **Diagram** draws the table with the tables it points at and the ones that point at it.

## Search across tables

Press `⌘K` on macOS or `Ctrl+K` on Windows and Linux. Type a name, email address, or UUID. Matching records appear alongside tables, views, and commands. Each result shows the table, row ID, and matching column.

Try `Harbour` in the local demo. Choose **Harbour Freight** to open the customer and see the related invoices. For a longer list of matches, open **Find a value** from the command palette or the **···** menu.

![A search for Harbour in the command palette with matching customer names and IDs](/shots/palette-records.webp?v=1)

## A record

A record shows the row's fields (with a `masked` badge beside any field redacted on the connection). A foreign key value is a link to the row it names, with that row's table beside it. Under the fields, the rows that point at this one are listed by table, and the **Related** rail counts each table and the column it points through ("via invoice_id"), with the empty ones folded away. Click any of them to keep walking.

On a record:

- **Layout** arranges the record: which sections show, in what order, and how many related rows each list holds. See [Pages and layouts](/docs/pages/).
- **As a page →** opens the record as a [page](/docs/pages/), with its related lists as tabs.
- **Extract fixture…** walks foreign keys from this record (and optionally its child rows) in topological insert order, with a **Mask PII** toggle (`redact: true`), switching between ready-to-paste **SQL INSERTs** and **`insert_graph` JSON**. Before copying, check the list of masked columns and any limits the fixture reached. A sample right at a limit could be complete or could leave out more rows. These notices stay out of the copied data.
- **Compare envs** (shown when sibling environments exist for the active database) reads the same primary key across every tier in parallel and renders a side-by-side field matrix highlighting missing rows and differing cell values.
- **Copy for agent** copies a short Markdown brief: the row, its table's columns, the path you took to it, and the [MCP](/docs/mcp/) call that reads it again.

## Walking back

Each step is kept on a trail, shown above the record, and **Back** returns along it. `Backspace` (or `⌘[`) steps back one place. Opened from a list, a record steps through that list with `j` and `k`, or with the arrows beside its name, in the list's order and past the end of its page. In the grid, `Space` glances at a row's record without leaving the list. All the keys are on [Keyboard](/docs/keyboard/).

## Explore links

Open a record and choose **Explore links**. Each parent or related list shows the columns used for the match. Choose **Show matches** and open a key to continue. Related lists in this dialog show up to 20 keys. **Copy path without values** copies just the table and column names and directions. A bookmark may lose the choice between two roles pointing to the same table. Follow the specific link again if the path is ambiguous.

### Find similar rows

In the demo, open an invoice, follow its customer and then the country. Choose **Explore links** and select `name` under **Find similar rows**. For an Australian customer the resulting query is:

```text
invoice customer_id.country_code.name = Australia
```

**Preview SQL** runs a small read and shows the compiled SQL. Edit the query, preview it again, then choose **Open results**. The query matches invoices for every customer in Australia. **Back** returns to the country. Query generation requires an unambiguous chain of declared, single-column parent links.

### Try a relationship without a foreign key

If a legacy invoice has a `customer_id` column and no constraint, choose **Preview match** on the suggested link. Tablewalk checks the current record and looks up the matching key. If exactly one parent matches, **Use link in this tab** lets you browse in either direction. **Remove link**, reload or change connections to forget it. Temporary links never affect joins, fixtures, writes or agent tools; choose **Copy config** to promote a verified link into `tablewalk.json` under `"relations"` so joins, reverse counts, paths, fixtures and MCP tools all use it. Explore links is unavailable on connections with row masking or hidden columns.

## Checking the shape, live health and join paths

**Check the shape** (`⌘K`, the `···` menu, or **Check shape & perf** / **Join paths** on the home page) opens a diagnostics dialog over the active connection:

![Checking the shape of the sample database: schema findings with inline CREATE INDEX statements and Open in SQL](/shots/shapecheck.webp?v=6)

- **Schema & perf** runs the static catalog `lint`: keyless tables, unindexed foreign keys, references without an `ON DELETE` rule, and timestamps without a zone — with ready-to-run `CREATE INDEX` statements you can copy or **Open in SQL**.
- **Possible relationships** appear under **Schema & perf** when a column like `invoice.customer_id` has no declared foreign key and matches a single `customer.id` or `customers.id` primary key of the same type in the same schema. These suggestions are unverified. Tablewalk checks only visible catalog metadata, reads no rows during discovery and lets you [try a match](#try-a-relationship-without-a-foreign-key) from a record.
- **Index & scan health** inspects live database statistics (`pg_stat_user_tables`, `pg_stat_user_indexes`, `pg_stat_activity`, `pg_locks` and `pg_blocking_pids` on PostgreSQL; `PRAGMA index_list`, `EXPLAIN QUERY PLAN` and `sqlite_stat1` on SQLite) alongside live connection pool utilization (`inUse/size`, `waiting`, `queued`, `timedOut`) to flag sequential-scan hotspots, unused or duplicate indexes, table bloat, stale planner stats, blocked lock waiters, long-running sessions, and pool saturation.
- **Data anomalies** runs bounded count-only checks for inverted timestamps (`shipped_at < created_at`), dangling soft-delete lifecycles, negative unsigned business measures (`total`, `quantity < 0`), future-dated audit timestamps (`created_at > tomorrow`), and nullable foreign keys that are almost always populated except for outlier rows.
- **Join paths** finds the shortest `to-one` and `to-many` routes between any two tables, marks whether each hop is indexed, and generates a `SELECT … JOIN …` statement you can copy or **Open in SQL**.
- **Environment drift** (when sibling environments exist) compares the active schema against any sibling tier (`staging`, `prod`) and generates directional draft `ALTER TABLE` migration SQL you can copy or **Verify in SQL**.

![Live connection pool health diagnostics in Check the shape showing read pool saturation, waiting checkouts, and write pool utilization](/shots/pool-health.webp?v=1)

## Addresses

Every place has an address in the path, so you can bookmark it or send it to someone with access to the same server. The first segment is the connection's name.

| Address | Opens |
| --- | --- |
| `/demo/customer` | the customer table |
| `/demo/customer/~42` | customer 42 |
| `/demo/customer/~42/~invoice:9` | invoice 9, reached from customer 42 |
| `/demo/customer!diagram` | a table's tab: `!rows`, `!ddl` or `!diagram` |
| `/demo/invoice%20total%20%3E%20500` | a query, written in the path |
| `/demo/@customer~42` | customer 42 as a [page](/docs/pages/) |

A composite key names each part: `/demo/invoice_line/~invoice_id=1001,line_no=2` (the browser shows it percent-encoded). The same list is in the app under `?` → **Links you can write**.

## SQL workbench and `.sql` workspaces

Open the SQL panel (`⌘⇧↵` or the **SQL** button) for raw read-only SQL, write-gated DDL/DML, `EXPLAIN`, and `Verify DDL`:

![The SQL workbench with an attached .sql folder workspace, 5-color syntax highlighting, inline named parameter inputs, and walkable query results](/shots/sql.webp?v=6)

- **Syntax highlighting and schema-aware autocomplete** — dialect-aware SQL highlighting for PostgreSQL and SQLite, plus `Ctrl+Space` / live completions for tables, columns, aliases, CTEs, foreign-key `JOIN … ON` clauses, named `:params`, and dialect functions (quiet inside strings and comments).
- **Connection-scoped `.sql` workspaces** — open the **Files** drawer to attach a local `.sql` folder on disk (loopback, or via `--sql-dir` / `"sqlDir"` in `tablewalk.json`) or **Import folder…** straight from the browser, organize files in subfolders, edit multiple console and file tabs with `⌘S` save, and browse per-database execution **History**.
- **Statement-at-caret, multi-statement scripts and inline parameters** — `⌘↵` executes your selection or the statement under the caret; multi-statement files also offer **Run script**, running statements in sequence and stopping on the first error. Any `:param` or `{{param}}` placeholder opens an inline parameter bar remembered per database.
- **Result exports, aggregates and environment row diff** — copy raw SQL results as CSV, JSON, Markdown, `INSERT`, or `IN (…)`, download `.csv` or native Excel `.xlsx`, inspect automatic numeric `sum / avg / min / max` aggregates below the grid, and toggle **Diff envs** inside **Compare envs** to see added, removed, and changed rows side by side.

### Read a query plan

Select **Explain** in the SQL workbench to see how the database plans to read the rows. In this SQLite example, the database scans the invoices, looks up each customer by primary key, and uses a temporary B-tree to sort the results.

![SQLite query plan showing a scan of invoices, a customer lookup by primary key, and a temporary B-tree for ORDER BY](/shots/explain.webp?v=1)

## Looks and preferences

**Preferences** (`⌘K` or the `···` menu) sets color mode (**Match the system**, **Light** or **Dark**), density, list page sizes, and **Visual theme** (each persisted per browser, with zero extra CSS fetched until a look is worn). You can also open any look directly from a link:

- **Signal Teal** (`?look=default`) — the default crisp instrument look: cool slate-white light mode and midnight dark mode, square `0px`/`2px` geometry, tracked uppercase section labels, a dot-matrix entity diagram canvas, and high-contrast teal foreign-key links.
- **Folio** (`?look=folio`) — warm archival paper and warm charcoal dark mode, printed book-style horizontal tables, quiet near-black actions, and deep forest-green foreign-key links.
- **Instrument** (`?look=instrument`, or `?look=instrument&palette=stone`, `graphite`, `fog`, `slate`, `ink`) — a hairline measuring grid in Inter and IBM Plex Mono, with five selectable palettes including Stone (warm alabaster & emerald teal) and Graphite (cool gray & cobalt).
- **Braun** (`?look=braun`) — anodized aluminum housing, recessed dark digital LCD query and SQL readouts, tactile 3D push-buttons, and an International Orange `RUN` key.
- **Broadsheet** (`?look=broadsheet`) — warm newsprint (or mahogany inkwell in dark mode), editorial serif masthead and headings, double masthead rules, dotted record leaders, and borderless horizontal tables.
- **Obsidian** (`?look=obsidian`) — frameless matte shell with a floating rounded workspace island, elevated pill tabs, micro-bevel keycaps, and capsule foreign-key badges.
- **Blueprint** (`?look=blueprint`) and **Console** (`?look=console`) — architectural whiteprint/cyanotype drawings and green-bar printout / phosphor CRT output.
- **Porcelain** (`?look=porcelain`), **Gallery** (`?look=gallery`), **Lumen** (`?look=lumen`), **Parlor** (`?look=parlor`), **Signal** (`?look=signal`), and five more shared Mistri themes (ten in total, with fourteen selectable palettes each) — including **Porcelain**'s quiet alabaster day / Obsidian studio dark pair, **Gallery**'s warm linen paper and book-serif display type, **Lumen**'s cool-slate card restyle with WCAG 5:1 links, **Parlor**'s editorial warmth, and **Signal**'s Geist Mono telemetry aesthetic across all fourteen palettes.

<div class="tw-look-grid">
  <figure>
    <img src="/shots/look-braun.webp?v=5" alt="Braun look: anodized aluminum topbar and sidebar, recessed dark digital LCD query and SQL readouts, and an International Orange RUN key" width="1280" height="800" loading="lazy" />
    <figcaption><strong>Braun</strong> — anodized aluminum housing, recessed LCD query and SQL wells, tactile 3D push-buttons.</figcaption>
  </figure>
  <figure>
    <img src="/shots/look-broadsheet.webp?v=5" alt="Broadsheet look: warm newsprint, editorial serif masthead and headings, double masthead rules, and dotted record leaders" width="1280" height="800" loading="lazy" />
    <figcaption><strong>Broadsheet</strong> — warm newsprint, editorial serif masthead and headings, dotted record leaders.</figcaption>
  </figure>
  <figure>
    <img src="/shots/look-obsidian.webp?v=5" alt="Obsidian look in dark mode: frameless matte shell with a floating rounded workspace island, elevated pill tabs, and micro-bevel keycaps" width="1280" height="800" loading="lazy" />
    <figcaption><strong>Obsidian</strong> — floating rounded workspace island, elevated pill tabs, micro-bevel keycaps.</figcaption>
  </figure>
  <figure>
    <img src="/shots/look-blueprint.webp?v=5" alt="Blueprint look: ruled drafting paper and a Prussian-blue architectural entity diagram" width="1280" height="800" loading="lazy" />
    <figcaption><strong>Blueprint</strong> — drafting whiteprint and a Prussian-blue architectural schema sheet.</figcaption>
  </figure>
</div>

## Good to know

- On PostgreSQL the row counts in the sidebar are the catalog's estimates, so a large table costs nothing to list.
- A value larger than JavaScript can hold exactly (an id past 2^53) is shown as the database returned it, never rounded.
