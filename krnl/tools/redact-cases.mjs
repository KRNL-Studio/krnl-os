#!/usr/bin/env node
/* Cases for the port of removeSecrets (hub/public/agent/atlas-redact.mjs) to krnl-api
   functions/history/redact.rs: text made of the pieces the rules look for, each with what today's
   removeSecrets makes of it. The Rust tests check every case.

     node tools/redact-cases.mjs [count] [seed] [--big] > crates/krnl-api/src/functions/history/redact_cases.json

   The same count and seed give the same cases, so the file only changes when today's code does.
   The file keeps each text and output as base64 of its UTF-8, in runs of 16 characters: the cases are
   made to look like keys, and a host that scans pushes for secrets refuses a file full of them.
   --big adds blocks near PEM_MAX and secrets nested past RUNS, which are tens of kilobytes each and
   kept out of the file. Every key and password here is made up as it is generated. Needs Node 20 or
   later, for String.prototype.isWellFormed: a case whose text or output splits a pair could not be a
   Rust string, and stops the run. */

import { removeSecrets } from '../../hub/public/agent/atlas-redact.mjs';

const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const count = Number(args[0] ?? 400);
const big = process.argv.includes('--big');
let seed = Number(args[1] ?? 0x72656463);
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const int = (n) => Math.floor(random() * n);
const chance = (p) => random() < p;
const pick = (list) => list[int(list.length)];

const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const DIGIT = '0123456789';
const ALNUM = UPPER + LOWER + DIGIT;
const TOKEN = ALNUM + '_-';
const HEX = '0123456789abcdef';
const B64 = ALNUM + '/+';
/** `n` characters from `set`, picked by code point so a pair is never split. */
const chars = (set, n) => {
  const cs = Array.from(set);
  return Array.from({ length: Math.max(0, n) }, () => cs[int(cs.length)]).join('');
};
/** A length around a rule's threshold, now and then well past it. */
const near = (n) => (chance(0.1) ? n + 1 + int(3 * n + 10) : Math.max(0, n - 3 + int(7)));

/** Characters that read differently from how they look: halves of a pair, whitespace JavaScript has
 *  and has not, letters that fold to ASCII under the `u` flag only. */
const ODD = ['é', 'ß', 'ſ', '\u212a', 'İ', 'ı', 'Ａ', '😀', '𝐀', '\u00a0', '\u0085', '\ufeff', '\u200b', '\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\u180e', '\u1680', '\u2000', '\u200a', '\v', '\f', '\r'];
const EDGES = [
  '', ' ', '  ', '.', '-', '_', '/', '=', ':', '"', "'", '`', ',', ';', ')', '(', '}', '{', ']', '[', '|', '&', '@',
  '#', '+', '~', '!', '\n', '\t', 'x', 'X', '0', '[redacted]', '[blob]', '.[redacted]', '.[blob]', '[REDACTED]',
  '. ', '.x', '..', ...ODD,
];
const edge = () => pick(EDGES);

