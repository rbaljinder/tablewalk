/**
 * Committed & chained investigations (`"investigations"` in `tablewalk.json`):
 * config parsing, step-to-step chaining (`fromStep`), server runner with
 * redaction/shape-only enforcement, MCP shelf resource & `run-investigation`
 * prompt, and CLI `--investigation` execution.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Registry } from '@mistriwork/engine/host';
import { formatInvestigationConfigSnippet, parseInvestigationsConfig } from '../src/shared/investigations.js';
import { applyExtendedDiskConfig } from '../src/server/cli/vaultConfig.js';
import { bindShelf } from '../src/server/mcp.js';
import { listResources, readResource, shelfOf } from '../src/server/mcp/shelf.js';
import { getPrompt, listPrompts } from '../src/server/mcp/prompts.js';
import { formatInvestigationMarkdown, runInvestigation } from '../src/server/investigations.js';

const CLI = fileURLToPath(new URL('../src/server/index.ts', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'tablewalk-investigations-'));
after(() => rmSync(dir, { recursive: true, force: true }));

function makeDb(name: string): string {
  const file = join(dir, `${name}.sqlite`);
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE customer (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL);
    CREATE TABLE invoice (
      id INTEGER PRIMARY KEY,
      customer_id INTEGER NOT NULL REFERENCES customer(id),
      total REAL NOT NULL,
      status TEXT NOT NULL
    );
    INSERT INTO customer (id, name, email) VALUES
      (1, 'Harbour Freight', 'ops@harbour.test'),
      (2, 'Dry Creek', 'hi@drycreek.test'),
      (3, 'Quiet Co', 'quiet@example.test');
    INSERT INTO invoice (id, customer_id, total, status) VALUES
      (1001, 1, 250.0, 'issued'),
      (1002, 1, 900.0, 'paid'),
      (1003, 2, 45.0, 'issued');
  `);
  db.close();
  return file;
}

describe('committed and chained investigations', () => {
  test('parses valid config with chained steps and rejects invalid step references', () => {
    const parsed = parseInvestigationsConfig(
      [
        {
          name: 'Account billing',
          description: 'Look up account by email then pull its invoices.',
          parameter: 'email',
          steps: [
            { base: 'customer', path: 'email', columns: ['id', 'name', 'email'] },
            { base: 'invoice', path: 'customer_id', fromStep: { step: 0, column: 'id' }, order: ['total desc'], limit: 10 },
          ],
        },
      ],
      'tablewalk.json',
    );
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].reads.length, 2);
    assert.deepEqual(parsed[0].reads[1].fromStep, { step: 0, column: 'id' });
    assert.equal(parsed[0].source, 'config');

    const snippet = JSON.parse(formatInvestigationConfigSnippet(parsed[0])) as { investigations: unknown[] };
    assert.equal(snippet.investigations.length, 1);

    assert.throws(
      () =>
        parseInvestigationsConfig(
          [{ name: 'Bad', steps: [{ base: 'invoice', path: 'customer_id', fromStep: { step: 0, column: 'id' } }] }],
          'tablewalk.json',
        ),
      /must reference an earlier step/,
    );
    assert.throws(() => parseInvestigationsConfig([{ name: 'Empty', steps: [] }], 'tablewalk.json'), /1 to 6 read steps/);
  });

  test('executes chained steps server-side, works under redaction, and refuses rows: false', async () => {
    const file = makeDb('acct');
    const investigations = parseInvestigationsConfig(
      [
        {
          name: 'Account billing',
          parameter: 'email',
          steps: [
            { base: 'customer', path: 'email', columns: ['id', 'name', 'email'] },
            { base: 'invoice', path: 'customer_id', fromStep: { step: 0, column: 'id' }, order: ['id asc'] },
          ],
        },
      ],
      'tablewalk.json',
    );

    const base = new Registry();
    base.add({ name: 'acct', url: file, source: 'config' });
    base.add({ name: 'shape', url: file, rows: false, source: 'config' });
    const { registry } = applyExtendedDiskConfig(
      base,
      JSON.stringify({ redact: true, connections: [{ name: 'acct', url: file }] }),
      'tablewalk.json',
      true,
    );
    bindShelf(registry, { views: [], queries: [], pages: [], investigations });

    try {
      const result = await runInvestigation(registry, { name: 'Account billing', input: 'ops@harbour.test', connection: 'acct' });
      assert.equal(result.steps.length, 2);
      assert.equal(result.steps[0].rows.length, 1);
      // Step 2 chained from step 1's `id = 1` and returned both invoices.
      assert.equal(result.steps[1].rows.length, 2);
      assert.deepEqual(
        result.steps[1].rows.map((r) => r.id),
        [1001, 1002],
      );
      assert.deepEqual(result.steps[1].chainedFrom, { step: 1, column: 'id', values: 1 });
      // Redacted email is masked in output while the runbook still succeeds.
      assert.notEqual(result.steps[0].rows[0].email, 'ops@harbour.test');

      // Chained step skips cleanly when step 1 matches 0 rows.
      const emptyRes = await runInvestigation(registry, { name: 'Account billing', input: 'nobody@example.test', connection: 'acct' });
      assert.equal(emptyRes.steps[0].rows.length, 0);
      assert.match(emptyRes.steps[1].skipped ?? '', /No values/);

      const md = formatInvestigationMarkdown(result);
      assert.match(md, /# Investigation: Account billing/);
      assert.match(md, /Chained from step 1/);

      // Shape-only connection is refused.
      await assert.rejects(
        () => runInvestigation(registry, { name: 'Account billing', input: 'ops@harbour.test', connection: 'shape' }),
        /shape-only/,
      );
    } finally {
      await registry.closeAll();
    }
  });

  test('exposes tablewalk://{connection}/investigations MCP resource and run-investigation prompt', async () => {
    const file = makeDb('mcp');
    const registry = new Registry();
    registry.add({ name: 'shop', url: file, source: 'config' });
    const investigations = parseInvestigationsConfig(
      [
        {
          name: 'Account billing',
          description: 'Find customer and their invoices.',
          parameter: 'email',
          steps: [
            { base: 'customer', path: 'email', columns: ['id', 'name'] },
            { base: 'invoice', path: 'customer_id', fromStep: { step: 0, column: 'id' } },
          ],
        },
      ],
      'tablewalk.json',
    );
    bindShelf(registry, { views: [], queries: [], pages: [], investigations });

    try {
      let listed: unknown;
      listResources(registry, shelfOf(registry), (msg) => {
        listed = msg;
      });
      const resources = ((listed as { result: { resources: Array<{ uri: string }> } }).result.resources ?? []).map((r) => r.uri);
      assert.ok(resources.some((u) => u.endsWith('/investigations')));

      let readMsg: unknown;
      await readResource(registry, shelfOf(registry), { uri: `tablewalk://${registry.active}/investigations` }, (msg) => {
        readMsg = msg;
      });
      const text = (readMsg as { result: { contents: Array<{ text: string }> } }).result.contents[0].text;
      assert.match(text, /## Account billing/);
      assert.match(text, /chained from step 1\.id/);

      let promptsMsg: unknown;
      listPrompts((msg) => {
        promptsMsg = msg;
      });
      const promptNames = (promptsMsg as { result: { prompts: Array<{ name: string }> } }).result.prompts.map((p) => p.name);
      assert.ok(promptNames.includes('run-investigation'));

      let promptBody: unknown;
      await getPrompt(registry, { name: 'run-investigation', arguments: { name: 'Account billing', input: 'ops@harbour.test' } }, (msg) => {
        promptBody = msg;
      });
      const messages = (promptBody as { result: { messages: Array<{ content: { text?: string } }> } }).result.messages;
      assert.ok(messages.some((m) => /ops@harbour\.test/.test(m.content.text ?? '')));
    } finally {
      await registry.closeAll();
    }
  });

  test('runs committed chained investigation end-to-end via CLI --investigation --param --format md', () => {
    const file = makeDb('cli');
    const cfgPath = join(dir, 'tablewalk.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        connections: [{ name: 'shop', url: file }],
        investigations: [
          {
            name: 'Account billing',
            parameter: 'email',
            steps: [
              { base: 'customer', path: 'email', columns: ['id', 'name'] },
              { base: 'invoice', path: 'customer_id', fromStep: { step: 0, column: 'id' }, order: ['id asc'] },
            ],
          },
        ],
      }),
    );

    const res = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        CLI,
        '--config',
        cfgPath,
        '--investigation',
        'Account billing',
        '--param',
        'email=ops@harbour.test',
        '--format',
        'md',
      ],
      { encoding: 'utf8' },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /# Investigation: Account billing/);
    assert.match(res.stdout, /Harbour Freight/);
    assert.match(res.stdout, /1001/);
    assert.match(res.stdout, /1002/);
  });
});
