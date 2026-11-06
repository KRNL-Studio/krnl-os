// The shape of a document's Yjs data, for comparing what yrs writes with what y-prosemirror writes.
// Keys are sorted; an undefined attribute is {"$undefined": true}.
import * as Y from 'yjs';

const value = (v: unknown): unknown => {
  if (v === undefined) return { $undefined: true };
  if (Array.isArray(v)) return v.map(value);
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, value((v as Record<string, unknown>)[k])]),
    );
  }
  return v;
};

const dump = (t: unknown): unknown => {
  if (t instanceof Y.XmlText) {
    return { text: t.toDelta().map((d: any) => ({ insert: d.insert, attributes: value(d.attributes ?? {}) })) };
  }
  if (t instanceof Y.XmlElement) {
    return { name: t.nodeName, attrs: value(t.getAttributes()), children: t.toArray().map(dump) };
  }
  return { unknown: String(t) };
};

export const dumpFragment = (f: Y.XmlFragment) => f.toArray().map(dump);
