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

/**
 * Every string in the app that could be a class list: literals and the fixed parts of template literals.
 * A class is a class wherever it is written (className, cn(), cva(), a lookup table), so the rules below
 * look at all of them rather than at className alone.
 */
function eachString(context, check) {
  return {
    Literal(node) {
      if (typeof node.value === 'string') check(node, node.value);
    },
    TemplateElement(node) {
      check(node, node.value.cooked ?? node.value.raw);
    },
  };
}

/** `text-[13px]`, `md:text-[1.75rem]!`: a font size off the scale. em sizes follow their parent and are allowed. */
const OFF_SCALE = /(?<![\w-])(?:[\w-]+:)*text-\[(\d+(?:\.\d+)?(?:px|rem))\]/g;

/** The name of a property in an object literal: `fontSize`, `'font-size'`. Null for a computed key. */
const keyName = (p) => (p.type !== 'Property' || p.computed ? null : p.key.type === 'Identifier' ? p.key.name : typeof p.key.value === 'string' ? p.key.value : null);

/** The object written in `style={{ … }}`, or null. */
function styleObject(attr) {
  if (attr.name.type !== 'JSXIdentifier' || attr.name.name !== 'style') return null;
  const value = attr.value?.type === 'JSXExpressionContainer' ? attr.value.expression : null;
  return value?.type === 'ObjectExpression' ? value : null;
}

/**
 * The fixed texts a value can take: a literal, both arms of `a ? b : c`, the fallback of `a ?? b`, and the static parts
 * of a template literal. Each comes with whether it is a bare number, which a style reads as pixels.
 */
function literalTexts(n) {
  if (!n) return [];
  if (n.type === 'Literal' && typeof n.value === 'number') return [{ text: String(n.value), number: true }];
  if (n.type === 'Literal' && typeof n.value === 'string') return [{ text: n.value, number: false }];
  if (n.type === 'TemplateLiteral') return [{ text: n.quasis.map((q) => q.value.cooked ?? q.value.raw).join('${}'), number: false, template: n.expressions.length > 0 }];
  if (n.type === 'ConditionalExpression') return [...literalTexts(n.consequent), ...literalTexts(n.alternate)];
  if (n.type === 'LogicalExpression') return [...literalTexts(n.left), ...literalTexts(n.right)];
  if (n.type === 'TSAsExpression' || n.type === 'TSSatisfiesExpression') return literalTexts(n.expression);
  return [];
}

/** A style font size that follows the scale or its parent: a --text-* token, em, % or inherit. */
const SCALED_STYLE = /^\s*(?:var\(--text-[\w-]+\)|\d*\.?\d+(?:em|%)|inherit)\s*$/;
/** A length in a font shorthand or a template: `600 13px/18px`, `${n}px`. */
const LENGTH = /(?:\d|\$\{\})(?:px|rem|pt)\b/;
/** The type scale in pixels, for an SVG text's fontSize attribute, which cannot read a CSS variable. */
const SCALE_PX = new Set([11, 12, 13, 15, 17, 20, 28]);

/**
 * Text sizes come from the type scale in src/index.css. Pages had drifted to 26 sizes written as
 * text-[11.5px], text-[12.5px], text-[1.75rem] and so on (KOB-166), so no two screens set the same
 * line the same way. The same goes for `style={{ fontSize }}` and an SVG text's fontSize, which the
 * board thumbnails set to 22.
 */
