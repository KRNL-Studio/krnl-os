// What takes a password or key out of history before it is saved (public/agent/atlas-redact.mjs). The same
// rules run in the importer on a computer, in the browser import and on the server.
import { expect, test } from 'vitest';
import { clean, redact, removeSecrets, TEXT_MAX } from '../public/agent/atlas-redact.mjs';
import * as before from './helpers/redact-before-kob74.mjs';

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
  ['a password in a URL with no user', 'redis://:s3cretpass@cache.example.com:6379', 's3cretpass'],
  ['a Heroku Redis URL', 'rediss://:p0a1b2c3d4e5f6a7b8c9@ec2-1-2-3-4.compute-1.amazonaws.com:25070', 'p0a1b2c3d4e5f6a7b8c9'],
  ['an Azure storage connection string', 'DefaultEndpointsProtocol=https;AccountName=acme;AccountKey=' + rep('Zm9vYmFy', 3) + '+/==;EndpointSuffix=core.windows.net', 'Zm9vYmFyZm9vYmFy'],
  ['a Discord bot token', join('MTA4NjQ1NjE4NzQ2MjE0MjA5Ng', '.GxYz12.') + rep('a1B2c3', 6) + 'a1', 'a1B2c3a1B2c3'],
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

test('a key before a dot and something another rule takes out goes too, the same way every time', () => {
  // KOB-64 kept the key, so that a second run would not read the [redacted] after the dot differently. The rules
  // now run until they change nothing, so the key goes on the first run as well (KOB-74).
  const key = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
  for (const after of [
    '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b',
    join('AKIA', 'ABCDEFGHIJKLMNOP'),
    'QUJD'.repeat(60),
  ]) {
    const once = redact(`${key}.${after}`);
    expect(once.text, after).toMatch(/^\[redacted\]\.\[(redacted|blob)\]$/);
    expect(redact(once.text), after).toEqual({ text: once.text, redacted: 0 });
    expect(removeSecrets(once.text), after).toEqual({ text: once.text, redacted: 0 });
    const server = removeSecrets(`${key}.${after}`).text;
    expect(removeSecrets(server).text, after).toBe(server);
  }
});

// KOB-74: each of these read differently on a second run, or kept a secret that sat beside another. The server
// runs removeSecrets over what the importer sent and compares a retried message with the one it holds, so text that
// changes again reads as a different message.
const AWS = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const NESTED_CERTIFICATES =
  ('-----BEGIN CERTIFICATE-----\n' + rep(rep('QUJD', 16) + '\n', 154)).repeat(2) +
  rep('-----END CERTIFICATE-----\n', 2);
test.each([
  [
    'a Slack token running into a device key',
    join('xoxb', '-1234567890-abcdefghijklmnop-', 'atlas', '_', rep('Zm9vYmFy', 5)),
    '[redacted][redacted]',
    2,
  ],
  ['a named value with a flag inside', 'const apiKey = "--token=Tr0ub4dor()";', 'const apiKey = "[redacted]";', 1],
  [
    'a blob that leaves a named value shorter',
    '  KEY=' + 'A'.repeat(200) + '(KEY=abcdefgh)',
    'KEY=[blob](KEY=[redacted])',
    1,
  ],
  ['certificate blocks nested over 20 KB', NESTED_CERTIFICATES, '[redacted]', 1],
  ['a blob just before an AWS key', 'A'.repeat(200) + `=${AWS} and more`, '[blob][redacted] and more', 1],
  ['an AWS key, a dot and an access key id', `${AWS}.${join('AKIA', 'ABCDEFGHIJKLMNOP')}`, '[redacted].[redacted]', 2],
  [
    'an AWS key, a dot and 40 hex digits',
    `${AWS}.9f86d081884c7d659a2feaa0c55ad015a3bf4f1b`,
    '[redacted].[redacted]',
    2,
  ],
] as const)('%s is taken out at once, and reads the same the second time', (_name, sample, out, redacted) => {
  const once = redact(sample);
  expect(once).toEqual({ text: out, redacted });
  expect(redact(once.text)).toEqual({ text: out, redacted: 0 });
  expect(removeSecrets(once.text)).toEqual({ text: out, redacted: 0 });
  const server = removeSecrets(sample);
  expect(removeSecrets(server.text)).toEqual({ text: server.text, redacted: 0 });
});

test('any two samples side by side read the same the second time, and keep no secret the old rules took out', () => {
  const unstable: string[] = [];
  const kept: string[] = [];
  for (const [a, first, firstCore] of SECRETS)
    for (const [b, second, secondCore] of SECRETS)
      for (const between of ['', '.', '-', '/', ' ', '=', '"', '|', '\n']) {
        const text = first + between + second;
        const pair = `${a} ${JSON.stringify(between)} ${b}`;
        const once = redact(text).text;
        const server = removeSecrets(text).text;
        if (redact(once).text !== once || removeSecrets(once).text !== once || removeSecrets(server).text !== server)
          unstable.push(pair);
        const was = { redact: before.redact(text).text, removeSecrets: before.removeSecrets(text).text };
        for (const core of [firstCore, secondCore]) {
          if (once.includes(core) && !was.redact.includes(core)) kept.push(`redact: ${pair}: ${core}`);
          if (server.includes(core) && !was.removeSecrets.includes(core)) kept.push(`removeSecrets: ${pair}: ${core}`);
        }
      }
  expect(unstable).toEqual([]);
  expect(kept).toEqual([]);
}, 60_000);

