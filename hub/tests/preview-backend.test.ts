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
  return source.statements.flatMap((node) => {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) return [];
    const clause = node.importClause;
    if (clause?.isTypeOnly) return [];
    const spec = node.moduleSpecifier.text;
    const bindings = clause?.namedBindings;
    const names =
      bindings && ts.isNamedImports(bindings)
        ? bindings.elements.filter((e) => !e.isTypeOnly).map((e) => (e.propertyName ?? e.name).text)
        : ['*'];
    if (clause?.name) names.push('default');
    return names.map((name) => ({ path, spec, name }));
  });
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

function bypassesPreview({ path, spec, name }: { path: string; spec: string; name: string }) {
  if (!spec.startsWith('.') && !spec.startsWith('@/')) return false;
  const target = spec.startsWith('@/') ? posix.join('src', spec.slice(2)) : posix.join(posix.dirname(path), spec);
  if (target.replace(/\.[jt]sx?$/, '') !== 'src/backend/react') return false;
  // Only the desktop home's provider needs the real client.
  return path !== 'src/homes/HomesRoot.tsx' || name !== 'ConvexProviderWithAuth';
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
