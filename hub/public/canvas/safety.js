/*
 * Everything a board stores can reach markup, styles or links in every viewer's
 * session. Editors and agents write those values, so each one is untrusted:
 * escape it for the position it lands in, or check it against what is allowed.
 * Loaded before app.js; hub/tests/canvasSafety.test.ts runs this file directly.
 */
(function (root) {
  const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

  /** Text, or a value inside a double-quoted attribute. */
  const text = (v) => String(v ?? '').replace(/[&<>"']/g, (m) => ENTITIES[m]);

  /** A bare word used as a class name or data value: letters, digits and hyphens only. */
  const TOKEN = /^[A-Za-z][A-Za-z0-9-]{0,39}$/;
  const token = (v, fallback = '') => (typeof v === 'string' && TOKEN.test(v) ? v : fallback);

  const number = (v, lo, hi, fallback) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;

  const ALIGN = new Set(['left', 'center', 'right', 'justify']);
  const align = (v, fallback = 'left') => (ALIGN.has(v) ? v : fallback);

  /* Links open in a new page, so only web and mail addresses get through. A
     javascript: or data: address would run in the canvas's own origin. */
  const LINK_SCHEMES = new Set(['http:', 'https:', 'mailto:']);
  function url(v) {
    if (typeof v !== 'string' || !v.trim()) return '';
    try {
      const u = new URL(v.trim());
      return LINK_SCHEMES.has(u.protocol) ? u.href : '';
    } catch { return ''; }
  }

  /* Pictures: remote https addresses, or an inline raster image. Inline SVG and
     HTML never qualify. */
  const INLINE_IMAGE = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/;
  function image(v) {
    if (typeof v !== 'string') return '';
    if (INLINE_IMAGE.test(v)) return v;
    const u = url(v);
    return u.startsWith('https:') || u.startsWith('http:') ? u : '';
  }

  root.Safe = { text, attr: text, token, number, align, url, image };
})(typeof globalThis !== 'undefined' ? globalThis : window);
