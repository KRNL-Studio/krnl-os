// A project's issues as a person meets them: the list, and one issue on a sheet over it.
export function issuesOf({ page }) {
  const phone = page.viewportSize().width < 768;
  const list = page.getByRole('group', { name: /^(Issues|My issues)$/ });
  const sheet = page.locator('.issue-sheet:not([data-leaving])');
  const row = (words) => list.locator('[data-issue]').filter({ hasText: words });
  return {
    list,
    sheet,
    row,
    link: (title) => list.getByRole('link', { name: title, exact: true }),
    titles: async () => (await list.locator('[data-issue] a').allInnerTexts()).map((t) => t.trim()),
    /** A row a person has the pointer on, which is when it shows what it can do. */
    async at(words) {
      if (!phone) await row(words).hover();
      return row(words);
    },
    /** Opens a row's menu, and picks from it. On a phone it comes up as a sheet of the same things. */
    async pick(words, item) {
      if (phone) {
        await row(words).getByRole('link').focus();
        await page.keyboard.press('Shift+F10');
      } else await row(words).click({ button: 'right' });
      await page.getByRole('menuitem', { name: item }).click();
    },
    async open(title) {
      await list.getByRole('link', { name: title, exact: true }).click();
      await sheet.getByRole('heading', { level: 1, name: title, exact: true }).waitFor();
    },
    async close() {
      await sheet.getByRole('button', { name: 'Close issue' }).click();
      await page.locator('.issue-sheet').waitFor({ state: 'detached' });
    },
  };
}
