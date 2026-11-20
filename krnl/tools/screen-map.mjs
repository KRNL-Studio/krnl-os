#!/usr/bin/env node
/* Which backend functions each screen of the UI can call, and whether the core registers them.

     node krnl/tools/screen-map.mjs [--ref REF]... [--md FILE] [--json FILE]

   It reads the UI (hub/src) with the TypeScript compiler, splits every file into its top-level
   declarations, and links each declaration to the ones it uses (components, hooks, helpers, the
   `m.Page` of a lazy import) and to the `api.x.y` functions it names. A screen is a <Route> of
   src/app/App.tsx or src/pages/Project.tsx (and each tab of the Settings page): everything its
   element reaches is what it can call, on load or on a click. The kind of each function (query,
   mutation, action) is read from its type. It is a little generous: a component counts all of a
   helper it uses, dialogs included.

   The core's registry is read from krnl/crates/krnl-api/src/functions: each module's `FUNCTIONS`
   names its paths ("module:function", Run::Query/Mutation/Action), and functions/mod.rs's
   `MODULES` lists the modules that count. The working tree is always compared; each --ref (a
   commit, `origin/main`, say) adds a column for the registry at that commit.

   Output: a table per screen of the functions the core does not register, then every function the
   UI names that the core does not register, by module, with its TypeScript file, line and size. */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const hub = path.join(repo, 'hub');
const ts = createRequire(path.join(hub, 'package.json'))('typescript');

const argv = process.argv.slice(2);
const values = (name) => argv.flatMap((a, i) => (a === name ? [argv[i + 1]] : []));
const REFS = values('--ref');
const MD = values('--md')[0];
const JSON_OUT = values('--json')[0];

// ---- The core's registry ----------------------------------------------------------------------

const FUNCTIONS_DIR = 'krnl/crates/krnl-api/src/functions';

function sources(ref) {
  if (!ref) {
    const out = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(path.join(repo, d), { withFileTypes: true })) {
        const p = `${d}/${e.name}`;
        if (e.isDirectory()) walk(p);
        else if (p.endsWith('.rs')) out.push([p, fs.readFileSync(path.join(repo, p), 'utf8')]);
      }
    };
    walk(FUNCTIONS_DIR);
    return out;
  }
  const names = execFileSync('git', ['-C', repo, 'ls-tree', '-r', '--name-only', ref, FUNCTIONS_DIR], { encoding: 'utf8' })
    .split('\n')
    .filter((p) => p.endsWith('.rs'));
  return names.map((p) => [p, execFileSync('git', ['-C', repo, 'show', `${ref}:${p}`], { encoding: 'utf8', maxBuffer: 1 << 28 })]);
}

