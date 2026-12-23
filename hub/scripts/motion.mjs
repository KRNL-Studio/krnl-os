import postcss from 'postcss';
import ts from 'typescript';

export const hints = {
  transition: 'Use opacity or transform instead of animating layout.',
  duration: 'Use a --dur-* token.',
  blur: 'Use an opaque surface.',
  loop: 'Use a shared component with a still state.',
  scroll: 'Use reveal() from src/lib/reveal.ts.',
};

const approved = {
  'animate-spin': 'src/components/WorkingIcon.tsx',
  'animate-pulse': 'src/homes/HomeBadge.tsx',
  'animate-caret-blink': 'src/components/ui/input-otp.tsx',
};
const layout =
  /^(?:(?:min-|max-)?(?:width|height)|top|left|right|bottom|(?:margin|padding)(?:-[a-z-]+)?|grid-template-rows)$/i;

export function scan(file, source) {
  const findings = [];
  const report = (line, rule, value) => findings.push({ file, line, rule, value });
  function classes(text, line) {
    for (const [value, list] of text.matchAll(
      /(?<![\w-])(?:transition-\[([^\]]+)\]|duration-\d+|backdrop-blur|animate-(?:spin|pulse|caret-blink))(?!\w)/g,
    )) {
      if (list) {
        if (list.split(',').some((p) => layout.test(p.trim()))) report(line, 'transition', value);
      } else if (value.startsWith('duration-')) {
        if (value !== 'duration-0') report(line, 'duration', value);
      } else if (value === 'backdrop-blur') report(line, 'blur', value);
      else if (approved[value] !== file) report(line, 'loop', value);
    }
  }
  if (file.endsWith('.css')) {
    const css = postcss.parse(source, { from: file });
    css.walkAtRules('apply', (rule) => classes(rule.params, rule.source.start.line));
    css.walkDecls(/^transition(?:-property)?$/i, (decl) => {
      for (const part of postcss.list.comma(decl.value)) {
        if (postcss.list.space(part).some((word) => layout.test(word)))
          report(decl.source.start.line, 'transition', part);
      }
    });
  } else {
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const line = (node) => tree.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    function visit(node) {
      if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) classes(node.text, line(node));
      if (ts.isCallExpression(node)) {
        const fn = node.expression;
        const name = ts.isElementAccessExpression(fn) ? fn.argumentExpression.text : (fn.name?.text ?? fn.text);
        // An editor's transaction has one too. It keeps the caret in sight and moves no focus.
        const edit = () => !node.arguments.length && /\btr\b/.test(fn.expression.getText());
        if (name === 'scrollIntoView' && !edit()) report(line(node), 'scroll', fn.getText());
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
  }
  return findings;
}
