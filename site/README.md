# Browser SQLite experiment

The normal site build only includes the sample demo. To try a local snapshot, install the root and site dependencies on Node 24 and run these commands from the repository root.

```sh
TABLEWALK_LOCAL_SQLITE=1 npm --prefix site run build
npm --prefix site run preview
```

Open [Local SQLite](http://127.0.0.1:4716/local/). Wait for **Ready to work offline**, disconnect if desired, then choose a standalone SQLite 3 backup. Use synthetic data while evaluating the experiment. A live database that depends on its WAL may be incomplete. Export a consistent backup first.

## What stays local

The page loads its runtime before enabling the file picker. It then blocks new connections with a content security policy. Each session uses a fresh inline worker, including when opening a second file offline. Navigation uses in-memory indexes. The page never places record data into URLs, browser storage or server requests. Close, cancel, timeout and page exit terminate the worker. This clears application state without promising secure erasure by the browser or operating system.

The worker checks the header and size, turns off trusted schema behavior and enables query-only mode. It reads ordinary tables, quotes identifiers and binds values. It accepts no user SQL. The limits are 16 MiB, 128 tables, 50 columns per table, 20 rows per batch, 32 history entries and 10 seconds per read. Views, virtual tables and generated columns are skipped. Binary and shortened keys cannot be followed.

## Verification

Every site build tests the local reader against the public demo seed, including customer counts, composite shipments, self-references and empty relationships. With Chromium installed through Playwright, run the following after an opt-in build.

```sh
node site/check-private.mjs
```

This serves the built assets on loopback. It checks desktop and emulated mobile Chromium for offline navigation, cancellation, rejected input, safe text rendering, session cleanup and storage or network activity. Real mobile device memory and cross-browser testing remain before enabling public builds.

## Sharing the record interface

The published Workbench Grid rendered sample worker rows in a standalone prototype. It formatted dates and booleans, while the SQLite inspector shows stored values. A minified prototype with React and the Grid cost about 359 KB of gzip JavaScript and 31 KB of gzip CSS before fonts. The existing demo controller and shared record inspector together cost about 4.4 KB compressed, excluding the SQLite worker and runtime.

Both browser readers use the same field display and record inspector. They share key labels, parent buttons, related counts and previous/next behavior. Only the sample accepts typed queries. The local reader passes opaque link indexes to its worker. A future shared Workbench component would need a standalone read-only record renderer accepting fields, keys, relationship counts and navigation callbacks without global connection state.
