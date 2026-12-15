import { DEMO, EDGE, test, expect } from './support/ownServers';
import { dataRows } from './support/app';
test.use({ servers: ['explorer'] });
test('walk to a country, explain the route and find invoices across customers', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/' + DEMO + '/invoice/~1004');
  await page.getByRole('button', { name: '4 customer', exact: true }).click();
  await page.getByRole('button', { name: 'AU country', exact: true }).click();
  await expect(page.locator('.record-heading')).toContainText('Australia');
  await page.reload();
  await page.getByRole('button', { name: 'Explore links' }).click();
  const dialog = page.getByRole('dialog', { name: 'Explore links' });
  await dialog.getByText('Copy path without values').click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    'invoice.customer_id → customer.id\ncustomer.country_code → country.code',
  );
  await dialog.getByLabel('Match this field').selectOption('name');
  await expect(dialog.getByLabel('Editable query')).toHaveValue(/invoice customer_id.country_code.name = .*Australia/);
  await dialog.getByText('Preview SQL').click();
  await expect(dialog.locator('pre').last()).toContainText(/select/i);
  await dialog.getByText('Open results').click();
  await expect(dataRows(page)).toHaveCount(4);
  await page.goBack();
  await expect(page.locator('.record-heading')).toContainText('Australia');
});
test('a suggested link requires a match and confirmation, works both ways and expires', async ({ page }) => {
  const walk = page.getByRole('button', { name: 'Explore links' });
  const dialog = page.getByRole('dialog', { name: 'Explore links' });
  await page.goto('/' + EDGE + '/annotation/~3');
  await walk.click();
  await dialog.getByText('Preview match').click();
  await expect(dialog).toContainText('No matching rows');
  await expect(dialog.getByText('Use link in this tab')).toHaveCount(0);
  await page.goto('/' + EDGE + '/annotation/~1');
  await walk.click();
  await dialog.getByText('Preview match').click();
  await dialog.getByText('Use link in this tab').click();
  await dialog.getByRole('button', { name: 'document · id = 1' }).click();
  await expect(page.locator('.record-heading')).toContainText('document');
  await walk.click();
  await dialog.locator('section').filter({ hasText: 'This tab only' }).getByText('Show matches').click();
  await expect(dialog.getByRole('button', { name: /annotation · id/ })).toHaveCount(2);
  await dialog.getByText('Remove link').click();
  await expect(dialog.getByText('This tab only')).toHaveCount(0);
  await page.reload();
  await walk.click();
  await expect(dialog.getByText('This tab only')).toHaveCount(0);
});

test('the selected role survives a walk to the same target without guessing on reload', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  for (const field of ['original', 'revised']) {
    await page.goto('/' + EDGE + '/revision/~1');
    const dialog = page.getByRole('dialog', { name: 'Explore links' });
    await page.getByRole('button', { name: 'Explore links' }).click();
    const section = dialog.locator('section').filter({ hasText: 'revision.' + field });
    await section.getByText('Show matches').click();
    await section.getByRole('button', { name: 'document · id = 1' }).click();
    await expect(page.locator('.record-heading')).toContainText('document');
    await page.getByRole('button', { name: 'Explore links' }).click();
    await expect(dialog.locator('pre')).toHaveText('revision.' + field + ' → document.id');
    expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.reload();
    await page.getByRole('button', { name: 'Explore links' }).click();
    await expect(dialog).toContainText('does not identify a unique link');
    await expect(dialog.getByText('Find similar rows')).toHaveCount(0);
  }
});