/** path -> kind ("query" | "mutation" | "action"), for the modules `MODULES` lists. */
function registry(ref) {
  const files = sources(ref);
  const mod = files.find(([p]) => p === `${FUNCTIONS_DIR}/mod.rs`)?.[1] ?? '';
  const block = /const MODULES: &\[Functions\] = &\[([\s\S]*?)\];/.exec(mod)?.[1] ?? '';
  const listed = new Set([...block.matchAll(/^\s*([a-z_]+)::FUNCTIONS/gm)].map((m) => m[1]));
  const out = new Map();
  const strays = [];
  for (const [p, text] of files) {
    // Test-only registries (scheduler tests, a module's tests) never reach the app.
    if (/(^|\/)tests?(\.rs|\/)|_tests\.rs$/.test(p.slice(FUNCTIONS_DIR.length))) continue;
    const module = p.slice(FUNCTIONS_DIR.length + 1).split('/')[0].replace(/\.rs$/, '');
    for (const m of text.matchAll(/\(\s*"([A-Za-z0-9_/]+:[A-Za-z0-9_]+)"\s*,\s*Run::(Query|Mutation|Action)\s*\(/g)) {
      if (!listed.has(module)) {
        strays.push(`${m[1]} (${p})`);
        continue;
      }
      out.set(m[1], m[2].toLowerCase());
    }
  }
  if (strays.length) console.error(`${ref ?? 'worktree'}: in a module MODULES does not list, so not counted: ${strays.join(', ')}`);
  return out;
}

const columns = [...REFS.map((ref) => ({ name: ref, reg: registry(ref) })), { name: 'worktree', reg: registry(null) }];

// ---- The UI -----------------------------------------------------------------------------------

const config = ts.getParsedCommandLineOfConfigFile(path.join(hub, 'tsconfig.app.json'), {}, {
  ...ts.sys,
  onUnRecoverableConfigFileDiagnostic: (d) => {
    throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n'));
  },
});
const program = ts.createProgram({ rootNames: config.fileNames, options: config.options });
const checker = program.getTypeChecker();
const uiRoots = ['src', 'shared', 'desktop'].map((d) => path.join(hub, d) + path.sep);
const isUi = (sf) => uiRoots.some((r) => sf.fileName.startsWith(r)) && !/\.(test|spec)\.tsx?$/.test(sf.fileName);
const rel = (f) => path.relative(hub, f);

/** The top-level declaration a node is in, as "file#name". */
function unitOf(node) {
  let n = node;
  while (n.parent && !ts.isSourceFile(n.parent)) n = n.parent;
  const file = rel(n.getSourceFile().fileName);
  if (ts.isVariableStatement(n)) {
    const d = n.declarationList.declarations.find((d) => d.pos <= node.pos && node.end <= d.end) ?? n.declarationList.declarations[0];
    return `${file}#${ts.isIdentifier(d.name) ? d.name.text : '<destructured>'}`;
  }
  if ((ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) && n.name) return `${file}#${n.name.text}`;
  if (ts.isExportAssignment(n)) return `${file}#default`;
  return `${file}#<top>`;
}

const units = new Map(); // unit -> { edges: Set<unit>, calls: Map<path, kind>, http: Set<string> }
const unit = (u) => {
  if (!units.has(u)) units.set(u, { edges: new Set(), calls: new Map(), http: new Set() });
  return units.get(u);
};
const fileTop = (u) => `${u.split('#')[0]}#<top>`;
const unknownApi = [];
const tsFunctions = new Map(); // path -> { file, line, lines }

function isModuleNamespace(expr) {
  const t = checker.getTypeAtLocation(expr);
  return !!(t?.symbol && t.symbol.flags & ts.SymbolFlags.ValueModule);
}

function apiChain(node) {
  const parts = [];
  let n = node;
  while (ts.isPropertyAccessExpression(n)) {
    parts.unshift(n.name.text);
    n = n.expression;
  }
  if (!ts.isIdentifier(n) || n.text !== 'api') return null;
  // Only the generated `api`, not some other value of that name.
  let sym = checker.getSymbolAtLocation(n);
  if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
  const decl = sym?.declarations?.[0];
  if (!decl || !decl.getSourceFile().fileName.includes(`${path.sep}convex${path.sep}_generated${path.sep}`)) return null;
  return parts;
}

function recordApi(node, parts, u) {
  const type = checker.getTypeAtLocation(node);
  const kindProp = type.getProperty('_type');
  const kind = kindProp ? checker.getTypeOfSymbolAtLocation(kindProp, node) : null;
  if (!kind || !kind.isStringLiteral()) {
    unknownApi.push(`${unitOf(node)}: api.${parts.join('.')} (not one function)`);
    return;
  }
  const fnPath = `${parts.slice(0, -1).join('/')}:${parts.at(-1)}`;
  unit(u).calls.set(fnPath, kind.value);
  if (!tsFunctions.has(fnPath)) {
    // Where today's backend defines it: the property's declaration in hub/convex.
    const prop = checker.getSymbolAtLocation(node.name);
    const decl = prop?.valueDeclaration ?? prop?.declarations?.[0];
    if (decl) {
      const sf = decl.getSourceFile();
      let stmt = decl;
      while (stmt.parent && !ts.isSourceFile(stmt.parent)) stmt = stmt.parent;
      const start = sf.getLineAndCharacterOfPosition(stmt.getStart()).line + 1;
      const end = sf.getLineAndCharacterOfPosition(stmt.getEnd()).line + 1;
      tsFunctions.set(fnPath, { file: path.relative(repo, sf.fileName), line: start, lines: end - start + 1 });
    }
  }
}

function link(id, u) {
  let sym = checker.getSymbolAtLocation(id);
  if (!sym) return;
  if (sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
  for (const d of sym.declarations ?? []) {
    const sf = d.getSourceFile();
    if (!isUi(sf)) continue;
    const to = unitOf(d);
    if (to !== u) unit(u).edges.add(to);
  }
}

function visit(node, u) {
  if (ts.isImportDeclaration(node) || ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
  if (ts.isPropertyAccessExpression(node)) {
    if (!(ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node)) {
      const parts = apiChain(node);
      if (parts) return recordApi(node, parts, u);
    }
    visit(node.expression, u);
    // `m.Page` of a lazy import, or `ns.thing` of `import * as ns`: a use of that export.
    if (isModuleNamespace(node.expression)) link(node.name, u);
    return;
  }
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
    const spec = node.arguments[0];
    if (spec && ts.isStringLiteralLike(spec)) {
      const r = ts.resolveModuleName(spec.text, node.getSourceFile().fileName, config.options, ts.sys).resolvedModule;
      if (r && uiRoots.some((root) => r.resolvedFileName.startsWith(root))) unit(u).edges.add(`${rel(r.resolvedFileName)}#<top>`);
    }
  }
  if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) {
    const m = /^\/api\/[A-Za-z0-9_/-]*/.exec(node.text);
    if (m) unit(u).http.add(m[0]);
  }
  if (ts.isIdentifier(node)) {
    const p = node.parent;
    // A name being declared, or a property's own name, is not a use.
    const declaring =
      (p && 'name' in p && p.name === node && !ts.isShorthandPropertyAssignment(p) && !ts.isJsxAttribute(p)) ||
      (ts.isPropertyAssignment(p) && p.name === node);
    if (!declaring) link(node, u);
  }
  ts.forEachChild(node, (c) => visit(c, u));
}

for (const sf of program.getSourceFiles()) {
  if (!isUi(sf)) continue;
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) || ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) continue;
    if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        const u = unitOf(d);
        unit(u);
        if (d.initializer) visit(d.initializer, u);
      }
      continue;
    }
    const u = unitOf(stmt);
    unit(u);
    ts.forEachChild(stmt, (c) => visit(c, u));
  }
}

