#!/usr/bin/env node
/**
 * Turns `title=` on interactive elements into a Hint (docs/design/kernel-ui-spec.md 3.12).
 *
 *   node scripts/hint-codemod.mjs src/inbox                 # dry run: what would change, and what it left alone
 *   node scripts/hint-codemod.mjs --write src/inbox         # change the files
 *   node scripts/hint-codemod.mjs --check src/inbox         # exit 1 if anything is left to change (for CI)
 *   node scripts/hint-codemod.mjs --icon-buttons src/inbox  # also give icon-only Buttons with an aria-label a Hint
 *
 * Options:
 *   --dry-run        The default. Prints each change as before and after, writes nothing.
 *   --write          Writes the changed files.
 *   --check          Like --dry-run, but exits 1 when a file would change.
 *   --icon-buttons   Also wraps `<Button size="icon…" aria-label="…">` that has no Hint (spec 3.12: every icon-only
 *                    button has one). Its label is the aria-label.
 *   --safe=A,B       More components that pass a ref and their props to one DOM element, so they can sit inside a
 *                    Hint. Button, Link and NavLink always can, and so can any lowercase HTML element.
 *   --quiet          Prints the summary and what was left alone, not every change.
 *
 * "Interactive" is what `atlas/no-interactive-title` (eslint/atlas.js) means by it: a button, link, input, select,
 * textarea or summary, Button, Link or NavLink, anything with onClick, or a control role. So once an area has been
 * through it, the lint rule finds nothing it could have fixed.
 *
 * What it does to one element:
 *   <Button size="icon-sm" title="Copy" onClick={copy}><Copy /></Button>
 *   becomes
 *   <Hint label="Copy"><Button size="icon-sm" aria-label="Copy" onClick={copy}><Copy /></Button></Hint>
 *
 * - The title's value becomes the label, as it was: a string stays a string, an expression stays an expression
 *   (`title={busy ? 'Saving' : undefined}` gives `label={busy ? 'Saving' : undefined}`; an empty label shows
 *   nothing).
 * - The title was the accessible name of a control with no text, so it becomes `aria-label` there, unless the
 *   element already has `aria-label` or `aria-labelledby` (or, for an input, an `id` a label points at). A control
 *   with text keeps its text as its name, and the title is now only seen, not read.
 * - A `key` moves to the Hint, which is now the outer element of the list item.
 * - `render={<Button title="More" />}` on a Base UI trigger (`…Trigger`, `…Close`) wraps the trigger, which passes
 *   the Hint's props on to its button.
 * - `import { Hint } from '@/components/Hint'` is added once, after the last import.
 * - Multi-line elements are wrapped on their own lines and indented two more spaces; the rest of the file is
 *   left byte for byte. Running it again changes nothing.
 *
 * What it leaves alone, and says so (fix these by hand):
 * - a component outside the safe list (it may not pass a ref or its props on, so the hint would never open),
 * - a title inside another prop that is not a trigger's `render`, or on an element already inside a tooltip,
 * - an empty or valueless title, a file where `Hint` already means something else.
 * It changes but flags a disabled control other than Button: a disabled native element gets no pointer events, so
 * a title that said why it is disabled needs a look (Hint keeps a disabled Button hoverable by itself).
 * A title on something that does nothing (a truncated cell, an abbreviation) is not interactive and stays.
 *
 * It reads `.tsx` and `.jsx` files and skips `components/Hint.tsx` and `components/ui/tooltip.tsx`.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// Kept in step with eslint/atlas.js (no-interactive-title).
const INTERACTIVE = new Set(['button', 'a', 'input', 'select', 'textarea', 'summary', 'Button', 'Link', 'NavLink']);
const INTERACTIVE_ROLES = /^(?:button|link|menuitem|tab|checkbox|radio|switch|option|row|treeitem)$/;
const SAFE = new Set(['Button', 'Link', 'NavLink']);
/** Base UI parts that render one element and pass on a ref and props, so a Hint can wrap them. */
const TRIGGER = /(?:Trigger|Close)$/;
/** An element directly inside one of these already has a tooltip. */
const TOOLTIP_PARENTS = new Set(['Hint', 'Tooltip', 'TooltipTrigger']);
const SKIP_FILES = [`components${sep}Hint.tsx`, `components${sep}ui${sep}tooltip.tsx`];
const HINT_MODULE = '@/components/Hint';
const RENDER_CONSTANT = "kept in a constant that a trigger takes as its render: wrap the trigger in a Hint by hand";

