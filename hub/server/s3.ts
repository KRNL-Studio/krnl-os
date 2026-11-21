// A small S3 client for Cloudflare R2: path-style requests signed with AWS Signature V4, using
// node:crypto and fetch only. It implements what Atlas needs (PUT, GET with Range, HEAD, DELETE,
// CopyObject), not the SDK. Credentials never appear in an error message.
import { createHash, createHmac } from 'node:crypto';

export type S3Credentials = { accessKeyId: string; secretAccessKey: string };
export type S3Config = S3Credentials & { endpoint: string; bucket: string };

export class S3Error extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const hex = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest();
export const EMPTY_SHA256 = hex('');
/* fetch asks for gzip by default, and R2 then compresses text types on the fly: the response loses its
   content-length (HEAD reports no size) and a Range would count compressed bytes. KRNL OS wants the bytes as stored. */
const IDENTITY = { 'accept-encoding': 'identity' };

/** RFC 3986 encoding, as SigV4 requires: every byte outside the unreserved set is escaped. */
export function uriEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** The Authorization header value for one request. `path` is the already-encoded request path. */
export function signV4(input: {
  method: string;
  host: string;
  path: string;
  headers: Record<string, string>;
  payloadHash: string;
  amzDate: string;
  region: string;
  service: string;
  credentials: S3Credentials;
}): string {
  const headers = new Map<string, string>([['host', input.host]]);
  for (const [name, value] of Object.entries(input.headers)) headers.set(name.toLowerCase(), String(value).trim().replace(/\s+/g, ' '));
  headers.set('x-amz-content-sha256', input.payloadHash);
  headers.set('x-amz-date', input.amzDate);
  const names = [...headers.keys()].sort();
  const signedHeaders = names.join(';');
  const canonicalRequest = [
    input.method,
    input.path,
    '', // no query string: no operation here uses one
    `${names.map((name) => `${name}:${headers.get(name)}\n`).join('')}`,
    signedHeaders,
    input.payloadHash,
  ].join('\n');
  const date = input.amzDate.slice(0, 8);
  const scope = `${date}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', input.amzDate, scope, hex(canonicalRequest)].join('\n');
  const key = [date, input.region, input.service, 'aws4_request'].reduce<Buffer | string>(
    (k, part) => hmac(k, part),
    `AWS4${input.credentials.secretAccessKey}`,
  );
  const signature = createHmac('sha256', key).update(stringToSign).digest('hex');
  return `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

export type S3Object = { size: number; sha256: string | null };

export class S3Client {
  private readonly origin: URL;
  constructor(
    private readonly config: S3Config,
    private readonly fetchImpl: typeof fetch = (...args) => fetch(...args),
    private readonly clock: () => Date = () => new Date(),
    private readonly region = 'auto',
  ) {
    this.origin = new URL(config.endpoint);
  }

  private path(key?: string): string {
    const bucket = `/${uriEncode(this.config.bucket)}`;
    return key === undefined ? bucket : `${bucket}/${key.split('/').map(uriEncode).join('/')}`;
  }

  private async send(
    method: string,
    key: string | undefined,
    opts: { headers?: Record<string, string>; body?: Uint8Array | ReadableStream<Uint8Array>; payloadHash: string; timeoutMs: number },
  ): Promise<Response> {
    const amzDate = this.clock().toISOString().replace(/[:-]|\.\d{3}/g, '');
    const path = this.path(key);
    const authorization = signV4({
      method,
      host: this.origin.host,
      path,
      headers: opts.headers ?? {},
      payloadHash: opts.payloadHash,
      amzDate,
      region: this.region,
      service: 's3',
      credentials: this.config,
    });
    const init = {
      method,
      headers: { ...(opts.headers ?? {}), 'x-amz-content-sha256': opts.payloadHash, 'x-amz-date': amzDate, authorization },
      body: opts.body,
      duplex: 'half',
      redirect: 'error',
      signal: AbortSignal.timeout(opts.timeoutMs),
    } as RequestInit;
    return this.fetchImpl(`${this.origin.origin}${path}`, init);
  }

  /** Store one object. `sha256Hex` is the digest of the body, which R2 verifies against what it receives. */
  async put(key: string, body: Uint8Array | ReadableStream<Uint8Array>, o: { size: number; sha256Hex: string; contentType: string; ifAbsent?: boolean; timeoutMs?: number }): Promise<void> {
    const res = await this.send('PUT', key, {
      headers: {
        'content-length': String(o.size),
        'content-type': o.contentType,
        'x-amz-meta-sha256': o.sha256Hex,
        ...(o.ifAbsent ? { 'if-none-match': '*' } : {}),
      },
      body,
      payloadHash: o.sha256Hex,
      timeoutMs: o.timeoutMs ?? 120_000,
    });
    if (!res.ok) throw await this.failure('PUT', res);
    await res.body?.cancel();
  }

  /** The raw response, so the caller can stream the body. Status 200 or 206 for a found object. */
  get(key: string, range?: { start: number; end: number }, timeoutMs = 60_000): Promise<Response> {
    return this.send('GET', key, {
      // fetch adds `accept-encoding: identity` to a Range request itself; a second copy would break the signature.
      headers: range ? { range: `bytes=${range.start}-${range.end}` } : IDENTITY,
      payloadHash: EMPTY_SHA256,
      timeoutMs,
    });
  }

  async head(key: string): Promise<S3Object | null> {
    const res = await this.send('HEAD', key, { headers: IDENTITY, payloadHash: EMPTY_SHA256, timeoutMs: 30_000 });
    await res.body?.cancel();
    if (res.status === 404) return null;
    if (!res.ok) throw new S3Error(res.status, `R2 HEAD failed (${res.status})`);
    return { size: Number(res.headers.get('content-length') ?? -1), sha256: res.headers.get('x-amz-meta-sha256') };
  }

  /** Server-side copy within the bucket. S3 can report failure in a 200 body, so the body is checked. */
  async copy(from: string, to: string): Promise<void> {
    const source = `/${uriEncode(this.config.bucket)}/${from.split('/').map(uriEncode).join('/')}`;
    const res = await this.send('PUT', to, { headers: { 'x-amz-copy-source': source }, payloadHash: EMPTY_SHA256, timeoutMs: 60_000 });
    const text = await res.text();
    if (!res.ok || text.includes('<Error>')) throw new S3Error(res.status || 500, `R2 COPY failed (${res.status})`);
  }

  /** Deleting a missing object succeeds, as in S3. */
  async remove(key: string, timeoutMs = 30_000): Promise<void> {
    const res = await this.send('DELETE', key, { payloadHash: EMPTY_SHA256, timeoutMs });
    await res.body?.cancel();
    if (!res.ok && res.status !== 404) throw new S3Error(res.status, `R2 DELETE failed (${res.status})`);
  }

  private async failure(method: string, res: Response): Promise<S3Error> {
    await res.body?.cancel();
    return new S3Error(res.status, `R2 ${method} failed (${res.status})`);
  }
}
