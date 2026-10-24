// Finds the places a script turns a string into markup or code on the page (innerHTML and its kin), and
// says whether the string is a literal. Used by tests/devmode-bundle.test.ts: the dev mode overlay runs
// inside other people's apps, and what the frame sends it is data, never markup.
import ts from 'typescript';

export type Sink = {
  /** The sink: `innerHTML`, `insertAdjacentHTML()`, `document.write()` … */
  sink: string;
  /** `file:line` */
  at: string;
  /** The value written, as source. */
  value: string;
  /** Whether the value written is fixed in the source. False when it could hold anything, and for attributes that are code whatever they hold. */
  literal: boolean;
};

/** Properties that parse a string as markup when assigned. */
const ASSIGNED = new Set(['innerHTML', 'outerHTML', 'srcdoc']);
/** Methods that parse a string as markup, and which argument holds it. */
const CALLED: Record<string, number> = { insertAdjacentHTML: 1, write: 0, writeln: 0, setHTMLUnsafe: 0, createContextualFragment: 0 };

function isLiteralType(t: ts.Type): boolean {
  if (t.isStringLiteral() || t.isNumberLiteral()) return true;
  if (t.flags & (ts.TypeFlags.BooleanLiteral | ts.TypeFlags.Null | ts.TypeFlags.Undefined)) return true;
  return t.isUnion() && t.types.every(isLiteralType);
}

/** A string that is fixed in the source: literals, templates and sums of them, and names whose type says
 *  they hold one of a few literals (a `const` holding a literal, or a choice between two). */
export function isFixedString(e: ts.Expression, checker?: ts.TypeChecker): boolean {
  if (ts.isStringLiteralLike(e) || ts.isNumericLiteral(e)) return true;
  if (ts.isTemplateExpression(e)) return e.templateSpans.every((span) => isFixedString(span.expression, checker));
  if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isSatisfiesExpression(e)) return isFixedString(e.expression, checker);
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) return isFixedString(e.left, checker) && isFixedString(e.right, checker);
  if (ts.isConditionalExpression(e)) return isFixedString(e.whenTrue, checker) && isFixedString(e.whenFalse, checker);
  // A name or a property whose declared type is a literal: `const CSS = '…'`, `cond ? 'Option' : 'Alt'`.
  if (checker && (ts.isIdentifier(e) || ts.isPropertyAccessExpression(e))) return isLiteralType(checker.getTypeAtLocation(e));
  return false;
}

/** Every sink in a source file, and whether the value written is fixed. Without a checker only literals and sums of literals are. */
export function sinksIn(file: ts.SourceFile, checker?: ts.TypeChecker): Sink[] {
  const out: Sink[] = [];
  const where = (n: ts.Node) => `${file.fileName.replace(/^.*\/node_modules\//, 'node_modules/').replace(/^.*\/hub\//, '')}:${file.getLineAndCharacterOfPosition(n.getStart(file)).line + 1}`;
  const add = (node: ts.Node, sink: string, value: ts.Expression | undefined) =>
    out.push({ sink, at: where(node), value: value?.getText(file) ?? '', literal: !!value && isFixedString(value, checker) });
  const visit = (node: ts.Node) => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const left = node.left;
      const name = ts.isPropertyAccessExpression(left) ? left.name.text : ts.isElementAccessExpression(left) && ts.isStringLiteralLike(left.argumentExpression) ? left.argumentExpression.text : null;
      if (name && ASSIGNED.has(name)) add(node, name, node.right);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression) ? callee.argumentExpression.text : null;
      if (name && Object.hasOwn(CALLED, name)) {
        // `write` is only markup on a document; other things have a write too.
        const onDocument = ts.isPropertyAccessExpression(callee) && /document$/.test(callee.expression.getText(file));
        if (onDocument || (name !== 'write' && name !== 'writeln')) add(node, `${name}()`, node.arguments[CALLED[name]]);
      } else if (name === 'setAttribute' && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0]) && /^(on|srcdoc$)/i.test(node.arguments[0].text)) {
        // An event handler or a document given as an attribute is code, whatever it holds.
        add(node, `setAttribute(${node.arguments[0].text})`, undefined);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}
