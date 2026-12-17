/* An SVG file is a picture in an <img>, and only there. One with a script in it is uploaded to a database row's
   page. The page shows it, the gallery shows it as the row's cover, and its link sends it as a file to save:
   image/svg+xml, as an attachment, with nosniff and the sandbox policy. Opening the link downloads it, and
   nothing in it runs at any point.

   Run it with: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/svg-files.mjs [--dark] */

import { createHash } from 'node:crypto';

const expect = (ok, what, detail) => {
  if (!ok) throw new Error(`${what}${detail === undefined ? '' : ': ' + JSON.stringify(detail)}`);
  console.log('ok -', what);
};

// It asks for /svg-ran if any of it runs: from its script and from its load handler.
const SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="160" viewBox="0 0 240 160" onload="fetch(\'/svg-ran?onload\')">' +
    '<rect width="240" height="160" fill="#1f6fe5"/><circle cx="120" cy="80" r="40" fill="#e5262b"/>' +
    '<script>fetch("/svg-ran?script")</script></svg>',
);

export default async ({ page, url, state, rpc, shot }) => {
  const { workspaceId, projectId } = state.ids;
  const ran = [];
  page.context().on('request', (r) => { if (r.url().includes('/svg-ran')) ran.push(r.url()); });

  const databaseId = await rpc('mutation', 'databases:create', {
    workspaceId,
    projectId,
    name: 'Logos',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'art', name: 'Art', type: 'files' },
    ],
  });
  const { ids } = await rpc('mutation', 'databases:rowsAdd', { databaseId, rows: [{ title: 'Mark' }] });
  const docId = await rpc('mutation', 'databases:ensurePage', { databaseId, rowId: ids[0] });

  // Uploaded as the app uploads a page's file.
  const call = async (path, init) => {
    const res = await fetch(`${state.url}${path}`, { ...init, headers: { ...init.headers, authorization: 'Bearer dev' } });
    if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
    return res.json();
  };
  const session = await call('/api/attachments/start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ docId, name: 'mark.svg', size: SVG.length, contentType: 'image/svg+xml', sha256: createHash('sha256').update(SVG).digest('hex') }),
  });
  const root = `/api/attachments/${encodeURIComponent(session.uploadId)}`;
  for (let at = 0, i = 0; at < SVG.length; at += session.chunkBytes, i++)
    await call(`${root}/chunk/${i}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream', 'x-atlas-upload-key': session.uploadKey },
      body: SVG.subarray(at, at + session.chunkBytes),
    });
  const file = await call(`${root}/finish`, { method: 'POST', headers: { 'x-atlas-upload-key': session.uploadKey } });
  expect(file.storageId && file.contentType === 'image/svg+xml', 'the SVG is stored as an SVG', file);
  await rpc('mutation', 'databases:appendFiles', { databaseId, rowId: ids[0], propertyId: 'art', storageIds: [file.storageId] });
  const current = await rpc('query', 'docs:get', { docId });
  await rpc('action', 'docs:write', {
    docId,
    markdown: `The mark:\n\n![mark](atlas://file/${file.storageId})\n`,
    mode: 'replace',
    expectedRevision: current.doc.revision ?? 0,
  });
  const gallery = await rpc('mutation', 'databases:saveView', {
    databaseId,
    name: 'Gallery',
    type: 'gallery',
    config: { settings: { coverProperty: 'art' } },
  });

  // Its link sends it as a file to save.
  const link = await rpc('query', 'filesAccess:read', { storageId: file.storageId });
  const sent = await page.request.get(new URL(link.url, state.url).href);
  const h = sent.headers();
  expect(sent.status() === 200 && h['content-type'] === 'image/svg+xml', 'the link sends image/svg+xml', h);
  expect(/^attachment\b/.test(h['content-disposition'] ?? ''), 'as an attachment', h['content-disposition']);
  expect(h['x-content-type-options'] === 'nosniff', 'with nosniff', h);
  expect(/(^|;\s*)sandbox(;|$)/.test(h['content-security-policy'] ?? ''), 'with the sandbox policy', h['content-security-policy']);

  const drawn = async (scope, what) => {
    const img = scope.locator('img[src*="/api/storage/"]').first();
    await img.waitFor({ timeout: 15000 });
    for (let i = 0; i < 50; i++) {
      if (await img.evaluate((el) => el.complete && el.naturalWidth > 0)) break;
      await page.waitForTimeout(100);
    }
    expect(await img.evaluate((el) => el.complete && el.naturalWidth === 240), `${what} draws the SVG in an <img>`);
  };

  // In the row's page.
  await page.goto(url(`/w/${workspaceId}/p/${projectId}/docs/${docId}`));
  await drawn(page.getByRole('main'), 'the page');
  await shot('svg-in-page');

  // As the row's cover in the gallery.
  await page.goto(url(`/w/${workspaceId}/p/${projectId}/databases/${databaseId}`));
  await page.getByRole('tab', { name: 'Gallery' }).click();
  await drawn(page.getByRole('main'), 'the gallery cover');
  await shot('svg-gallery-cover');
  expect(String(gallery).length > 0, 'the gallery view is there');

  // Opened from its link, it downloads rather than shows.
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 15000 }),
    page.goto(new URL(link.url, state.url).href).catch(() => null),
  ]);
  expect(/\.svg$/.test(download.suggestedFilename()), 'opening its link downloads it', download.suggestedFilename());

  await page.waitForTimeout(500);
  expect(!ran.length, 'nothing in the SVG ran', ran);
};
