import { DEMO, expect, test, type Page } from './support/ownServers';
import { dataRows, open } from './support/app';

test.use({ servers: ['explorer'] });

async function openFixture(page: Page) {
  await open(page, DEMO, 'customer');
  await dataRows(page).filter({ hasText: 'Dry Creek Vineyards' }).click();
  await page.locator('#wb-extract-fixture-btn').click();
  return page.locator('#wb-record-modal');
}

test('a real masked fixture reports its columns outside the SQL and JSON', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const dialog = await openFixture(page);
  const notice = dialog.locator('.wb-fixture-notices');
  const copy = dialog.getByRole('button', { name: /Copy fixture|Copied!/ });
  await expect(copy).toBeEnabled();
  await expect(notice).toBeEmpty();
  await dialog.getByLabel('Mask PII').check();
  await expect(notice).toContainText('customer.name');
  await expect(notice).not.toContainText('Dry Creek Vineyards');
  await copy.click();
  const sql = await page.evaluate(() => navigator.clipboard.readText());
  expect(sql).toContain('INSERT INTO');
  expect(sql).not.toContain('Dry Creek Vineyards');
  expect(sql).not.toContain('Masked columns');
  await dialog.getByRole('button', { name: 'insert_graph JSON' }).click();
  await copy.click();
  const text = await page.evaluate(() => navigator.clipboard.readText());
  expect(Object.keys(JSON.parse(text))).toEqual(['tables']);
  expect(text).not.toContain('Masked columns');
  await expect(notice).toContainText('customer.name');
});

test('limits clear while refreshing and a late reply cannot replace a newer failed request', async ({ page }) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/agent/call*', async (route) => {
    const request = route.request().postDataJSON();
    if (request.name !== 'fixture') return route.continue();
    if (request.arguments.redact)
      return route.fulfill({ json: { isError: true, content: [{ type: 'text', text: 'Fixture unavailable' }] } });
    if (!request.arguments.children) await held;
    await route.fulfill({ json: { structuredContent: { sql: 'SELECT 42', tables: [], truncated: ['invoice at 5 rows'] } } });
  });
  const dialog = await openFixture(page);
  const notice = dialog.locator('.wb-fixture-notices');
  const copy = dialog.getByRole('button', { name: 'Copy fixture' });
  await expect(notice).toContainText('may be incomplete');
  await expect(notice).toContainText('invoice at 5 rows');
  await dialog.getByLabel('Include child rows').uncheck();
  await expect(notice).toBeEmpty();
  await expect(copy).toBeDisabled();
  await dialog.getByLabel('Mask PII').check();
  await expect(dialog.locator('pre')).toHaveText('Fixture unavailable');
  const response = page.waitForResponse((r) => r.url().includes('/api/agent/call') && r.request().postDataJSON().name === 'fixture');
  release();
  await (await response).finished();
  await expect(copy).toBeDisabled();
  await expect(notice).toBeEmpty();
  await expect(dialog.locator('pre')).toHaveText('Fixture unavailable');
});
