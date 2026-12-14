import { parsePagesConfig } from '@mistriwork/engine/shared/page.js';
import { DEMO, expect, test } from './support/ownServers';
import { dataRows, open, toast } from './support/app';

test.use({ servers: ['explorer'] });

test('compose a view, replace its bookmark and follow a customer key', async ({ page }) => {
  await open(page, DEMO, 'invoice');
  await page.getByRole('button', { name: 'Views and pages' }).click();
  await page.getByRole('button', { name: 'Compose view' }).click();
  const composer = page.getByRole('dialog', { name: 'View composer' });
  await composer.getByRole('button', { name: 'Add', exact: true }).last().click();
  for (const name of ['invoice_date date', 'total real', 'email text']) await composer.getByRole('checkbox', { name }).check();
  await composer.getByLabel('Filter', { exact: true }).fill('total > 500');
  await expect(composer.locator('.composer-preview')).toContainText('Harbour Freight');
  const saveAs = async () => {
    await composer.getByRole('button', { name: 'Save as…' }).click();
    const name = page.getByRole('textbox', { name: 'Name', exact: true });
    await name.fill('Large invoices');
    await name.press('Enter');
  };
  await saveAs();
  await expect(page).toHaveURL(/!view:v/);
  const link = page.url();
  await expect(composer).toContainText('Personal view');
  await composer.getByLabel('Rows', { exact: true }).fill('5');
  await composer.getByLabel('Rows', { exact: true }).press('Tab');
  await saveAs();
  await page.getByRole('button', { name: 'Replace', exact: true }).click();
  await expect(composer.getByRole('button', { name: 'Browse results' })).toBeEnabled();
  await expect(page).toHaveURL(link);
  await page.reload();
  await expect(composer.getByLabel('Rows', { exact: true })).toHaveValue('5');
  await expect(composer.getByLabel('Filter', { exact: true })).toHaveValue('total > 500');
  await expect(composer.locator('.composer-preview')).toContainText('Harbour Freight');
  await page.setViewportSize({ width: 390, height: 800 });
  const grid = composer.locator('.composer-preview .table-wrap');
  await composer.getByLabel('Filter', { exact: true }).fill('total > 600');
  // Click the heading text clear of the inline rename button.
  const total = grid.locator('th[title^="total "]');
  await total.click({ position: { x: 12, y: 8 } });
  await expect(total).toHaveClass(/sorted-asc/);
  await total.click({ position: { x: 12, y: 8 } });
  const checkSort = async () => {
    await expect(total).toHaveClass(/sorted-desc/);
    await expect(grid.locator('tbody tr').first()).toContainText('Dry Creek Vineyards');
  };
  await checkSort();
  for (const customer of ['Harbour Freight', 'Dry Creek Vineyards']) {
    await expect(grid).toContainText(customer);
    const left = await grid.evaluate((el) => {
      el.scrollLeft = 60;
      return el.scrollLeft;
    });
    expect(left).toBeGreaterThan(0);
    await composer.getByRole('button', { name: 'Browse results' }).click();
    const match = page.locator('.tw-results tbody tr').filter({ hasText: customer });
    await match.getByRole('button', { name: 'customer page' }).press('Enter');
    await expect(page.locator('.page-body')).toContainText(customer);
    await page.goBack();
    await expect(composer.getByLabel('Filter', { exact: true })).toHaveValue('total > 600');
    await checkSort();
    await expect.poll(() => grid.evaluate((el) => el.scrollLeft)).toBe(left);
  }
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    for (const control of [
      composer.locator('.composer-name'),
      composer.getByRole('button', { name: 'Save', exact: true }),
      composer.locator('.composer-close'),
      composer.getByRole('button', { name: 'Browse results' }),
    ]) {
      await control.focus();
      await expect(control).toBeFocused();
      const box = await control.boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width);
    }
  }
});

