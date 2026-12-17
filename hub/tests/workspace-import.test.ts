// The browser half of importing a workspace export (src/export/importer.ts): the ZIP goes to the core in one
// request, a server without the route says so, and the report reads as a sentence.
import { afterEach, describe, expect, test, vi } from 'vitest';

const sent: { path: string; init?: RequestInit }[] = [];
let answer: () => Response = () => new Response('{}');
let client: unknown = null;

vi.mock('../src/homes/active', () => ({
  activeHomeClient: () => client,
  fetchOn: (_client: unknown, path: string, init?: RequestInit) => {
    sent.push({ path, init });
    return Promise.resolve(answer());
  },
}));

const { importWorkspaceExport, IMPORT_PATH, leftOutLabel, NO_REPORT, NOT_HERE, NOT_REMOTE, summary, welcomeHold } =
  await import('../src/export/importer');

const zip = () => new File([new Uint8Array([80, 75, 5, 6])], 'krnl-os-studio.zip', { type: 'application/zip' });
const token = () => Promise.resolve('launch-token');
const report = {
  workspaceId: 'ws1',
  name: 'Studio',
  imported: { projects: 1, issues: 3, docs: 2, members: 2 },
  files: 1,
  formerMembers: 2,
  leftOut: [{ table: 'apiKeys', rows: 1, why: 'Device and agent keys stay with the workspace they were made for.' }],
};

afterEach(() => {
  sent.length = 0;
});

describe('importWorkspaceExport', () => {
  test('sends the ZIP as it is, signed in, and returns the report', async () => {
    answer = () => new Response(JSON.stringify(report), { status: 200 });
    const file = zip();
    await expect(importWorkspaceExport(file, token)).resolves.toEqual(report);
    expect(sent).toHaveLength(1);
    expect(sent[0].path).toBe(IMPORT_PATH);
    expect(sent[0].init?.method).toBe('POST');
    expect(sent[0].init?.body).toBe(file);
    expect((sent[0].init?.headers as Record<string, string>).Authorization).toBe('Bearer launch-token');
  });

  test('a server without the route says it cannot import', async () => {
    for (const status of [404, 405]) {
      answer = () => new Response('Not found', { status });
      await expect(importWorkspaceExport(zip(), token)).rejects.toThrow(NOT_HERE);
    }
  });

  test("the core's refusal is shown in its own words", async () => {
    answer = () =>
      new Response(JSON.stringify({ code: 'bad_request', message: 'This file is not a KRNL OS workspace export.' }), {
        status: 400,
      });
    await expect(importWorkspaceExport(zip(), token)).rejects.toThrow('This file is not a KRNL OS workspace export.');
    answer = () => new Response('oops', { status: 500 });
    await expect(importWorkspaceExport(zip(), token)).rejects.toThrow('The import failed (500).');
  });

  test('a success with no report says so instead of showing nothing', async () => {
    for (const make of [
      () => new Response(null, { status: 204 }),
      () => new Response('ok', { status: 200 }),
      () => new Response('{}', { status: 200 }),
    ]) {
      answer = make;
      await expect(importWorkspaceExport(zip(), token)).rejects.toThrow(NO_REPORT);
    }
  });

  test('signed out, nothing is sent', async () => {
    await expect(importWorkspaceExport(zip(), () => Promise.resolve(null))).rejects.toThrow('Sign in again');
    expect(sent).toHaveLength(0);
  });

  test('a remote home is told it cannot import from here, and nothing is sent', async () => {
    // The desktop's native side refuses any route it does not list, so the request would fail with a path error.
    client = { transport: { remote: true } };
    try {
      await expect(importWorkspaceExport(zip(), token)).rejects.toThrow(NOT_REMOTE);
      expect(sent).toHaveLength(0);
    } finally {
      client = null;
    }
  });
});

describe('summary', () => {
  test('names what came in', () => {
    expect(summary(report)).toBe('1 project, 3 issues, 2 pages and 1 file came in.');
    expect(summary({ ...report, imported: {}, files: 0 })).toBe('The workspace came in empty.');
  });
});

describe('leftOutLabel', () => {
  test('names a left-out table in plain words, and keeps a name it does not know', () => {
    expect(leftOutLabel('apiKeys')).toBe('Device and agent keys');
    expect(leftOutLabel('someNewTable')).toBe('someNewTable');
  });

  test('says invite codes and product docs links, not room codes or a product name', () => {
    expect(leftOutLabel('roomCodes')).toBe('Invite codes');
    expect(leftOutLabel('whatsTrueLinks')).toBe('Product docs links');
  });

  test('names the files of chat messages as it names the other attachments', () => {
    expect(leftOutLabel('messageMedia')).toBe('Chat attachments');
    expect(leftOutLabel('messageFiles')).toBe('Chat attachments');
  });
});

describe('welcomeHold', () => {
  test('tells the root screen to keep the welcome screen while an import is read', () => {
    const seen: boolean[] = [];
    const stop = welcomeHold.subscribe(() => seen.push(welcomeHold.get()));
    welcomeHold.set(true);
    welcomeHold.set(false);
    stop();
    welcomeHold.set(true);
    expect(seen).toEqual([true, false]);
    welcomeHold.set(false);
  });
});