test('a sample between code and taken-out text keeps no secret the old rules took out', () => {
  // A rule that takes in a [redacted] another rule left must decide on the rest as it did before: a value that runs
  // into code after the marker was kept, and the password before it with it (Sol's review of KOB-74).
  const kept: string[] = [];
  for (const [name, sample, core] of SECRETS)
    for (const prefix of [
      'KEY=abcdefgh/',
      'TOKEN=abcdefgh/',
      'apiKey=abcdefgh/',
      'KEY=',
      'KEY=(hello)/',
      'password=',
      'const apiKey = "',
    ])
      for (const suffix of [
        '',
        '(hello)',
        '(KEY=abcdefgh)',
        '=>function',
        'process.env.VALUE',
        '[0]',
        '[redacted]',
        '[redacted](hello)',
      ]) {
        const text = prefix + sample + suffix;
        for (const run of ['redact', 'removeSecrets'] as const) {
          const out = { redact, removeSecrets }[run](text).text;
          const was = before[run](text).text;
          if (out !== { redact, removeSecrets }[run](out).text) kept.push(`unstable ${run}: ${name}: ${text}`);
          for (const c of [core, 'abcdefgh'])
            if (out.includes(c) && !was.includes(c)) kept.push(`${run}: ${name}: ${text}: ${c}`);
        }
      }
  expect(kept).toEqual([]);
  for (const run of [redact, removeSecrets])
    expect(run(`KEY=hunter2/${join('AKIA', 'ABCDEFGHIJKLMNOP')}(hello)`).text).toBe('KEY=[redacted](hello)');
}, 60_000);

test('secrets built inside secrets, each one uncovering the next, go whole and read the same the second time', () => {
  // Each certificate fits in PEM_MAX only once the AWS key before the one inside it is taken out, so every run takes
  // out one more. Past RUNS runs the message goes whole rather than come back still changing.
  const [begin, end] = ['-----BEGIN CERTIFICATE-----', '-----END CERTIFICATE-----'];
  for (const [fill, depth] of [
    [19950, 3],
    [19950, 12],
    [19898, 8],
  ] as const) {
    let text = `${begin}inner${end}`;
    for (let i = 0; i < depth; i++) text = begin + '!'.repeat(fill) + AWS + '.' + text + end;
    for (const run of [redact, removeSecrets]) {
      const once = run(text);
      expect(once.text, `${fill} ${depth}`).not.toContain('K7MDENG');
      expect(once.redacted).toBeGreaterThan(0);
      expect(run(once.text)).toEqual({ text: once.text, redacted: 0 });
      expect(removeSecrets(once.text).text).toBe(once.text);
    }
  }
});

test('a certificate counts as one block up to 20,000 characters from its BEGIN to the start of its END, as before', () => {
  const [begin, end] = ['-----BEGIN CERTIFICATE-----', '-----END CERTIFICATE-----'];
  const cert = (at: number) => begin + rep(rep('QUJD', 16) + '\n', 400).slice(0, at - begin.length) + end;
  for (const run of [redact, removeSecrets]) {
    expect(run(cert(20000)).text).toBe('[redacted]');
    expect(run(cert(20001)).text).toBe(before[run === redact ? 'redact' : 'removeSecrets'](cert(20001)).text);
  }
});

test('the count is above zero whenever a secret was taken out, even where a rule took in a [redacted] already there', () => {
  for (const run of [redact, removeSecrets]) {
    const out = run('http://u:abc[redacted][redacted]@ password=hunter2');
    expect(out.text).toBe('http://u:[redacted]@ password=[redacted]');
    expect(out.redacted).toBeGreaterThan(0);
  }
  for (const [, sample] of SECRETS) {
    const out = removeSecrets(`note: ${sample}`);
    expect(out.redacted > 0, sample).toBe(out.text !== `note: ${sample}`);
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
    // Forty characters an AWS key could be, before a dot and a bracket that no rule left.
    'import page from "src/ui/Logo2/v3/foo4/bar5/qux6/route7999.[id].tsx";',
    'a'.repeat(9000).replace(/(.{40})/g, '$1 ').trim(),
    // Three dotted parts of a Discord token's lengths, but not beginning with M, N or O.
    'PTA4NjQ1NjE4NzQ2MjE0MjA5Ng.GxYz12.abcdefghijklmnopqrstuvwxyz0123456789AB',
    'ftp://:21@example.com',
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
    // Every BEGIN, then every END: each END looks for its BEGIN among all the open ones (KOB-74).
    nestedHeaders: '-----BEGIN X-----'.repeat(size / 34) + '-----END X-----'.repeat(size / 34),
    // A value made of [redacted] read whole, and half of one again and again.
    markedValues: 'KEY=a[redacted]'.repeat(size / 15),
    halfMarks: 'KEY=a' + '[redacted'.repeat(size / 9),
    // One small block after another: each one taken out used to copy all the text before it again.
    adjacentBlocks: '-----BEGIN X-----x-----END X-----!'.repeat(size / 34),
    // Secrets inside secrets that change on every run, until the message goes whole.
    uncovering: Array.from({ length: 12 }).reduce<string>(
      (x) => '-----BEGIN CERTIFICATE-----' + '!'.repeat(19950) + AWS + '.' + x + '-----END CERTIFICATE-----',
      '-----BEGIN CERTIFICATE-----inner-----END CERTIFICATE-----',
    ),
  };
  for (const [name, text] of Object.entries(shapes)) {
    const started = performance.now();
    redact(text);
    expect(performance.now() - started, name).toBeLessThan(1500);
  }
}, 30_000);
