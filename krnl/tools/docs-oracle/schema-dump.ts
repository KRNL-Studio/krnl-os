import { documentSchema } from '../../../hub/convex/lib/document';
const s = documentSchema();
const nodes: unknown[] = [];
s.spec.nodes.forEach((name, spec) => {
  const t = s.nodes[name];
  nodes.push({
    name,
    content: spec.content ?? '',
    group: spec.group ?? '',
    inline: !!spec.inline,
    atom: !!spec.atom,
    marks: spec.marks ?? null,
    attrs: Object.entries(spec.attrs ?? {}).map(([k, a]: [string, any]) => ({ name: k, default: a.default, hasDefault: 'default' in a, validate: typeof a.validate === 'string' ? a.validate : a.validate ? 'fn' : null })),
    isBlock: t.isBlock, isText: t.isText, isTextblock: t.isTextblock, inlineContent: t.inlineContent,
  });
});
const marks: unknown[] = [];
s.spec.marks.forEach((name, spec) => {
  marks.push({ name, excludes: spec.excludes ?? null, inclusive: spec.inclusive ?? null, attrs: Object.entries(spec.attrs ?? {}).map(([k, a]: [string, any]) => ({ name: k, default: a.default, hasDefault: 'default' in a })) });
});
console.log(JSON.stringify({ topNode: s.spec.topNode ?? 'doc', nodes, marks }, null, 1));
