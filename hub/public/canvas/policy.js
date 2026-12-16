/*
 * The board's own scripts all live under /canvas/, so that is the only place a script may come from
 * here. The site's policy (script-src 'self') still applies as well; this narrows it to this folder.
 * Every frame the board makes inherits it, so markup written into the board, should any ever be
 * written unescaped, still cannot run a script from elsewhere on the site: a stored file, the app's
 * own bundle, or anything else. Loaded first, before any other script on the page.
 */
(function (doc, where) {
  if (where.protocol !== 'https:' && where.protocol !== 'http:') return;
  const meta = doc.createElement('meta');
  meta.httpEquiv = 'Content-Security-Policy';
  meta.content = `script-src ${where.origin}/canvas/; object-src 'none'; base-uri 'none'`;
  doc.head.appendChild(meta);
})(document, location);
