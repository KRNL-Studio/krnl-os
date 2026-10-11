import { afterEach, beforeEach, expect, test } from 'vitest';
import { clientAddress } from './clientAddress';

const request = (headers: Record<string, string> = {}) => new Request('https://atlas.test/api/mcp/token', { headers });

const saved = process.env.VERCEL;
beforeEach(() => {
  delete process.env.VERCEL;
});
afterEach(() => {
  if (saved === undefined) delete process.env.VERCEL;
  else process.env.VERCEL = saved;
});

test('off Vercel only the socket address counts; forwarded headers are caller-controlled and ignored', () => {
  const spoofed = request({
    'x-vercel-forwarded-for': '198.51.100.7',
    'x-real-ip': '198.51.100.8',
    'x-forwarded-for': '198.51.100.9',
  });
  expect(clientAddress(spoofed, '127.0.0.1')).toBe('127.0.0.1');
  expect(clientAddress(spoofed, null)).toBeNull();
  expect(clientAddress(request())).toBeNull();
});

test('on Vercel the platform header wins, then x-real-ip, then the first forwarded hop', () => {
  process.env.VERCEL = '1';
  expect(
    clientAddress(request({ 'x-vercel-forwarded-for': '203.0.113.5', 'x-real-ip': '203.0.113.6' }), '10.0.0.1'),
  ).toBe('203.0.113.5');
  expect(clientAddress(request({ 'x-real-ip': '203.0.113.6', 'x-forwarded-for': '203.0.113.7' }))).toBe('203.0.113.6');
  expect(clientAddress(request({ 'x-forwarded-for': '203.0.113.7, 10.0.0.2' }))).toBe('203.0.113.7');
  expect(clientAddress(request({ 'x-forwarded-for': '2001:db8::1' }))).toBe('2001:db8::1');
});

test('on Vercel a missing or malformed address is unknown, not whatever text the caller sent', () => {
  process.env.VERCEL = '1';
  expect(clientAddress(request())).toBeNull();
  expect(clientAddress(request({ 'x-vercel-forwarded-for': 'not an address' }))).toBeNull();
  expect(clientAddress(request({ 'x-forwarded-for': `${'9'.repeat(80)}` }))).toBeNull();
});
