import { afterEach, expect, test, vi } from 'vitest';
import {
  parseSheetLink,
  parseSheetTabs,
  PRIVATE_SHEET,
  SHEET_LIMIT,
  SHEET_TIMEOUT,
  sheetCsv,
  sheetTabs,
} from './googleSheets';

const link = 'https://docs.google.com/spreadsheets/d/sample_sheet/edit?gid=0';
const csv = 'Name,Amount\nAcme,25';
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test('extracts only the sheet ID and gid, discarding caller path/query/fragment', async () => {
  expect(parseSheetLink(`${link}?usp=sharing&gid=9#gid=27`)).toEqual({ id: 'sample_sheet', gid: '27' });
  const fetcher = vi.fn().mockResolvedValue(new Response(csv));
  expect(await sheetCsv(`${link}?format=html&url=https://example.com/#gid=27`, undefined, fetcher)).toMatchObject({
    gid: '27',
    csv,
  });
  expect(fetcher).toHaveBeenCalledWith(
    'https://docs.google.com/spreadsheets/d/sample_sheet/export?format=csv&gid=27',
    expect.objectContaining({ redirect: 'manual', credentials: 'omit' }),
  );
});
test.each([
  'https://example.com/spreadsheets/d/id/edit',
  'https://docs.google.com.evil.test/spreadsheets/d/id',
  'http://docs.google.com/spreadsheets/d/id',
  'https://docs.google.com:8443/spreadsheets/d/id',
  'https://user:pass@docs.google.com/spreadsheets/d/id',
  'https://docs.google.com/document/d/id',
  'https://docs.google.com/spreadsheets/d/',
  'https://docs.google.com/spreadsheets/d/id%2Fother/edit',
  'https://docs.google.com/spreadsheets/d/e/published/pubhtml',
  `${link}#gid=wrong`,
  `${link}?gid=-1`,
  `${link}#gid=1234567890123`,
  'not a link',
])('rejects invalid links without fetching: %s', async (value) => {
  const fetcher = vi.fn();
  await expect(sheetCsv(value, undefined, fetcher)).rejects.toThrow();
  expect(fetcher).not.toHaveBeenCalled();
});
test.each(['https://docs.google.com/export/final', 'https://doc-01.googleusercontent.com/export/signed'])(
  'follows an allowed redirect: %s',
  async (url) => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: url } }))
      .mockResolvedValueOnce(new Response(csv));
    expect((await sheetCsv(link, undefined, fetcher)).csv).toBe(csv);
    expect(fetcher.mock.calls[1][0]).toBe(url);
  },
);
test.each([
  'https://example.com/data',
  'http://doc.googleusercontent.com/data',
  'https://googleusercontent.com/data',
  'https://evilgoogleusercontent.com/data',
  'https://docs.google.com.evil.test/data',
  'https://doc.googleusercontent.com:8443/data',
  'https://user@docs.google.com/data',
])('stops before fetching a disallowed redirect: %s', async (url) => {
  const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 302, headers: { location: url } }));
  await expect(sheetCsv(link, undefined, fetcher)).rejects.toThrow(/unsupported redirect/);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
