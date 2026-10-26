// What takes a password or key out of history before it is saved (public/agent/atlas-redact.mjs). The same
// rules run in the importer on a computer, in the browser import and on the server.
import { expect, test } from 'vitest';
import { clean, redact, removeSecrets, TEXT_MAX } from '../public/agent/atlas-redact.mjs';

// Built from parts so that no whole token sits in this file for a secret scanner to find.
const join = (...parts: string[]) => parts.join('');
const rep = (s: string, n: number) => s.repeat(n);

/** Each: a sample, and the part of it that must not survive. */
const SECRETS: [string, string, string][] = [
  // NAME=value, for names that say they hold a secret
  ['a name with KEY in it', 'STRIPE_KEY=' + 'live9f3k2j4h5g6d7s8a', 'live9f3k2j4h5g6d7s8a'],
  ['a name ending in _KEY, in camel case', 'const signingKey = "' + 'p4ssw0rdp4ssw0rd' + '"', 'p4ssw0rdp4ssw0rd'],
  ['a short password in an env file', 'DB_PASS=hunter2', 'hunter2'],
  ['PASSWORD in a longer name', 'export ADMIN_PASSWORD=tr0ub4dor', 'tr0ub4dor'],
  ['a secret in YAML', 'client_secret: ' + 'q8w7e6r5t4y3u2i1', 'q8w7e6r5t4y3u2i1'],
  ['a token in JSON', '{"auth_token": "' + 'abcd1234efgh5678' + '"}', 'abcd1234efgh5678'],
  ['a flag', 'mysql --password hunter2 -u root', 'hunter2'],
  ['a flag with =', 'tool --token=' + 'abcd1234efgh5678', 'abcd1234efgh5678'],
  // passwords in prose
  ['"the password is"', 'my password is Tr0ub4dor&3, please keep it safe', 'Tr0ub4dor&3'],
  ['"password:" with a symbol', 'Password: s3cret!pass', 's3cret!pass'],
  ['a quoted password', 'The password is "swordfish" for now', 'swordfish'],
  ['"passphrase was"', 'the passphrase was ' + 'Spring2026!', 'Spring2026!'],
  // keys with no name around them
  ['40 lowercase hex digits', 'the key 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b works', '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b'],
  ['a Google access token', join('ya29', '.a0AfH6SMBx1234567890abcdefghijklmnop'), 'a0AfH6SMBx1234567890abcdefghijklmnop'],
  ['a Google client secret', join('GOCSPX', '-abcdefghijklmnopqrstuvwx1234'), 'abcdefghijklmnopqrstuvwx1234'],
  ['an AWS secret key with slashes', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', 'K7MDENG'],
  ['an AWS secret key with a plus', 'aB3+dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5zA+', 'dE5fG7hI9jK1'],
  ['an AWS access key id', join('AKIA', 'ABCDEFGHIJKLMNOP'), 'ABCDEFGHIJKLMNOP'],
  ['a JWT', join('eyJ', 'hbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXNpZ25hdHVyZQ'), 'c2lnbmF0dXJl'],
  ['a JWT with no signature', join('eyJ', 'hbGciOiJub25lIn0.eyJhIjoxfQ.'), 'hbGciOiJub25lIn0'],
  ['a JWT with a short payload', join('eyJ', 'hbGciOiJIUzI1NiJ9.eyJhIjoxfQ.abcdefghijklmnop'), 'abcdefghijklmnop'],
  // PEM
  ['a PGP private key block', join('-----BEGIN PGP PRIVATE KEY', ' BLOCK-----\nlQdGBF8abc\n-----END PGP PRIVATE KEY BLOCK-----'), 'lQdGBF8abc'],
  ['an OpenSSH private key', join('-----BEGIN OPENSSH PRIVATE', ' KEY-----\nb3BlbnNzaC1rZXk\n-----END OPENSSH PRIVATE KEY-----'), 'b3BlbnNzaC1rZXk'],
  ['a private key that was cut off', join('-----BEGIN RSA PRIVATE', ' KEY-----\nMIIEowIBAAKCAQEA'), 'MIIEowIBAAKCAQEA'],
  ['a certificate', '-----BEGIN CERTIFICATE-----\nMIIDdzCCAl+gAwIBAgIE\n-----END CERTIFICATE-----', 'MIIDdzCCAl'],
  // providers
  ['a Slack bot token', join('xoxb', '-1234567890-abcdefghijklmnop'), 'abcdefghijklmnop'],
  ['a Slack app token', join('xapp', '-1-A0123456789-abcdefghijklmnop'), 'abcdefghijklmnop'],
  ['a Slack webhook', join('https://hooks.slack.com/', 'services/T0123ABCD/B0123ABCD/abcdefghijklmnopqrstuvwx'), 'abcdefghijklmnopqrstuvwx'],
  ['a GitHub token', join('ghp', '_') + rep('A1b2C3', 7), 'A1b2C3A1b2C3'],
  ['a fine-grained GitHub token', join('github_pat', '_') + rep('A1b2C3d4E5', 6), 'A1b2C3d4E5A1b2C3d4E5'],
  ['a Stripe secret key', join('sk', '_live_') + rep('a1B2c3D4', 3), 'a1B2c3D4a1B2c3D4'],
  ['a Stripe restricted test key', join('rk', '_test_') + rep('a1B2c3D4', 3), 'a1B2c3D4a1B2c3D4'],
  ['a Stripe webhook secret', join('whsec', '_') + rep('a1B2c3D4', 4), 'a1B2c3D4a1B2c3D4'],
  ['an Anthropic key', join('sk-ant', '-api03-') + rep('a1B2', 10), 'a1B2a1B2a1B2'],
  ['a Bearer header', 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345', 'abcdefghijklmnopqrstuvwxyz012345'],
  ['a password in a URL', 'postgres://admin:hunter2hunter2@db.example.com/app', 'hunter2hunter2'],
  ['a KRNL OS device key', join('atlas', '_') + rep('Zm9vYmFy', 5), 'Zm9vYmFyZm9vYmFy'],
];

test.each(SECRETS)('%s is taken out', (_name, sample, core) => {
  const { text, redacted } = redact(`before ${sample} after`);
  expect(redacted).toBeGreaterThan(0);
  expect(text).toContain('[redacted]');
  expect(text).not.toContain(core);
  expect(text.startsWith('before ')).toBe(true);
  expect(text.endsWith(' after') || text.endsWith(']')).toBe(true);
});

// KOB-64: a key that ends a sentence or sits in brackets or quotes is still a key.
test.each(['.', ',', ')', '"', "'", '!', '?', ';', ':', ''])('an AWS secret key followed by %j is taken out', (after) => {
  const key = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
  const { text } = redact(`the secret is ${key}${after}`);
  expect(text).toBe(`the secret is [redacted]${after}`);
  expect(redact(`(${key}${after}) next`).text).not.toContain('K7MDENG');
});

test('forty base64 characters that carry on past a dot are part of something longer, and stay', () => {
  for (const text of [
    'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY.ts',
    'see wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY.d0c here',
    'secret = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY.(secret: Abcd1234)',
  ])
    expect(redact(text), text).toEqual({ text, redacted: 0 });
});

test('a dot ends the sentence before a space, a new line, a closing bracket or quote, or the end', () => {
  const key = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
  for (const [text, out] of [
    [`${key}. Next`, '[redacted]. Next'],
    [`${key}.\nmore`, '[redacted].\nmore'],
    [`(${key}.)`, '([redacted].)'],
    [`"${key}."`, '"[redacted]."'],
  ]) {
    expect(redact(text), text).toEqual({ text: out, redacted: 1 });
    expect(redact(out).text, text).toBe(out);
  }
});

test('redacting again changes nothing, so the server can run what the importer already ran', () => {
  for (const [name, sample] of SECRETS) {
    const once = redact(`note: ${sample}\nand ${sample}`);
    const twice = redact(once.text);
    expect(twice.text, name).toBe(once.text);
    expect(twice.redacted, name).toBe(0);
    expect(removeSecrets(once.text).text, name).toBe(once.text);
  }
  const mixed = SECRETS.map(([, s]) => s).join('\n');
  expect(redact(redact(mixed).text).text).toBe(redact(mixed).text);
});

test('a key before a dot and something another rule takes out is read the same way the second time', () => {
  // The dot is not the end of a sentence there, so the key stays, as it does before any dot on main. Reading the
  // [redacted] left by the hex or access key rule as an ending took the key out only on a second run.
  const key = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
  for (const after of ['9f86d081884c7d659a2feaa0c55ad015a3bf4f1b', join('AKIA', 'ABCDEFGHIJKLMNOP'), 'QUJD'.repeat(60)]) {
    const once = redact(`${key}.${after}`);
    expect(once.text, after).toMatch(/^wJalr.*\.\[(redacted|blob)\]$/);
    expect(redact(once.text), after).toEqual({ text: once.text, redacted: 0 });
    expect(removeSecrets(once.text), after).toEqual({ text: once.text, redacted: 0 });
    const server = removeSecrets(`${key}.${after}`).text;
    expect(removeSecrets(server).text, after).toBe(server);
  }
});

test('ordinary text, code, paths and commit ids are left alone', () => {
  const fine = [
    'Commit 3e012c8a1b2c3d4e5f60718293a4b5c6d7e8f901 touched /home/dev/shop/src/checkout/CouponStep.tsx and the max_tokens limit.',
    'git show 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b then git log',
    'Merged 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b into main',
    'https://github.com/rohit3a/krnl-os/commit/9f86d081884c7d659a2feaa0c55ad015a3bf4f1b',
    'The password is required, and the token is invalid.',
    'Password: required',
    'pass: true,',
    'const key = row.id;',
    'const apiKey = process.env.STRIPE_API_KEY;',
    'keyboard = createShortcut(options)',
    'monkey: bananabananabanana',
    'max_tokens: 4096',
    'src/components/utils/formatter/index/ok.ts and Users/rohit/Projects/KrnlOs/src',
    'Press the key to continue. The key is on the left.',
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'a'.repeat(9000).replace(/(.{40})/g, '$1 ').trim(),
  ];
  for (const text of fine) expect(redact(text), text.slice(0, 60)).toEqual({ text, redacted: 0 });
});

test('long runs of encoded data are replaced, and the importer, not the server, does that', () => {
  expect(redact('QUJD'.repeat(100)).text).toBe('[blob]');
  expect(removeSecrets('QUJD'.repeat(100)).text).toBe('QUJD'.repeat(100));
});

test('a message that is still too long after redaction is refused, not cut', () => {
  expect(() => clean('word '.repeat(TEXT_MAX))).toThrow(/exceeds 1 MiB UTF-8/);
});

test('hostile text costs time in line with its length', () => {
  const size = 256 * 1024;
  const shapes: Record<string, string> = {
    dashes: 'a-'.repeat(size / 2),
    underscores: 'KEY_'.repeat(size / 4),
    passwords: 'PASSWORD'.repeat(size / 8),
    headers: '-----BEGIN X-----'.repeat(size / 17),
    schemes: 'http://a:'.repeat(size / 9),
    hex: '0123456789abcdef'.repeat(size / 16),
    mixed: 'aA1'.repeat(size / 3),
    camel: 'aKey'.repeat(size / 4),
    colons: 'key: '.repeat(size / 5),
    tokens: 'eyJabcdef.'.repeat(size / 10),
    // A name, then a long run of spaces with no = or : after it: the space was split between two \s* every way.
    spacedKey: 'API_KEY' + ' '.repeat(size) + 'x',
    spacedPassword: 'DB_PASSWORD' + ' '.repeat(size) + 'x',
    spacedCamel: 'apiKey' + ' '.repeat(size) + 'x',
    // eyJ again and again inside one run of token characters: each one started a JWT that ran to the end.
    dashedTokens: '-eyJ'.repeat(size / 4),
  };
  for (const [name, text] of Object.entries(shapes)) {
    const started = performance.now();
    redact(text);
    expect(performance.now() - started, name).toBeLessThan(1500);
  }
}, 30_000);