const typeScale = {
  meta: {
    type: 'problem',
    docs: { description: 'Font sizes come from the type scale (text-2xs to text-2xl), never text-[Npx].' },
    messages: {
      found:
        'text-[{{size}}] is off the type scale. Use text-2xs (11), text-xs (12), text-sm or text-base (13), text-md (15), text-lg (17), ' +
        'text-xl (20) or text-2xl (28) from src/index.css; text-3xs (10) is for initials inside small avatars only.',
      style:
        'fontSize {{size}} in a style is off the type scale. Use a class (text-xs, text-sm, text-md…) or var(--text-xs) and the like ' +
        'from src/index.css; em and % follow the parent and are allowed.',
      svg: 'An SVG fontSize of {{size}} is off the type scale. Use 11, 12, 13, 15, 17, 20 or 28.',
    },
    schema: [],
  },
  create(context) {
    const strings = eachString(context, (node, text) => {
      for (const m of text.matchAll(OFF_SCALE)) context.report({ node, messageId: 'found', data: { size: m[1] } });
    });
    return {
      ...strings,
      JSXAttribute(attr) {
        // <text fontSize="22">: SVG user units, so a number from the scale.
        if (attr.name.type === 'JSXIdentifier' && attr.name.name === 'fontSize') {
          const value = attr.value?.type === 'JSXExpressionContainer' ? attr.value.expression : attr.value;
          for (const { text } of literalTexts(value)) {
            const px = /^\s*(\d+(?:\.\d+)?)(?:px)?\s*$/.exec(text);
            if (!px || !SCALE_PX.has(Number(px[1]))) context.report({ node: attr, messageId: 'svg', data: { size: text } });
          }
          return;
        }
        // style={{ fontSize: 14 }}, style={{ font: '600 13px Geist' }}
        for (const p of styleObject(attr)?.properties ?? []) {
          const key = keyName(p);
          if (key === 'fontSize' || key === 'font-size') {
            for (const { text, number, template } of literalTexts(p.value)) {
              const off = number || (template ? LENGTH.test(text) || !/var\(--text-|(?:em|%)$/.test(text) : !SCALED_STYLE.test(text));
              if (off) context.report({ node: p, messageId: 'style', data: { size: number ? text : `'${text}'` } });
            }
          }
          if (key === 'font') {
            for (const { text } of literalTexts(p.value)) if (LENGTH.test(text)) context.report({ node: p, messageId: 'style', data: { size: `'${text}'` } });
          }
        }
      },
    };
  },
};

const PALETTE = 'red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone';
const COLOUR_UTILITY = 'text|bg|border(?:-[xytrblse])?|ring|ring-offset|fill|stroke|from|via|to|outline|decoration|divide|caret|placeholder|accent|shadow';
/** `bg-orange-500`, `dark:text-red-400/80`: a Tailwind palette colour. */
const PALETTE_CLASS = new RegExp(`(?<![\\w-])(?:[\\w-]+:)*(?:${COLOUR_UTILITY})-(?:${PALETTE})-(?:50|[1-9]00|950)(?:/\\d+)?(?![\\w-])`, 'g');
/** `bg-[#ea4711]`, `text-[rgb(0_0_0/0.5)]`: a colour written into the class. Token mixes such as bg-[color-mix(…var(--x)…)] are fine. */
const LITERAL_COLOUR = new RegExp(`(?<![\\w-])(?:[\\w-]+:)*(?:${COLOUR_UTILITY})-\\[(?:#[0-9a-fA-F]{3,8}|(?:rgba?|hsla?|oklch|oklab)\\()`, 'g');

/**
 * Colours come from the tokens in src/index.css, which have a light and a dark value and are checked for
 * contrast (tests/contrast-tokens.test.ts). A palette class such as text-orange-500 has one value for both
 * themes and is checked by nothing: the releases pages used six of them for one orange (KOB-166).
 */
const tokenColours = {
  meta: {
    type: 'problem',
    docs: { description: 'Colours in classes come from the design tokens, not the Tailwind palette or a literal.' },
    messages: {
      palette:
        '{{name}} is a fixed palette colour with no dark value and no contrast check. Use a token from src/index.css: ' +
        'text-danger-fg, bg-success-bg, text-warning-fg, text-accent-500, bg-brand, text-muted-foreground and so on.',
      literal:
        '{{name}}…] writes a colour into the class. Add a token to src/index.css (light and dark) and use its name.',
      style:
        "{{name}}: '{{value}}' writes a colour into a style, with no dark value and no contrast check. Use a token, as var(--danger-fg) " +
        'or a class; an identity hue goes through the .id-tint class (src/lib/identity.ts).',
    },
    schema: [],
  },
  create(context) {
    const strings = eachString(context, (node, text) => {
      for (const m of text.matchAll(PALETTE_CLASS)) context.report({ node, messageId: 'palette', data: { name: m[0] } });
      for (const m of text.matchAll(LITERAL_COLOUR)) context.report({ node, messageId: 'literal', data: { name: m[0] } });
    });
    return {
      ...strings,
      // style={{ color: '#fff', background: `rgb(0 0 0 / ${a})` }}: a colour with no token in it.
      JSXAttribute(attr) {
        for (const p of styleObject(attr)?.properties ?? []) {
          const key = keyName(p);
          if (!key || !STYLE_COLOUR_KEY.test(key)) continue;
          for (const { text } of literalTexts(p.value)) {
            if (STYLE_COLOUR.test(text) && !text.includes('var(--')) context.report({ node: p, messageId: 'style', data: { name: key, value: text } });
          }
        }
      },
    };
  },
};

/** Style properties that take a colour. */
const STYLE_COLOUR_KEY = /colou?r$|^(?:background|border(?:Top|Right|Bottom|Left|Inline|Block)?|outline|fill|stroke|boxShadow|textShadow|--[\w-]+)$/i;
/** A colour written out: #hex, rgb(), hsl(), oklch(), oklab(), lab(), lch(). */
const STYLE_COLOUR = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch)\(/i;

/**
 * Questions and dialogs are the system's: ConfirmDialog or confirmAction (src/lib/confirm.ts) before an irreversible
 * action, and Dialog, Sheet or AlertDialog from src/components/ui for anything else. window.confirm blocks the page,
 * cannot be styled, and some embedded views answer it false at once. A hand-made role="dialog" has none of the focus
 * trap, Escape, scroll lock or return of focus the primitives give, and the verify journeys cannot tell it from one.
 */
const systemDialog = {
  meta: {
    type: 'problem',
    docs: { description: 'Ask with ConfirmDialog or confirmAction and open dialogs with the primitives, never confirm() or a hand-made role="dialog".' },
    messages: {
      confirm:
        'confirm() blocks the page and cannot be styled. Use confirmAction (@/lib/confirm), or <ConfirmDialog> (@/components/ConfirmDialog) inside a dialog.',
      role:
        'A hand-made role="{{role}}" has no focus trap, Escape or return of focus. Use Dialog, Sheet or AlertDialog from @/components/ui, or ConfirmDialog.',
    },
    schema: [],
  },
  create(context) {
    const source = context.sourceCode ?? context.getSourceCode();
    /** A call of the browser's confirm, not of a local function that happens to be called confirm. */
    const isGlobalConfirm = (node) => {
      const callee = unwrap(node.callee);
      if (callee?.type === 'Identifier' && callee.name === 'confirm') {
        for (let scope = source.getScope(node); scope; scope = scope.upper) {
          const v = scope.set.get('confirm');
          if (v && v.defs.length > 0) return false;
        }
        return true;
      }
      return (
        callee?.type === 'MemberExpression' &&
        !callee.computed &&
        callee.property.name === 'confirm' &&
        callee.object.type === 'Identifier' &&
        ['window', 'globalThis', 'self'].includes(callee.object.name)
      );
    };
    const DIALOG = /^(?:alert)?dialog$/;
    return {
      CallExpression(node) {
        if (isGlobalConfirm(node)) context.report({ node, messageId: 'confirm' });
        // el.setAttribute('role', 'dialog')
        const callee = node.callee;
        const [name, value] = node.arguments;
        if (
          callee.type === 'MemberExpression' &&
          !callee.computed &&
          callee.property.name === 'setAttribute' &&
          name?.type === 'Literal' &&
          name.value === 'role' &&
          value?.type === 'Literal' &&
          DIALOG.test(String(value.value))
        )
          context.report({ node, messageId: 'role', data: { role: value.value } });
      },
      // <div role="dialog">
      JSXAttribute(attr) {
        if (attr.name.type !== 'JSXIdentifier' || attr.name.name !== 'role') return;
        const value = attr.value?.type === 'JSXExpressionContainer' ? attr.value.expression : attr.value;
        for (const { text } of literalTexts(value)) if (DIALOG.test(text)) context.report({ node: attr, messageId: 'role', data: { role: text } });
      },
    };
  },
};

/**
 * A choice is the system Select. A native <select> opens the browser's own menu, which takes none of the tokens,
 * looks different on every system and has no phone sheet. KOB-166 replaced the last of them (NativeSelect and the
 * two ChoiceSelects). A time is the browser's control too: it read '12:00 AM' with its own clock icon inside the
 * calendar, under a field that read 00:00.
 */
const DATE_INPUTS = new Set(['date', 'datetime-local', 'month', 'week', 'time']);

const systemSelect = {
  meta: {
    type: 'problem',
    docs: { description: 'Choices use the system Select and dates the DateField, never the native controls.' },
    messages: {
      found:
        'A native <select> takes none of the tokens and has no phone sheet. Use OptionSelect (@/components/OptionSelect) ' +
        'for a short list, or Select from @/components/ui/select.',
      date:
        "A native {{type}} input takes none of the tokens, and an empty date shows today's in Safari. Use DateField " +
        '(@/components/DateField), with withTime for a time, or its Calendar inside a popover.',
    },
    schema: [],
  },
  create(context) {
    return {
      JSXOpeningElement(node) {
        if (node.name.type !== 'JSXIdentifier') return;
        if (node.name.name === 'select') context.report({ node, messageId: 'found' });
        if (node.name.name !== 'input' && node.name.name !== 'Input') return;
        // <input type="date">, <Input type={timed ? 'datetime-local' : 'date'}>
        for (const attr of node.attributes) {
          if (attr.type !== 'JSXAttribute' || attr.name.name !== 'type' || !attr.value) continue;
          const value = attr.value.type === 'JSXExpressionContainer' ? attr.value.expression : attr.value;
          for (const { text } of literalTexts(value)) {
            if (DATE_INPUTS.has(text)) context.report({ node: attr, messageId: 'date', data: { type: text } });
          }
        }
      },
      // document.createElement('select')
      CallExpression(node) {
        const callee = node.callee;
        const [tag] = node.arguments;
        if (callee.type === 'MemberExpression' && !callee.computed && callee.property.name === 'createElement' && tag?.type === 'Literal' && tag.value === 'select')
          context.report({ node, messageId: 'found' });
      },
    };
  },
};

export default {
  rules: {
    'filter-after-limit': filterAfterLimit,
    'enter-while-composing': enterWhileComposing,
    'no-smooth-scroll': noSmoothScroll,
    'type-scale': typeScale,
    'token-colours': tokenColours,
    'system-select': systemSelect,
    'system-dialog': systemDialog,
  },
};
