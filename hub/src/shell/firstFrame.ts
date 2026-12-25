import { navActive } from './navActive';

/* The sidebar as it last stood on this device, and the page's empty sheet beside it, for the first frame. The start script (src/theme/start.ts) draws it before any of the
   app's code has arrived, and it stays until the real one takes its place. It is a drawing: nothing in it can be pressed or is read
   aloud. Only what a sidebar is made of is kept, element by element, and each is made again by name. */

const KEY = 'atlas.frame';
const SHEETS = 'atlas.sheets';
const TAGS = ['nav', 'div', 'span', 'a', 'button', 'hr', 'img', 'kbd', 'svg', 'g', 'path', 'circle', 'rect'];
const ATTRIBUTES = `class role style src href data-slot data-surface data-divided data-lights data-dotted data-word data-here
  viewBox d cx cy r x y width height rx fill stroke stroke-width stroke-linecap stroke-linejoin transform`.split(/\s+/);
/** What can have changed since: how much is unread, and what waits. */
const PASSING = '.rail-count, [data-slot="waiting-dot"]';

type Part = [tag: string, attributes: Record<string, string>, inside: (Part | string)[]];

function read(el: Element): Part {
  const inside = [...el.childNodes].flatMap((node): (Part | string)[] =>
    node instanceof Text ? [node.data] : node instanceof Element && TAGS.includes(node.localName) && !node.matches(PASSING) ? [read(node)] : [],
  );
  return [el.localName, Object.fromEntries(ATTRIBUTES.flatMap((name) => (el.hasAttribute(name) ? [[name, el.getAttribute(name)!]] : []))), inside];
}

function make([tag, attributes, inside]: Part, within = 'http://www.w3.org/1999/xhtml'): Element {
  const space = tag === 'svg' ? 'http://www.w3.org/2000/svg' : within;
  const el = document.createElementNS(space, TAGS.includes(tag) ? tag : 'span');
  for (const [name, value] of Object.entries(attributes)) if (ATTRIBUTES.includes(name)) el.setAttribute(name, value);
  el.append(...inside.map((part) => (typeof part === 'string' ? part : make(part, space))));
  return el;
}

/** Keep the navigation in this shell for the next start. */
export function keepFrame(shell: Element) {
  try {
    const navs = shell.querySelectorAll('[data-slot="rail"], [data-slot="path-bar"], .phone-bar');
    localStorage.setItem(KEY, JSON.stringify([...navs].map(read)));
  } catch {
    /* Without storage the ground is there alone until the sidebar comes. */
  }
}

/** One kind of page, whichever project or doc it shows. */
const kindOf = (pathname: string) => pathname.split('/').slice(3).join('/').replace(/[a-z0-9]{20,}/g, '*');

function keptSheets(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(SHEETS) ?? '{}') ?? {};
  } catch {
    return {};
  }
}

/** Where the sheet lies, from the window's edges. A page whose words lie on the ground has none. */
function sheetIn(shell: Element): string | undefined {
  const main = shell.querySelector('main');
  const paper = shell.querySelector('.shell-paper');
  for (const el of main ? [...(paper ? [paper] : []), main, ...main.querySelectorAll('[data-surface="page"]')] : []) {
    const { backgroundColor, borderRadius, display } = getComputedStyle(el);
    if (display === 'none' || /^$|transparent|, 0\)$/.test(backgroundColor)) continue;
    const { right, left, ...box } = el.getBoundingClientRect().toJSON() as DOMRect;
    let { top, bottom } = box;
    // The sheet under a poster runs on below the panel, and nobody has scrolled yet when the page opens.
    const gap = el.matches('.cover-sheet') && el.previousElementSibling;
    if (gap) {
      top = gap.getBoundingClientRect().bottom + main!.scrollTop;
      bottom = main!.getBoundingClientRect().bottom;
    }
    return `inset: ${[top, innerWidth - right, innerHeight - bottom, left].map((n) => `${Math.round(n)}px`).join(' ')}; border-radius: ${borderRadius}`;
  }
}

/** Keep where the sheet lies on the kind of page that is open. */
export function keepSheet(shell: Element) {
  try {
    localStorage.setItem(SHEETS, JSON.stringify({ ...keptSheets(), [kindOf(location.pathname)]: sheetIn(shell) }));
  } catch {
    /* Without storage the ground is there alone until the page comes. */
  }
}

/** The projects of other spaces as the sidebar of this one last showed them, a list for each space. They stand there until those spaces have answered. */
export function keptProjects(workspace: string): Element[][] {
  try {
    const rail = make((JSON.parse(localStorage.getItem(KEY) ?? '[]') as Part[])[0]);
    const own = `/w/${workspace}/`;
    if (!rail.querySelector(`[href^="${own}"]`)) return [];
    return [...rail.querySelectorAll('[role="group"]')].map((g) => [...g.querySelectorAll(`.rail-project:not([href^="${own}"])`)]).filter((g) => g.length);
  } catch {
    return [];
  }
}

// The start script and the app are separate files, so each looks for it on the page.
const standing = () => document.querySelector('.first-frame');
let held = 0;

/** Draw it at this address, in a workspace it was kept in. */
export function drawFrame(pathname: string) {
  try {
    const navs = (JSON.parse(localStorage.getItem(KEY) ?? '[]') as Part[]).map((part) => make(part));
    const made = document.createElement('div');
    const body = made.appendChild(document.createElement('div'));
    made.className = 'workspace-shell first-frame';
    body.className = 'shell-body';
    made.inert = true;
    // Its styles show it, so it is never there without them.
    made.style.setProperty('visibility', 'hidden');
    for (const nav of navs) (nav.className === 'phone-bar' ? made : body).append(nav);
    const links = [...made.querySelectorAll('a')];
    if (!links.some((a) => pathname.startsWith(a.pathname.split('/').slice(0, 3).join('/') + '/'))) return;
    // A step or a branch that belongs to another place than this one.
    for (const el of made.querySelectorAll<HTMLElement>('[data-here]')) if (!navActive(pathname, el.dataset.here!)) el.remove();
    for (const a of links)
      if (!a.closest('.path-bar') && navActive(pathname, a.pathname))
        a.setAttribute('aria-current', a.matches('.rail-project') && a.pathname !== pathname ? 'true' : 'page');
    if (/^\/w\/[^/]+\/p\//.test(pathname)) made.querySelector('.phone-bar [href$="/projects"]')?.setAttribute('aria-current', 'page');
    if (document.documentElement.dataset.rail === 'words') made.querySelector('.rail')?.setAttribute('data-open', '');
    const place = keptSheets()[kindOf(pathname)];
    if (place) {
      const sheet = document.createElement('div');
      sheet.className = 'first-sheet';
      sheet.style.cssText = place;
      made.prepend(sheet);
    }
    document.body.prepend(made);
  } catch {
    /* A broken copy is left out. */
  }
}

/** Stand in for the shell while a workspace opens. Returns the way to stop. */
export function holdFrame(pathname: string) {
  if (!held++ && !standing()) drawFrame(pathname);
  return () => {
    held--;
    dropFrame();
  };
}

/** The app is on screen, so there is nothing to stand in for unless something still holds it. */
export function dropFrame() {
  if (!held) standing()?.remove();
}
