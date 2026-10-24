// The messages between the dev mode overlay and KRNL OS's frame (src/devmode/embed/protocol.ts): the version
// every message carries, what an overlay the frame no longer serves is told, and what the overlay accepts
// from the page (its config) and from the frame (a path). The overlay in a browser:
// .claude/skills/verify/features/devmode/pinned.mjs.
import { expect, test } from 'vitest';
import { OLDEST_PROTOCOL, PROTOCOL, TAG, UPDATE_DEVMODE, fitProtocol, gate, isConfig, osUrl, protocolOf } from '../src/devmode/embed/protocol';

const SITE = 'ss7y4tntmvq7nbk71evk78fyn5qqyyz2';

test('the frame serves this protocol and the one before it, and no other', () => {
  expect(OLDEST_PROTOCOL).toBe(PROTOCOL - 1);
  expect(fitProtocol(PROTOCOL)).toBe('ok');
  expect(fitProtocol(PROTOCOL - 1)).toBe('ok');
  expect(fitProtocol(PROTOCOL - 2)).toBe('outdated');
  expect(fitProtocol(0)).toBe('outdated');
  expect(fitProtocol(PROTOCOL + 1)).toBe('newer');
});

test('every overlay published so far is still served: the unversioned one speaks protocol 1', () => {
  expect(fitProtocol(1)).toBe('ok');
});

test('a message carries its version as the value of the tag, and only whole numbers count', () => {
  expect(protocolOf({ [TAG]: 2, id: 1 })).toBe(2);
  for (const bad of [{ [TAG]: '2' }, { [TAG]: 1.5 }, { [TAG]: null }, { [TAG]: 'token' }, {}, null, 'krnl-devmode', 7, undefined])
    expect(protocolOf(bad), JSON.stringify(bad)).toBeNull();
});

test('an overlay that is too old is told to update, in words the old status line shows', () => {
  const verdict = gate({ [TAG]: PROTOCOL - 2, id: 7, action: 'hello', args: {} });
  expect(verdict).toEqual({
    refuse: { [TAG]: PROTOCOL - 2, id: 7, error: { code: 'outdated', message: 'Update @krnl/devmode to keep using dev mode' } },
  });
  expect(UPDATE_DEVMODE).toBe('Update @krnl/devmode to keep using dev mode');
});

test('an overlay newer than the frame is told, not left waiting', () => {
  const verdict = gate({ [TAG]: PROTOCOL + 1, id: 3, action: 'hello' });
  expect(verdict).toMatchObject({ refuse: { [TAG]: PROTOCOL + 1, id: 3, error: { code: 'newer' } } });
});

test('supported versions are served at the version they speak; a refused message has nothing else read from it', () => {
  expect(gate({ [TAG]: PROTOCOL, id: 1, action: 'hello' })).toEqual({ serve: PROTOCOL });
  expect(gate({ [TAG]: PROTOCOL - 1, id: 1, action: 'hello' })).toEqual({ serve: PROTOCOL - 1 });
  // No id to answer, or not a dev mode message: ignored, whatever else it holds.
  expect(gate({ [TAG]: 0, action: 'hello' })).toEqual({ ignore: true });
  expect(gate({ [TAG]: 0, id: '7' })).toEqual({ ignore: true });
  expect(gate({ hello: 1 })).toEqual({ ignore: true });
  expect(gate('hello')).toEqual({ ignore: true });
});

test('the overlay starts only on a config of the right shape', () => {
  const good = { site: SITE, base: 'https://os.krnl.studio' };
  expect(isConfig(good)).toBe(true);
  expect(isConfig({ ...good, build: 'abc1234', mount: '/api/krnl-devmode', toggle: () => {} })).toBe(true);
  expect(isConfig({ ...good, base: 'http://127.0.0.1:5400' })).toBe(true);
  for (const bad of [
    null,
    'config',
    {},
    { ...good, site: 'x' },
    { ...good, site: SITE.toUpperCase() },
    { ...good, base: 'https://os.krnl.studio/' },
    { ...good, base: 'https://os.krnl.studio/api' },
    { ...good, base: 'javascript:alert(1)' },
    { ...good, base: 'data:text/html,hi' },
    { ...good, base: 'os.krnl.studio' },
    { ...good, base: 42 },
    { ...good, build: 'x'.repeat(101) },
    { ...good, build: 7 },
    { ...good, mount: {} },
  ])
    expect(isConfig(bad), JSON.stringify(bad)).toBe(false);
});

test('a link built from a path the frame sent can only lead to KRNL OS', () => {
  const base = 'https://os.krnl.studio';
  expect(osUrl(base, '/w/ws1/p/p1/devmode')).toBe('https://os.krnl.studio/w/ws1/p/p1/devmode');
  expect(osUrl(base, '/w/ws1/p/p1/issues/i1?x=1#top')).toBe('https://os.krnl.studio/w/ws1/p/p1/issues/i1?x=1#top');
  for (const bad of ['@evil.test/x', '//evil.test/x', '/\\evil.test/x', '\\\\evil.test', 'https://evil.test', 'javascript:alert(1)', 'w/x', '', undefined, null, 5, {}])
    expect(osUrl(base, bad), String(bad)).toBeNull();
});
