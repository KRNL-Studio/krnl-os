// An in-process stand-in for R2, for tests: path-style S3 on 127.0.0.1 with PUT (and CopyObject),
// GET with Range, HEAD, DELETE. It recomputes each request's SigV4 signature from the headers it
// received and rejects a body whose digest is not the one signed, as R2 does.
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { signV4, type S3Credentials } from './s3';

export type FakeObject = { body: Buffer; contentType: string; metadata: Record<string, string> };

export type FakeR2 = {
  endpoint: string;
  bucket: string;
  credentials: S3Credentials;
  objects: Map<string, FakeObject>;
  /** Count of requests by method (for asserting that downloads did or did not reach storage). */
  requests: Record<string, number>;
  /** Make the next request of this method fail with a 500, as an outage would. */
  failNext(method: string): void;
  close(): Promise<void>;
};

const credentials: S3Credentials = { accessKeyId: 'FAKEACCESSKEY', secretAccessKey: 'fake-secret-access-key' };

function send(res: ServerResponse, status: number, headers: Record<string, string | number> = {}, body?: string | Buffer) {
  res.writeHead(status, headers);
  res.end(body);
}
const xmlError = (code: string) => `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code></Error>`;

async function readAll(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** The signature must be the one this request's headers and payload digest produce. */
function verify(req: IncomingMessage, body: Buffer): { ok: true } | { ok: false; reason: string } {
  const auth = req.headers.authorization ?? '';
  const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/([^,]+), SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(auth);
  if (!match) return { ok: false, reason: 'missing or malformed Authorization' };
  const [, accessKeyId, , signedHeaders, signature] = match;
  if (accessKeyId !== credentials.accessKeyId) return { ok: false, reason: 'unknown access key' };
  const payloadHash = String(req.headers['x-amz-content-sha256'] ?? '');
  if (payloadHash !== 'UNSIGNED-PAYLOAD' && payloadHash !== createHash('sha256').update(body).digest('hex')) return { ok: false, reason: 'payload digest does not match the body' };
  const headers: Record<string, string> = {};
  for (const name of signedHeaders.split(';')) if (name !== 'host') headers[name] = String(req.headers[name] ?? '');
  const expected = signV4({
    method: req.method ?? 'GET',
    host: String(req.headers.host ?? ''),
    path: req.url ?? '/',
    headers: Object.fromEntries(Object.entries(headers).filter(([n]) => n !== 'x-amz-content-sha256' && n !== 'x-amz-date')),
    payloadHash,
    amzDate: String(req.headers['x-amz-date'] ?? ''),
    region: auth.match(/Credential=[^/]+\/[^/]+\/([^/]+)\//)?.[1] ?? '',
    service: 's3',
    credentials,
  });
  if (!expected.endsWith(`Signature=${signature}`)) return { ok: false, reason: 'signature mismatch' };
  return { ok: true };
}

export async function startFakeR2(bucket = 'atlas-test'): Promise<FakeR2> {
  const objects = new Map<string, FakeObject>();
  const requests: Record<string, number> = {};
  const failures = new Set<string>();
  const server: Server = createServer((req, res) => void handle(req, res));
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const method = req.method ?? 'GET';
    requests[method] = (requests[method] ?? 0) + 1;
    const body = await readAll(req);
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const [bucketName, ...rest] = url.pathname.split('/').slice(1).map((s) => decodeURIComponent(s));
    const check = verify(req, body);
    if (!check.ok) return send(res, 403, { 'content-type': 'application/xml' }, xmlError(`SignatureDoesNotMatch: ${check.reason}`));
    if (bucketName !== bucket) return send(res, 404, { 'content-type': 'application/xml' }, xmlError('NoSuchBucket'));
    if (failures.has(method)) {
      failures.delete(method);
      return send(res, 500, { 'content-type': 'application/xml' }, xmlError('InternalError'));
    }
    const key = rest.join('/');
    if (method === 'PUT' && req.headers['x-amz-copy-source']) {
      const source = decodeURIComponent(String(req.headers['x-amz-copy-source'])).replace(/^\//, '').split('/').slice(1).join('/');
      const found = objects.get(source);
      if (!found) return send(res, 404, { 'content-type': 'application/xml' }, xmlError('NoSuchKey'));
      objects.set(key, { ...found, body: Buffer.from(found.body), metadata: { ...found.metadata } });
      return send(res, 200, { 'content-type': 'application/xml' }, '<?xml version="1.0"?><CopyObjectResult><ETag>"copy"</ETag></CopyObjectResult>');
    }
    if (method === 'PUT') {
      if (req.headers['if-none-match'] === '*' && objects.has(key)) return send(res, 412, {}, xmlError('PreconditionFailed'));
      const metadata: Record<string, string> = {};
      for (const [name, value] of Object.entries(req.headers)) if (name.startsWith('x-amz-meta-')) metadata[name.slice('x-amz-meta-'.length)] = String(value);
      objects.set(key, { body, contentType: String(req.headers['content-type'] ?? 'application/octet-stream'), metadata });
      return send(res, 200, { etag: '"put"' });
    }
    const found = objects.get(key);
    if (method === 'DELETE') {
      objects.delete(key);
      return send(res, 204);
    }
    if (!found) return method === 'HEAD' ? send(res, 404) : send(res, 404, { 'content-type': 'application/xml' }, xmlError('NoSuchKey'));
    const common = { 'content-type': found.contentType, 'x-amz-meta-sha256': found.metadata.sha256 ?? '' };
    if (method === 'HEAD') return send(res, 200, { ...common, 'content-length': found.body.length });
    if (method !== 'GET') return send(res, 405);
    const range = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ''));
    if (!range) return send(res, 200, { ...common, 'content-length': found.body.length }, found.body);
    const start = Number(range[1]); const end = Math.min(Number(range[2]), found.body.length - 1);
    if (start > end) return send(res, 416, { ...common, 'content-range': `bytes */${found.body.length}` });
    return send(res, 206, { ...common, 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${found.body.length}` }, found.body.subarray(start, end + 1));
  }
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${port}`,
    bucket,
    credentials,
    objects,
    requests,
    failNext(method) { failures.add(method); },
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}