/** The name a tag is checked by: `Button`, `a`, or the last part of `Foo.Button`. */
function tagName(tag) {
  if (ts.isIdentifier(tag)) return tag.text;
  if (ts.isPropertyAccessExpression(tag)) return tag.name.text;
  return null;
}

function attr(opening, name) {
  return opening.attributes.properties.find((p) => ts.isJsxAttribute(p) && p.name.getText() === name);
}

/** The value of a string attribute, when it is written as a plain string. */
function literal(a) {
  const init = a?.initializer;
  if (!init) return undefined;
  if (ts.isStringLiteral(init)) return init.text;
  if (
    ts.isJsxExpression(init) &&
    init.expression &&
    (ts.isStringLiteral(init.expression) || ts.isNoSubstitutionTemplateLiteral(init.expression))
  )
    return init.expression.text;
  return undefined;
}

function interactive(opening) {
  const name = tagName(opening.tagName);
  if (!name) return false;
  return (
    INTERACTIVE.has(name) || !!attr(opening, 'onClick') || INTERACTIVE_ROLES.test(literal(attr(opening, 'role')) ?? '')
  );
}

const openingOf = (el) => (ts.isJsxElement(el) ? el.openingElement : el);
const isIntrinsic = (name) => /^[a-z]/.test(name);

/** The JSX element a child sits in directly, if any. */
function jsxParent(el) {
  const p = el.parent;
  if (p && ts.isJsxElement(p)) return tagName(p.openingElement.tagName);
  return null;
}

/** A control with no text of its own: no children, or only icons (`<Plus />`, `<svg>`) and spaces. */
function textless(el) {
  if (!ts.isJsxElement(el)) return true;
  return el.children.every((c) => {
    if (ts.isJsxText(c)) return c.text.trim() === '';
    if (ts.isJsxSelfClosingElement(c)) {
      const n = tagName(c.tagName) ?? '';
      return /^[A-Z]/.test(n) || n === 'svg' || n === 'img';
    }
    if (ts.isJsxElement(c)) return tagName(c.openingElement.tagName) === 'svg';
    return false;
  });
}

function needsName(el, opening, name) {
  if (attr(opening, 'aria-label') || attr(opening, 'aria-labelledby')) return false;
  if (name === 'input' || name === 'textarea' || name === 'select') return !attr(opening, 'id');
  return textless(el);
}

/** `label="…"` or `label={…}` from an attribute's initializer, as written. */
function valueText(a, sf) {
  const init = a.initializer;
  return init.getText(sf);
}

function lineStart(text, pos) {
  return text.lastIndexOf('\n', pos - 1) + 1;
}
function indentAt(text, pos) {
  const start = lineStart(text, pos);
  return /^[ \t]*/.exec(text.slice(start))[0];
}

/** The attribute's text plus the space before it, so removing it leaves no gap. */
function attrRange(a, sf, text) {
  let start = a.getStart(sf);
  while (start > 0 && /[ \t]/.test(text[start - 1])) start--;
  // On a line of its own: take the line break before it too, so no empty line is left.
  if (text[start - 1] === '\n') return [start - 1, a.getEnd()];
  return [start, a.getEnd()];
}

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (c) => walk(c, visit));
}

/** Whether the file binds `Hint` to something other than ours. */
function hintTaken(sf) {
  let ours = false;
  let other = false;
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st)) {
      const from = st.moduleSpecifier.text;
      const clause = st.importClause;
      const names = [];
      if (clause?.name) names.push(clause.name.text);
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings))
        for (const el of clause.namedBindings.elements) names.push(el.name.text);
      if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings))
        names.push(clause.namedBindings.name.text);
      if (names.includes('Hint')) from === HINT_MODULE ? (ours = true) : (other = true);
    } else if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name?.text === 'Hint') other = true;
    else if (
      ts.isVariableStatement(st) &&
      st.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === 'Hint')
    )
      other = true;
  }
  return { ours, other };
}

