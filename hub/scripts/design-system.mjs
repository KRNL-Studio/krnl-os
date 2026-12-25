import ts from 'typescript';
import postcss from 'postcss';
import names from 'color-name';

// Paths relative to src. Only token blocks in the stylesheet and literal
// colours in the shipped data define the theme.
const tokenSources = { stylesheet: 'index.css', themes: 'theme/builtins.ts' };

// These surfaces do not inherit the app theme. A directory ends in a slash.
const independent = {
  'pages/Landing.tsx': 'Public site with its own palette and display type',
  'pages/landing/': 'Sections and stylesheet of the public site',
  'releases/logos.tsx': 'Third-party artwork in release notes',
  'devmode/embed/overlay.ts': 'Toolbar in a shadow root on another site',
  'devmode/embed/panel.ts': 'Test panel inside that toolbar',
  'devmode/embed/frame.ts': 'Approval frame for the embedded toolbar',
};

export const advice = {
  literal: 'Choose a semantic colour from src/index.css.',
  palette: 'Use a semantic utility such as bg-card or text-foreground.',
  arbitrary: 'Use a colour, type, radius, shadow or layer utility from the theme.',
  spacing: 'Use the equivalent spacing or height step, for example gap-2 or h-8.',
  inline: 'Use a token utility or var(--token) in the style.',
  layout: 'Use the spacing scale. Register measured geometry in design-data.json.',
  control: 'Use Button, Input, Select or Textarea from components/ui.',
  leading:
    'Leave the line height to the text size, or use one of the names in src/index.css: var(--leading-tight), leading-tight.',
};

const palette =
  /(?<![\w-])(?:bg|text|border(?:-[trblxyse])?|divide|ring(?:-offset)?|outline|decoration|shadow|inset-shadow|inset-ring|drop-shadow|fill|stroke|accent|caret|from|via|to|placeholder)-(?:white|black|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|mauve|olive|mist|taupe)-(?:50|[1-9]00|950))(?![\w-])/g;
const arbitrary = /(?<![\w-])-?([a-z][a-z-]*)-\[([^\s\]]+)\]|\[([a-z-]+):([^\s\]]+)\]/g;
const paint =
  /^(?:bg|background|text|color|font-size|rounded(?:-[a-z]+)?|(?:border|divide|ring|outline)(?:-[a-z]+)?|.*-color|.*-radius|(?:box-|inset-|drop-|text-)?shadow|decoration|fill|stroke|accent|caret|from|via|to|placeholder|z|z-index)$/;
const space =
  /^(?:[pm][trblxyse]?|space-[xy]|gap(?:-[xy])?|(?:min-|max-)?(?:[hw]|height|width)|size|(?:padding|margin)(?:-[a-z]+)?|(?:row|column)-gap|inset(?:-[xy])?|top|bottom|left|right|start|end)$/;