test('copy a filtered list into metrics and save a breakdown and timeline', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/' + DEMO + '/@customer~1');
  await page.getByRole('button', { name: 'Copy layout' }).click();
  const builder = page.locator('.pb');
  await builder.getByLabel('Page name').fill('Invoice review');
  const list = builder.locator('.pb-list').first();
  await list.getByLabel('Filter rows').fill('missing_column > 500');
  await builder.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(builder).toContainText('missing_column');
  await list.getByLabel('Filter rows').fill('status = issued and total > 300');
  // Both invoices match for customer 1, but only one fits in the list.
  await list.getByLabel('Rows', { exact: true }).fill('1');
  await list.getByText('Count matching rows').click();
  await list.getByText('Sum matching rows').click();
  await builder.locator('.pb-metric').first().getByLabel('Format').selectOption('money');
  for (const name of ['+ Breakdown', '+ Timeline']) {
    await builder.getByRole('button', { name }).click();
    await page
      .getByRole('menuitem', { name: /^invoice / })
      .first()
      .click();
  }
  await builder.getByLabel('Badge').selectOption('status');
  await builder.getByRole('button', { name: 'Preview', exact: true }).click();
  const preview = page.getByRole('dialog', { name: 'Unsaved page preview' });
  const frame = page.frameLocator('iframe[title="Page layout preview"]');
  await expect(frame.locator('.metric-number')).toHaveText(['$1,017.45', '2']);
  await expect(frame.locator('.page-list tbody tr')).toHaveCount(1);
  await preview.getByRole('button', { name: 'Mobile', exact: true }).click();
  await expect(frame.locator('.metric-number')).toHaveText(['$1,017.45', '2']);
  await preview.getByRole('button', { name: 'Close preview' }).click();
  await builder.getByRole('button', { name: 'Copy as JSON' }).click();
  const exported = await page.evaluate(() => navigator.clipboard.readText());
  const [restored] = parsePagesConfig(JSON.parse(exported), 'Invoice review export');
  const filtered = { from: 'invoice', path: 'customer_id', filter: 'status = issued and total > 300' };
  expect(restored.sections.filter((s) => s.kind === 'list')).toMatchObject([{ ...filtered, limit: 1 }]);
  expect(restored.sections.filter((s) => s.kind === 'metric')).toMatchObject([
    { ...filtered, fn: 'sum', column: 'total', format: 'money' },
    { ...filtered, fn: 'count' },
  ]);
  await builder.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(builder).toHaveCount(0);
  await expect(page.locator('.page-title')).toHaveText('Invoice review');
  await page.reload();
  await expect(page.locator('.page-title')).toHaveText('Invoice review');
  const figures = page.locator('.page-body .metric-number');
  await expect(figures).toHaveText(['$1,017.45', '2']);
  const reviewUrl = page.url();
  await figures.last().click();
  await expect(dataRows(page)).toHaveCount(2);
  for (const id of ['1001', '1002']) await expect(dataRows(page).filter({ hasText: id })).toHaveCount(1);
  await page.goto(reviewUrl.replace(/~1$/, '~2'));
  await expect(figures).toHaveText(['$0.00', '0']);
  await page.goto(reviewUrl);
  await page.getByRole('button', { name: 'Layout', exact: true }).click();
  await expect(builder.locator('.pb-metric')).toHaveCount(2);
  for (const metric of await builder.locator('.pb-metric').all())
    await expect(metric.getByLabel('Filter rows')).toHaveValue('status = issued and total > 300');
  await expect(builder.locator('.pb-metric').first().getByLabel('Format')).toHaveValue('money');
  await expect(builder.getByLabel('Badge')).toHaveValue('status');
  await expect(builder.locator('.pb-breakdown')).toHaveCount(1);
});

test('two browsers editing a page can keep both versions', async ({ page, browser }) => {
  await page.goto('/' + DEMO + '/@customer~1');
  await page.getByRole('button', { name: 'Copy layout' }).click();
  const builder = page.locator('.pb');
  await builder.getByLabel('Page name').fill('Concurrent edits');
  await builder.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(builder).toHaveCount(0);
  await expect(page.locator('.page-title')).toContainText('Concurrent edits');
  const other = await browser.newPage({ storageState: await page.context().storageState() });
  try {
    await other.goto(page.url());
    for (const tab of [page, other]) {
      await tab.getByRole('button', { name: 'Layout', exact: true }).click();
      await tab
        .locator('.pb-title-input')
        .first()
        .fill(tab === page ? 'Original edit' : 'Other edit');
    }
    await builder.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(builder).toHaveCount(0);
    const draft = other.locator('.pb');
    await draft.getByRole('button', { name: 'Save', exact: true }).click();
    await draft.getByRole('button', { name: 'Review latest' }).click();
    await expect(draft).toContainText('Original edit');
    await expect(draft.locator('.pb-title-input').first()).toHaveValue('Other edit');
    await draft.getByRole('button', { name: 'Save a copy' }).click();
    await expect(draft).toHaveCount(0);
    await expect(other.locator('.page-body')).toContainText('Other edit');
    await page.reload();
    await expect(page.locator('.page-body')).toContainText('Original edit');
    await page.getByRole('button', { name: 'Views and pages' }).click();
    const library = page.getByRole('dialog', { name: 'Views and pages' });
    await library.getByRole('searchbox').fill('Concurrent edits');
    await expect(library.getByText('No matching views.')).toBeVisible();
    await expect(library.getByRole('button', { name: /Concurrent edits/ })).toHaveCount(2);
  } finally {
    await other.close();
  }
});