function reach(start) {
  const seen = new Set();
  const todo = [...start];
  while (todo.length) {
    const u = todo.pop();
    if (seen.has(u)) continue;
    seen.add(u);
    const top = fileTop(u);
    if (!seen.has(top) && units.has(top)) todo.push(top);
    for (const e of units.get(u)?.edges ?? []) if (!seen.has(e)) todo.push(e);
  }
  return seen;
}

// ---- The screens ------------------------------------------------------------------------------

function attr(el, name) {
  const a = el.attributes.properties.find((p) => ts.isJsxAttribute(p) && p.name.getText() === name);
  if (!a) return undefined;
  if (!a.initializer) return true;
  if (ts.isStringLiteral(a.initializer)) return a.initializer.text;
  return a.initializer;
}

function tagsIn(node, out = []) {
  const walk = (n) => {
    if ((ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) && ts.isIdentifier(n.tagName)) out.push(n.tagName);
    ts.forEachChild(n, walk);
  };
  walk(node);
  return out;
}

function unitsOfTags(tags) {
  const out = new Set();
  for (const t of tags) {
    let sym = checker.getSymbolAtLocation(t);
    if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
    for (const d of sym?.declarations ?? []) if (isUi(d.getSourceFile())) out.add(unitOf(d));
  }
  return out;
}

const screens = [];
function routesOf(file, prefix) {
  const sf = program.getSourceFile(path.join(hub, file));
  const walk = (n, base) => {
    let next = base;
    const el = ts.isJsxElement(n) ? n.openingElement : ts.isJsxSelfClosingElement(n) ? n : null;
    if (el && el.tagName.getText() === 'Route') {
      const p = attr(el, 'path');
      const index = attr(el, 'index');
      const full = typeof p === 'string' ? (p.startsWith('/') ? p : `${base.replace(/\/$/, '')}/${p}`) : index ? `${base} (index)` : base;
      const element = attr(el, 'element');
      if (element && typeof element !== 'string' && typeof element !== 'boolean') {
        const roots = unitsOfTags(tagsIn(element));
        if (roots.size) screens.push({ route: full, roots, from: unitOf(el).split('#')[1] });
      }
      if (typeof p === 'string') next = full;
    }
    ts.forEachChild(n, (c) => walk(c, next));
  };
  walk(sf, prefix);
}
routesOf('src/app/App.tsx', '');
routesOf('src/pages/Project.tsx', '/w/:workspaceId/p/:projectId');

