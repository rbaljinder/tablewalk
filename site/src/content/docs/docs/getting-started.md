---
title: Getting started
description: Try tablewalk with a sample database, follow a customer to an invoice, then open your own database or export.
---

[Try the sample database in your browser](/#demo) with no setup. Use **Full screen** to expand the demo. Select a row to open the record, follow a linked field to its parent, or choose a table under **Related** to see the rows that point back to it. **Rows** returns to the list. **Back** retraces your steps.

The browser demo runs a read-only copy of SQLite on your device. Tablewalk queries can page through the sample tables. SQL and grouped results show up to 120 rows and let you inspect the returned fields.

For the full app, start the demo locally. You’ll need **Node.js 24.22.1 or newer** for the command line. The [desktop app](/docs/desktop/) includes its own runtime.

## Start the demo

Run this command in a terminal and leave it running while you explore.

```sh
npx tablewalk --demo
```

tablewalk builds a temporary SQLite database and opens it in your browser. If the tab doesn’t open, use the address printed in the terminal, usually `http://localhost:4111`. The server listens on your machine only by default.

After the welcome tour, choose **Open invoice 1897** to [find a repeat purchase](#find-a-repeat-purchase). Choose **Explore examples** to open a [working view or page](/docs/pages/#try-the-examples). You can dismiss the walkthrough and explore any table.

## Find a customer

If the welcome tour appears, finish or dismiss it first. Click the query bar at the top of the page, paste this query, and press **Enter**.

```text
customer name = "Harbour Freight"
```

Open the row with ID **1**. The record shows the customer’s fields and a **Related** list of tables that point to this customer.

## Open an invoice

Select **invoice** under **Related** to see all six invoices. Open **1001** at the bottom of the list. Check that the total is **627.95**. The `customer_id` link takes you back to Harbour Freight.

You can also find the customer’s invoices directly. The dot in `customer_id.name` follows the foreign key to the customer’s name.

```text
invoice customer_id.name = "Harbour Freight" sort id
```

## Inspect a line item

From invoice **1001**, follow **invoice_line** to see the two items. The first line contains one `SKU-100` and the second contains two `SKU-300`. Open a line and follow its `sku` link to see the product.

![Invoice 1001 showing the customer link and two invoice lines with clickable product codes](/shots/invoice.webp?v=1)

Use **Back** to retrace your steps.

## Find a repeat purchase

Try the [browser challenge](/#demo). Start with Harbour Freight’s invoice **1897** and follow **SKU-1030**. Which other invoice includes that product?

In the local demo, choose **Open invoice 1897**, then **Follow SKU-1030**. The Workbench runs the query below. Open the other row and follow its `invoice_id` to check the payment status.

You can also paste this query into the query bar. The customer filter keeps purchases by other customers out of the results.

```text
invoice_line invoice_id.customer_id = 1 and sku = "SKU-1030" show invoice_id, line_no, quantity sort invoice_id, line_no
```

You should see **1765** and **1897**. Open invoice **1765** and follow **invoice_line** to see what else the customer bought.

Press `Ctrl+C` in the terminal to stop the server when you’re done.

## What you can open

To open your own data, replace `--demo` with a file path or connection URL. Connections start **read-only**. To allow edits, [enable writes for that connection](/docs/writing/).

| Source | Command |
| --- | --- |
| Connection form or demo | `npx tablewalk` |
| SQLite | `npx tablewalk ./app.db` |
| SQL dump | `npx tablewalk ./dump.sql` |
| CSV, TSV or NDJSON file or folder | `npx tablewalk ./exports/` |
| PostgreSQL | `npx tablewalk postgres://user@host:5432/db` |
| MySQL or MariaDB | `npx tablewalk mysql://user@host/db` |
| DuckDB | `npx tablewalk ./analytics.duckdb` |
| Parquet file or directory | `npx tablewalk ./events.parquet` |
| SQL Server | `npx tablewalk mssql://user@host/db` |
| ClickHouse | `npx tablewalk clickhouse://host:8123/db` |
| [REST API with an OpenAPI 3 spec](/docs/connections/#an-api-instead-of-a-database) | `npx tablewalk --openapi ./spec.json --api-token-env API_TOKEN` |
| Environment variable | `npx tablewalk --db "$DATABASE_URL"` |
| [Multiple connections](/docs/connections/) | `npx tablewalk --config team.json` |

SQLite also accepts `.sqlite`, `.sqlite3`, and `sqlite:<path>`. For dumps and text exports, tablewalk builds a temporary read-only SQLite database and infers keys and `<stem>_id` references.

The URL aliases `postgresql://`, `mariadb://`, `sqlserver://`, and `ch://` work too. If no config file names connections, tablewalk reads `DATABASE_URL` automatically.

MySQL and MariaDB need `mysql2`, DuckDB and Parquet need `@duckdb/node-api`, and SQL Server needs `mssql`. [Install the matching driver](/docs/faq/#messages) alongside tablewalk.

Add `--open` to have it open your browser, and `--port <n>` to listen somewhere other than 4111.

## With no database named

Run `npx tablewalk` alone and the page offers the sample database or a form to connect one. A connection added here is read-only. Only a [config file](/docs/connections/) can make one writable.

![The welcome page: "Follow the data", with buttons to open the sample database or connect one](/shots/connect.webp?v=7)

## The first page

On the home page, use the sidebar to filter tables and views. Hover over a table in the diagram to highlight its neighbors. **Join paths** finds a route between two tables, and **Check shape & perf** looks for missing indexes, slow scans, and unusual data.

![The sample database home page with the table list, schema summary, and query bar](/shots/home.webp?v=7)

## Next

- Press `⌘K` (`Ctrl+K` on Windows or Linux) to search across tables, records, and recent queries. See [keyboard shortcuts](/docs/keyboard/).
- Press `?` to see [query examples](/docs/query/) for your schema, or open **SQL** for the [SQL workbench](/docs/browsing/#sql-workbench-and-sql-workspaces).
- Open **Preferences** in the `···` menu to [change the theme and density](/docs/browsing/#looks-and-preferences), or choose **Take the tour** for a guided introduction.
- [Connect a coding agent](/docs/mcp/) to explore the same database with MCP.