test('a missing personal bookmark explains the scope and offers the library', async ({ page }) => {
  await page.goto('/' + DEMO + '/invoice!view:v-absent');
  const composer = page.getByRole('dialog', { name: 'View composer' });
  await expect(composer).toContainText('This view is unavailable here');
  await expect(composer.locator('.composer-preview')).not.toBeVisible();
  await composer.getByRole('button', { name: 'Views and pages' }).click();
  await expect(page.getByRole('button', { name: 'Compose view' })).toBeVisible();
});

test('the full library name opens it from the command palette', async ({ page }) => {
  await open(page, DEMO, 'invoice');
  await expect(page.getByRole('button', { name: 'Views and pages', exact: true })).toBeVisible();
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByRole('combobox', { name: 'Search' }).fill('Views and pages');
  await page.getByRole('option').filter({ hasText: 'Views and pages' }).first().click();
  await expect(page.getByRole('dialog', { name: 'Views and pages' })).toBeVisible();
});

test('a stale tab cannot silently overwrite a newer personal view', async ({ page }) => {
  await page.goto('/' + DEMO + '/invoice!view');
  const composer = page.getByRole('dialog', { name: 'View composer' });
  await expect(composer.locator('.composer-preview table')).toBeVisible();
  await composer.getByRole('button', { name: 'Save as…' }).click();
  const name = page.getByRole('textbox', { name: 'Name', exact: true });
  await name.fill('Collections');
  await name.press('Enter');
  await expect(page).toHaveURL(/!view:v/);
  const oldTab = await page.context().newPage();
  try {
    await oldTab.goto(page.url());
    const old = oldTab.getByRole('dialog', { name: 'View composer' });
    await expect(old.locator('.composer-preview table')).toBeVisible();
    await old.getByLabel('Filter', { exact: true }).fill('total > 700');
    await expect(old.locator('.composer-preview tbody tr')).toHaveCount(2);
    await composer.getByLabel('Filter', { exact: true }).fill('total > 500');
    await expect(composer.locator('.composer-preview tbody tr')).toHaveCount(3);
    await composer.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(composer.getByRole('button', { name: 'Browse results' })).toBeEnabled();
    await expect(toast(page)).toContainText('Saved');
    await old.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(toast(oldTab)).toContainText('view changed', { timeout: 4500 });
    await expect(old.getByLabel('Filter', { exact: true })).toHaveValue('total > 700');
    await page.reload();
    await expect(composer.getByLabel('Filter', { exact: true })).toHaveValue('total > 500');
  } finally {
    await oldTab.close();
  }
});

