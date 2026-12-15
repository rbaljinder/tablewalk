import { DEMO, expect, test, type Page } from './support/ownServers';
import { open } from './support/app';
test.use({ servers: ['explorer'] });
async function library(page: Page, tool: string) {
  const button = page.getByRole('button', { name: 'Views and pages' });
  if (await button.isVisible()) await button.click();
  else {
    await page.getByRole('button', { name: 'Search ⌘K' }).click();
    await page.getByRole('combobox', { name: 'Search' }).fill('Views and pages');
    await page.getByRole('option').filter({ hasText: 'Views and pages' }).first().click();
  }
  await page.getByRole('button', { name: tool, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: tool });
  await expect(dialog).toBeVisible();
  return dialog;
}
test('reuse the steps with two customers, without storing inputs or sharing row values', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await open(page, DEMO, 'customer');
  const d = await library(page, 'Investigations');
  const add = d.getByLabel('Add related step');
  await add.selectOption({ label: 'invoice · customer_id' });
  await d.getByLabel('Investigation name').fill('Orders');
  await d.getByLabel('Input name').fill('account');
  const input = d.getByLabel('Input value');
  await input.fill('bad');
  await expect(d.getByText('Run investigation')).toBeDisabled();
  await input.fill('1');
  await d.getByText('Run investigation').click();
  await expect(d.locator('.tw-results')).toHaveCount(2);
  await expect(d.locator('.tw-results').last()).toContainText('1001');
  await input.fill('2');
  await expect(d.locator('.tw-results')).toHaveCount(0);
  await d.getByText('Run investigation').click();
  await expect(d.locator('.tw-results').last()).toContainText('1003');
  await expect(d).not.toContainText('1001');
  await input.fill('90807060');
  await d.getByText('Save steps').click();
  await expect(d).toContainText('Steps saved');
  const saved = await page.evaluate(() => localStorage.getItem('tablewalk.investigations.v1.demo'));
  expect(saved).toContain('Orders');
  expect(saved).not.toContain('90807060');
  await d.getByText('Agent brief').click();
  await d.getByText('Copy steps').click();
  const brief = await page.evaluate(() => navigator.clipboard.readText());
  expect(brief).toEqual(await d.locator('details pre').innerText());
  expect(brief).toContain('account');
  expect(brief).not.toContain('90807060');
  await page.reload();
  await library(page, 'Investigations');
  await d.getByLabel('Saved in this browser').selectOption('Orders');
  await expect(input).toHaveValue('');
  await expect(d.locator('code')).toHaveCount(2);
  await page.route('**/api/run', async (route) => {
    await route.abort();
  });
  await input.fill('1');
  await d.getByText('Run investigation').click();
  await expect(d).toContainText('Stopped at step 1');
});
test('template copies are checked against the target and keep filters without overwriting the source', async ({ page }) => {
  await open(page, DEMO, 'customer');
  const d = await library(page, 'Page templates');
  await d.getByLabel('Use a layout').selectOption('-1');
  await d
    .getByLabel('Page JSON')
    .fill(JSON.stringify({ pages: [{ label: 'Bad page', base: 'missing_table', sections: [{ kind: 'fields' }] }] }));
  await d.getByText('Preview in builder').click();
  await expect(d.getByRole('alert')).toContainText('missing_table');
  await d.getByLabel('Use a layout').selectOption('0');
  await d.getByText('Preview in builder').click();
  const builder = page.locator('.pb');
  await expect(builder.getByLabel('Page name')).toHaveValue('Customer review (edited)');
  await expect(builder.locator('.pb-list').first().getByLabel('Filter rows')).toHaveValue('status = issued and total > 500');
  await builder.getByLabel('Page name').fill('Template copy');
  await builder.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('.page-title')).toHaveText('Template copy');
});

test('replace a saved filter with an input, never retaining the original value', async ({ page }) => {
  const views = [
    {
      id: 'v1',
      name: 'For one account',
      base: 'invoice',
      source: 'config',
      columns: [{ path: 'id' }, { path: 'total' }],
      filter: { groups: [[{ path: 'customer_id', op: '=', value: 739506 }]] },
      orderBy: [{ path: 'total', direction: 'desc' }],
    },
  ];
  await page.route('**/api/views?*', (r) => r.fulfill({ json: { views } }));
  await page.setViewportSize({ width: 390, height: 800 });
  await open(page, DEMO, 'invoice');
  const d = await library(page, 'Investigations');
  await d.getByLabel('Start from a view').selectOption({ label: 'For one account' });
  await d.getByLabel('Investigation name').fill('Invoices');
  await d.getByLabel('Input value').fill('1');
  await d.getByText('Save steps').click();
  await d.getByText('Run investigation').click();
  await expect(d.locator('tbody tr')).toHaveCount(2);
  await expect(d.locator('tbody tr').first()).toContainText('1001');
  expect(await page.evaluate(() => localStorage.getItem('tablewalk.investigations.v1.demo'))).not.toContain('739506');
  await d.getByLabel('Input value').fill('2');
  await d.getByText('Run investigation').click();
  await expect(d.locator('tbody tr')).toHaveCount(1);
  await expect(d.locator('tbody tr')).toContainText('1003');
  await d.getByText('Agent brief').click();
  await d.getByRole('checkbox').check();
  await expect(d.locator('details pre')).toContainText('customer_id = 2');
  await d.getByLabel('Input value').fill('3');
  await expect(d.getByRole('checkbox')).not.toBeChecked();
});