const PROVIDERS = [
  ['sk-ant-', TOKEN, 20], ['sk-', TOKEN, 24], ['sk-proj-', TOKEN, 24], ['sk-live-', TOKEN, 19], ['sk-or-v1-', TOKEN, 24],
  ['sk_live_', ALNUM, 16], ['sk_test_', ALNUM, 16], ['rk_live_', ALNUM, 16], ['rk_test_', ALNUM, 16], ['sk_prod_', ALNUM, 16],
  ['whsec_', ALNUM, 24], ['ghp_', ALNUM, 30], ['gho_', ALNUM, 30], ['ghu_', ALNUM, 30], ['ghs_', ALNUM, 30],
  ['ghr_', ALNUM, 30], ['ghx_', ALNUM, 30], ['github_pat_', ALNUM + '_', 40], ['glpat-', TOKEN, 16],
  ...'abeoprsz'.split('').map((c) => [`xox${c}-`, ALNUM + '-', 10]), ['xapp-1-', ALNUM + '-', 16], ['xapp-x-', ALNUM, 16],
  ['npm_', ALNUM, 30], ['AKIA', UPPER + DIGIT, 16], ['ASIA', UPPER + DIGIT, 16], ['AKIA', UPPER + DIGIT + 'a', 16],
  ['AIza', TOKEN, 35], ['ya29.', TOKEN, 20], ['GOCSPX-', TOKEN, 20], ['1//0', TOKEN, 30], ['hf_', ALNUM, 30],
  ...'pikrax'.split('').map((c) => [`vc${c}_`, ALNUM, 20]), ['SK', HEX, 32], ['SK', HEX + 'A', 32],
  ...['at', 'ca', 'pa', 'ss', 'xx'].map((c) => [`shp${c}_`, HEX, 32]), ['dop_v1_', HEX, 64], ['sbp_', HEX, 40],
  ['lin_api_', ALNUM, 30], ['secret_', ALNUM, 36], ['ntn_', ALNUM, 36], ['atlas_', TOKEN, 30],
];
const provider = () => {
  if (chance(0.06))
    return `https://hooks.slack.com/services/T${chars(UPPER + DIGIT, int(10))}/B${chars(UPPER + DIGIT, int(10))}/${chars(ALNUM, near(16))}`;
  if (chance(0.06)) return `SG.${chars(TOKEN, near(20))}.${chars(TOKEN, near(20))}`;
  if (chance(0.06)) return `${pick(['M', 'N', 'O', 'P'])}${chars(TOKEN, near(24))}.${chars(TOKEN, near(6))}.${chars(TOKEN, pick([27, 38, near(27), near(38)]))}`;
  const [prefix, set, min] = pick(PROVIDERS);
  return prefix + chars(set, chance(0.5) ? min : near(min)) + (chance(0.2) ? pick(['_', '-', 'a', '.', '/']) : '');
};

const jwt = () => {
  let t = 'eyJ' + chars(TOKEN, near(5)) + (chance(0.9) ? '.' : '') + chars(TOKEN, near(2));
  for (let n = int(7); n > 0; n--) t += '.' + chars(TOKEN, int(6));
  return chance(0.1) ? t.replace(/[a-z]/, 'eyJ') : t;
};

const deviceKey = () =>
  chance(0.4)
    ? 'atlas_' + chars(TOKEN, near(30))
    : pick(['prod', 'dev', 'preview', 'staging', 'Prod']) +
      pick([':', ':', '', '::']) +
      chars('abc019-', int(8)) +
      pick(['|', '|', '', '||']) +
      chars(ALNUM + '+/=_-', near(20));

const bearer = () =>
  pick(['Bearer', 'Basic', 'bearer', 'BASIC', 'xBearer', 'Bearers']) +
  pick([' ', '  ', '\t', '\n', '', '\u00a0', '\u0085', '\ufeff', ' \u3000']) +
  chars(ALNUM + '._~+/=-', near(20));

const url = () =>
  pick(['', '', '', '[redacted].', '[REDACTED].', '[blob].', 'x[redacted].', '[redacted]..', '[redacted]', 'x.']) +
  pick(['https', 'http', 'ftp', 'postgres', 'redis', 'git+ssh', 'a.b-c', 'HTTPS', '9x', 'x', 'mongodb+srv']) +
  pick(['://', '://', '://', ':/', ':']) +
  chars(ALNUM + '.-!é😀', int(7)) +
  pick([':', ':', '']) +
  pick([
    () => chars(ALNUM + ':!#[]é😀', near(3)),
    () => '[redacted]',
    () => '[REDACTED]',
    () => 'ab/cd',
    () => 'a b',
    () => 'abc[redacted][redacted]',
    () => chars(ALNUM, 2) + '😀',
  ])() +
  pick(['@', '@', '', '@@', '/@']) +
  pick(['example.com', 'db:5432/app', '', 'h']);