test('switching configured views keeps the row limit, preview request and query text in sync', async ({ page }) => {
  const views = [50, 5].map((limit) => ({
    id: 'config-invoices-' + limit,
    name: 'Top ' + limit,
    base: 'invoice',
    source: 'config',
    columns: [{ path: 'id' }, { path: 'customer_id.name', alias: 'customer' }, { path: 'total' }],
    orderBy: [{ path: 'total', direction: 'desc' }],
    limit,
  }));
  // Supply just the catalog. The Workbench runs each definition against real invoice rows.
  await page.route('**/api/views?*', (route) => route.fulfill({ json: { views } }));
  const previews: number[] = [];
  page.on('request', (req) => {
    if (new URL(req.url()).pathname === '/api/view/run' && req.method() === 'POST') {
      const data = req.postDataJSON();
      if (data.view?.base === 'invoice') previews.push(data.limit);
    }
  });
  await page.goto('/' + DEMO + '/invoice!view');
  const composer = page.getByRole('dialog', { name: 'View composer' });
  await expect(composer.locator('.composer-preview table')).toBeVisible();
  await composer.getByRole('button', { name: 'Text', exact: true }).click();
  for (const limit of [20, 50, 5]) {
    if (limit !== 20)
      await composer
        .locator('.composer-saved-open')
        .getByText('Top ' + limit, { exact: true })
        .click();
    await expect(composer.getByLabel('Rows', { exact: true })).toHaveValue(String(limit));
    await expect.poll(() => previews.at(-1)).toBe(limit);
    await expect(composer.locator('.composer-text')).toHaveValue(new RegExp('limit ' + limit + '$'));
  }
  await expect(composer.locator('.composer-preview tbody tr')).toHaveCount(5);
  await expect(composer.locator('.composer-text')).toHaveValue(/customer_id.name as customer[\s\S]*sort total desc/);
  const text = (await composer.locator('.composer-text').inputValue()).trim();
  await composer.getByRole('button', { name: 'Copy definition' }).click();
  const config = page.getByRole('dialog', { name: 'Review view definition' });
  const shared = JSON.parse(await config.locator('textarea').inputValue());
  expect(shared.views[0]).toEqual({
    name: 'Top 5',
    connection: DEMO,
    text,
  });
});

test('closing results keeps the draft and returns focus to Browse results', async ({ page }) => {
  await page.goto('/' + DEMO + '/customer!view');
  const composer = page.getByRole('dialog', { name: 'View composer' });
  const filter = composer.getByLabel('Filter', { exact: true });
  await expect(filter).toHaveAttribute('placeholder', 'credit_limit > 500');
  await filter.fill((await filter.getAttribute('placeholder'))!);
  const count = composer.getByRole('button', { name: 'Count', exact: true }).first();
  await count.click();
  await expect(composer.locator('.composer-preview tbody')).toContainText('Harbour Freight');
  const browse = composer.getByRole('button', { name: 'Browse results', exact: true });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    for (const method of ['Escape', 'Close']) {
      await browse.click();
      const results = page.getByRole('dialog', { name: /Browse results/ });
      await expect(results.locator('tbody')).toContainText('Harbour Freight');
      await expect(results.getByRole('button', { name: 'Open record, row 1', exact: true })).toBeVisible();
      if (width === 390) {
        const box = results.locator('.tw-results');
        expect(await box.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      }
      if (method === 'Escape') await page.keyboard.press('Escape');
      else await results.getByRole('button', { name: 'Close', exact: true }).click();
      await expect(results).toHaveCount(0);
      await expect(composer).toBeVisible({ timeout: 2500 });
      await expect(browse).toBeFocused();
      await expect(filter).toHaveValue('credit_limit > 500');
      await expect(composer.locator('.composer-preview thead')).toContainText(/count/i);
    }
  }
});

test('phone grids reserve room for values and remember a filter preference', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, DEMO, 'invoice');
  const toggle = page.locator('#wb-filter-toggle');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  const footer = page.locator('#wb-grid-agg-footer');
  await expect(footer).toContainText('total');
  await expect(footer).not.toContainText(/id:|sold_by:/);
  await toggle.click();
  await page.reload();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
});

test('new page naming continues to a draft and the preview fits a phone', async ({ page }) => {
  await open(page, DEMO, 'customer');
  await page.getByRole('button', { name: 'Views and pages' }).click();
  await page.getByRole('button', { name: 'New page', exact: true }).click();
  const name = page.getByRole('textbox', { name: 'Name', exact: true });
  await name.fill('Phone review');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  const editor = page.locator('.pb');
  await expect(editor.getByLabel('Page name')).toHaveValue('Phone review');
  await page.setViewportSize({ width: 390, height: 844 });
  await editor.getByRole('button', { name: 'Preview', exact: true }).click();
  const preview = page.getByRole('dialog', { name: 'Unsaved page preview' });
  await expect(preview.getByRole('button', { name: 'Mobile', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const scroll = preview.locator('.page-preview-scroll');
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await expect.poll(() => scroll.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
  await preview.getByRole('button', { name: 'Desktop', exact: true }).click();
  await expect(preview).toContainText('1280px');
  await preview.getByRole('button', { name: 'Close preview', exact: true }).click();
  await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
});
