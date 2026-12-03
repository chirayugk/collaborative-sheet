import { test, expect, type Page } from '@playwright/test';

async function saved(page: Page) {
  await expect(page.getByTestId('connection')).toContainText('Saved to server');
}
async function clickBoard(page: Page, x: number, y: number) {
  const canvas = page.getByLabel('Shared canvas');
  const box = await canvas.boundingBox();
  if (!box) throw new Error('Canvas missing');
  await canvas.click({ position: { x: x * box.width / 1600, y: y * box.height / 1000 } });
}

async function dragBoard(page: Page, fromX: number, fromY: number, toX: number, toY: number) {
  const canvas = page.getByLabel('Shared canvas');
  const box = await canvas.boundingBox();
  if (!box) throw new Error('Canvas missing');
  await page.mouse.move(box.x + fromX * box.width / 1600, box.y + fromY * box.height / 1000);
  await page.mouse.down();
  await page.mouse.move(box.x + toX * box.width / 1600, box.y + toY * box.height / 1000, { steps: 8 });
  await page.mouse.up();
}

test('password access, concurrent text, offline merge, drawings and refresh', async ({ browser, page }) => {
  await page.goto('/create');
  await page.getByLabel('Sheet password').fill('test-collaboration-password');
  await page.getByRole('button', { name: 'Create sheet', exact: true }).click();
  const link = await page.getByLabel('Shareable link').inputValue();
  await page.getByRole('link', { name: 'Open sheet', exact: true }).click();
  await saved(page);

  const secondContext = await browser.newContext();
  const second = await secondContext.newPage();
  await second.goto(link);
  await expect(second.getByRole('heading', { name: 'Unlock sheet' })).toBeVisible();
  await second.getByLabel('Sheet password').fill('wrong-password');
  await second.getByRole('button', { name: 'Unlock', exact: true }).click();
  await expect(second.getByRole('alert')).toContainText('Invalid sheet or password');
  await second.getByLabel('Sheet password').fill('test-collaboration-password');
  await second.getByRole('button', { name: 'Unlock', exact: true }).click();
  await saved(second);
  await expect(page.getByText('2 connected', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Text', exact: true }).click();
  await clickBoard(page, 120, 120);
  const editor = page.locator('.canvas-shell').getByLabel('Element text');
  await expect(editor).toBeFocused();
  await expect(editor).toHaveAttribute('placeholder', 'Select to edit text');
  await editor.fill('Shared text');
  const shortWidth = await editor.evaluate(node => node.getBoundingClientRect().width);
  await editor.fill('A much longer line that should expand the text box width substantially.');
  await expect.poll(() => editor.evaluate(node => node.getBoundingClientRect().width)).toBeGreaterThan(shortWidth);
  const longWidth = await editor.evaluate(node => node.getBoundingClientRect().width);
  await editor.fill('Shared text');
  await expect.poll(() => editor.evaluate(node => node.getBoundingClientRect().width)).toBeLessThan(longWidth);
  await saved(page);
  await clickBoard(second, 150, 140);
  await expect(second.getByLabel('Element text')).toHaveValue('Shared text');
  await expect(page.locator('.remote-activity-tag')).toContainText('Viewing text box');

  await secondContext.setOffline(true);
  await expect(second.getByTestId('connection')).toContainText('Offline');
  await second.getByLabel('Element text').fill('Shared text OFFLINE');
  await page.getByLabel('Element text').fill('ONLINE Shared text');
  await saved(page);
  await secondContext.setOffline(false);
  await saved(second);
  await expect(second.getByLabel('Element text')).toHaveValue('ONLINE Shared text OFFLINE');
  await expect(page.getByLabel('Element text')).toHaveValue('ONLINE Shared text OFFLINE');

  // Clear selection in both clients so pixel comparisons exclude local handles.
  await page.getByRole('button', { name: 'Pen', exact: true }).click();
  const box = await page.getByLabel('Shared canvas').boundingBox();
  if (!box) throw new Error('Missing canvas');
  await page.mouse.move(box.x + box.width * .5, box.y + box.height * .5);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * .6, box.y + box.height * .6, { steps: 15 });
  await page.mouse.up();
  await saved(page);
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  await clickBoard(page, 1500, 900);
  await clickBoard(second, 1500, 900);
  const pixels = (p: Page) => p.getByLabel('Shared canvas').evaluate((node: HTMLCanvasElement) => node.toDataURL());
  await expect.poll(() => pixels(second)).toBe(await pixels(page));

  await second.reload();
  await saved(second);
  await clickBoard(second, 150, 140);
  await expect(second.getByLabel('Element text')).toHaveValue('ONLINE Shared text OFFLINE');
  await secondContext.close();
});

test('shared images upload, resize, and survive refresh', async ({ browser, page }) => {
  const password = 'image-feature-e2e-password';
  await page.goto('/create');
  await page.getByLabel('Sheet password').fill(password);
  await page.getByRole('button', { name: 'Create sheet', exact: true }).click();
  const link = await page.getByLabel('Shareable link').inputValue();
  await page.getByRole('link', { name: 'Open sheet', exact: true }).click();
  await saved(page);

  const secondContext = await browser.newContext();
  const second = await secondContext.newPage();
  await second.goto(link);
  await second.getByLabel('Sheet password').fill(password);
  await second.getByRole('button', { name: 'Unlock', exact: true }).click();
  await saved(second);

  const pixels = (p: Page) => p.getByLabel('Shared canvas').evaluate((node: HTMLCanvasElement) => node.toDataURL());
  const emptyCanvas = await pixels(page);
  const waitForImage = (p: Page) => p.waitForResponse(response =>
    new URL(response.url()).pathname.includes('/images/') &&
    response.request().method() === 'GET' &&
    response.status() === 200
  );
  const firstImage = waitForImage(page);
  const secondImage = waitForImage(second);
  await page.getByLabel('Choose image').setInputFiles({ name: 'red.bmp', mimeType: 'image/bmp', buffer: createBmp(100, 50) });
  await Promise.all([firstImage, secondImage]);
  await saved(page);
  await clickBoard(page, 1500, 900);
  await clickBoard(second, 1500, 900);
  await expect.poll(() => pixels(second)).toBe(await pixels(page));
  const beforeResize = await pixels(page);
  expect(beforeResize).not.toBe(emptyCanvas);

  await clickBoard(page, 800, 500);
  await dragBoard(page, 850, 525, 890, 565);
  await saved(page);
  await clickBoard(page, 1500, 900);
  await clickBoard(second, 1500, 900);
  await expect.poll(() => pixels(second)).toBe(await pixels(page));
  const afterResize = await pixels(page);
  expect(afterResize).not.toBe(beforeResize);

  await clickBoard(page, 1500, 900);
  await clickBoard(second, 1500, 900);
  const beforeRotate = await pixels(page);
  await clickBoard(page, 800, 500);
  await page.getByRole('button', { name: 'Rotate image' }).click();
  await saved(page);
  await clickBoard(page, 1500, 900);
  await clickBoard(second, 1500, 900);
  await expect.poll(() => pixels(second)).toBe(await pixels(page));
  const afterRotate = await pixels(page);
  expect(afterRotate).not.toBe(beforeRotate);

  await second.reload();
  await saved(second);
  await expect.poll(() => pixels(second)).toBe(afterRotate);
  await secondContext.close();
});

test('canvas actions and tools have keyboard shortcuts', async ({ page }) => {
  await page.goto('/create');
  await page.getByLabel('Sheet password').fill('keyboard-shortcut-test-password');
  await page.getByRole('button', { name: 'Create sheet', exact: true }).click();
  await page.getByRole('link', { name: 'Open sheet', exact: true }).click();
  await saved(page);

  await page.keyboard.press('t');
  await expect(page.getByRole('button', { name: 'Text', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await clickBoard(page, 180, 160);
  const editor = page.getByLabel('Element text');
  await editor.click();
  await page.keyboard.type('p');
  await expect(editor).toHaveValue('p');
  await expect(page.getByRole('button', { name: 'Pen', exact: true })).toHaveAttribute('aria-pressed', 'false');

  await clickBoard(page, 1500, 900);
  for (const [shortcut, label] of [['e', 'Eraser'], ['c', 'Circle'], ['l', 'Line'], ['Escape', 'Select']]) {
    await page.keyboard.press(shortcut);
    await expect(page.getByRole('button', { name: label, exact: true })).toHaveAttribute('aria-pressed', 'true');
  }
  await page.keyboard.press('r');
  await expect(page.getByRole('button', { name: 'Rectangle', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await clickBoard(page, 300, 240);
  await expect(page.getByRole('button', { name: 'Delete', exact: true })).toBeEnabled();
  await page.keyboard.press('Delete');
  await expect(page.getByRole('button', { name: 'Delete', exact: true })).toBeDisabled();

  await page.keyboard.press('p');
  await dragBoard(page, 400, 400, 500, 480);
  const canvas = page.getByLabel('Shared canvas');
  const drawn = await canvas.evaluate((node: HTMLCanvasElement) => node.toDataURL());
  await page.keyboard.press('Control+z');
  await expect.poll(() => canvas.evaluate((node: HTMLCanvasElement) => node.toDataURL())).not.toBe(drawn);
  await page.keyboard.press('Control+y');
  await expect.poll(() => canvas.evaluate((node: HTMLCanvasElement) => node.toDataURL())).toBe(drawn);

  const downloadPromise = page.waitForEvent('download');
  await page.keyboard.press('Shift+b');
  expect((await downloadPromise).suggestedFilename()).toBe('sheet-backup.yjs');

  const restoreChooserPromise = page.waitForEvent('filechooser');
  await page.keyboard.press('Shift+i');
  await (await restoreChooserPromise).setFiles([]);

  const imageChooserPromise = page.waitForEvent('filechooser');
  await page.keyboard.press('i');
  await (await imageChooserPromise).setFiles({ name: 'shortcut.bmp', mimeType: 'image/bmp', buffer: createBmp(100, 50) });
  await saved(page);

  await page.keyboard.press('?');
  await expect(page.getByLabel('Keyboard shortcuts')).toBeVisible();
  await page.keyboard.press('?');
  await expect(page.getByLabel('Keyboard shortcuts')).toBeHidden();

  const dialog = page.waitForEvent('dialog').then(value => value.accept());
  await page.keyboard.press('Shift+c');
  await dialog;
  await expect(page.getByRole('button', { name: 'Delete', exact: true })).toBeDisabled();
});

function createBmp(width: number, height: number) {
  const rowSize = Math.ceil(width * 3 / 4) * 4;
  const data = Buffer.alloc(54 + rowSize * height);
  data.write('BM');
  data.writeUInt32LE(data.length, 2);
  data.writeUInt32LE(54, 10);
  data.writeUInt32LE(40, 14);
  data.writeInt32LE(width, 18);
  data.writeInt32LE(height, 22);
  data.writeUInt16LE(1, 26);
  data.writeUInt16LE(24, 28);
  data.writeUInt32LE(rowSize * height, 34);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = 54 + y * rowSize + x * 3;
      data[offset] = 30;
      data[offset + 1] = 50;
      data[offset + 2] = 220;
    }
  }
  return data;
}