// The Settings page's tabs: `{tab === 'members' && <Members />}`.
{
  const sf = program.getSourceFile(path.join(hub, 'src/pages/Settings.tsx'));
  const walk = (n) => {
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      const tab = /tab === '([a-z-]+)'/.exec(n.left.getText())?.[1];
      const roots = tab ? unitsOfTags(tagsIn(n.right)) : new Set();
      if (roots.size) screens.push({ route: `/w/:workspaceId/settings/${tab}`, roots, from: 'Settings' });
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
}

// The shell around every workspace page draws its sidebar and dialogs, whatever the page.
const shellUnits = reach(['src/shell/Shell.tsx#Shell']);

function callsOf(roots, exclude) {
  const calls = new Map();
  const http = new Set();
  for (const u of reach(roots)) {
    if (exclude?.has(u)) continue;
    for (const [p, k] of units.get(u)?.calls ?? []) calls.set(p, k);
    for (const h of units.get(u)?.http ?? []) http.add(h);
  }
  return { calls, http };
}

const results = screens.map((s) => {
  const isShell = s.route === '/w/:workspaceId';
  const inShell = s.route.startsWith('/w/:workspaceId') && !isShell;
  const { calls, http } = callsOf(s.roots, inShell ? shellUnits : null);
  const missing = columns.map((c) => [...calls].filter(([p]) => !c.reg.has(p)).sort());
  return { route: isShell ? '/w/:workspaceId (shell: sidebar, palette, dialogs)' : s.route, from: s.from, roots: [...s.roots], calls: Object.fromEntries([...calls].sort()), http: [...http].sort(), missing };
});

// Every function the UI names anywhere.
const allCalls = new Map();
for (const v of units.values()) for (const [p, k] of v.calls) allCalls.set(p, k);
const kindDiffers = [];
for (const [p, k] of allCalls) for (const c of columns) if (c.reg.has(p) && c.reg.get(p) !== k) kindDiffers.push(`${p}: the UI calls a ${k}, ${c.name} registers a ${c.reg.get(p)}`);

// ---- Output -----------------------------------------------------------------------------------

const last = columns.length - 1;
const short = (kind) => ({ query: 'q', mutation: 'm', action: 'a' })[kind];
const lines = [];
lines.push(`# Screens and the core's registry`, '');
lines.push(`Registries: ${columns.map((c) => `${c.name} (${c.reg.size} functions)`).join(', ')}. The UI names ${allCalls.size} functions.`, '');
if (kindDiffers.length) lines.push('Kind mismatches:', ...kindDiffers.map((d) => `- ${d}`), '');
lines.push(`| screen | in | calls | unregistered on ${columns[last].name} (q query, m mutation, a action) | ${columns.slice(0, last).map((c) => `missing on ${c.name}`).join(' | ')} |`);
lines.push(`|---|---|---|---|${columns.slice(0, last).map(() => '---|').join('')}`);
for (const r of results) {
  const now = r.missing[last].map(([p, k]) => `${p} (${short(k)})`).join(', ') || 'none';
  lines.push(`| ${r.route} | ${r.from} | ${Object.keys(r.calls).length} | ${now} | ${r.missing.slice(0, last).map((m) => m.length).join(' | ')} |`);
}
lines.push('', `## Every function the UI names that ${columns[last].name} does not register`, '');
const byModule = new Map();
for (const [p, k] of [...allCalls].sort()) {
  if (columns[last].reg.has(p)) continue;
  const m = p.split(':')[0];
  if (!byModule.has(m)) byModule.set(m, []);
  byModule.get(m).push([p, k]);
}
for (const [m, fns] of byModule) {
  const total = fns.reduce((n, [p]) => n + (tsFunctions.get(p)?.lines ?? 0), 0);
  lines.push(`### ${m} (${fns.length}, ~${total} lines of TypeScript in the definitions alone)`);
  for (const [p, k] of fns) {
    const t = tsFunctions.get(p);
    const used = results.filter((r) => p in r.calls).map((r) => r.route);
    lines.push(`- ${p} (${k}) ${t ? `${t.file}:${t.line}, ${t.lines} lines` : '(no TypeScript definition found)'}; screens: ${used.length ? used.join(', ') : 'none (helpers only)'}`);
  }
  lines.push('');
}
if (unknownApi.length) lines.push('Uses of `api` that name no single function:', ...unknownApi.map((u) => `- ${u}`), '');

const text = lines.join('\n');
if (MD) fs.writeFileSync(MD, text);
else console.log(text);
if (JSON_OUT) {
  fs.writeFileSync(
    JSON_OUT,
    JSON.stringify({ columns: columns.map((c) => c.name), screens: results, unregistered: Object.fromEntries(byModule), tsFunctions: Object.fromEntries(tsFunctions) }, null, 2),
  );
}
