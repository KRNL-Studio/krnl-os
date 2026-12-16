// When a home's name already says where it runs, so the badge beside it stays away.
import { expect, test } from 'vitest';
import { saysHost } from '../HomeBadge';

test('a name says its host only as a word of its own, in any script', () => {
  expect(saysHost('Work VPS', 'vps')).toBe(true);
  expect(saysHost('my-vps', 'vps')).toBe(true);
  expect(saysHost('KRNL Cloud', 'cloud')).toBe(true);
  expect(saysHost('Berlin', 'vps')).toBe(false);
  expect(saysHost('VPScan', 'vps')).toBe(false);
  expect(saysHost('Cloudy', 'cloud')).toBe(false);
  // A letter outside ASCII is still a letter: these names do not say "Cloud" or "VPS".
  expect(saysHost('Cloud\u00e9', 'cloud')).toBe(false);
  expect(saysHost('\u00fcVPS', 'vps')).toBe(false);
  // The other host's word is not this one's.
  expect(saysHost('Work VPS', 'cloud')).toBe(false);
});

test("this computer's own home needs no badge whatever it is called", () => {
  expect(saysHost('This Mac', 'local')).toBe(true);
  expect(saysHost('Anything', 'local')).toBe(true);
});
