/*
 * Removing text that looks like a password or key, before it is saved. No dependencies.
 *
 * One list of rules, run in three places: the importer on your computer (atlas-history.mjs), the
 * import you do in the browser (src/history/import/clean.ts), and KRNL OS itself on every message it
 * is sent (convex/history.ts). A message that skipped the first two, or came from an older importer,
 * still goes through this one.
 *
 * It looks at the shape of text, so it can miss a secret that has no shape (a password that is one
 * ordinary word, a key spelt out in a sentence). The copy people read says so. Running it twice
 * changes nothing the second time, which the server relies on when it compares what it holds.
 */

export const TEXT_MAX = 1024 * 1024; // UTF-8 bytes; oversized messages fail explicitly

const HEX40_CONTEXT =
  /(?:(?:commit|sha1?|rev|revision|merge|tree|blob|tag|head|parent|checkout|cherry-pick|revert|reset|rebase|diff|show|git)[a-z]{0,3}|commits?\/|\.\.\.?)[\s:=/"'`#@(.-]*$/i;

// The space before a quote is read once: two \\s* side by side split a long run of spaces every way they can,
// which takes time in the square of its length on text that has no = or : after it.
const OP = '\\s*(?:["\']\\s*)?[:=]\\s*["\']?';
const VALUE = (min) => `(?!\\[redacted\\])([^\\s"'\`,;)}\\]]{${min},})`;
/** What follows "password:" that is a word of the language, or of the code, and not a password. */
const NOT_A_PASSWORD = /^(?:true|false|null|none|undefined|string|number|boolean|required|optional|hidden|empty|input|text|field|here|your|the|this|that|and|for|with)$/i;
/** A value that is code reading a secret from somewhere, not the secret. */
const CODE = /[()]|=>|^(?:\$\{?[A-Za-z_]\w*\}?$|<|\{\{|process\.env|import\.meta|os\.environ|env\.)/;

/** Each rule: what to find, what replaces it, and optionally a test the match must pass to count. */
export const RULES = [
  // Private keys, to the end of the key or of the message, whichever comes first.
  { re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g, to: () => '[redacted]' },
  // Keys and tokens that begin with their provider's name.
  {
    re: new RegExp(
      '(?<![A-Za-z0-9_-])(?:' +
        [
          'sk-ant-[A-Za-z0-9_-]{20,}',
          'sk-(?:proj-|live-|test-|or-v1-)?[A-Za-z0-9_-]{24,}',
          '(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}',
          'whsec_[A-Za-z0-9]{24,}',
          'gh[pousr]_[A-Za-z0-9]{30,}',
          'github_pat_[A-Za-z0-9_]{40,}',
          'glpat-[A-Za-z0-9_-]{16,}',
          'xox[abeoprs]-[A-Za-z0-9-]{10,}',
          'xapp-[0-9]-[A-Za-z0-9-]{16,}',
          'https://hooks\\.slack\\.com/services/T[A-Z0-9]+/B[A-Z0-9]+/[A-Za-z0-9]{16,}',
          'npm_[A-Za-z0-9]{30,}',
          '(?:AKIA|ASIA)[0-9A-Z]{16}',
          'AIza[0-9A-Za-z_-]{35}',
          'ya29\\.[A-Za-z0-9_-]{20,}',
          'GOCSPX-[A-Za-z0-9_-]{20,}',
          '1//0[A-Za-z0-9_-]{30,}',
          'hf_[A-Za-z0-9]{30,}',
          'vc[pikra]_[A-Za-z0-9]{20,}',
          'SG\\.[A-Za-z0-9_-]{20,}\\.[A-Za-z0-9_-]{20,}',
          'SK[0-9a-f]{32}',
          'shp(?:at|ca|pa|ss)_[a-f0-9]{32}',
          'dop_v1_[a-f0-9]{64}',
          'sbp_[a-f0-9]{40}',
          'lin_api_[A-Za-z0-9]{30,}',
          '(?:secret_|ntn_)[A-Za-z0-9]{36,}',
        ].join('|') +
        ')(?![A-Za-z0-9_-])',
      'g',
    ),
    to: () => '[redacted]',
  },
  // JWTs, signed or not: three parts that begin with the base64 of `{"`. One begins only where a run of token
  // characters does, or every eyJ in a long run would start a match that reads to its end.
  { re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{2,}(?:\.[A-Za-z0-9_-]*){1,4}/g, to: () => '[redacted]' },
  // KRNL OS device keys, Convex deploy keys.
  { re: /\batlas_[A-Za-z0-9_-]{30,}|\b(?:prod|dev|preview):[a-z0-9-]+\|[A-Za-z0-9+/=_-]{20,}/g, to: () => '[redacted]' },
  { re: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{20,}/g, to: (m) => `${m[1]} [redacted]` },
  // user:password@ in URLs.
  { re: /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)(?!\[redacted\]@)[^\s@/]{3,}@/gi, to: (m) => `${m[1]}[redacted]@` },
  // NAME=value, NAME: value and "name": "value" for a name that says it is secret.
  // Passwords: a short one still counts, so long as the value is not a word of the language.
  {
    re: new RegExp(
      `\\b([A-Za-z0-9_]{0,40}(?:PASSWORD|PASSWD|PASSPHRASE|PASSCODE)[A-Za-z0-9_]{0,40}${OP}|(?:[A-Za-z0-9]{1,20}_){0,4}(?:PASS|PWD)(?:_[A-Za-z0-9]{1,20}){0,4}${OP})${VALUE(3)}`,
      'gi',
    ),
    to: (m) => `${m[1]}[redacted]`,
    when: (m) => !NOT_A_PASSWORD.test(m[2]) && (m[1].includes('=') || m[2].length >= 8 || /["']$/.test(m[1]) || /[\d!-/:-@[-`{-~]/.test(m[2])),
  },
  // Anything else named for a secret. Under eight characters it is more likely a label than a secret.
  {
    re: new RegExp(`\\b([A-Za-z0-9_]{0,40}(?:API_?KEY|SECRET|TOKEN|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIALS?)[A-Za-z0-9_]{0,40}${OP})${VALUE(8)}`, 'gi'),
    to: (m) => `${m[1]}[redacted]`,
    when: (m) => !CODE.test(m[2]),
  },
  // A name that has KEY as a word of its own (STRIPE_KEY, signing-key, apiKey), but not keyboard or monkey.
  {
    re: new RegExp(`\\b((?:[A-Za-z0-9]{1,20}_){0,4}KEY(?:_[A-Za-z0-9]{1,20}){0,4}${OP})${VALUE(8)}`, 'gi'),
    to: (m) => `${m[1]}[redacted]`,
    when: (m) => !CODE.test(m[2]),
  },
  {
    re: new RegExp(`\\b([a-z][A-Za-z0-9]{0,40}Key(?![a-z])${OP})${VALUE(8)}`, 'g'),
    to: (m) => `${m[1]}[redacted]`,
    when: (m) => !CODE.test(m[2]),
  },
  // Command-line flags: --password hunter2, --token=abc12345.
  {
    re: /(--(?:password|passwd|pass|passphrase|token|secret|api-?key|access-?key|auth-?token)(?:=|\s+)["']?)(?!\[redacted\])[^\s"'`;|&]{3,}/gi,
    to: (m) => `${m[1]}[redacted]`,
  },
  // "the password is hunter2", "Password: Tr0ub4dor&3". In a sentence a plain word is probably not
  // one ("the password is required"), so an unquoted value needs a digit or a symbol.
  {
    re: /\b((?:pass(?:word|wd|phrase|code)|pwd)\s*(?:is|was|:)\s+)(["'`]?)(?!\[redacted\])([^\s"'`,;]{3,})\2/gi,
    to: (m) => `${m[1]}${m[2]}[redacted]${m[2]}`,
    when: (m) => m[2] !== '' || /[\d!-/:-@[-`{-~]/.test(m[3]),
  },
  // An AWS secret access key: forty base64 characters, with a / or a + that a path or a word would not have.
  // A dot after it ends a sentence; a dot with more after it (a file name, a longer token) does not (KOB-64).
  {
    re: /(?<![A-Za-z0-9/+=_.-])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=_-]|\.[A-Za-z0-9/+=_-])/g,
    to: () => '[redacted]',
    when: (m) => /[A-Z]/.test(m[0]) && /[a-z]/.test(m[0]) && /\d/.test(m[0]) && /[/+]/.test(m[0]) && !/[a-z]{7}/.test(m[0]),
  },
  // Forty lowercase hex digits on their own look like a key. A commit id is the same shape, so one that
  // follows a word like "commit" or "sha" is left alone.
  {
    re: /(?<![A-Za-z0-9_-])[0-9a-f]{40}(?![A-Za-z0-9_-])/g,
    to: () => '[redacted]',
    when: (m, text) => /\d/.test(m[0]) && /[a-f]/.test(m[0]) && new Set(m[0]).size >= 6 && !HEX40_CONTEXT.test(text.slice(Math.max(0, m.index - 24), m.index)),
  },
  // Any long mixed-case token.
  { re: /(?<![\w/.-])(?=[\w-]*[A-Z])(?=[\w-]*[a-z])(?=[\w-]*\d)[\w-]{32,}(?![\w/.-])/g, to: () => '[redacted]' },
];

/** The patterns alone, for the places that only need to look. */
export const SECRETS = RULES.map((rule) => rule.re);

export const BLOB = /(?:data:[\w/+.-]+;base64,)?[A-Za-z0-9+/_-]{200,}={0,2}/g;

/** Longest certificate, public key or request that counts as one block. */
const PEM_MAX = 20000;

/** Any PEM block that begins and ends with the same name. Walks the text once: a header with no end after it
 *  is not looked for again, so a long run of headers costs no more than a long run of anything else. */
function pemBlocks(text) {
  let n = 0;
  let out = '';
  let from = 0;
  const noEnd = new Set();
  for (let i = text.indexOf('-----BEGIN ', from); i !== -1; i = text.indexOf('-----BEGIN ', from)) {
    const head = /^-----BEGIN ([A-Z0-9 ]{1,40})-----/.exec(text.slice(i, i + 60));
    const end = head && !noEnd.has(head[1]) ? text.indexOf(`-----END ${head[1]}-----`, i + head[0].length) : -1;
    if (head && end === -1) noEnd.add(head[1]);
    if (!head || end === -1 || end - i > PEM_MAX) {
      out += text.slice(from, i + 11);
      from = i + 11;
      continue;
    }
    out += text.slice(from, i) + '[redacted]';
    from = end + `-----END ${head[1]}-----`.length;
    n++;
  }
  return { text: out + text.slice(from), n };
}

/** One pass of every rule, in order. */
function pass(text) {
  let n = 0;
  let t = text;
  const pem = pemBlocks(t);
  t = pem.text;
  n += pem.n;
  for (const rule of RULES) {
    t = t.replace(rule.re, (...args) => {
      // The last two arguments are the position and the whole text; the rest are the match and its groups.
      const whole = args[args.length - 1];
      const m = Object.assign(args.slice(0, -2), { index: args[args.length - 2] });
      if (rule.when && !rule.when(m, whole)) return m[0];
      n++;
      return rule.to(m);
    });
  }
  return { text: t, n };
}

/** Most passes over one text. A rule can stop at the edge of something another rule then replaces (a key, a
 *  dot, then forty hex digits), and the next pass finds it, so passes repeat until nothing changes. That is
 *  what lets redacting again change nothing. The cap keeps hostile text in time with its length. */
const PASSES = 8;

function settle(text, step) {
  let t = String(text);
  let n = 0;
  for (let i = 0; i < PASSES; i++) {
    const out = step(t);
    if (out.text === t) break;
    t = out.text;
    n += out.n;
  }
  return { text: t, redacted: n };
}

/**
 * Takes secrets out of one piece of text and nothing else. Never throws, and can be run again on its own output.
 * @param {string} text
 * @returns {{ text: string, redacted: number }}
 */
export function removeSecrets(text) {
  return settle(text, pass);
}

/**
 * What the importer and the browser keep of a message: no secrets, no long runs of encoded data, no spaces at
 * either end.
 * @param {string} text
 * @returns {{ text: string, redacted: number }}
 */
export function redact(text) {
  return settle(text, (t) => {
    const out = pass(t);
    return { text: out.text.replace(BLOB, '[blob]').trim(), n: out.n };
  });
}

/**
 * `redact`, and a refusal when the result is still larger than one message may be.
 * @param {string} text
 * @returns {{ text: string, redacted: number }}
 */
export function clean(text) {
  const out = redact(text);
  if (new TextEncoder().encode(out.text).byteLength > TEXT_MAX)
    throw new Error('History message exceeds 1 MiB UTF-8; split it before importing. Progress has not advanced.');
  return out;
}
