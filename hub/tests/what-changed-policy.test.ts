import { afterEach, describe, expect, it } from 'vitest';
import { boundArgs, delegatedRole, permitted, seal, serviceOrigin, unseal } from '../convex/lib/whatChanged';
import { commandRequest } from '../src/releases/bridge';
const originalOrigins = process.env.WHAT_CHANGED_ORIGINS;
const originalKey = process.env.WHAT_CHANGED_ENCRYPTION_KEY;
afterEach(() => {
  if (originalOrigins === undefined) delete process.env.WHAT_CHANGED_ORIGINS;
  else process.env.WHAT_CHANGED_ORIGINS = originalOrigins;
  if (originalKey === undefined) delete process.env.WHAT_CHANGED_ENCRYPTION_KEY;
  else process.env.WHAT_CHANGED_ENCRYPTION_KEY = originalKey;
});
describe('what changed? integration policy', () => {
  it('narrows non-admins and refuses missing project features', () => {
    expect(delegatedRole(false, 'edit', 'edit')).toBe('editor');
    expect(delegatedRole(false, 'edit', 'view')).toBe('viewer');
    expect(delegatedRole(false, 'view', 'edit')).toBe('viewer');
    expect(delegatedRole(true, 'edit', 'edit')).toBe('publisher');
    expect(delegatedRole(true, 'none', 'edit')).toBeNull();
    expect(delegatedRole(false, 'edit', 'none')).toBeNull();
    expect(permitted('release.publish', 'editor')).toBe(false);
    expect(permitted('release.update', 'viewer')).toBe(false);
    expect(permitted('release.publish', 'publisher')).toBe(true);
    for (const command of [
      'token.create',
      'member.invite',
      'workspace.update',
      'product.create',
      'product.archive',
      'workspace.export',
      'arbitrary.fetch',
    ])
      expect(permitted(command, 'publisher')).toBe(false);
  });
  it('forces the linked product and refuses a foreign workspace or product', () => {
    expect(boundArgs({ title: 'Saved' }, 'linked')).toEqual({ title: 'Saved', productId: 'linked' });
    expect(() => boundArgs({ productId: 'foreign' }, 'linked')).toThrow();
    expect(() => boundArgs({ workspaceId: 'foreign' }, 'linked')).toThrow();
  });
  it('rejects unapproved origins, URL credentials, paths and insecure transports', () => {
    process.env.WHAT_CHANGED_ORIGINS = 'https://changes.example.com';
    expect(serviceOrigin('https://changes.example.com')).toBe('https://changes.example.com');
    for (const url of [
      'http://changes.example.com',
      'https://127.0.0.1',
      'https://changes.example.com.evil.test',
      'https://u:p@changes.example.com',
      'https://changes.example.com/api',
      'https://changes.example.com?token=secret',
    ])
      expect(() => serviceOrigin(url)).toThrow();
  });
  it('binds encrypted credentials to their project and detects tampering', () => {
    process.env.WHAT_CHANGED_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
    const value = seal('scoped-secret', 'project-a');
    expect(value).not.toContain('scoped-secret');
    expect(unseal(value, 'project-a')).toBe('scoped-secret');
    expect(() => unseal(value, 'project-b')).toThrow();
    const pieces = value.split('.');
    pieces[2] = Buffer.from('tampered').toString('base64');
    expect(() => unseal(pieces.join('.'), 'project-a')).toThrow();
  });
  it('accepts only the exact iframe source and origin', () => {
    const source = {} as Window;
    const event = {
      origin: 'https://changes.example.com',
      source,
      data: { type: 'wc:command', id: '1', command: 'workspace.get', args: {} },
    };
    expect(commandRequest(event, event.origin, source)).toEqual(event.data);
    expect(commandRequest({ ...event, origin: 'https://evil.example' }, event.origin, source)).toBeNull();
    expect(commandRequest({ ...event, source: {} as Window }, event.origin, source)).toBeNull();
    expect(commandRequest(event, event.origin, null)).toBeNull();
    expect(commandRequest({ ...event, data: { ...event.data, args: [] } }, event.origin, source)).toBeNull();
    expect(commandRequest({ ...event, data: { ...event.data, id: 'x'.repeat(101) } }, event.origin, source)).toBeNull();
  });
});
