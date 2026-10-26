/*
 * Light or dark, before the first frame: the board follows the app around it.
 * The page pushes `dark` whenever the app changes mode afterwards (app.js).
 */
try {
  if (parent.document.documentElement.classList.contains('dark')) document.documentElement.classList.add('dark');
} catch {
  // Opened on its own, with no app around it: light.
}