// A line height is a name, a control's own height, or a text size that keeps its line as the words shrink.
// Left out, it follows the text size, which is what most text wants.
const namedLine = String.raw`var\(--(?:leading|h|text)-[\w-]+\)`;
const lineHeight = new RegExp(`^(?:inherit|${namedLine})$`);
const fontLine = new RegExp(`^inherit$|/\\s*${namedLine}`);
const leading =
  /(?<![\w-])(?:leading-(?:\d[\w.]*|px|loose|\[[^\s\]]*\]|\((?!--(?:leading|h|text)-)[^\s)]*\))|text-(?:\d?x[sl]|sm|md|base|lg|\[[^\s\]]*\])\/[^\s'"]+|\[line-height:[^\s\]]*\])/g;
const literal = /#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})\b|(?<![\w-])(?:rgba?|hsla?|oklch|oklab|hwb|lab|lch)\(/gi;
const named = new RegExp('(?<![\\w-])(?:' + Object.keys(names).join('|') + ')(?![\\w-])', 'gi');

function hasStep(value) {
  const match = /^-?(\d*\.?\d+)(px|rem)$/.exec(value);
  if (!match) return value === '0';
  const px = Number(match[1]) * (match[2] === 'rem' ? 16 : 1);
  return px === 1 || px % 2 === 0;
}

export function scan(file, source) {
  if (Object.keys(independent).some((path) => (path.endsWith('/') ? file.startsWith(path) : file === path))) return [];
  const findings = [];
  const report = (line, rule, value) => {
    if (rule === 'literal' && file === tokenSources.themes) return;
    findings.push({ file, line, rule, value });
  };
  function check(text, start, css = false, template) {
    const at = (m) => start + text.slice(0, m.index).split('\n').length - 1;
    for (const m of text.matchAll(literal)) {
      const value = m[0].startsWith('#') ? m[0] : (template ?? text.slice(m.index).split(';')[0]);
      report(at(m), 'literal', value);
    }
    for (const m of text.matchAll(named)) {
      if (
        css ||
        text.trim() === m[0] ||
        /\b(?:solid|dashed|dotted|double|inset|outset|[\d.]+px)\s+$/i.test(text.slice(0, m.index)) ||
        /(?:[:=(,]|\[)\s*['"]?$/.test(text.slice(0, m.index))
      )
        report(at(m), 'literal', m[0]);
    }
    if (!file.startsWith('components/ui/')) {
      for (const m of text.matchAll(/<(button|input|textarea|select)\b[^>]*\s(?:style|class)=/gi))
        report(at(m), 'control', m[1]);
    }
    for (const m of text.matchAll(palette)) report(at(m), 'palette', m[0]);
    for (const m of css ? [] : text.matchAll(leading)) report(at(m), 'leading', m[0]);
    for (const m of text.matchAll(arbitrary)) {
      const key = m[1] ?? m[3];
      const value = m[2] ?? m[4];
      const lineWidth = /^(border|outline|stroke|ring)$/.test(key) && /^[.\d]+(?:px|rem)?$/.test(value);
      if (paint.test(key) && !lineWidth) report(at(m), 'arbitrary', m[0]);
      if (space.test(key) && hasStep(value)) report(at(m), 'spacing', m[0]);
    }
  }

  if (file.endsWith('.css')) {
    const root = postcss.parse(source);
    root.walkDecls((decl) => {
      const parent = decl.parent;
      const fits =
        decl.prop === 'font'
          ? fontLine
          : decl.prop === 'line-height' || decl.prop.endsWith('--line-height')
            ? lineHeight
            : undefined;
      if (fits && !fits.test(decl.value.trim()))
        report(decl.source.start.line, 'leading', `${decl.prop}: ${decl.value}`);
      if (
        file === tokenSources.stylesheet &&
        decl.prop.startsWith('--') &&
        (parent.name === 'theme' || [':root', '.dark'].includes(parent.selector))
      )
        return;
      check(decl.value, decl.source.start.line, true);
    });
    root.walkAtRules('apply', (rule) => check(rule.params, rule.source.start.line));
    return findings;
  }

  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  // Resolve local style objects within their block. Two components may both call theirs "style".
  const declarations = new Map();
  function collect(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const scope = ts.findAncestor(node, (parent) => ts.isBlock(parent) || ts.isSourceFile(parent));
      if (!declarations.has(scope)) declarations.set(scope, new Map());
      declarations.get(scope).set(node.name.text, node.initializer);
    }
    ts.forEachChild(node, collect);
  }
  collect(tree);
  const seen = new Set();
  const line = (node) => tree.getLineAndCharacterOfPosition(node.getStart()).line + 1;
  function style(node) {
    if (!node || seen.has(node)) return;
    seen.add(node);
    if (ts.isIdentifier(node)) {
      const scope = ts.findAncestor(node, (parent) => declarations.get(parent)?.has(node.text));
      if (scope) style(declarations.get(scope).get(node.text));
      return;
    }
    if (ts.isConditionalExpression(node)) {
      style(node.whenTrue);
      style(node.whenFalse);
    }
    if (ts.isBinaryExpression(node)) {
      style(node.left);
      style(node.right);
    }
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node))
      style(node.expression);
    if (!ts.isObjectLiteralExpression(node)) return;
    for (const prop of node.properties) {
      if (ts.isSpreadAssignment(prop)) style(prop.expression);
      if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) continue;
      const key = ts.isComputedPropertyName(prop.name) ? prop.name.expression.text : prop.name.text;
      const value = prop.initializer ?? prop.name;
      if (
        ts.isStringLiteralLike(value) &&
        /^(?:var\(--[\w-]+\)|inherit|transparent|currentColor|none)$/.test(value.text)
      )
        continue;
      if (key === 'lineHeight') report(line(prop), 'leading', prop.getText());
      if (/^(?:color|background|.*Color|fill|stroke|fontSize|border.*Radius)$/.test(key))
        report(line(prop), 'inline', prop.getText());
      if (/^(?:(?:min|max)?[Ww]idth|(?:min|max)?[Hh]eight|top|bottom|left|right|margin\w*|padding\w*|gap)$/.test(key)) {
        report(line(prop), 'layout', prop.getText());
      }
    }
  }
  function inspectProps(tag, attrs, node) {
    if (
      !file.startsWith('components/ui/') &&
      /^(button|input|textarea|select)$/.test(tag) &&
      attrs.some((a) => ['className', 'style', 'class'].includes(a.name?.text))
    )
      report(line(node), 'control', tag);
    for (const attr of attrs) {
      if (attr.name?.text === 'style' && attr.initializer) {
        style(ts.isJsxExpression(attr.initializer) ? attr.initializer.expression : attr.initializer);
      }
    }
  }
  function visit(node) {
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
      if (!ts.isLiteralTypeNode(node.parent)) {
        const template = ts.isTemplateHead(node) ? node.parent.getText() : undefined;
        check(node.text, line(node), false, template);
      }
    }
    if (ts.isCallExpression(node) && /^(?:React\.)?createElement$/.test(node.expression.getText())) {
      const [tag, props] = node.arguments;
      if (props && ts.isObjectLiteralExpression(props))
        inspectProps(ts.isStringLiteral(tag) ? tag.text : '', props.properties, node);
    }
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText();
      const attrs = node.attributes.properties.flatMap((attr) =>
        ts.isJsxSpreadAttribute(attr) && ts.isObjectLiteralExpression(attr.expression)
          ? [...attr.expression.properties]
          : [attr],
      );
      inspectProps(tag, attrs, node);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return findings;
}