const PASSWORD_NAMES = [
  'password', 'PASSWORD', 'DB_PASSWORD', 'db_password_2', 'userPassword', 'passwd', 'PASSPHRASE', 'passcode',
  'MY_PASSCODE_X', 'x'.repeat(40) + 'PASSWORD', 'x'.repeat(41) + 'PASSWORD', 'PASSWORD' + 'y'.repeat(40),
  'PASSWORD' + 'y'.repeat(41), 'pass', 'PASS', 'DB_PASS', 'A_B_C_D_PASS', 'A_B_C_D_E_PASS', 'PASS_A_B_C_D',
  'PASS_A_B_C_D_E', 'pwd', 'PWD', 'DB_PWD', 'MYPASS', 'DB__PASS', 'DB_PASS_', '_PASS', 'a'.repeat(20) + '_PASS',
  'a'.repeat(21) + '_PASS', 'PassWord', 'passwords', 'pass_word', 'KEY_PASS_KEY',
];
const SECRET_NAMES = [
  'API_KEY', 'apikey', 'APIKEY', 'api_key', 'SECRET', 'client_secret', 'TOKEN', 'auth_token', 'access_token',
  'PRIVATE_KEY', 'privatekey', 'ACCESS_KEY', 'aws_access_key_id', 'CREDENTIALS', 'credential',
  'GOOGLE_APPLICATION_CREDENTIALS', 'max_tokens', 'x'.repeat(40) + 'TOKEN', 'x'.repeat(41) + 'TOKEN',
  'TOKEN' + 'z'.repeat(40), 'TOKEN' + 'z'.repeat(41), 'CREDENTIALS' + 'z'.repeat(40), 'CREDENTIAL' + 'z'.repeat(41),
  'CREDENTIALSS' + 'z'.repeat(40), 'secrets', 'tokenizer', 'API__KEY', 'AccountKey', 'ACCOUNT_KEY', 'account__key',
];
const KEY_NAMES = [
  'KEY', 'key', 'STRIPE_KEY', 'signing_key', 'KEY_ID', 'A_B_C_D_KEY_E_F_G_H', 'A_B_C_D_E_KEY', 'KEY_A_B_C_D_E',
  'keyboard', 'monkey', 'KEYS', 'MY_KEY_', '__KEY', 'a'.repeat(20) + '_KEY', 'a'.repeat(21) + '_KEY', 'key_key',
];
const CAMEL_NAMES = [
  'encryptionKey', 'hmacKey', 'clientKey', 'webhookKey', 'secretKey', 'privateKey', 'apiKey', 'signingKey', 'aKey', 'Key', 'xKey', 'aKeys', 'apiKeyX', 'api_Key', 'myApiKey', 'a' + 'b'.repeat(40) + 'Key',
  'a' + 'b'.repeat(41) + 'Key', 'aKEY', 'publicKey', 'k1Key', 'KeyKey', 'aKeyKey', '9Key', 'aKey_',
];
const OPS = [
  '=', ': ', ':', ' = ', '="', '": "', "': '", '"="', ' : ', '\t=\t', '= "', "='", '" :"', '  "  :  \'', ' ', '=>',
  '==', ':=', ' is ', '\u00a0=\u00a0', '\u0085=', '=\u0085', '\ufeff:\ufeff', '"\n:\n"', "''=", '=""', '`=',
];
const NOT_A_PASSWORD = ['true', 'false', 'null', 'none', 'undefined', 'string', 'number', 'boolean', 'required', 'optional', 'hidden', 'empty', 'input', 'text', 'field', 'here', 'your', 'the', 'this', 'that', 'and', 'for', 'with'];
const CODE = [
  '$HOME', '${HOME}', '${HOME', '$HOME}', '$1abc', '$_x', '$', '$a-b', '<value>', '<x', '{{secret}}', '{x',
  'process.env.X', 'process.envy', 'import.meta.env.X', 'os.environ["X"]', 'os.environ', 'env.SECRET', 'getenv(x)',
  'a=>b', 'fn()', 'x(', 'xprocess.env', '$abcdefgh', '${abcdefgh}',
];
const MARKED = [
  '[redacted]', '[REDACTED]', 'x[redacted]', 'ab[redacted]', 'abcdefgh[redacted]', '[blob]', 'abcdefg[blob]',
  'abc[BLOB]', '[redacted', 'ab[redacted', 'a[redacted]', 'ab[Redacted]', 'abc[blob', '[redacted][redacted]',
];
const plain = () =>
  pick([
    () => chars(LOWER, near(3)),
    () => chars(LOWER, near(8)),
    () => chars(ALNUM, near(8)),
    () => chars(LOWER, 5) + pick(['!', '1', '#', '/', '.', '[', '{', '~', '`', '\\']),
    () => pick(['pässwörd', '😀😀', '😀a', 'é'.repeat(8), 'éé', 'ab😀', 'hunter2', 'Tr0ub4dor&3', 'correcthorse', 'ab', 'a', 'ſecret12']),
    () => chars(TOKEN, near(32)),
  ])();
