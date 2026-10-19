/* Naming an element so a person can read it and an agent can find it again: its test id, id, role
   and accessible name, its text, and CSS selectors from short to exact. */
import type { PinTarget } from './protocol';

const TEST_ATTRS = ['data-testid', 'data-test-id', 'data-test', 'data-cy'];
const PICKABLE =
  'a[href],button,input,select,textarea,summary,label,[role],[data-testid],[data-test-id],[data-test],[data-cy]';

const IMPLICIT: Record<string, string> = {
  a: 'link',
  button: 'button',
  select: 'combobox',
  textarea: 'textbox',
  img: 'img',
  nav: 'navigation',
  main: 'main',
  header: 'banner',
  footer: 'contentinfo',
  form: 'form',
  dialog: 'dialog',
  ul: 'list',
  ol: 'list',
  li: 'listitem',
  table: 'table',
  summary: 'button',
  h1: 'heading',
  h2: 'heading',
  h3: 'heading',
  h4: 'heading',
  h5: 'heading',
  h6: 'heading',
};
const INPUT_ROLE: Record<string, string> = {
  checkbox: 'checkbox',
  radio: 'radio',
  range: 'slider',
  button: 'button',
  submit: 'button',
  reset: 'button',
  search: 'searchbox',
};

const squash = (s: string | null | undefined, n = 200) =>
  (s ?? '').replace(/\s+/g, ' ').trim().slice(0, n) || undefined;
const isField = (el: Element) =>
  el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement;

/** What a click on `el` means: the control it is part of, unless that is far bigger than what was clicked. */
export function pick(el: Element): Element {
  const control = el.closest(PICKABLE);
  if (!control || control === el) return el;
  const a = control.getBoundingClientRect();
  return a.width * a.height < 300 * 200 ? control : el;
}

function roleOf(el: Element): string | undefined {
  const explicit = el.getAttribute('role')?.split(' ')[0];
  if (explicit) return explicit;
  const tag = el.tagName.toLowerCase();
  if (tag === 'input') return INPUT_ROLE[(el as HTMLInputElement).type] ?? 'textbox';
  if (tag === 'a' && !el.hasAttribute('href')) return undefined;
  return IMPLICIT[tag];
}

function nameOf(el: Element): string | undefined {
  const label = el.getAttribute('aria-label');
  if (label) return squash(label);
  const by = el.getAttribute('aria-labelledby');
  if (by) {
    const text = by
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ');
    if (squash(text)) return squash(text);
  }
  if (isField(el)) {
    const field = el as HTMLInputElement;
    return (
      squash(field.labels?.[0]?.textContent) ??
      squash(field.getAttribute('placeholder')) ??
      squash(field.getAttribute('name'))
    );
  }
  if (el instanceof HTMLImageElement) return squash(el.alt);
  const own = squash((el as HTMLElement).innerText, 120);
  return own ?? squash(el.getAttribute('title'));
}

/** A selector that matches `el` alone, or null. */
function unique(selector: string, el: Element): string | null {
  try {
    const found = document.querySelectorAll(selector);
    return found.length === 1 && found[0] === el ? selector : null;
  } catch {
    return null;
  }
}

function step(el: Element): string {
  const tag = el.tagName.toLowerCase();
  const parent = el.parentElement;
  if (!parent) return tag;
  const same = [...parent.children].filter((c) => c.tagName === el.tagName);
  return same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(el) + 1})` : tag;
}

/** Generated class names (css-modules, styled-components, emotion) change between builds. */
const stableClass = (c: string) =>
  /^[a-zA-Z][\w-]{1,40}$/.test(c) && !/^(css|sc|jsx|emotion)-|_[a-zA-Z0-9]{5,}$|^[a-z]{1,3}-[a-zA-Z0-9]{5,}$/.test(c);

/** The shortest selector found for `el`, anchored on a test id or id when an ancestor has one. */
function shortSelector(el: Element): string | null {
  const anchors: string[] = [];
  for (const attr of TEST_ATTRS) {
    const v = el.getAttribute(attr);
    if (v) anchors.push(`[${attr}="${CSS.escape(v)}"]`);
  }
  if (el.id) anchors.push(`#${CSS.escape(el.id)}`);
  for (const a of anchors) if (unique(a, el)) return a;
  const tag = el.tagName.toLowerCase();
  const classes = [...el.classList]
    .filter(stableClass)
    .slice(0, 2)
    .map((c) => `.${CSS.escape(c)}`)
    .join('');
  if (classes && unique(`${tag}${classes}`, el)) return `${tag}${classes}`;
  // Walk up to an ancestor with an id or test id, joining steps until the selector is unique.
  let path = step(el);
  let node = el.parentElement;
  for (let depth = 0; node && node !== document.body && depth < 6; depth++, node = node.parentElement) {
    const anchor =
      TEST_ATTRS.map((a) => node!.getAttribute(a) && `[${a}="${CSS.escape(node!.getAttribute(a)!)}"]`).find(Boolean) ||
      (node.id ? `#${CSS.escape(node.id)}` : null);
    if (anchor && unique(`${anchor} ${path}`, el)) return `${anchor} ${path}`;
    path = `${step(node)} > ${path}`;
    if (unique(path, el)) return path;
  }
  return null;
}

function fullPath(el: Element): string {
  const parts: string[] = [];
  for (let node: Element | null = el; node && node !== document.documentElement; node = node.parentElement)
    parts.unshift(step(node));
  return parts.join(' > ');
}

/** Everything a pin records about the element, and where on it the click landed (0 to 1 each way). */
export function describe(el: Element, x: number, y: number): PinTarget {
  const rect = el.getBoundingClientRect();
  const testAttr = TEST_ATTRS.find((a) => el.getAttribute(a));
  const css = [...new Set([shortSelector(el), fullPath(el)].filter((s): s is string => !!s))];
  return {
    tag: el.tagName.toLowerCase(),
    testId: testAttr ? squash(el.getAttribute(testAttr)) : undefined,
    domId: el.id ? el.id.slice(0, 200) : undefined,
    role: roleOf(el),
    name: nameOf(el),
    // A form field's text is what someone typed: never recorded.
    text: isField(el) ? undefined : squash((el as HTMLElement).innerText),
    css,
    rect: { x: rect.x, y: rect.y + window.scrollY, w: rect.width, h: rect.height },
    point: { x: rect.width ? (x - rect.left) / rect.width : 0.5, y: rect.height ? (y - rect.top) / rect.height : 0.5 },
  };
}

/** The element a pin was left on, if it is on this page now. */
export function locate(t: PinTarget): Element | null {
  if (t.testId) {
    for (const attr of TEST_ATTRS) {
      const found = document.querySelectorAll(`[${attr}="${CSS.escape(t.testId)}"]`);
      if (found.length === 1) return found[0];
    }
  }
  if (t.domId) {
    const found = document.getElementById(t.domId);
    if (found) return found;
  }
  for (const selector of t.css) {
    try {
      const found = document.querySelector(selector);
      if (found && found.tagName.toLowerCase() === t.tag) return found;
    } catch {
      // A selector this browser cannot parse.
    }
  }
  return null;
}

/** How the overlay names the element: `button "Save"`, else its selector. Matches convex/lib/devmode.ts. */
export function label(t: PinTarget): string {
  const said = t.name ?? t.text;
  if (said) return `${t.role ?? t.tag} "${said.slice(0, 60)}"`;
  return t.css[0] ?? t.tag;
}
