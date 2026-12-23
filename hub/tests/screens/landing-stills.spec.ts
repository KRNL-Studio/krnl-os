import { expect, test } from './home';

// A recording reads the styles of every element, and that alone makes the browser fetch the pictures this test waits for.
test.use({ trace: 'off' });

test('with less motion, a still picture is only downloaded when a visitor gets near it', async ({ home, page }) => {
  const pictures = new Set<string>();
  page.on('request', (r) => {
    const of = r.url().match(/(hero|morning|afternoon|evening|me|team|project)-[\w-]+\.(avif|png)$/)?.[1];
    if (of) pictures.add(of);
  });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  // The page has loaded once every picture its first look asked for is in.
  await home.open();
  expect([...pictures]).toEqual(['hero']);
  await page.locator('#teams').scrollIntoViewIfNeeded();
  await expect.poll(() => [...pictures]).toEqual(expect.arrayContaining(['me', 'team', 'project']));
});