const value = () => {
  const r = random();
  if (r < 0.15) {
    const w = pick(NOT_A_PASSWORD);
    return chance(0.3) ? w.toUpperCase() : w;
  }
  if (r < 0.3) return pick(CODE);
  if (r < 0.42) return pick(MARKED);
  return plain();
};
const CLOSE = ['', '', '"', "'", '`', ',', ';', ')', '}', ']', ' ', '\n', '"}', '.', '&', '|', '(', '=>x'];
// Camel-case names count twice: the secret rule takes apiKey and the like before their own rule sees them.
const named = () =>
  pick(pick([PASSWORD_NAMES, SECRET_NAMES, KEY_NAMES, CAMEL_NAMES, CAMEL_NAMES])) + pick(OPS) + value() + pick(CLOSE);

const flag = () =>
  pick(['--', '--', '---', '-', '\u2010\u2010']) +
  pick([
    'password', 'passwd', 'pass', 'passphrase', 'token', 'secret', 'api-key', 'apikey', 'access-key', 'accesskey',
    'auth-token', 'authtoken', 'PASSWORD', 'Token', 'passwords', 'tokens', 'api_key', 'API-KEY',
  ]) +
  pick(['=', ' ', '  ', '\t', '= ', '', '\n', '\u00a0', '\u0085', '==']) +
  pick(['', '', '"', "'", '`']) +
  pick([plain, () => pick(MARKED), () => pick(['ab;c', 'a|b', 'x&y', 'a,b,c', 'a)b', '😀a', 'a]', 'ab', '`ab`'])])() +
  pick(CLOSE);

const sentence = () => {
  const quote = pick(['', '', '"', "'", '`']);
  return (
    pick(['password', 'Password', 'PASSWORD', 'passwd', 'passphrase', 'passcode', 'pwd', 'PWD', 'xpassword', 'password_', 'Passcode']) +
    pick(['', ' ', '  ', '\t', '\u00a0']) +
    pick(['is', 'was', ':', 'IS', 'Was', 'are', 'iss', '']) +
    pick([' ', '  ', '\t', '\u00a0', '', '\n', '\u0085', '\u2028']) +
    quote +
    pick([plain, () => pick(MARKED), () => pick(['a,b', '😀b', 'ab😀', 'x1!', 'required', 'abc', 'a b'])])() +
    pick([quote, quote, '', '"', "'", '`']) +
    pick(CLOSE)
  );
};

const AFTER_AWS = [
  '', '.', '. ', '.x', '.[redacted]', '.[blob]', '.)', '.]', '.}', '."', ".'", '.`', '.\u00a0', '.\u0085', '.\ufeff', '=',
  '_', '-', '/', '+', ' ', '.[REDACTED]', '..', '.[redacted', '.(', '@',
];
const awsKey = () => {
  let k = chars(B64, chance(0.85) ? 40 : near(40));
  if (chance(0.15)) k = k.slice(0, 10) + chars(LOWER, 7) + k.slice(17);
  if (chance(0.1)) k = k.replace(/[/+]/g, 'Q');
  if (chance(0.05)) k = k.toLowerCase();
  return k;
};
const aws = () => edge() + awsKey() + pick(AFTER_AWS);

