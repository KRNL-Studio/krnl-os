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
 * changes nothing the second time, which the server relies on when it compares what it holds: the
 * rules run until they change nothing (KOB-74).
 */

export const TEXT_MAX = 1024 * 1024; // UTF-8 bytes; oversized messages fail explicitly

const HEX40_CONTEXT =
  /(?:(?:commit|sha1?|rev|revision|merge|tree|blob|tag|head|parent|checkout|cherry-pick|revert|reset|rebase|diff|show|git)[a-z]{0,3}|commits?\/|\.\.\.?)[\s:=/"'`#@(.-]*$/i;

// The space before a quote is read once: two \\s* side by side split a long run of spaces every way they can,
// which takes time in the square of its length on text that has no = or : after it.
const OP = '\\s*(?:["\']\\s*)?[:=]\\s*["\']?';
// A value runs to the first ]. When that ] closes a [redacted] or [blob] the value ends in, it goes with the value, so
// none is left behind with its last bracket.
const VALUE = (min) => `(?!\\[redacted\\])([^\\s"'\`,;)}\\]]{${min},}(?:(?<=\\[(?:redacted|blob))\\])?)`;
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
          '[MNO][A-Za-z0-9_-]{23,25}\\.[A-Za-z0-9_-]{6}\\.(?:[A-Za-z0-9_-]{38}|[A-Za-z0-9_-]{27})',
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
  // user:password@ in URLs, and :password@ with no user. The scheme may follow a dot after a [redacted] or [blob].
  { re: /(?:(?<![a-z0-9+.-])|(?<=\[(?:redacted|blob)\]\.))([a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)(?!\[redacted\]@)[^\s@/]{3,}@/gi, to: (m) => `${m[1]}[redacted]@` },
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
    re: new RegExp(`\\b([A-Za-z0-9_]{0,40}(?:API_?KEY|SECRET|TOKEN|PRIVATE_?KEY|ACCESS_?KEY|ACCOUNT_?KEY|CREDENTIALS?)[A-Za-z0-9_]{0,40}${OP})${VALUE(8)}`, 'gi'),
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
  // A dot after it counts only where it ends a sentence (before a space, a closing bracket or quote, or the end,
  // KOB-64) or where what came after it was taken out (KOB-74). A dot before anything else is a file name.
  {
    re: /(?<![A-Za-z0-9/+=_.-])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=_-]|\.(?![\s)\]}"'`]|\[(?:redacted|blob)\]|$))/g,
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

/** Longest certificate, public key or request that counts as one block, from its BEGIN to the start of its END. */
const PEM_MAX = 20000;
/** Each run over the text can show the next one something new: a key that ran into another key ends where the
 *  other one was taken out, or a blob leaves a name with a shorter value. The rules run again until nothing
 *  changes. Ordinary text takes one run, a secret one more, and a secret inside a secret one more again. */
const RUNS = 8;
const MARK = /\[redacted\]/g;
const marks = (text) => text.match(MARK)?.length ?? 0;

/**
 * Any PEM block that begins and ends with the same name, in one walk over the text. An END closes the oldest
 * BEGIN of its name that is within PEM_MAX of it, counting what was already taken out inside as gone, so a block
 * nested in another goes in the same run as the one around it. A BEGIN with nothing in reach stays open for a later
 * END. Each header is looked at a bounded number of times and the text is put together once at the end, so a long
 * run of headers or of blocks costs no more than any other text.
 */
function pemBlocks(text) {
  const HEAD = /-----(?=(BEGIN|END) ([A-Z0-9 ]{1,40})-----)/g;
  /** Blocks taken out, in order: where each starts and ends in `text`. One that closes around others replaces them. */
  const cut = [];
  /** How much shorter the blocks in `cut` make the text. */
  let shorter = 0;
  /** Open BEGINs, oldest first: where each starts in `text` and in the text as cut so far, and where its header ends. */
  const open = [];
  /** The same, by name, for finding the oldest in reach. */
  const byName = new Map();
  for (let m = HEAD.exec(text); m; m = HEAD.exec(text)) {
    const at = m.index;
    if (cut.length && at < cut[cut.length - 1].end) continue; // inside a block already taken out
    const [, kind, name] = m;
    const marker = `-----${kind} ${name}-----`;
    if (kind === 'BEGIN') {
      const entry = { name, at, start: at - shorter, headEnd: at + marker.length };
      open.push(entry);
      if (!byName.has(name)) byName.set(name, []);
      byName.get(name).push(entry);
      continue;
    }
    const mine = byName.get(name);
    if (!mine?.length) continue;
    // The oldest open BEGIN of this name within reach, whose header ends before this END starts.
    const reach = at - shorter - PEM_MAX;
    let lo = 0;
    let hi = mine.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (mine[mid].start < reach) lo = mid + 1;
      else hi = mid;
    }
    const begin = mine[lo];
    if (!begin || begin.headEnd > at) continue;
    while (cut.length && cut[cut.length - 1].start >= begin.at) {
      const inside = cut.pop();
      shorter -= inside.end - inside.start - '[redacted]'.length;
    }
    cut.push({ start: begin.at, end: at + marker.length });
    shorter += at + marker.length - begin.at - '[redacted]'.length;
    // Everything opened since is inside the block, and gone with it.
    while (open.length && open[open.length - 1].at >= begin.at) byName.get(open.pop().name).pop();
  }
  let out = '';
  let from = 0;
  for (const block of cut) {
    out += text.slice(from, block.start) + '[redacted]';
    from = block.end;
  }
  return out + text.slice(from);
}

