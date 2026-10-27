// A stored document that fails its table's validator is named by field and type, never quoted (KOB-122): the error
// reaches logs and the caller, and the document may hold a sealed credential or a token hash.
import { expect, test } from 'vitest';
import { setup, signIn } from '../tests/setup';
import { api } from './_generated/api';
import { ALL_EDIT } from './lib/access';
import { validate } from '../server/engine/validate';

const SECRET = 'sealed-4f9c2e7a1b8d3c6e5f0a9b8c7d6e5f4a';

async function seeded() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const keyId = await t.run(async (ctx: any) => {
    const me = await ctx.db.query('members').first();
    return ctx.db.insert('apiKeys', {
      workspaceId,
      label: 'rog',
      tokenHash: SECRET,
      hint: '0000',
      perms: ALL_EDIT,
      createdBy: me._id,
      revoked: false,
    });
  });
  return { t, owner, workspaceId, keyId };
}

test('a write that fails its table’s validator names the field and the type, and quotes nothing stored', async () => {
  const { t, keyId } = await seeded();
  const refused = async (fields: Record<string, unknown>) => {
    try {
      await t.run((ctx: any) => ctx.db.patch('apiKeys', keyId, fields));
    } catch (err) {
      return String((err as Error).message);
    }
    throw new Error('The write was not refused');
  };
  // A field the table doesn't have: the check of the whole document once printed all of it, the hash included.
  const unknown = await refused({ surprise: 'new' });
  expect(unknown).toMatch(/Validator error at apiKeys: expected no field "surprise", got an object/);
  // A field of the wrong type: named by its path, with the kind of value it got.
  const wrong = await refused({ label: 42 });
  expect(wrong).toMatch(/Validator error at apiKeys\.label: expected string, got a number/);
  for (const message of [unknown, wrong]) {
    expect(message).not.toContain(SECRET);
    expect(message).not.toContain('42');
    expect(message).not.toContain('new');
  }
  const kept: any = await t.run((ctx: any) => ctx.db.get('apiKeys', keyId));
  expect(kept).toMatchObject({ tokenHash: SECRET, label: 'rog' });
  expect(kept.surprise).toBeUndefined();
});

test('an argument error still quotes what its caller sent', async () => {
  const { owner, workspaceId } = await seeded();
  await expect(owner.mutation(api.keys.create, { workspaceId, label: 7 } as never)).rejects.toThrow(
    /ArgumentValidationError: Validator error at \.label: expected string, got 7/,
  );
});

test('a return value or a document is described by kind, and only arguments are quoted', () => {
  const doc = { type: 'object', value: { name: { fieldType: { type: 'string' }, optional: false } } };
  const error = (value: unknown, quote?: boolean) => {
    try {
      validate(doc, value, '', quote);
    } catch (err) {
      return (err as Error).message;
    }
  };
  expect(error({ name: SECRET, extra: 1 })).toBe('Validator error: expected no field "extra", got an object');
  expect(error({ name: [SECRET] })).toBe('Validator error at .name: expected string, got an array');
  expect(error({ name: null })).toBe('Validator error at .name: expected string, got null');
  expect(error({ name: SECRET, extra: 1 }, true)).toBe(
    `Validator error: expected no field "extra", got {"extra":1,"name":"${SECRET}"}`,
  );
});