const CONTEXT = [
  '', '', 'commit ', 'Commit: ', 'sha1=', 'sha ', 'SHA1:', 'rev ', 'revision #', 'merge ', 'tree ', 'blob ', 'tag @',
  'head (', 'HEAD:', 'parent ', 'checkout ', 'cherry-pick ', 'revert "', 'reset --', 'rebase -i ', 'diff ', 'show ',
  'git ', 'commits/', 'commit/', '..', '...', '.', 'abc..', 'reverts ', 'merged ', 'gitxyzw ', 'committed ', 'shasum ',
  'xcommit ', 'commit x ', 'commit\u00a0', 'commit\u0085', 'commits/x/', 'git+', 'heads/', 'sha1sum: ', 'treeish=',
  'commitments ', 'Git', 'cherrypick ', 'rebased`', 'show\'', 'diffs#', 'tags@(', '. .', '.-.',
];
const hexId = () => {
  const r = random();
  if (r < 0.06) return chars('abcdef', 40);
  if (r < 0.12) return chars(DIGIT, 40);
  if (r < 0.18) return chars('ab12', 40);
  if (r < 0.24) return chars('abc12', 40);
  if (r < 0.3) return chars('abc123', 40);
  if (r < 0.35) return chars(HEX, near(40));
  if (r < 0.38) return chars('0123456789ABCDEF', 40);
  return chars(HEX, 40);
};
const hex = () =>
  pick(['', '', ' '.repeat(int(25)), chars(LOWER, int(25)), '😀'.repeat(int(13)), chars(ALNUM + ' ', int(30))]) +
  pick(CONTEXT) +
  pick(['', '', '', ' ', 'x', '😀', '\u00a0']) +
  hexId() +
  pick(['', ' ', '.', '-', '_', 'x', '/', ':', '..']);

const longToken = () => {
  const n = chance(0.7) ? 32 + int(3) - 1 : near(32);
  let t = chars(pick([TOKEN, ALNUM, LOWER + DIGIT + '_-', UPPER + DIGIT, UPPER + LOWER, TOKEN]), n);
  if (chance(0.3)) t = 'aB3' + t.slice(3);
  return pick(['', ' ', '/', '.', '-', '_', '@', ':', '😀', '(']) + t + pick(['', ' ', '/', '.', '-', ',', '😀', ')', '=']);
};

const PEM_NAMES = [
  'PRIVATE KEY', 'RSA PRIVATE KEY', 'EC PRIVATE KEY', 'OPENSSH PRIVATE KEY', 'PGP PRIVATE KEY BLOCK',
  'ENCRYPTED PRIVATE KEY', 'CERTIFICATE', 'PUBLIC KEY', 'X', 'A B', 'X1', 'private key', 'PRIVATE  KEY', 'PRIVATE KEYS',
  'A'.repeat(40), 'A'.repeat(41), 'A'.repeat(29) + ' PRIVATE KEY', ' PRIVATE KEY', 'PRIVATE KEY ', '', ' ',
  'PRIVATE KEY BLOCK', 'PRIVATE KEY  BLOCK', 'X PRIVATE KEY', 'PRIVATE KEY-',
];
const body = () =>
  pick([
    () => '',
    () => '\n' + Array.from({ length: 1 + int(4) }, () => chars(B64, 1 + int(64))).join('\n') + '\n',
    () => chars(B64 + '\n=', int(80)),
    () => '-----',
    () => 'x-----END',
    () => named(),
    () => aws(),
    () => '\n😀\u0085\n',
  ])();