/** The text that imports Hint: a new line after the last import, or a name added to an existing import of ours. */
function importEdit(sf, text) {
  const imports = sf.statements.filter(ts.isImportDeclaration);
  const quote = imports[0] && text[imports[0].moduleSpecifier.getStart(sf)] === '"' ? '"' : "'";
  const semi = imports[0] ? (imports[0].getText(sf).trimEnd().endsWith(';') ? ';' : '') : ';';
  const line = `import { Hint } from ${quote}${HINT_MODULE}${quote}${semi}`;
  const mine = imports.find(
    (i) =>
      i.moduleSpecifier.text === HINT_MODULE &&
      i.importClause?.namedBindings &&
      ts.isNamedImports(i.importClause.namedBindings) &&
      !i.importClause.isTypeOnly,
  );
  if (mine) {
    const named = mine.importClause.namedBindings;
    const first = named.elements[0];
    if (first) return { start: first.getStart(sf), end: first.getStart(sf), text: 'Hint, ' };
  }
  if (imports.length) {
    const end = imports[imports.length - 1].getEnd();
    return { start: end, end, text: `\n${line}` };
  }
  // No imports: after a leading directive ('use client'), else at the top.
  const first = sf.statements[0];
  if (first && ts.isExpressionStatement(first) && ts.isStringLiteral(first.expression)) {
    const end = first.getEnd();
    return { start: end, end, text: `\n${line}` };
  }
  return { start: 0, end: 0, text: `${line}\n` };
}

/**
 * Rewrites one file's text. Returns the new text, what changed (`changes`) and what it left alone (`skipped`),
 * each with a 1-based line.
 */
