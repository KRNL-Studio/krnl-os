// Atlas's own lint rules: each one stops a mistake that has shipped more than once.
// The rule table in AGENTS.md says which mistake each rule is for.

/** `x`, `await x` and `(x)` all mean the same value here. */
const unwrap = (n) => (n?.type === 'AwaitExpression' ? unwrap(n.argument) : n?.type === 'ChainExpression' ? unwrap(n.expression) : n);

/** 'take' or 'paginate' when `n` is a database read with a limit, such as `ctx.db.query(…).take(50)`. */
function limitOf(n) {
  const call = unwrap(n);
  if (call?.type !== 'CallExpression' || call.callee.type !== 'MemberExpression') return null;
  const name = call.callee.property.name;
  return name === 'take' || name === 'paginate' ? name : null;
}

/** The rows of a limited read, as used: `rows` for take, `result.page` for paginate. */
function rowsOf(ref, kind) {
  if (kind === 'take') return ref;
  const p = ref.parent;
  return p?.type === 'MemberExpression' && p.object === ref && p.property.name === 'page' ? p : null;
}

const isFunction = (n) => n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression';

/**
 * `result.continueCursor` read to carry on the walk, by rescheduling or by handing the cursor back so the caller
 * pages through every row. Not a walk when it leaves in an object with a `page`: that is a short page of a listing
 * (the library bug in 12e4eb3), and the client stops reading at the rows it was given.
 */
function walksOn(ref) {
  const p = ref.parent;
  if (p?.type !== 'MemberExpression' || p.object !== ref || p.property.name !== 'continueCursor') return false;
  for (let n = p.parent; n && !isFunction(n); n = n.parent) {
    if (n.type === 'ObjectExpression' && n.properties.some((q) => q.type === 'Property' && q.key.name === 'page')) return false;
  }
  return true;
}

/** `for (const r of rows) { if (…) continue; … }`: rows are dropped one by one after the limit. */
function skipsRows(loop) {
  const body = loop.body.type === 'BlockStatement' ? loop.body.body : [loop.body];
  const isContinue = (s) => s?.type === 'ContinueStatement' || (s?.type === 'BlockStatement' && s.body.length === 1 && s.body[0].type === 'ContinueStatement');
  return body.some((s) => s.type === 'IfStatement' && isContinue(s.consequent));
}

const filterAfterLimit = {
  meta: {
    type: 'problem',
    docs: { description: 'Rows filtered after a limited read: refused rows use up the limit and wanted rows go missing.' },
    messages: {
      found:
        'These rows were limited by .{{kind}}() and are filtered afterwards, so refused rows use up the limit and visible ones go missing (SEC-13, ISSUE-5, AG-11). ' +
        'Use takeVisible() from convex/lib/scan.ts, or narrow with an index or q.filter() before the limit.',
    },
    schema: [],
  },
  create(context) {
    const report = (node, kind) => context.report({ node, messageId: 'found', data: { kind } });
    /** Called on the rows of a limited read: flags `.filter(…)` on them and loops that skip some. */
    const check = (rows, kind) => {
      const p = rows.parent;
      if (p?.type === 'MemberExpression' && p.object === rows && p.property.name === 'filter') report(p.property, kind);
      if (p?.type === 'ForOfStatement' && p.right === rows && skipsRows(p)) report(rows, kind);
    };
    return {
      // (await ctx.db.query(…).take(n)).filter(…)
      MemberExpression(node) {
        const kind = limitOf(node.object);
        if (kind === 'take' && node.property.name === 'filter') report(node.property, kind);
        if (kind === 'paginate' && node.property.name === 'page') check(node, kind);
      },
      // const rows = await ctx.db.query(…).take(n); … rows.filter(…)
      'Program:exit'() {
        for (const scope of context.sourceCode.scopeManager.scopes) {
          for (const variable of scope.variables) {
            const kind = variable.references.map((r) => r.writeExpr && limitOf(r.writeExpr)).find(Boolean);
            if (!kind) continue;
            if (kind === 'paginate' && variable.references.some((r) => walksOn(r.identifier))) continue;
            for (const ref of variable.references) {
              if (!ref.isRead()) continue;
              const rows = rowsOf(ref.identifier, kind);
              if (rows) check(rows, kind);
            }
          }
        }
      },
    };
  },
};


/**
 * Enter that commits (sends, saves, blurs, picks) must leave Enter alone while an input method is
 * composing: there Enter accepts the word being typed, in Hindi, Japanese, Chinese and others.
 * Messages and titles were sent half typed. The handler shows it checked with `composing(e)`
 * (src/lib/keys.ts) or `isComposing`.
 */
const enterWhileComposing = {
  meta: {
    type: 'problem',
    docs: { description: 'An Enter key handler must ignore Enter while an input method is composing.' },
    messages: {
      found: 'This handler acts on Enter without checking composing(e) (src/lib/keys.ts): it would fire while an input method is still composing a word.',
    },
    schema: [],
  },
  create(context) {
    const source = context.sourceCode ?? context.getSourceCode();
    const isEnter = (n) => n?.type === 'Literal' && n.value === 'Enter';
    const isKey = (n) => n?.type === 'MemberExpression' && !n.computed && n.property.name === 'key';
    return {
      BinaryExpression(node) {
        if (!['===', '=='].includes(node.operator)) return;
        if (!((isEnter(node.left) && isKey(node.right)) || (isEnter(node.right) && isKey(node.left)))) return;
        let fn = node.parent;
        while (fn && !['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(fn.type)) fn = fn.parent;
        if (!fn) return;
        const text = source.getText(fn);
        if (/\b(composing|pageKey)\(|isComposing/.test(text)) return;
        context.report({ node, messageId: 'found' });
      },
    };
  },
};

/**
 * A scroll that script starts with `behavior: 'smooth'` ignores prefers-reduced-motion, which CSS
 * cannot switch off for it. glideIntoView and glideTo (src/lib/motion.ts) check the setting and jump.
 */
const noSmoothScroll = {
  meta: {
    type: 'problem',
    docs: { description: "Scroll with glideIntoView or glideTo, not behavior: 'smooth'." },
    messages: {
      found: "behavior: 'smooth' ignores the reader's reduced-motion setting. Use glideIntoView or glideTo from '@/lib/motion', which jump instead.",
    },
    schema: [],
  },
  create(context) {
    return {
      Property(node) {
        const key = node.key.type === 'Identifier' ? node.key.name : node.key.value;
        if (key !== 'behavior' || node.computed) return;
        if (node.value.type === 'Literal' && node.value.value === 'smooth') context.report({ node, messageId: 'found' });
      },
    };
  },
};

export default {
  rules: { 'filter-after-limit': filterAfterLimit, 'enter-while-composing': enterWhileComposing, 'no-smooth-scroll': noSmoothScroll },
};
