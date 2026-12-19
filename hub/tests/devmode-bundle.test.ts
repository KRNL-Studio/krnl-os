// The dev mode overlay is one self-contained file, checked by hash and never changed once released
// (docs/devmode.md, "The overlay is pinned"). It runs on other people's pages, so it must not be able to
// load or run anything that is not in the file, and what the frame sends it must never become markup.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, test } from 'vitest';
import { OVERLAY_ENTRY, bundleScript } from '../scripts/devmodeBundle';
import { forbiddenInBundle } from '../scripts/devmodeCheck';
import { isFixedString, sinksIn } from './htmlSinks';

const hub = path.join(__dirname, '..');
const read = (file: string) => fs.readFileSync(path.join(hub, file), 'utf8');

const what = (code: string) => forbiddenInBundle(code).map((v) => v.what);

describe('what the check against a bundle finds', () => {
  test('code loaded or run from somewhere else', () => {
    expect(what('import("/x.js")')).toEqual(['dynamic import()']);
    expect(what('eval("1")')).toEqual(['eval()']);
    expect(what('(0, eval)("1")')).toEqual(['eval()']);
    expect(what('window.eval("1")')).toEqual(['eval()']);
    expect(what('globalThis["Function"]("return 1")')).toEqual(['Function()']);
    expect(what('new Function("return 1")')).toEqual(['new Function()']);
    expect(what('(function(){}).constructor("return 1")')).toEqual(['a constructor given code as a string']);
    expect(what('setTimeout("run()", 1)')).toEqual(['setTimeout with a string']);
    expect(what('setInterval(`run()`, 1)')).toEqual(['setInterval with a string']);
    expect(what('importScripts("/x.js")')).toEqual(['importScripts()']);
    expect(what('new Worker(url)')).toEqual(['Worker']);
    expect(what('navigator.serviceWorker.register("/sw.js")')).toEqual(['a service worker']);
    expect(what('document.createElement("script")')).toEqual(['a script element']);
    expect(what('document.createElementNS(ns, "SCRIPT")')).toEqual(['a script element']);
    expect(what('document.write("<b>")')).toEqual(['document.write()']);
    expect(what('import x from "y"; export const z = 1;').length).toBe(2);
    expect(what('const u = import.meta.url')).toEqual(['import.meta']);
  });

  test('and leaves alone what only looks like it', () => {
    expect(what('const s = "eval(1) and new Function(2) and import(3)"; // eval(1)')).toEqual([]);
    expect(what('setTimeout(() => run(), 1); setTimeout(run, 2); const t = typeof Function === "function";')).toEqual([]);
    expect(what('stream.write("x"); document.createElement("div"); logger.eval = 1;')).toEqual([]);
  });
});

