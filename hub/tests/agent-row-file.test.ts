import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';

// db_row_file (KOB-9): the device kit uploads a local file to the row's page, then adds it to the row.

let stop = () => {};
afterEach(() => stop());

/** A stand-in hub that records what reaches it, and the device kit's MCP server talking to it. */
async function kit(env: Record<string, string> = {}) {
  const seen: { method: string; url: string; auth?: string; body: string }[] = [];
  const hub = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body });
      const reply = (data: unknown) =>
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data));
      if (req.url === '/api/agent') {
        const { args } = JSON.parse(body);
        return reply({ result: args.files ? { batchId: 'batch-1' } : { pageId: 'page-1' } });
      }
      if (req.url === '/api/attachments/start') return reply({ uploadId: 'up-1', uploadKey: 'key-1', chunkBytes: 4 });
      if (req.url?.startsWith('/api/attachments/up-1/chunk/')) return reply({});
      if (req.url === '/api/attachments/up-1/finish') return reply({ storageId: 'storage-1' });
      res.writeHead(404).end('{}');
    });
  });
  await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'row-file-'));
  const child = spawn(process.execPath, [path.resolve(import.meta.dirname, '../public/agent/atlas-mcp.mjs')], {
    env: {
      // Not the Claude Code session running the tests: the server would report it and follow its pushes.
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('CLAUDE_CODE_'))),
      ATLAS_URL: `http://127.0.0.1:${(hub.address() as { port: number }).port}`,
      ATLAS_KEY: 'device-key',
      ATLAS_RUN_TOKEN: '',
      ATLAS_CONFIG: '/nonexistent/agent.json',
      ...env,
    },
  });
  stop = () => {
    child.kill();
    hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  let out = '';
  let id = 0;
  const waiting = new Map<number, (result: any) => void>();
  child.stdout.on('data', (d) => {
    out += d;
    const lines = out.split('\n');
    out = lines.pop()!;
    for (const line of lines.filter(Boolean)) {
      const m = JSON.parse(line);
      waiting.get(m.id)?.(m.result);
    }
  });
  /** Calls db_row_file with `file` as its path. */
  const upload = (file: string) =>
    new Promise<any>((resolve) => {
      waiting.set(++id, resolve);
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name: 'db_row_file', arguments: { database: 'db-1', row: 'row-1', property: 'Files', path: file } },
        }) + '\n',
      );
    });
  return { seen, dir, upload };
}

test("the device kit uploads a local file to a row's page and adds it to the row's files", async () => {
  const { seen, dir, upload } = await kit();
  const file = path.join(dir, 'report.pdf');
  fs.writeFileSync(file, 'hello world');
  const result = await upload(file);

  expect(result.isError).toBeFalsy();
  expect(JSON.parse(result.content[0].text)).toEqual({ batchId: 'batch-1' });
  expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
    'POST /api/agent',
    'POST /api/attachments/start',
    'PUT /api/attachments/up-1/chunk/0',
    'PUT /api/attachments/up-1/chunk/1',
    'PUT /api/attachments/up-1/chunk/2',
    'POST /api/attachments/up-1/finish',
    'POST /api/agent',
  ]);
  expect(seen.every((s) => s.auth === 'Bearer device-key')).toBe(true);
  expect(JSON.parse(seen[0].body).args).toEqual({ database: 'db-1', row: 'row-1', property: 'Files' });
  expect(JSON.parse(seen[1].body)).toMatchObject({
    docId: 'page-1',
    name: 'report.pdf',
    contentType: 'application/pdf',
    size: 11,
  });
  expect(
    seen
      .slice(2, 5)
      .map((s) => s.body)
      .join(''),
  ).toBe('hello world');
  expect(JSON.parse(seen[6].body)).toMatchObject({
    action: 'db_row_files',
    args: { database: 'db-1', row: 'row-1', property: 'Files', files: ['storage-1'] },
  });
});

test('it uploads only a file it can read whole: no link, folder, pipe or anything of the kit itself', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'row-file-home-'));
  const config = path.join(home, 'elsewhere.json');
  fs.mkdirSync(path.join(home, '.atlas'));
  fs.writeFileSync(path.join(home, '.atlas', 'agent.json'), '{"key":"fixture"}');
  fs.writeFileSync(config, '{"key":"fixture"}');
  const { seen, dir, upload } = await kit({ HOME: home, ATLAS_CONFIG: config });
  const prev = stop;
  stop = () => {
    prev();
    fs.rmSync(home, { recursive: true, force: true });
  };
  const target = path.join(dir, 'notes.txt');
  fs.writeFileSync(target, 'fine on its own');
  fs.symlinkSync(target, path.join(dir, 'link.txt'));
  fs.mkdirSync(path.join(dir, 'folder'));
  execFileSync('mkfifo', [path.join(dir, 'pipe')]);
  fs.symlinkSync(path.join(home, '.atlas'), path.join(dir, 'kit'));
  const big = path.join(dir, 'big.pdf');
  fs.writeFileSync(big, '');
  fs.truncateSync(big, 100 * 1024 * 1024 + 1);

  const refused = async (file: string, why: RegExp) => {
    const result = await upload(file);
    expect(result.isError, file).toBe(true);
    expect(result.content[0].text).toMatch(why);
  };
  await refused(path.join(dir, 'link.txt'), /is a link/);
  await refused(path.join(dir, 'folder'), /is not a file/);
  await refused(path.join(dir, 'pipe'), /is not a file/);
  await refused(path.join(home, '.atlas', 'agent.json'), /kit's own config/);
  await refused(path.join(dir, 'kit', 'agent.json'), /kit's own config/);
  await refused(config, /kit's own config/);
  await refused(big, /limited to 100 MB/);
  await refused(path.join(dir, 'missing.pdf'), /Cannot read .* \(ENOENT\)/);
  expect(seen).toEqual([]);
});
