import { DEMO, expect, test } from './support/ownServers';

test.use({ servers: ['explorer'] });

test('only a generated sample offers the walkthrough and editable examples', async ({ page, request }) => {
  // The fixture already has a real connection named demo.
  const create = async () => (await request.post('/api/connections/demo', { data: {} })).json();
  const { added, active } = await create();
  expect(added).toBeTruthy();
  expect(added).not.toBe(DEMO);
  try {
    expect(active).toBe(added);
    expect((await create()).added).toBe(added);
    for (const resource of ['views', 'pages']) {
      const read = async (id: string) => (await (await request.get(`/api/${resource}?conn=${id}`)).json())[resource];
      expect(await read(added)).toHaveLength(1);
      expect(await read(DEMO)).toHaveLength(0);
      expect(await read(added)).toHaveLength(1);
    }
    const guide = page.getByRole('complementary', { name: 'Sample walkthrough' });
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await page.goto('/' + DEMO);
    await expect(button('Views and pages')).toBeVisible();
    await expect(guide).toHaveCount(0);
    await page.goto('/' + added);
    await button('Dismiss walkthrough').click();
    await expect(guide).toHaveCount(0);
    await expect(page.locator('#query')).toBeFocused();
  } finally {
    await request.post('/api/connections/remove', { data: { id: added } });
  }
});

test('follow the repeat purchase on a phone', async ({ page, request }) => {
  const { added } = await (await request.post('/api/connections/demo', { data: {} })).json();
  try {
    const guide = page.getByRole('complementary', { name: 'Sample walkthrough' });
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/' + added);
    await expect(button('Open invoice 1897')).toBeInViewport();
    await button('Open invoice 1897').click();
    await button('Follow SKU-1030').click();
    await expect(guide).toContainText('Which other invoice');
    const rows = page.locator('.result-table tbody tr');
    await expect(rows).toHaveCount(2);
    await rows.filter({ hasText: '1765' }).locator('td').last().click();
    await button('Open invoice 1765').click();
    await expect(guide).toContainText('Invoice 1765 was paid');
    await button('Explore examples').click();
    await expect(page.getByRole('button', { name: /Example view.*Large issued invoices/ })).toBeVisible();
  } finally {
    await request.post('/api/connections/remove', { data: { id: added } });
  }
});

test('a view opens the matching account and saving a copy leaves the example intact', async ({ page, request }) => {
  const { added } = await (await request.post('/api/connections/demo', { data: {} })).json();
  try {
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await page.goto('/' + added);
    await button('Explore examples').click();
    const examplePage = page.getByRole('button', { name: /Example page.*Customer review/ });
    await expect(examplePage).toBeVisible();
    await page.getByRole('button', { name: /Example view.*Large issued invoices/ }).click();
    const composer = page.getByRole('dialog', { name: 'View composer' });
    await expect(composer).toContainText('Example view');
    await expect(composer.locator('.composer-preview')).toContainText('Harbour Freight');
    await button('Browse results').click();
    const invoice = page.locator('.tw-results tbody tr').filter({ hasText: '1897' });
    await invoice.getByRole('button', { name: /customer page/ }).click();
    await expect(page.locator('.page-title')).toHaveText('Customer review');
    await expect(page.locator('.page-body .metric-number')).toHaveText(['6', '2', '$30,439.95']);
    await button('Copy layout').click();
    const editor = page.locator('.pb');
    await expect(editor.getByRole('button', { name: 'Delete' })).toHaveCount(0);
    await expect(editor.locator('.pb-layout-controls')).toHaveCount(0);
    await button('Layout options').click();
    await expect(editor.locator('.pb-layout-controls').first()).toBeVisible();
    await button('Layout options').click();
    for (const [width, height] of [
      [390, 844],
      [320, 690],
    ]) {
      await page.setViewportSize({ width, height });
      await expect(editor.getByLabel('Page name')).toBeInViewport({ ratio: 1 });
      await expect(editor.getByRole('button', { name: 'Save', exact: true })).toBeInViewport({ ratio: 1 });
    }
    await editor.getByLabel('Page name').fill('Review copy');
    await editor.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.locator('.page-title')).toHaveText('Review copy');
    await page.reload();
    await expect(page.locator('.page-title')).toHaveText('Review copy');
    await page.goto('/' + added);
    await button('Explore examples').click();
    await examplePage.click();
    await expect(page.locator('.page-title')).toHaveText('Customer review');
    await expect(page.locator('.page-body')).toContainText('Harbour Freight');
  } finally {
    await request.post('/api/connections/remove', { data: { id: added } });
  }
});
