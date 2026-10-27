import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';

// db_row_file (KOB-9): the device kit uploads a local file to the row's page, then adds it to the row.

let stop = () => {};
afterEach(() => stop());

test("the device kit uploads a local file to a row's page and adds it to the row's files", async () => {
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
  stop = () => {
    hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  const file = path.join(dir, 'report.pdf');
  fs.writeFileSync(file, 'hello world');

  const kit = spawn(process.execPath, [path.resolve(import.meta.dirname, '../public/agent/atlas-mcp.mjs')], {
    env: {
      ...process.env,
      ATLAS_URL: `http://127.0.0.1:${(hub.address() as { port: number }).port}`,
      ATLAS_KEY: 'device-key',
      ATLAS_RUN_TOKEN: '',
      ATLAS_CONFIG: '/nonexistent/agent.json',
    },
  });
  let out = '';
  const reply = new Promise<any>((resolve, reject) => {
    kit.stdout.on('data', (d) => {
      out += d;
      const line = out.split('\n').find((l) => l.includes('"id":1'));
      if (line) resolve(JSON.parse(line).result);
    });
    kit.on('error', reject);
  });
  kit.stdin.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'db_row_file', arguments: { database: 'db-1', row: 'row-1', property: 'Files', path: file } },
    }) + '\n',
  );
  const result = await reply;
  kit.kill();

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
  expect(JSON.parse(seen[0].body).args).toEqual({ database: 'db-1', row: 'row-1' });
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
