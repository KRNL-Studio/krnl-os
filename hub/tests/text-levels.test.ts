// Words are never text-4 (spec 2.2). `text-faint-foreground` is for icons at rest, a field's placeholder attribute and
// disabled controls, and only has to reach 3:1. An empty value's stand-in that is real text ("No due date",
// "Add description…", "Choose values") is text-3, which reads at 4.5:1: the verify skill's accessibility journey
// (journeys/a11y.mjs) failed the issue page on two of them.
// What the scan cannot see: words whose text-4 comes from a parent, a self-closing element or a `render=` prop, a lone
// `{label}`, and a class behind a variant (`md:`, `data-…:`). Review still has to catch those.
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { expect, test } from 'vitest';

const src = new URL('../src/', import.meta.url).pathname;

function tsx(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tsx(join(dir, e.name)) : e.name.endsWith('.tsx') ? [join(dir, e.name)] : [],
  );
}

/** The class strings an element's className gives: a literal, or the string arguments of cn(…), however nested. */
function classStrings(attr: ts.JsxAttribute): string[] {
  const out: string[] = [];
  const walk = (n: ts.Node) => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) out.push(n.text);
    else ts.forEachChild(n, walk);
  };
  if (attr.initializer) walk(attr.initializer);
  return out;
}

/** True when a class string makes the element's own text text-4 (not its placeholder, its svg or a hover state). */
const faint = (cls: string) => cls.split(/\s+/).includes('text-faint-foreground');

const hasJsx = (n: ts.Node): boolean =>
  ts.isJsxElement(n) ||
  ts.isJsxSelfClosingElement(n) ||
  ts.isJsxFragment(n) ||
  !!ts.forEachChild(n, (c) => hasJsx(c) || undefined);

/** Children that put words on the screen: text, or an expression that is not an element (`{shown || placeholder}`). */
function wordChildren(children: ts.NodeArray<ts.JsxChild>): string[] {
  return children.flatMap((c) => {
    if (ts.isJsxText(c)) return c.text.trim() ? [c.text.trim()] : [];
    if (ts.isJsxExpression(c) && c.expression) {
      const e = c.expression;
      // An expression that makes elements (`{busy ? <Check /> : <ArrowUp />}`) is checked in those elements.
      if (hasJsx(e)) return [];
      // `{children}` or `{icon}` passes through what the caller gives; the caller's own element is checked.
      if (ts.isIdentifier(e)) return [];
      return [e.getText()];
    }
    return [];
  });
}

/** Every element in `text` whose own words are text-4. */
function faintWords(text: string, file = 'x.tsx'): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isJsxElement(n)) {
      const className = n.openingElement.attributes.properties.find(
        (p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === 'className',
      );
      const words = wordChildren(n.children);
      if (className && classStrings(className).some(faint) && words.length) {
        const line = sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
        found.push(`${line}: ${words.join(' ').slice(0, 60)}`);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

test('the scan finds words that are text-4 and leaves icons, placeholders and pass-through children alone', () => {
  expect(
    faintWords('<Button className="-ml-2 text-faint-foreground" onClick={() => go()}>Add description…</Button>'),
  ).toHaveLength(1);
  expect(
    faintWords(`<span className={cn('truncate', !shown && 'text-faint-foreground')}>{shown || placeholder}</span>`),
  ).toHaveLength(1);
  expect(faintWords(`<span className="text-faint-foreground">{canEdit ? 'Add tags' : 'None'}</span>`)).toHaveLength(1);
  expect(faintWords('<Button className="text-faint-foreground"><Plus /></Button>')).toEqual([]);
  expect(faintWords('<span className="text-faint-foreground">{icon}</span>')).toEqual([]);
  expect(
    faintWords(`<Button className={cn(!busy && 'text-faint-foreground')}>{busy ? <>Save</> : <ArrowUp />}</Button>`),
  ).toEqual([]);
  expect(faintWords('<input className="placeholder:text-faint-foreground" />')).toEqual([]);
  expect(faintWords('<span className="[&>svg]:text-faint-foreground">Name</span>')).toEqual([]);
  expect(faintWords('<span className="text-subtle-foreground">No due date</span>')).toEqual([]);
});

test('no screen sets words in text-4', () => {
  const found = tsx(src).flatMap((file) =>
    faintWords(readFileSync(file, 'utf8'), file).map((f) => `${relative(src, file)}:${f}`),
  );
  expect(found).toEqual([]);
});

// A select with nothing chosen shows its placeholder as the trigger's words, not as a field's placeholder attribute.
test('a select shows its placeholder in text-3', () => {
  const found = tsx(src).flatMap((file) =>
    /data-(?:placeholder|\[placeholder\]):text-faint-foreground/.test(readFileSync(file, 'utf8'))
      ? [relative(src, file)]
      : [],
  );
  expect(found).toEqual([]);
});