export function transform(text, file = 'file.tsx', options = {}) {
  const safe = new Set([...SAFE, ...(options.safe ?? [])]);
  const iconButtons = !!options.iconButtons;
  const sf = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.jsx') ? ts.ScriptKind.JSX : ts.ScriptKind.TSX,
  );
  const lineOf = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const changes = [];
  const skipped = [];
  const edits = [];
  /** Ranges whose newlines must not be re-indented: replaced attributes and multi-line template literals. */
  const frozen = [];
  const wrapped = [];

  const skip = (node, why) =>
    skipped.push({
      line: lineOf(node.getStart(sf)),
      element: openingOf(node).getText(sf).split('\n')[0].slice(0, 100),
      why,
    });

  /** Wraps `target` (the element that goes inside the Hint) and fixes the attributes of `control`. */
  function wrap(target, control, label, { titleAttr, keyFrom }) {
    const opening = openingOf(control);
    const name = tagName(opening.tagName);
    // Attribute edits on the control.
    if (titleAttr) {
      // The title's place: aria-label where it named the control, else nothing (with the space before it).
      const [s, e] = needsName(control, opening, name)
        ? [titleAttr.getStart(sf), titleAttr.getEnd()]
        : attrRange(titleAttr, sf, text);
      edits.push({
        start: s,
        end: e,
        text: s === titleAttr.getStart(sf) ? `aria-label=${valueText(titleAttr, sf)}` : '',
      });
      frozen.push([s, e]);
    }
    let keyText = '';
    const key = keyFrom && attr(openingOf(keyFrom), 'key');
    if (key) {
      const [s, e] = attrRange(key, sf, text);
      edits.push({ start: s, end: e, text: '' });
      frozen.push([s, e]);
      keyText = ` key=${valueText(key, sf)}`;
    }
    const start = target.getStart(sf);
    const end = target.getEnd();
    const open = `<Hint${keyText} label=${label}>`;
    const multiline = text.slice(start, end).includes('\n');
    if (multiline) {
      const indent = indentAt(text, start);
      edits.push({ start, end: start, text: `${open}\n${indent}  ` });
      edits.push({ start: end, end, text: `\n${indent}</Hint>` });
      wrapped.push([start, end]);
    } else {
      edits.push({ start, end: start, text: open });
      edits.push({ start: end, end, text: '</Hint>' });
    }
    // A disabled native control gets no pointer events, so its hint shows only while it is enabled. Hint keeps a
    // disabled Button hoverable; anything else needs a look by hand when the title was the reason it is disabled.
    const note =
      attr(opening, 'disabled') && name !== 'Button' ? 'disabled: the hint shows only while it is enabled' : undefined;
    changes.push({
      line: lineOf(start),
      element: opening.getText(sf).split('\n')[0].slice(0, 100),
      label: label.replace(/\s+/g, ' ').slice(0, 80),
      note,
    });
  }

  walk(sf, (node) => {
    if (ts.isTemplateExpression(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (node.getText(sf).includes('\n')) frozen.push([node.getStart(sf), node.getEnd()]);
      return;
    }
    if (!ts.isJsxElement(node) && !ts.isJsxSelfClosingElement(node)) return;
    const opening = openingOf(node);
    const name = tagName(opening.tagName);
    if (!name) return;
    const title = attr(opening, 'title');

    // An icon-only Button with an aria-label and no title.
    if (!title) {
      if (!iconButtons || name !== 'Button') return;
      const size = literal(attr(opening, 'size'));
      const aria = attr(opening, 'aria-label');
      if (!size?.startsWith('icon') || !aria?.initializer) return;
      if (TOOLTIP_PARENTS.has(jsxParent(node) ?? '')) return;
      if (usedAsRender(node)) return skip(node, RENDER_CONSTANT);
      const host = renderHost(node);
      if (host === false) return skip(node, 'inside a prop: give the outer element a Hint by hand');
      if (host && TOOLTIP_PARENTS.has(jsxParent(host) ?? '')) return;
      if (host && tagName(openingOf(host).tagName) === 'TooltipTrigger') return;
      const target = host ?? node;
      wrap(target, node, valueText(aria, sf), { keyFrom: target });
      return;
    }

    if (!interactive(opening)) return;
    if (!title.initializer) return skip(node, 'title has no value');
    if (literal(title) === '') return skip(node, 'empty title');
    if (TOOLTIP_PARENTS.has(jsxParent(node) ?? ''))
      return skip(node, 'already inside a tooltip: drop the title by hand');
    if (usedAsRender(node)) return skip(node, RENDER_CONSTANT);
    const host = renderHost(node);
    if (host === false) return skip(node, 'inside a prop: give the outer element a Hint by hand');
    if (host && (tagName(openingOf(host).tagName) === 'TooltipTrigger' || TOOLTIP_PARENTS.has(jsxParent(host) ?? '')))
      return skip(node, 'already a tooltip trigger: drop the title by hand');
    if (!host && !isIntrinsic(name) && !safe.has(name))
      return skip(
        node,
        `<${name}> may not pass a ref and its props to the page, so a Hint would not open (add it with --safe=${name} if it does)`,
      );
    const target = host ?? node;
    wrap(target, node, valueText(title, sf), { titleAttr: title, keyFrom: target });
  });

  /**
   * An element kept in a constant that a trigger also takes as its `render` (`const more = <Button …/>` then
   * `<DropdownMenuTrigger render={more} />`). A Hint round the constant would become the trigger's element, and the
   * menu would never open.
   */
  function usedAsRender(node) {
    let p = node.parent;
    while (p && ts.isParenthesizedExpression(p)) p = p.parent;
    if (!p || !ts.isVariableDeclaration(p) || !ts.isIdentifier(p.name)) return false;
    const name = p.name.text.replace(/[$]/g, '\\$&');
    return new RegExp(`\\brender=\\{\\s*${name}\\s*\\}`).test(text);
  }

  /**
   * Where an element sits in a prop: `null` when it is not in one, the trigger whose `render` it is, or `false`
   * for any other prop (a Hint there would replace what the prop expects).
   */
  function renderHost(node) {
    let p = node.parent;
    while (p && ts.isParenthesizedExpression(p)) p = p.parent;
    if (!p || !ts.isJsxExpression(p) || !p.parent || !ts.isJsxAttribute(p.parent)) return null;
    const a = p.parent;
    const owner = a.parent.parent; // JsxAttributes -> opening or self-closing element
    const ownerName = tagName(owner.tagName);
    if (a.name.getText(sf) !== 'render' || !ownerName || !TRIGGER.test(ownerName)) return false;
    return ts.isJsxOpeningElement(owner) ? owner.parent : owner;
  }

  if (!changes.length) return { code: text, changes, skipped };
  const { ours, other } = hintTaken(sf);
  if (other) {
    return {
      code: text,
      changes: [],
      skipped: [
        ...skipped,
        ...changes.map((c) => ({
          line: c.line,
          element: c.element,
          why: 'Hint already names something else in this file',
        })),
      ],
    };
  }
  if (!ours) edits.push(importEdit(sf, text));

  // Re-indent the inside of every multi-line wrap by two spaces, outside frozen ranges.
  const inFrozen = (pos) => frozen.some(([s, e]) => pos >= s && pos < e);
  for (const [s, e] of wrapped) {
    for (let i = text.indexOf('\n', s); i !== -1 && i < e; i = text.indexOf('\n', i + 1)) {
      if (inFrozen(i) || text[i + 1] === '\n' || text[i + 1] === '\r') continue;
      edits.push({ start: i + 1, end: i + 1, text: '  ' });
    }
  }

  // Apply from the end. Insertions at one point keep the order they were made in.
  const ordered = edits.map((e, i) => ({ ...e, i })).sort((a, b) => b.start - a.start || b.end - a.end || b.i - a.i);
  let code = text;
  for (const e of ordered) code = code.slice(0, e.start) + e.text + code.slice(e.end);
  return { code, changes, skipped };
}

