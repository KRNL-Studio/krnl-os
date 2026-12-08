import { describe, expect, test } from 'vitest';
import { deviceName, inviteLink, parseInvite } from '../invite';
import { remotePath } from '../transport';

const CODE = 'krnli1.' + 'a1B2_-'.repeat(7) + 'x';

describe('invites', () => {
  test('a code alone, or the link a server makes, is an invite; anything else is not', () => {
    expect(parseInvite(` ${CODE}\n`)).toEqual({ code: CODE });
    expect(parseInvite(`https://vps.example.com/auth/invite#${CODE}`)).toEqual({
      code: CODE,
      origin: 'https://vps.example.com',
    });
    expect(parseInvite(inviteLink('https://vps.example.com:8443/', CODE))).toEqual({
      code: CODE,
      origin: 'https://vps.example.com:8443',
    });
    for (const not of [
      '',
      'vps-admin-token-0123456789abcdefghij',
      'krnld1.' + 'a'.repeat(43),
      'krnli1.short',
      `krnli1.${'a'.repeat(30)} extra`,
      `https://vps.example.com/elsewhere#${CODE}`,
      `https://vps.example.com/auth/invite?x=1#${CODE}`,
      `https://vps.example.com/auth/invite`,
      `ftp://vps.example.com/auth/invite#${CODE}`,
    ])
      expect(parseInvite(not), not).toBeNull();
  });

  test('the device is named by its system', () => {
    expect(deviceName('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')).toBe('KRNL OS desktop on macOS');
    expect(deviceName('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe('KRNL OS desktop on Windows');
    expect(deviceName('')).toBe('KRNL OS desktop');
  });

  test('a remote home is asked for its invites and devices with their own methods only', () => {
    expect(remotePath('/api/admin/invites', 'POST')).toBe('/api/admin/invites');
    expect(remotePath('/api/admin/devices', 'GET')).toBe('/api/admin/devices');
    expect(remotePath('/api/admin/devices/dev_0123456789abcdef', 'DELETE')).toBe(
      '/api/admin/devices/dev_0123456789abcdef',
    );
    expect(() => remotePath('/api/admin/devices', 'DELETE')).toThrow();
    expect(() => remotePath('/api/admin/fence', 'POST')).toThrow();
    expect(() => remotePath('/api/admin/devices/inv_0123456789abcdef', 'DELETE')).toThrow();
    expect(() => remotePath('/api/invites/redeem', 'POST')).toThrow();
  });
});
