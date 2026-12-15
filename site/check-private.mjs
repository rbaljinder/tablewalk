// Run from a checkout with the root Playwright dependencies and an opt-in build.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { chromium } from 'playwright';
import sqlite from 'sql.js';

const dist = new URL('./dist/', import.meta.url);
const server = createServer((req, res) => {
  const path = req.url === '/local/' ? 'local/index.html' : req.url.slice(1);
  if (path !== 'local/index.html' && !/^_astro\/[\w.-]+$/.test(path)) return res.writeHead(404).end();
  const type = path.endsWith('.wasm') ? 'application/wasm' : path.endsWith('.js') ? 'text/javascript' : 'text/html';
  res.writeHead(200, { 'Content-Type': type }).end(readFileSync(new URL(path, dist)));
});
assert.ok(readdirSync(dist).includes('local'), 'Build with TABLEWALK_LOCAL_SQLITE=1 first');
const SQL = await sqlite();
const db = new SQL.Database();
db.run(`
  CREATE TABLE private_parent(tenant, id, name, PRIMARY KEY(tenant,id));
  CREATE TABLE private_child(a, b, FOREIGN KEY(a,b) REFERENCES private_parent);
  INSERT INTO private_parent VALUES (1,1,'wrong'), (2,1,'private_marker<img src="/leak">');
  INSERT INTO private_child VALUES (2,1);
`);
const file = { name: 'private_filename.db', mimeType: 'application/octet-stream', buffer: Buffer.from(db.export()) };
db.close();
const browser = await chromium.launch();
server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  for (const width of [1280, 390]) {
    const context = await browser.newContext({
      viewport: { width, height: 800 },
      isMobile: width === 390,
      colorScheme: width === 390 ? 'dark' : 'light',
    });
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    const logs = [],
      requests = [];
    page.on('console', (m) => logs.push(m.text()));
    page.on('pageerror', (err) => logs.push(err.message));
    const url = 'http://127.0.0.1:' + server.address().port + '/local/';
    const wait = (text) => page.getByText(text, { exact: true }).waitFor();
    const click = (text) => page.getByRole('button', { name: text, exact: true }).click();
    const ready = () => wait('Ready to work offline');
    try {
      await page.goto(url);
      await ready();
      context.on('request', (r) => requests.push(r.url()));
      await context.setOffline(true);
      await page.setInputFiles('#file', file);
      await click('Open 1');
      await click('2 → private_parent');
      await page.locator('#record h3').filter({ hasText: 'private_marker' }).waitFor();
      assert.equal(await page.locator('img').count(), 0);
      await page.locator('[data-relations] button').click();
      await click('← Back');
      await page.locator('#record h3').waitFor();
      assert.equal(await page.evaluate(() => document.body.scrollWidth <= innerWidth), true);
      await click('Close file');
      await wait('File closed. Session cleared.');
      assert.equal(page.workers().length, 0);
      assert.doesNotMatch(await page.content(), /private_/);
      await click('Choose another file');
      await ready();
      await page.setInputFiles('#file', { ...file, buffer: Buffer.of(1, 2, 3) });
      await page.getByText(/Choose an unencrypted/).waitFor();
      await click('Choose another file');
      await ready();
      // Cancel in the same turn as selection so even a fast worker is interrupted.
      await page.evaluate(() => {
        const data = new DataTransfer();
        data.items.add(new File([new Uint8Array(16000000)], 'private_cancel'));
        const input = document.querySelector('#file');
        input.files = data.files;
        input.dispatchEvent(new Event('change'));
        document.querySelector('#close').click();
      });
      await wait('File closed. Session cleared.');
      await click('Choose another file');
      await ready();
      await page.setInputFiles('#file', file);
      await wait('Open 1');
      assert.equal(await page.locator('#back').isDisabled(), true);
      await click('Close file');
      // Chromium reports worker script loads under local blob URLs.
      assert.deepEqual(
        requests.filter((u) => !u.startsWith('blob:' + new URL(url).origin + '/')),
        [],
      );
      assert.doesNotMatch(requests.join(' '), /private_/);
      assert.equal(page.url(), url);
      assert.deepEqual(await context.storageState({ indexedDB: true }), { cookies: [], origins: [] });
      assert.deepEqual(await page.evaluate(async () => [sessionStorage.length, await caches.keys()]), [0, []]);
      assert.deepEqual(logs, []);
      console.log(width, 'offline, composite keys, cleanup, cancellation and privacy passed');
    } catch (err) {
      console.error(logs, await page.locator('#status').textContent());
      throw err;
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
  server.close();
}