function* files(path) {
  const st = statSync(path);
  if (st.isFile()) {
    if (/\.(tsx|jsx)$/.test(path)) yield path;
    return;
  }
  for (const name of readdirSync(path).sort()) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    yield* files(join(path, name));
  }
}

function main(argv) {
  const flags = new Set(argv.filter((a) => a.startsWith('--') && !a.includes('=')));
  const safe = (argv.find((a) => a.startsWith('--safe=')) ?? '--safe=').slice(7).split(',').filter(Boolean);
  const paths = argv.filter((a) => !a.startsWith('--'));
  const known = new Set(['--dry-run', '--write', '--check', '--icon-buttons', '--quiet', '--help']);
  const unknown = [...flags].filter((f) => !known.has(f));
  if (flags.has('--help') || !paths.length || unknown.length) {
    if (unknown.length) console.error(`Unknown option ${unknown.join(', ')}`);
    console.error(
      'Usage: node scripts/hint-codemod.mjs [--dry-run | --write | --check] [--icon-buttons] [--safe=A,B] [--quiet] <file or folder>...',
    );
    return flags.has('--help') ? 0 : 2;
  }
  const write = flags.has('--write');
  const quiet = flags.has('--quiet');
  let changed = 0;
  let total = 0;
  let left = 0;
  for (const p of paths)
    for (const file of files(p)) {
      if (SKIP_FILES.some((s) => file.endsWith(s))) continue;
      const text = readFileSync(file, 'utf8');
      const { code, changes, skipped } = transform(text, file, { safe, iconButtons: flags.has('--icon-buttons') });
      const near = relative(process.cwd(), file);
      const name = near.startsWith('..') ? file : near;
      for (const s of skipped) console.log(`${name}:${s.line}  left alone: ${s.why}\n    ${s.element}`);
      left += skipped.length;
      if (code === text) continue;
      changed++;
      total += changes.length;
      for (const c of changes)
        if (!quiet || c.note)
          console.log(
            `${name}:${c.line}  Hint label=${c.label}${c.note ? `  (check: ${c.note})` : ''}\n    ${c.element}`,
          );
      if (write) writeFileSync(file, code);
    }
  const verb = write ? 'Changed' : 'Would change';
  console.log(
    `\n${verb} ${total} element${total === 1 ? '' : 's'} in ${changed} file${changed === 1 ? '' : 's'}; left ${left} alone.${write ? '' : ' Nothing was written (pass --write).'}`,
  );
  return flags.has('--check') && changed ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  process.exitCode = main(process.argv.slice(2));