// Each entry covers one occurrence of each exact expression. A second use needs its own review.
export function audit(findings, data) {
  const remaining = findings.slice();
  const errors = [];
  for (const { file, rule, reason, values } of data) {
    if (!['layout', 'inline', 'literal'].includes(rule) || !reason?.trim() || !values?.length) {
      errors.push(`Invalid design data in ${file}. Give the exact values, rule and reason.`);
      continue;
    }
    for (const value of values) {
      const i = remaining.findIndex((f) => f.file === file && f.rule === rule && f.value === value);
      if (i === -1) errors.push(`Remove unused design data from design-data.json: ${file} ${value}`);
      else remaining.splice(i, 1);
    }
  }
  const counts = {};
  for (const { file, rule } of remaining) {
    const row = (counts[file] ??= {});
    row[rule] = (row[rule] ?? 0) + 1;
  }
  return { counts, remaining, errors, escaped: findings.length - remaining.length };
}

export function ratchet({ counts, remaining, errors }, baseline, previous, { name = 'design', prefix = 'src/', hints = advice } = {}) {
  const problems = [...errors];
  for (const [file, row] of Object.entries(baseline)) {
    if (!Object.keys(row).length) problems.push(`Remove the empty baseline for ${file}.`);
    for (const [rule, count] of Object.entries(row)) {
      const actual = counts[file]?.[rule] ?? 0;
      if (!Number.isSafeInteger(count) || count <= 0 || count > actual)
        problems.push(`Lower ${file} ${rule} in ${name}-baseline.json to ${actual} (remove zero entries).`);
      if (previous && count > (previous[file]?.[rule] ?? 0))
        problems.push(`${file} ${rule}: the baseline may only shrink. ${hints[rule]}`);
    }
  }
  for (const { file, line, rule, value } of remaining) {
    if (counts[file][rule] > (baseline[file]?.[rule] ?? 0))
      problems.push(`${prefix}${file}:${line} [${rule}] ${value}. ${hints[rule]}`);
  }
  return problems;
}