test('relative redirects remain on Google and redirect loops are bounded', async () => {
  const relative = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 307, headers: { location: '/export/final' } }))
    .mockResolvedValueOnce(new Response(csv));
  await sheetCsv(link, undefined, relative);
  expect(relative.mock.calls[1][0]).toBe('https://docs.google.com/export/final');
  const loop = vi.fn().mockResolvedValue(new Response(null, { status: 302, headers: { location: '/loop' } }));
  await expect(sheetCsv(link, undefined, loop)).rejects.toThrow(/too many redirects/);
  expect(loop).toHaveBeenCalledTimes(6);
});
test.each([
  () => new Response(null, { status: 401 }),
  () => new Response(null, { status: 403 }),
  () => new Response(null, { status: 302, headers: { location: 'https://accounts.google.com/ServiceLogin' } }),
  () => new Response('<html><title>Sign in</title></html>', { headers: { 'content-type': 'text/html' } }),
  () => new Response('<!DOCTYPE html><html><body>Google sign-in</body></html>'),
])('recognises private sheets and gives sharing instructions', async (response) => {
  const fetcher = vi.fn().mockResolvedValue(response());
  await expect(sheetCsv(link, undefined, fetcher)).rejects.toThrow(PRIVATE_SHEET);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
test.each([404, 410])('reports missing/deleted sheets (%i)', async (status) => {
  await expect(sheetCsv(link, undefined, vi.fn().mockResolvedValue(new Response(null, { status })))).rejects.toThrow(
    /deleted/,
  );
});
test('a login URL stored in a CSV cell is ordinary sheet data', async () => {
  const data = 'Name,URL\nHelp,https://accounts.google.com/ServiceLogin';
  const fetcher = vi.fn().mockResolvedValue(new Response(data, { headers: { 'content-type': 'text/csv' } }));
  expect((await sheetCsv(link, undefined, fetcher)).csv).toBe(data);
});
test('caps declared and streamed response sizes, including decompressed bytes', async () => {
  const declared = new Response('short', { headers: { 'content-length': String(SHEET_LIMIT + 1) } });
  await expect(sheetCsv(link, undefined, vi.fn().mockResolvedValue(declared))).rejects.toThrow(/20 MB/);
  const cancelled = vi.fn();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(SHEET_LIMIT));
      controller.enqueue(new Uint8Array(1));
    },
    cancel: cancelled,
  });
  await expect(sheetCsv(link, undefined, vi.fn().mockResolvedValue(new Response(stream)))).rejects.toThrow(/20 MB/);
  expect(cancelled).toHaveBeenCalledOnce();
});
test.each(['headers', 'body'])('times out after 20 seconds while waiting for %s', async (stage) => {
  vi.useFakeTimers();
  const fetcher =
    stage === 'headers'
      ? vi.fn(() => new Promise<Response>(() => {}))
      : vi.fn().mockResolvedValue(new Response(new ReadableStream({ start() {} })));
  const pending = sheetCsv(link, undefined, fetcher);
  const rejection = expect(pending).rejects.toThrow(/took too long/);
  await vi.advanceTimersByTimeAsync(SHEET_TIMEOUT);
  await rejection;
  expect(fetcher.mock.calls[0][1].signal.aborted).toBe(true);
});
test('parses public tab names/gids without evaluating page scripts', async () => {
  const html = String.raw`<script>items.push({name: "Leads \x26 Sales", pageUrl: "https:\/\/example.com\/ignored", gid: "42",initialSheet: false});items.push({name: "Quoted \"tab\"", pageUrl: "ignored", gid: "0"});</script>`;
  expect(parseSheetTabs(html)).toEqual([
    { name: 'Leads & Sales', gid: '42' },
    { name: 'Quoted "tab"', gid: '0' },
  ]);
  expect(parseSheetTabs('<a href="?gid=5&amp;single=true">Two &amp; &#x1f31f;</a>')).toEqual([
    { gid: '5', name: 'Two & 🌟' },
  ]);
  const fetcher = vi.fn().mockResolvedValueOnce(new Response(html)).mockResolvedValueOnce(new Response(csv));
  expect((await sheetCsv(link, 'Leads & Sales', fetcher)).gid).toBe('42');
  expect(fetcher.mock.calls[1][0]).toContain('gid=42');
});
test('retains the linked gid and explains fallback when tab metadata is absent', async () => {
  const fetcher = vi.fn().mockImplementation(() => Promise.resolve(new Response('<html>Public view</html>')));
  expect(await sheetTabs(`${link}#gid=27`, fetcher)).toMatchObject({
    gid: '27',
    tabs: [{ gid: '27', name: 'Linked tab' }],
    note: expect.stringContaining('linked tab'),
  });
  expect(await sheetTabs(link.split('?')[0], fetcher)).toMatchObject({
    gid: '0',
    note: expect.stringContaining('first tab'),
  });
  await expect(sheetCsv(link, 'Missing', fetcher)).rejects.toThrow(/tab was not found/);
});
test('unlinked imports find the first tab even when its gid is not zero', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(new Response('items.push({name: "First", pageUrl: "ignored", gid: "91"});'))
    .mockResolvedValueOnce(new Response(csv));
  expect(await sheetCsv(link.split('?')[0], undefined, fetcher)).toMatchObject({ gid: '91', csv });
  expect(fetcher.mock.calls[1][0]).toContain('gid=91');
});