const pem = () => {
  const name = pick(PEM_NAMES);
  const other = chance(0.7) ? name : pick(PEM_NAMES);
  const dashes = () => pick(['-----', '-----', '-----', '------', '----', '-----x']);
  const begin = (n) => `${dashes()}${pick(['BEGIN', 'BEGIN', 'BEGIN', 'begin', 'BEGIN '])} ${n}${dashes()}`;
  const end = (n) => `${dashes()}${pick(['END', 'END', 'END', 'end'])} ${n}${dashes()}`;
  const r = random();
  if (r < 0.45) return begin(name) + body() + (chance(0.85) ? end(other) : '');
  if (r < 0.6) return begin(name) + body() + begin(other) + body() + end(other) + body() + end(name);
  if (r < 0.7) return end(name) + body() + begin(name) + body();
  if (r < 0.8) return begin(name) + begin(name) + body() + end(name) + body() + end(name);
  if (r < 0.9) return (begin(name) + body() + end(name)).repeat(1 + int(4));
  return begin(name).repeat(1 + int(4)) + body() + end(other).repeat(1 + int(4));
};

/** Forty characters the AWS rule takes: capitals, small letters, digits, a / or a +, and no seven
 *  small letters in a row. */
const goodAws = () => {
  const k = Array.from(chars(B64, 40));
  [k[0], k[1], k[2], k[3]] = ['Q', 'w', '7', pick(['/', '+'])];
  for (let i = 6; i < 40; i += 6) k[i] = pick(DIGIT + UPPER);
  return k.join('');
};

/** A block whose END is around PEM_MAX after its BEGIN, or certificates nested so that each fits only
 *  once the AWS key inside the one around it is taken out: one more run each, past RUNS at depth 8. */
const bigPem = () => {
  const [begin, end] = ['-----BEGIN CERTIFICATE-----', '-----END CERTIFICATE-----'];
  if (chance(0.3)) {
    const at = 19990 + int(20);
    return begin + chars(B64 + '\n', at - begin.length) + end;
  }
  const fill = pick([19950, 19898, 19960, 19940, 19900]);
  let text = `${begin}inner${end}`;
  for (let i = 1 + int(12); i > 0; i--) text = begin + '!'.repeat(fill) + goodAws() + '.' + text + end;
  return text;
};

/** Secrets that only show once another is taken out, each needing a run more. */
const chain = () =>
  pick([
    () => `${goodAws()}.${chars(HEX, 40).replace(/^./, 'a1')}`.slice(0, 82),
    () => `${goodAws()}.AKIA${chars(UPPER + DIGIT, 16)}`,
    () => `ftp://u:x!${goodAws()}@h`,
    () => `TOKEN=\${${'aB3' + chars(ALNUM, 30)}`,
    () => `TOKEN=<abc/${chars(HEX, 40)}`,
    () => `aB3${chars(ALNUM, 30)}commit ${chars('abcdef', 20)}${chars(DIGIT, 20)}`,
    () => `xoxb-1234567890-${chars(LOWER, 16)}-atlas_${chars(ALNUM, 40)}`,
    () => `KEY=hunter2/AKIA${chars(UPPER, 16)}(hello)`,
    () => `http://u:abc[redacted][redacted]@ password=${plain()}`,
    () => `const apiKey = "--token=${plain()}()";`,
    () => `${goodAws()}.${goodAws()}.${chars(HEX, 40)}`,
    () => `pwd=${plain()}${pick(MARKED)}${pick(['', '(x)', '=>f', 'process.env.X', '[0]'])}`,
  ])();

