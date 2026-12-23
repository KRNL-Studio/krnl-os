/** The page's main region. The skip link moves focus here; SidebarInset carries the id. */
export const MAIN_ID = 'main-content';

/**
 * Move focus to the main region. Returns false when the page has none, so the link can fall back to
 * its href. Focus goes to the region itself (tabindex -1), so the next Tab lands on its first control.
 */
export function focusMain(doc: Pick<Document, 'getElementById'> = document): boolean {
  const main = doc.getElementById(MAIN_ID);
  if (!main) return false;
  main.focus();
  return true;
}
