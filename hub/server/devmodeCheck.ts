/* What a built dev mode script must not contain (docs/devmode.md, "The overlay is pinned"). */
import ts from 'typescript';

export type Violation = { what: string; at: string };

/** The name a call goes to, looking through parentheses, `(0, eval)` and `window.eval`. */
function calledName(expr: ts.Expression): string | null {
  let e = expr;
  for (;;) {
    if (ts.isParenthesizedExpression(e)) e = e.expression;
    else if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.CommaToken) e = e.right;
    else break;
  }
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  if (ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression)) return e.argumentExpression.text;
  return null;
}

const CODE_FROM_STRING = new Set(['eval', 'Function', 'importScripts']);
const STRING_TIMERS = new Set(['setTimeout', 'setInterval', 'setImmediate']);
const WORKERS = new Set(['Worker', 'SharedWorker', 'Worklet']);

/**
 * Everything in a built overlay that would load or run code other than what is in the file: dynamic
 * `import()`, `eval`, `new Function`, code handed to a timer as a string, `importScripts`, workers,
 * script elements, module syntax. Read from the parsed code, so a name in a string or a comment is not
 * mistaken for a call.
 */
export function forbiddenInBundle(code: string): Violation[] {
  const file = ts.createSourceFile('bundle.js', code, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  const found: Violation[] = [];
  const add = (node: ts.Node, what: string) => {
    const { line, character } = file.getLineAndCharacterOfPosition(node.getStart(file));
    found.push({ what, at: `${line + 1}:${character + 1}` });
  };
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isExportAssignment(node) || (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)))
      add(node, 'module syntax (import or export)');
    else if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) add(node, 'import.meta');
    else if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const callee = node.expression;
      const name = calledName(callee);
      const first = node.arguments?.[0];
      if (ts.isCallExpression(node) && callee.kind === ts.SyntaxKind.ImportKeyword) add(node, 'dynamic import()');
      else if (name && CODE_FROM_STRING.has(name)) add(node, `${ts.isNewExpression(node) ? 'new ' : ''}${name}()`);
      else if (name && WORKERS.has(name)) add(node, `${name}`);
      else if (name === 'register' && ts.isPropertyAccessExpression(callee) && /serviceWorker/.test(callee.expression.getText(file))) add(node, 'a service worker');
      else if (name && STRING_TIMERS.has(name) && first && (ts.isStringLiteralLike(first) || ts.isTemplateExpression(first))) add(node, `${name} with a string`);
      else if (name === 'constructor' && first && ts.isStringLiteralLike(first)) add(node, 'a constructor given code as a string');
      else if ((name === 'createElement' || name === 'createElementNS') && (node.arguments ?? []).some((a) => ts.isStringLiteralLike(a) && /^script$/i.test(a.text)))
        add(node, 'a script element');
      else if (name === 'write' || name === 'writeln') {
        if (ts.isPropertyAccessExpression(callee) && /document$/.test(callee.expression.getText(file))) add(node, `document.${name}()`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

