// The design preview swaps convex/react for sample data. A missing hook or an import
// past the swap runs the real client without its provider.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';
import ts from 'typescript';
import { expect, test } from 'vitest';

const root = join(__dirname, '..');

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return /\.tsx?$/.test(name) ? [relative(root, path).split(sep).join('/')] : [];
  });
}

// Vite replaces the presence implementation itself in the preview.
const inPreview = (path: string) =>
  path !== 'src/backend/presence.ts' && !path.includes('/__tests__/') && !/\.(test|spec)\.tsx?$/.test(path);

function imports(path: string, text: string) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest);
  const found: { path: string; spec: string; name: string; indirect?: boolean }[] = [];
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const { moduleSpecifier } = node;
      if (!moduleSpecifier || !ts.isStringLiteral(moduleSpecifier)) return;
      const spec = moduleSpecifier.text;
      const indirect = ts.isExportDeclaration(node);
      const clause = indirect ? node : node.importClause;
      if (clause?.isTypeOnly) return;
      const bindings = indirect ? node.exportClause : node.importClause?.namedBindings;
      if (!indirect && node.importClause?.name) found.push({ path, spec, name: 'default' });
      if (bindings && (ts.isNamedImports(bindings) || ts.isNamedExports(bindings))) {
        for (const el of bindings.elements) {
          if (!el.isTypeOnly) found.push({ path, spec, name: (el.propertyName ?? el.name).text, indirect });
        }
      } else if (bindings || indirect || !clause) found.push({ path, spec, name: '*' });
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && ts.isStringLiteralLike(node.arguments[0])) {
      found.push({ path, spec: node.arguments[0].text, name: '*' });
    } else ts.forEachChild(node, visit);
  }
  visit(source);
  return found;
}

const used = files(join(root, 'src'))
  .filter(inPreview)
  .flatMap((path) => {
    const text = readFileSync(join(root, path), 'utf8');
    return text.includes('react') ? imports(path, text) : [];
  });

test('every value the app takes from convex/react is in the preview stand-in', () => {
  const stand = readFileSync(join(root, 'preview/convex-react.tsx'), 'utf8');
  const exported = new Set([...stand.matchAll(/export (?:const|function|class) (\w+)/g)].map((m) => m[1]));
  expect(used.filter(({ spec, name }) => spec === 'convex/react' && !exported.has(name))).toEqual([]);
});

function bypassesPreview({ path, spec, name, indirect }: ReturnType<typeof imports>[number]) {
  if (!spec.startsWith('.') && !spec.startsWith('@/')) return false;
  const target = spec.startsWith('@/') ? posix.join('src', spec.slice(2)) : posix.join(posix.dirname(path), spec);
  if (target.replace(/\.[jt]sx?$/, '') !== 'src/backend/react') return false;
  // Only the desktop home's provider needs the real client.
  return indirect || path !== 'src/homes/HomesRoot.tsx' || name !== 'ConvexProviderWithAuth';
}

test('the app reaches the backend hooks through convex/react, so the preview can swap them', () => {
  expect(used.filter(bypassesPreview)).toEqual([]);
});

test('the guard follows relative and aliased imports and exempts only the desktop provider', () => {
  for (const spec of ['../backend/react.js', '../backend/./react', '@/backend/react.tsx']) {
    const text = `import { ConvexProviderWithAuth, useQuery as read } from "${spec}"`;
    expect(
      imports('src/homes/HomesRoot.tsx', text)
        .filter(bypassesPreview)
        .map((i) => i.name),
    ).toEqual(['useQuery']);
    expect(imports('src/pages/Page.tsx', text).filter(bypassesPreview)).toHaveLength(2);
  }
  expect(['src/foo.test.ts', 'src/foo.test.tsx', 'src/__tests__/hooks.ts'].filter(inPreview)).toEqual([]);
});

test('the guard finds re-exports and literal imports inside functions', () => {
  const text = `
    export { useQuery as read } from '../backend/react.js';
    export const hooks = () => import('../backend/./react');
    export type { Client } from '../backend/react';
  `;
  expect(imports('src/pages/Page.tsx', text).filter(bypassesPreview).map((i) => i.spec)).toEqual([
    '../backend/react.js',
    '../backend/./react',
  ]);
});