/** One run of every rule over the text. */
function once(text) {
  let t = pemBlocks(text);
  for (const rule of RULES) {
    t = t.replace(rule.re, (...args) => {
      // The last two arguments are the position and the whole text; the rest are the match and its groups.
      const whole = args[args.length - 1];
      const m = Object.assign(args.slice(0, -2), { index: args[args.length - 2] });
      if (rule.when && !rule.when(m, whole)) return m[0];
      return rule.to(m);
    });
  }
  return t;
}

/**
 * Runs `run` until it changes nothing. Text still changing after RUNS runs is secrets built inside secrets, each one
 * taken out showing the next, and it goes whole: what comes back is always text the rules leave as it is.
 */
function settle(text, run) {
  let t = text;
  for (let i = 0; i < RUNS; i++) {
    const next = run(t);
    if (next === t) return t;
    t = next;
  }
  return '[redacted]';
}

/** `once`, noting whether it took anything out. */
function counted() {
  const run = (text) => {
    const next = once(text);
    if (next !== text) run.took = true;
    return next;
  };
  run.took = false;
  return run;
}
/** How many secrets went: the [redacted] added, and at least one when anything was taken out, even where a rule took
 *  in a [redacted] the text had already. */
const tally = (run, before, after) => (run.took ? Math.max(1, marks(after) - marks(before)) : 0);

/**
 * Takes secrets out of one piece of text and nothing else. Never throws, and running it again on its own output
 * changes nothing. `redacted` is above zero exactly when something was taken out.
 * @param {string} text
 * @returns {{ text: string, redacted: number }}
 */
export function removeSecrets(text) {
  const before = String(text);
  const run = counted();
  const t = settle(before, run);
  return { text: t, redacted: tally(run, before, t) };
}

/**
 * What the importer and the browser keep of a message: no secrets, no long runs of encoded data, no spaces at
 * either end. Running it again, or removeSecrets after it, changes nothing.
 * @param {string} text
 * @returns {{ text: string, redacted: number }}
 */
export function redact(text) {
  const before = String(text);
  const run = counted();
  // Spaces at either end go first. A rule reads them as it reads the start or end of the text, and nothing it takes out
  // leaves any, so the rules need not run again for them.
  let t = settle(before.trim(), run);
  // A blob taken out can leave a name with a shorter value, so the rules run again after it, until neither changes.
  for (let i = 0; ; i++) {
    const shorter = t.replace(BLOB, '[blob]');
    if (shorter === t) break;
    t = i < RUNS ? settle(shorter, run) : '[redacted]';
  }
  return { text: t, redacted: tally(run, before, t) };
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
