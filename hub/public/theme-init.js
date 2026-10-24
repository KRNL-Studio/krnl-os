// Sets the dark class before the page paints, so a dark theme does not flash white first.
// It is a file, not an inline script, because the site's policy allows scripts from itself only.
try {
  var t = localStorage.getItem('atlas.theme');
  if (t === 'dark' || (t === 'system' && matchMedia('(prefers-color-scheme: dark)').matches)) document.documentElement.classList.add('dark');
} catch (e) {}
