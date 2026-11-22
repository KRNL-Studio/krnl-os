import { afterEach, expect, test, vi } from 'vitest';
import { isConfig } from '../src/devmode/embed/protocol';
import { policyText } from '../src/devmode/install';
import { memberRequest, nativeDevmodeToken } from '../src/devmode/member';

const HOME = 'https://home.example.test';
const ASSETS = 'https://os.krnl.studio';
const SITE = 'abcdefghijklmnop1234';

afterEach(() => vi.unstubAllGlobals());

test('member overlays require an exact HTTPS origin', () => {
  expect(isConfig({ site: SITE, base: HOME, member: true })).toBe(true);
  for (const base of ['http://home.example.test', HOME + '/', HOME + '/devmode', 'https://owner@home.example.test']) {
    expect(isConfig({ site: SITE, base, member: true })).toBe(false);
  }
  expect(isConfig({ site: SITE, base: 'http://localhost:5173' })).toBe(true);
});

test('member policy permits the pinned asset and the specific home frame', () => {
  const policy = policyText(ASSETS, HOME).split('\n');
  expect(policy).toContain(`script-src 'self' ${ASSETS}`);
  expect(policy).toContain(`frame-src ${HOME}`);
  expect(policy).toContain("connect-src 'self'");
  expect(policy.some((line) => line.includes('*'))).toBe(false);
});

test('native approval stays on the window origin, with the launch proof in a header', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ state: 'approved' }));
  vi.stubGlobal('fetch', fetch);
  const token = crypto.randomUUID();
  const payload = { code: '02123456', answer: { review: crypto.randomUUID(), approve: true } };
  expect(await memberRequest(token, payload)).toEqual({ state: 'approved' });
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledWith('/api/native/devmode', expect.objectContaining({
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    mode: 'same-origin', credentials: 'omit', cache: 'no-store', redirect: 'error',
  }));
});

test('the hosted page ignores the local console credential', () => {
  vi.stubGlobal('window', {});
  vi.stubGlobal('location', new URL(ASSETS));
  const getItem = vi.fn();
  vi.stubGlobal('sessionStorage', { getItem });
  expect(nativeDevmodeToken()).toBeUndefined();
  expect(getItem).not.toHaveBeenCalled();
});

test('expired and unavailable approvals give distinct answers', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  vi.stubGlobal('fetch', fetch);
  const token = crypto.randomUUID();
  await expect(memberRequest(token, { code: '02123456' })).resolves.toBeNull();
  await expect(memberRequest(token, { code: '02123456' })).rejects.toThrow('The device did not answer');
});
