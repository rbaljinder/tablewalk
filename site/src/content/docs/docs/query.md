---
title: Query language
description: The one-line language in tablewalk's query bar. A table, then conditions, paths through foreign keys, counts and dates, compiled to one bounded SQL statement.
---

Start with a table name, add a filter, then choose how to sort the results. Try this in the [browser demo](/#demo) or [start the full app locally](/docs/getting-started/#start-the-demo).

```text
invoice total >= 500 sort total desc
```

The result includes invoices for at least 500, largest first. To keep only Australian customers, follow the foreign keys from the invoice to the customer and then the country.

```text
invoice total >= 500 and customer_id.country_code.name = Australia sort total desc
```

Each query compiles to one read-only SQL statement with a row limit. Select **SQL** to inspect it.

- Press `Tab` or `Ctrl+Space` to complete names, paths, allowed values, or date windows. For example, `customer_id.` suggests columns on `customer`.
- Press `?` for examples using your own schema.
- Press `⌘K` or `Ctrl+K` to rerun recent queries and breakdowns, including across sibling environments.

## Filters

A condition comes straight after the table. `where` (or `filter`) may go before it.

| Write | Means |
| --- | --- |
| `status = paid` | equals; also `!=`, `<`, `<=`, `>`, `>=` |
| `name contains freight` | anywhere in the text, any case |
| `name startswith Har` | at the start; `endswith` too |
| `name like Wh%` | your own wildcards: `%` any run, `_` one character |
| `status in (paid, void)` | any of them; `not in` for none |
| `total between 100 and 500` | a range, both ends included |
| `email is empty` | no value; `is not empty` for the rest |
| `name = "Harbour Freight"` | quote a value with spaces |
| `actual_hours > estimated_hours` | compare two columns |

Combine them with `and`, `or` and parentheses. `and` binds tighter than `or`:

```text
invoice (status = issued or status = draft) and total > 1000
```

A typo is caught before anything runs, with the likely fix: `"totl" is not a column on invoice. Did you mean "total"?`

## Walking a foreign key

A dot follows a foreign key to the row it names, up to four steps along:

```text
invoice_line invoice_id.customer_id.country_code.name = Australia
```

Where a key has more than one column, join the columns with `+`: `shipment invoice_id+line_no.sku = SKU-100`.

To ask about the rows that point *at* a row, use `any` or `no`, with `via` naming the column when there is more than one:

```text
customer any invoice where total > 500
employee no employee via manager_id
```

## Choosing and sorting

```text
invoice show id, invoice_date, total, customer_id.name as customer sort total desc limit 20
```

- `show` (or `select`) picks the columns, in order. A path works here too, and `as` names it.
- `sort` (or `order by`) takes several columns, each with `desc` if you want it.
- `limit` caps the rows.

With no `sort`, rows come newest first wherever an indexed column allows it.

## Counts and sums on each row

```text
customer show name count invoice via customer_id as invoices sum invoice.total via customer_id as revenue sort invoices desc
```

On PostgreSQL, name the child table with its schema: `count public.invoice via customer_id`.

## Dates

A date phrase is a window, so `invoice_date = last 30 days` keeps the rows inside it.

| Write | Window |
| --- | --- |
| `today` | also `yesterday`, `tomorrow` |
| `this week` | also `last week`; weeks start on Monday |
| `this month` | also `last month`, `this year`, `last year` |
| `this quarter` | also `last quarter`, `next quarter` |
| `last 30 days` | also `last 12 hours`, `last 6 weeks`, `last 3 months` |
| `next 7 days` | the same units, forward |
| `previous 30 days` | the window just before `last 30 days` |
| `now` | this moment, to compare with: `due_at < now` |

## Breakdowns

Use `by` to group rows and calculate a count, sum, or average for each group. Try these examples in the [browser demo](/#demo).

```text
invoice count by status
invoice count, sum total as billed by month invoice_date sort billed desc limit 12
invoice sum total as billed, count by customer_id.country_code.name as country sort billed desc
```

The third query follows each invoice to its customer and then to the customer’s country. India appears first in the demo, with 792,637 billed across 72 invoices.

- Combine `count`, `count distinct <column>`, `sum`, `avg`, `min`, and `max` by separating measures with commas.
- Group dates by `day`, `month`, `quarter`, or `year`.
- Group by up to three columns or paths.

In the full app, select **Chart** and choose a numeric measure. Switch between **Bar**, **Line**, and **Donut** views. Time groups start in **Line** view. Click a bar, point, or slice to see the rows behind it.

![Bar chart of invoice totals by country with the amount billed and invoice count for each country](/shots/breakdown-charts.webp?v=2)

## When it cannot say it

The language covers filtering, walking and counting. For window functions, CTEs, self-joins or multi-statement SQL files, open the drag-resizable SQL workbench (`⌘⇧↵` or **SQL** in the top bar). **Edit** in the SQL panel starts it from the statement your query compiled to, and **Plan** opens its execution plan directly.

![The SQL workbench with a folder of queries, a named parameter, and query results](/shots/sql.webp?v=6)

For a query you run regularly, save a `.sql` file in a [workspace](/docs/browsing/#sql-workbench-and-sql-workspaces). You can run it with named parameters from the [command line](/docs/cli/#running-and-exporting-sql-files) or [MCP](/docs/mcp/#exporting-data).

- **Explain** shows the plan without returning rows. Look for sequential scans and index seeks on PostgreSQL or SQLite.
- **Verify DDL** tests schema changes in a separate SQLite copy or a PostgreSQL transaction that rolls back. Review the schema diff and any new lint findings before [enabling writes](/docs/writing/).
- **Compare envs** runs a read-only `SELECT` across sibling environments. Choose **Diff envs** to see which rows changed.

![The SQL editor showing a visual execution plan with sequential scan and index badges alongside Verify DDL and Compare envs](/shots/explain.webp?v=6)