describe('the overlay as built from the source', () => {
  test('is one file that loads and runs nothing but itself', async () => {
    // Not the unversioned loader: adding the overlay's script is its whole job.
    for (const entry of [OVERLAY_ENTRY, 'src/devmode/embed/frame.ts']) {
      const { code } = await bundleScript(path.join(hub, entry));
      expect(forbiddenInBundle(code), entry).toEqual([]);
    }
  });

  test('has no worker to start: the screenshot library asks for one only when it is given a script', async () => {
    const { code } = await bundleScript(path.join(hub, OVERLAY_ENTRY));
    expect(code).not.toMatch(/new Worker\(/);
    expect(code).not.toMatch(/new SharedWorker\(/);
  });
});

/** The overlay's own source files, and its dependencies' (from what the build read). */
async function overlayInputs() {
  const { inputs } = await bundleScript(path.join(hub, OVERLAY_ENTRY));
  return { own: inputs.filter((f) => !f.includes('node_modules')), libraries: inputs.filter((f) => f.includes('node_modules')) };
}

function program(files: string[], configFile?: string) {
  const options = configFile
    ? ts.parseJsonConfigFileContent(ts.readConfigFile(configFile, ts.sys.readFile).config, ts.sys, path.dirname(configFile)).options
    : { strict: true, target: ts.ScriptTarget.ES2022, lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'], noEmit: true, types: [] as string[] };
  return ts.createProgram(files, { ...options, noEmit: true });
}

describe('what becomes markup', () => {
  test('the check tells a fixed string from one that could hold anything', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sinks-')), 'case.ts');
    fs.writeFileSync(
      file,
      `
      declare const el: HTMLElement; declare const heard: string; declare const fromFrame: { name: string };
      const ICON = '<svg></svg>';
      const STYLE = \`a { color: red }\`;
      const KEY = /Mac/.test('x') ? 'Option' : 'Alt';
      const LABEL = \`\${KEY}+K\` as const;
      el.innerHTML = '<b>fixed</b>';                  // 1 fixed
      el.innerHTML = \`<style>\${STYLE}</style>\${ICON}\`; // 2 fixed
      el.innerHTML = '<i>' + ICON + '</i>';           // 3 fixed
      el.innerHTML = \`<kbd>\${LABEL}</kbd>\`;           // 4 fixed
      el.innerHTML = heard;                           // 5 not
      el.innerHTML = \`<b>\${heard}</b>\`;               // 6 not
      el.innerHTML = '<b>' + fromFrame.name;          // 7 not
      el.outerHTML = heard;                           // 8 not
      el.insertAdjacentHTML('beforeend', heard);      // 9 not
      el.insertAdjacentHTML('beforeend', '<hr>');     // 10 fixed
      document.write(heard);                          // 11 not
      el.setAttribute('onclick', 'run()');            // 12 never
      el.setAttribute('srcdoc', '<p>');               // 13 never
      el.setAttribute('title', heard);                // fine
      el.textContent = heard;                         // fine
      `,
    );
    const p = program([file]);
    const sinks = sinksIn(p.getSourceFile(file)!, p.getTypeChecker());
    expect(sinks.map((s) => s.literal)).toEqual([true, true, true, true, false, false, false, false, false, true, false, false, false]);
    expect(sinks.map((s) => s.sink).slice(-4)).toEqual(['insertAdjacentHTML()', 'write()', 'setAttribute(onclick)', 'setAttribute(srcdoc)']);
    expect(isFixedString).toBeTypeOf('function');
  });

  test('the overlay writes only fixed strings as markup, so what the frame sends is only ever text', async () => {
    const { own } = await overlayInputs();
    const files = [...own.map((f) => path.join(hub, f)), path.join(hub, 'src/devmode/embed/frame.ts')];
    const p = program(files, path.join(hub, 'tsconfig.app.json'));
    const checker = p.getTypeChecker();
    const sinks = files.flatMap((f) => sinksIn(p.getSourceFile(f)!, checker));
    // There are some (the toolbar, an icon): a test that finds none is looking in the wrong place.
    expect(sinks.length).toBeGreaterThan(2);
    expect(
      sinks.filter((s) => !s.literal).map((s) => `${s.at} ${s.sink} = ${s.value.slice(0, 60)}`),
      'markup built from something that is not a literal',
    ).toEqual([]);
  });

  test('and so does the library the overlay is built with, except for the one place we know of', async () => {
    const { libraries } = await overlayInputs();
    // From node_modules on: in a worktree whose node_modules is a link, the build reads them through it.
    const fromModules = (f: string) => f.slice(f.indexOf('node_modules/'));
    const found = libraries.flatMap((f) => sinksIn(ts.createSourceFile(fromModules(f), read(f), ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS)));
    // modern-screenshot copies an SVG sprite the page itself links (a <use href="sprite.svg#id">, fetched from
    // the page's own origin) into the detached copy of the page it draws. That copy is never attached to the
    // page, and the drawing is an image, so nothing in it runs. It is not data from the frame. Anything else
    // that turns up after an upgrade fails here until someone has read it.
    expect(found.filter((s) => !s.literal).map((s) => `${s.at.replace(/:\d+$/, '')} ${s.sink}`)).toEqual(['node_modules/modern-screenshot/dist/index.mjs insertAdjacentHTML()']);
    // Its sandbox frame is given a fixed document.
    expect(found.filter((s) => s.literal).map((s) => s.sink)).toEqual(['srcdoc']);
    expect(libraries.map(fromModules)).toEqual(['node_modules/modern-screenshot/dist/index.mjs']);
  });
});
