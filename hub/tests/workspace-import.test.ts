// The browser half of importing a workspace export (src/export/importer.ts): the ZIP goes to the core in one
// request, a server without the route says so, and the report reads as a sentence.
import { afterEach, describe, expect, test, vi } from 'vitest';

const sent: { path: string; init?: RequestInit }[] = [];
let answer: () => Response | Promise<Response> = () => new Response('{}');
let client: unknown = null;
let homeId = 'local';

vi.mock('../src/homes/active', () => ({
  activeHomeClient: () => client,
  activeHomeId: () => homeId,
  pageApiUrl: (path: string) => `http://core.test${path}`,
  fetchOn: (_client: unknown, path: string, init?: RequestInit) => {
    sent.push({ path, init });
    return Promise.resolve(answer());
  },
}));

const {
  importWorkspaceExport,
  IMPORT_PATH,
  leftOutLabel,
  NO_ANSWER,
  NO_REPORT,
  NOT_HERE,
  NOT_REMOTE,
  summary,
} = await import('../src/export/importer');
const { welcomeHold } = await import('../src/export/welcomeHold');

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

  test('a lost reply without progress warns to check workspaces before trying again', async () => {
    answer = () => Promise.reject(new TypeError('Failed to fetch'));
    await expect(importWorkspaceExport(zip(), token)).rejects.toThrow(NO_ANSWER);
    expect(NO_ANSWER).toContain('Check your workspaces before trying again.');
    expect(NO_ANSWER).not.toContain('could not reach the server');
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

/** XMLHttpRequest as far as the import uses it: it records what was sent, and the test plays the upload. */
class FakeXhr {
  static last: FakeXhr | null = null;
  method = '';
  url = '';
  headers: Record<string, string> = {};
  body: unknown = null;
  status = 0;
  responseText = '';
  upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = {
    onprogress: null,
  };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  constructor() {
    FakeXhr.last = this;
  }
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  send(body: unknown) {
    this.body = body;
  }
}

/** The request once it is sent: the token is awaited first. */
const opened = () =>
  vi.waitFor(() => {
    const xhr = FakeXhr.last;
    if (!xhr?.body) throw new Error('not sent yet');
    FakeXhr.last = null;
    return xhr;
  });

describe('importWorkspaceExport with progress', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    FakeXhr.last = null;
  });

  test('says how much of the ZIP has gone up, and reads the answer as fetch would', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    const file = zip();
    const progress: [number, number][] = [];
    const done = importWorkspaceExport(file, token, (s, t) => progress.push([s, t]));
    const xhr = await opened();
    expect([xhr.method, xhr.url, xhr.body]).toEqual(['POST', `http://core.test${IMPORT_PATH}`, file]);
    expect(xhr.headers.Authorization).toBe('Bearer launch-token');
    xhr.upload.onprogress!({ lengthComputable: true, loaded: 40, total: 100 });
    xhr.upload.onprogress!({ lengthComputable: false, loaded: 0, total: 0 });
    xhr.upload.onprogress!({ lengthComputable: true, loaded: 100, total: 100 });
    xhr.status = 200;
    xhr.responseText = JSON.stringify(report);
    xhr.onload!();
    await expect(done).resolves.toEqual(report);
    expect(progress).toEqual([
      [40, 100],
      [100, 100],
    ]);
    // Nothing went through fetch as well.
    expect(sent).toHaveLength(0);
  });

  test('an aborted upload rejects and says to check before trying again', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    const pending = importWorkspaceExport(zip(), token, () => {});
    const xhr = await opened();
    xhr.onabort!();
    await expect(pending).rejects.toThrow('Check your workspaces before trying again');
  });

  test('a refusal and a lost connection read as they do without progress', async () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr);
    const refused = importWorkspaceExport(zip(), token, () => {});
    let xhr = await opened();
    xhr.status = 405;
    xhr.onload!();
    await expect(refused).rejects.toThrow(NOT_HERE);

    const empty = importWorkspaceExport(zip(), token, () => {});
    xhr = await opened();
    xhr.status = 204;
    xhr.onload!();
    await expect(empty).rejects.toThrow(NO_REPORT);

    const lost = importWorkspaceExport(zip(), token, () => {});
    xhr = await opened();
    xhr.onerror!();
    await expect(lost).rejects.toThrow(NO_ANSWER);
    await expect(lost).rejects.toThrow('Check your workspaces before trying again.');
  });
});

describe('welcomeHold', () => {
  afterEach(() => {
    welcomeHold.release();
    homeId = 'local';
  });

  test('tells the root screen to keep the welcome screen while an import is read', () => {
    const seen: boolean[] = [];
    const stop = welcomeHold.subscribe(() => seen.push(welcomeHold.get()));
    welcomeHold.start();
    welcomeHold.release();
    stop();
    welcomeHold.start();
    expect(seen).toEqual([true, false]);
  });

  test("holds only the home the import started in, so another home never shows its report", () => {
    const ticket = welcomeHold.start();
    welcomeHold.land(ticket, report);
    expect(welcomeHold.report()).toBe(report);
    homeId = 'vps-1';
    expect(welcomeHold.get()).toBe(false);
    expect(welcomeHold.report()).toBeNull();
    homeId = 'local';
    expect(welcomeHold.report()).toBe(report);
  });

  test('an import given up on neither lands nor lets go of a newer one', () => {
    const old = welcomeHold.start();
    welcomeHold.release(old);
    const newer = welcomeHold.start();
    welcomeHold.land(old, report);
    expect(welcomeHold.report()).toBeNull();
    welcomeHold.release(old);
    expect(welcomeHold.get()).toBe(true);
    welcomeHold.land(newer, report);
    expect(welcomeHold.report()).toBe(report);
  });
});
