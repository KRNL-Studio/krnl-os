// The Inbox as a person meets it: a list, and one thing at a time beside it, or over it on a phone.
export function inboxOf({ page }) {
  const list = page.getByRole('grid', { name: 'Open inbox items' });
  const sheet = page.locator('.inbox-sheet:not([data-flying])');
  const row = (words) => list.getByRole('row').filter({ hasText: words }).first();
  // What was just answered is on its way out for a moment, and the next one takes no answer until it has gone.
  const landed = () => page.locator('.inbox-sheet[data-flying]').waitFor({ state: 'detached' });
  return {
    list,
    sheet,
    row,
    landed,
    headline: sheet.getByRole('heading', { level: 1 }),
    async open(words) {
      await landed();
      const back = sheet.getByRole('button', { name: 'Inbox', exact: true });
      if (await back.isVisible()) await back.click();
      await row(words).click();
      await landed();
    },
  };
}
