// The SigV4 signer against AWS's published example, and the R2 client against the in-process fake.
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { startFakeR2, type FakeR2 } from './fake-r2';
import { S3Client, S3Error, signV4, uriEncode } from './s3';

let fake: FakeR2;
beforeAll(async () => { fake = await startFakeR2('s3-test'); });
afterAll(async () => { await fake.close(); });

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const client = () => new S3Client({ endpoint: fake.endpoint, bucket: 's3-test', ...fake.credentials }, undefined, () => new Date('2026-10-11T12:00:00Z'));

test('the signer reproduces the signature in the AWS SigV4 GET example', () => {
  // https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html (GET Object, Range)
  const auth = signV4({
    method: 'GET',
    host: 'examplebucket.s3.amazonaws.com',
    path: '/test.txt',
    headers: { range: 'bytes=0-9' },
    payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    amzDate: '20130524T000000Z',
    region: 'us-east-1',
    service: 's3',
    credentials: { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' },
  });
  expect(auth).toBe('AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
});

test('object keys are encoded segment by segment, as SigV4 requires', () => {
  expect(uriEncode("a b/c!'()*")).toBe('a%20b%2Fc%21%27%28%29%2A');
  expect(['ws_1', 'file-2.pdf'].map(uriEncode)).toEqual(['ws_1', 'file-2.pdf']);
});

test('the client stores, reads (whole and by range), heads, copies and removes objects', async () => {
  const c = client();
  const bytes = Buffer.from('0123456789abcdefghij');
  await c.put('ws/one', bytes, { size: bytes.length, sha256Hex: sha(bytes), contentType: 'text/plain' });
  expect(fake.objects.get('ws/one')?.body.equals(bytes)).toBe(true);

  const whole = await c.get('ws/one');
  expect(whole.status).toBe(200);
  expect(Buffer.from(await whole.arrayBuffer()).equals(bytes)).toBe(true);

  const part = await c.get('ws/one', { start: 5, end: 9 });
  expect(part.status).toBe(206);
  expect(part.headers.get('content-range')).toBe('bytes 5-9/20');
  expect(Buffer.from(await part.arrayBuffer()).toString()).toBe('56789');

  expect(await c.head('ws/one')).toEqual({ size: 20, sha256: sha(bytes) });
  expect(await c.head('ws/missing')).toBeNull();

  await c.copy('ws/one', 'ws/two');
  expect(fake.objects.get('ws/two')?.body.toString()).toBe('0123456789abcdefghij');

  await c.remove('ws/one');
  await c.remove('ws/one'); // deleting a missing object is not an error
  expect(fake.objects.has('ws/one')).toBe(false);
});

test('R2 refuses a body that does not match the digest it was signed with', async () => {
  const c = client();
  const bytes = Buffer.from('tampered in flight');
  await expect(c.put('ws/bad', bytes, { size: bytes.length, sha256Hex: sha('something else'), contentType: 'text/plain' })).rejects.toBeInstanceOf(S3Error);
  expect(fake.objects.has('ws/bad')).toBe(false);
});

test('a client with the wrong secret is refused, and its error does not echo the secret', async () => {
  const wrong = new S3Client({ endpoint: fake.endpoint, bucket: 's3-test', accessKeyId: fake.credentials.accessKeyId, secretAccessKey: 'not-the-secret' }, undefined, () => new Date('2026-10-11T12:00:00Z'));
  const error = await wrong.head('anything').catch((e: unknown) => e);
  expect(error).toBeInstanceOf(S3Error);
  expect(String(error)).not.toContain('not-the-secret');
});

// R2 gzips text types for a client that accepts it, and then sends no content-length (found moving live files).
test('reads and heads ask for the stored bytes, not a compressed rendering', async () => {
  const asked: (string | null)[] = [];
  const spy: typeof fetch = async (_url, init) => {
    asked.push(new Headers(init?.headers).get('accept-encoding'));
    return new Response(null, { status: 200, headers: { 'content-length': '3' } });
  };
  const c = new S3Client({ endpoint: fake.endpoint, bucket: 's3-test', ...fake.credentials }, spy);
  await c.head('a.html');
  await c.get('a.html');
  expect(asked).toEqual(['identity', 'identity']);
});
