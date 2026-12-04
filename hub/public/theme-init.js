// Sets the dark class before the page paints, so a dark theme does not flash white first.
// With no saved choice the page follows the system, as src/lib/theme.tsx does.
// It also sets data-texture from the saved texture (none, dither or grain; dither until someone picks).
// It is a file, not an inline script, because the site's policy allows scripts from itself only.
try {
  var t = localStorage.getItem('atlas.theme');
  if (t === 'dark' || (t !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches)) document.documentElement.classList.add('dark');
} catch (e) {}
try {
  var x = localStorage.getItem('atlas.texture');
  document.documentElement.setAttribute('data-texture', x === 'none' || x === 'grain' ? x : 'dither');
} catch (e) {
  document.documentElement.setAttribute('data-texture', 'dither');
}
