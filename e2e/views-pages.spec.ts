import { DEMO, expect, test } from './support/ownServers';
import { open } from './support/app';

test.use({ servers: ['explorer'] });

test('compose a view, replace its bookmark and follow a customer key', async ({ page }) => {
  await open(page, DEMO, 'invoice');
  await page.getByRole('button', { name: 'Views and pages' }).click();
  await page.getByRole('button', { name: 'Compose view' }).click();
  const composer = page.getByRole('dialog', { name: 'View composer' });
  await composer.getByRole('button', { name: 'Add', exact: true }).last().click();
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
  await expect(page).toHaveURL(link);
  await page.reload();
  await expect(composer.getByLabel('Rows', { exact: true })).toHaveValue('5');
  await expect(composer.getByLabel('Filter', { exact: true })).toHaveValue('total > 500');
  await expect(composer.locator('.composer-preview')).toContainText('Harbour Freight');
  await composer.getByLabel('Filter', { exact: true }).fill('total > 600');
  await composer.getByRole('button', { name: 'Browse results' }).click();
  const match = page.locator('.tw-results tbody tr').filter({ hasText: 'Harbour Freight' });
  await match.getByRole('button', { name: 'customer page' }).press('Enter');
  await expect(page.locator('.page-body')).toContainText('Harbour Freight');
  await page.goBack();
  await expect(composer.getByLabel('Filter', { exact: true })).toHaveValue('total > 600');
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    for (const selector of ['.composer-name', '.composer-close', '.tw-view-actions button:last-child']) {
      const box = await composer.locator(selector).boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width);
    }
  }
});

test('copy a filtered list into metrics and save a breakdown and timeline', async ({ page }) => {
  await page.goto('/' + DEMO + '/@customer~1');
  await page.getByRole('button', { name: 'Copy layout' }).click();
  const builder = page.locator('.pb');
  await builder.getByLabel('Page name').fill('Invoice review');
  const list = builder.locator('.pb-list').first();
  await list.getByLabel('Filter rows').fill('missing_column > 500');
  await builder.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(builder).toContainText('missing_column');
  await list.getByLabel('Filter rows').fill('status = issued and total > 500');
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
  await builder.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(builder).toHaveCount(0);
  await expect(page.locator('.page-title')).toHaveText('Invoice review');
  await page.reload();
  await expect(page.locator('.page-title')).toHaveText('Invoice review');
  await expect(page.locator('.page-body')).toContainText('627.95');
  await page.getByRole('button', { name: 'Layout', exact: true }).click();
  await expect(builder.locator('.pb-metric')).toHaveCount(2);
  for (const metric of await builder.locator('.pb-metric').all())
    await expect(metric.getByLabel('Filter rows')).toHaveValue('status = issued and total > 500');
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