/** The shapes that once cost time in the square of their length, at a small size. */
const shape = () => {
  const n = 1 + int(40);
  return pick([
    () => 'a-'.repeat(n), () => 'KEY_'.repeat(n), () => 'PASSWORD'.repeat(n), () => '-----BEGIN X-----'.repeat(n),
    () => 'http://a:'.repeat(n), () => '0123456789abcdef'.repeat(n), () => 'aA1'.repeat(n), () => 'aKey'.repeat(n),
    () => 'key: '.repeat(n), () => 'eyJabcdef.'.repeat(n), () => 'API_KEY' + ' '.repeat(n * 5) + 'x',
    () => 'DB_PASSWORD' + ' '.repeat(n * 5) + pick(['x', '=', '="abc', ': abcdefgh']), () => 'apiKey' + ' '.repeat(n) + 'x',
    () => '-eyJ'.repeat(n), () => '-----BEGIN X-----'.repeat(n) + '-----END X-----'.repeat(n + int(3) - 1),
    () => 'KEY=a[redacted]'.repeat(n), () => 'KEY=a' + '[redacted'.repeat(n), () => '-----BEGIN X-----x-----END X-----!'.repeat(n),
    () => '--password '.repeat(n), () => 'password is '.repeat(n) + 'x1', () => 'Bearer '.repeat(n) + chars(ALNUM, 20),
    () => 'eyJ'.repeat(n * 3) + '.ab.c', () => '-'.repeat(n * 3) + 'BEGIN PRIVATE KEY-----', () => 'commit '.repeat(n) + chars(HEX, 40),
  ])();
};

const WORDS = ['the', 'key', 'is', 'password', 'token', 'commit', 'Bearer', 'foo', 'secret', 'KEY', 'eyJ', 'sk', 'pass', 'with', 'é', '😀', 'x=1', '()', 'process.env.X'];
const filler = () => Array.from({ length: 1 + int(4) }, () => pick(WORDS)).join(pick([' ', '', '_', '-', '\n', '\u00a0']));

const KINDS = [provider, jwt, deviceKey, bearer, url, named, named, flag, sentence, aws, hex, hex, longToken, pem, filler, chain, shape];
const SEPARATORS = [' ', ' ', '', '', '.', '-', '/', '=', '"', '|', '\n', '_', ':', ',', '(', '[redacted]', '! ', '\t', '😀', ...ODD];

/** Small changes in whole characters, so a pair is never split: the text must stay a Rust string. */
const mutate = (text) => {
  const cs = Array.from(text);
  for (let n = 1 + int(3); n > 0 && cs.length; n--) {
    const i = int(cs.length);
    const r = random();
    if (r < 0.3) cs.splice(i, 1);
    else if (r < 0.5) cs.splice(i, 0, cs[i]);
    else if (r < 0.75) cs.splice(i, 0, pick([...ODD, ...EDGES]));
    else cs[i] = cs[i] === cs[i].toUpperCase() ? cs[i].toLowerCase() : cs[i].toUpperCase();
  }
  return cs.join('');
};

const makeText = (k) => {
  if (big && chance(0.02)) return bigPem();
  // The first cases take each kind in turn, so a short file still has every rule.
  const first = k < KINDS.length * 10 ? KINDS[k % KINDS.length] : pick(KINDS);
  const parts = [first()];
  for (let n = int(4); n > 0; n--) parts.push(pick(KINDS)());
  let text = parts.map((p) => (chance(0.05) ? p.repeat(2 + int(20)) : p)).join(pick(SEPARATORS));
  if (chance(0.5)) text = edge() + text + edge();
  if (chance(0.25)) text = mutate(text);
  return text;
};

/** A string as the file keeps it: base64 of its UTF-8, a space after every 16 characters. */
const kept = (s) => Buffer.from(s, 'utf8').toString('base64').replace(/.{16}(?=.)/g, '$& ');

const cases = [];
for (let k = 0; k < count; k++) {
  const text = makeText(k);
  const { text: out, redacted } = removeSecrets(text);
  if (!text.isWellFormed() || !out.isWellFormed()) throw new Error(`not a whole string: ${JSON.stringify(text)}`);
  cases.push({ text: kept(text), out: kept(out), redacted });
}
process.stdout.write(`[\n${cases.map((c) => JSON.stringify(c)).join(',\n')}\n]\n`);
