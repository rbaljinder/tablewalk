---
title: Pages, layouts and views
description: Keep the work you build in tablewalk. Saved filters and views, record layouts, and pages that gather a record with everything around it.
---

Open **Views and pages** in the Workbench sidebar or search for it with **⌘K** or **Ctrl+K**. Choose a starting table to compose a view, build a page, or open a suggested page. Search by name or table to find work you already saved.

Use a **view** to find records across tables. Use a **page** to see what matters about one record. For example, start with a list of large invoices, then open a customer to compare that invoice with the rest of their history.

## Try the examples

Run [the local demo](/docs/getting-started/#start-the-demo) and choose **Explore examples**. You can also find both examples in **Views and pages**.

- **Large issued invoices** opens the view composer. Change the $500 threshold and watch the results update. Use **Save as…** to keep a personal copy in this browser.
- **Customer review** opens Harbour Freight’s account. Select the issued invoice count to see the matching records. **Copy layout** opens an editable draft. Choose **Preview** to check it, then **Save** to share the copy on this server.

The originals stay available. Tablewalk only adds examples to the sample database it generates.

## Reusable investigations

Choose **Views and pages → Investigations**. An investigation runs up to six read-only queries on the active connection using the same input. Each step shows up to 20 rows.

1. Choose `customer` and match `id`. Add the related step `invoice · customer_id`. If your schema has invoice lines, add a step for those too.
2. Give the investigation a name and call the input `customer_id`. Choose **Save steps**. The definition stays in this browser for this connection. It contains no input value or result rows.
3. Enter a customer ID. Review the connection and queries, then choose **Run investigation**. Change the input to clear the previous results. **Cancel reads** stops the current request and the remaining steps.
4. **Open results** puts that query, including its values, in the address bar. To share only the structure, expand **Agent brief** and review the placeholders before copying. Including the input is optional. Copying never invokes an agent.

**Start from a view** lists saved views with one supported comparison and no aggregates. The comparison becomes an input. The investigation keeps the selected field paths and sort order, leaving the original view untouched. You can also start from a parent field in **Explore links** with **Reuse with another value**, chain a step from a prior step's output with **Chain from previous step**, or choose **Copy config** to commit an investigation in `tablewalk.json` (where it also becomes available on the MCP shelf and via `tablewalk --investigation`). If a field disappears, choose a valid column or remove the unavailable step. Schema-only (`"rows": false`) connections cannot run investigations; connections with row masking or hidden columns enforce those server policies on every step.

## Page templates

Open **Views and pages → Page templates**. Start from **Customer review**, choose an existing page, or paste one page exported with **Copy as JSON**. Review the layout and any filter values before sharing a definition. **Preview in builder** checks the template against the active schema and opens a new draft. Use **Preview** to inspect it with local records. Give the copy a new name and save it when ready. The original layout stays unchanged.

## Saved filters

A query on a table can be kept under a name. Click **+ Save this filter** beside the chips above the grid and name it: it becomes a tab beside **All** at the top of the table. Saved filters live in this browser.

## Views

A view keeps one row per record of its starting table. Add fields from a parent, such as a customer’s name, or summarize children, such as the number of lines on an invoice. The database stays unchanged.

### Find large invoices

1. Choose `invoice` in **Views and pages** and click **Compose view**.
2. Add `customer` under **Related tables**. Select the customer’s `name` and the invoice’s `id`, `total`, and `invoice_date`.
3. Enter `status = issued and total > 500` in **where**. Click the **total** heading to sort the largest amounts first. **SQL** shows the generated statement.
4. Choose **Browse results**. **Open record** goes to the invoice. **Open page** shows its page, and **customer page** follows the customer reference. Use Back to return after opening a record. To close just the results, press **Escape**.

In the [local demo](/docs/getting-started/#start-the-demo), 225 invoices match across all customers. The **Rows** setting limits how many appear in the preview. With the largest totals first, look for invoice **1897** and choose **customer page** to open Harbour Freight.

![Invoice view showing 50 of 225 matches, including Harbour Freight’s invoice 1897](/shots/view-composer.webp?v=2)

Browsing runs the view with the keys needed for navigation. A customer name can occur more than once. Tablewalk follows the declared relationship and only offers a target when it can identify the whole key. A missing customer leaves the invoice in the result.

### Save and share a view

**Save** keeps a personal view in this browser. **Save as…** creates a copy. Replacing an existing name asks first and keeps the bookmark and pin. A view from a configuration file stays in that file when you save a personal copy.

If another tab has saved a newer version, Tablewalk keeps your edits open. Use **Save as…** with a different name to keep both versions, or reload to see the saved version.

For teammates, choose **Copy definition**, review the filter values, and merge the entry into the `views` array in [tablewalk.json](/docs/connections/). A personal bookmark needs the original browser’s saved view. An unsaved view URL can contain query text, so check it before sharing.

A view in a config file is one line of the query language:

```json
{ "views": [{ "name": "Large issued invoices", "connection": "demo",
              "text": "invoice show id, customer_id, customer_id.name as customer, total, invoice_date where status = issued and total > 500 sort total desc limit 50" }] }
```

## Record layouts

A layout is how the record view arranges every row of one table. On a record, click **Layout**: tick the sections to show and move them up or down, choose the fields or columns inside each (**All**, **None**, or drag to arrange), set how many rows a related list holds, then **Save layout**. **Reset to default** returns to the layout tablewalk drew.

![The Record layout panel beside a customer record: sections with checkboxes and arrows, and the fields inside each to drag into order](/shots/layout.webp?v=6)

## Pages

A page gathers one record with what surrounds it: its fields, figures and related lists as tabs. Open one with **As a page →** on a record, or **Page →** on a table. Its address is `/{connection}/@{page}~{id}`, such as `/demo/@customer~1`.

![The customer page for Harbour Freight: its fields, then its invoices](/shots/page.webp?v=6)

tablewalk suggests a page for any table. **Copy layout** starts your own copy of it, and on a saved page **Layout** changes it. The star pins a page to the home screen.

### Build a customer review page

Start with **Open suggested page** for `customer`, choose a customer, and click **Copy layout**. Name the page **Customer review**.

1. Use the invoice list or add one with **+ List**. In **Filter rows**, enter `status = issued and total > 500`.
2. Choose **Count matching rows** and **Sum matching rows**. Select `total` for the sum and set its **Format** to **Money**. Both measures copy the filter and count all matching rows, even if the list only displays ten. Later edits to each filter are independent.
3. Add **+ Count** for the same invoice relationship. Leave this filter empty and label it **All invoices**.
4. Add **+ Breakdown** for invoices and group by `status`. Add **+ Timeline** for invoices, using `invoice_date` for the date, `id` for the text, and `status` for the badge.
5. Open **Layout options** to change field columns, section widths, placement, spacing, or how lists appear as tabs. Choose **Preview** to check the page at desktop and phone widths. **Save** makes it available to other browsers on this server. **Copy as JSON** gives you a definition for version control.

![Harbour Freight customer review showing six invoices, two matches totaling $30,439.95, a status breakdown and a timeline](/shots/customer-review.webp?v=2)

In the demo, Harbour Freight has **six invoices**. Two are issued and over $500, for a total of **$30,439.95**. Select the matching count to see invoices **1897** and **1001**. Invoice **1765** from the [repeat purchase](/docs/getting-started/#find-a-repeat-purchase) appears in the timeline but is already paid.

Choose another customer to see the same sections for their account.

**+ Timeline** starts with one stream. To combine multiple streams in a single timeline, edit the `streams` array in the exported JSON. The builder lets you change the date, text, badge and filter for each stream. Options such as `compact` are set in JSON and preserved when you edit the page.

### When two people edit a page

If another editor changes or deletes a page after you open it, your draft stays open. **Review latest** shows what the server has now. **Save a copy** gives your version a separate page and leaves the other editor’s work intact. You can also copy the JSON before closing the editor.

## Where it is kept

Layouts and pages are kept by the server, so every browser that reaches it sees them:

| What | File |
| --- | --- |
| Record layouts | `$XDG_CONFIG_HOME/tablewalk/layouts.json` |
| Saved pages | `$XDG_CONFIG_HOME/tablewalk/pages.json` |

`$XDG_CONFIG_HOME` is `~/.config` when it is not set. The files are plain JSON, keyed by connection and then table, so you can read them and copy them to another machine. Saved filters, composed views, pinned columns and saved SQL statements stay in the browser that saved them — carrying automatically across sibling environments of the same logical `database` (`billing@local`, `billing@staging`, `billing@prod`) while remaining separate from unrelated databases. To share them with teammates, put them in the config file.

## Sharing them with a team

A [config file](/docs/connections/) can carry `views`, `pages`, `layouts` and `queries` beside its connections, so the surfaces a team agrees on live in version control:

```json
{
  "layouts": [{
    "table": "customer", "connection": "demo", "name": "Account desk",
    "sections": [
      { "kind": "fields", "title": "Account", "show": ["name", "email", "credit_limit"] },
      { "kind": "list", "title": "Invoices", "from": "invoice", "whose": "customer_id",
        "show": ["id", "invoice_date", "total"], "limit": 5, "sort": "invoice_date desc" }
    ]
  }]
}
```

A list section names its rows with `from` and `whose`: the `invoice` rows whose `customer_id` is this customer. A committed layout fills in for a table nobody has laid out, and never replaces one somebody saved. A malformed entry stops the server with a message naming the entry and the fix.
