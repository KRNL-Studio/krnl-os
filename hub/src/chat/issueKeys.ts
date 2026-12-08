// Issue keys such as WR-12 in chat, comments and descriptions. The text is read here; the core says which keys
// name an issue the reader may see (`issues:keys`), and only those become links.

/** An issue a key names, as `issues:keys` answers. `current` is its key today, when the project's key changed. */
export type IssueRef = {
  key: string;
  current: string;
  issueId: string;
  projectId: string;
  title: string;
  status: string;
};

// Upper case only, as keys are shown, so "covid-19" or a hyphenated word is left alone. Whole words only.
const KEY = /(?<![\w-])([A-Z][A-Z0-9]{0,9}-[1-9]\d{0,8})(?![\w-])/g;
/** Keys asked about per piece of text, the most `issues:keys` reads per call. */
export const KEYS_PER_TEXT = 50;

/** The distinct keys in a text, sorted, so the same set always makes the same request. */
export function keysIn(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(KEY)) {
    found.add(m[1]);
    if (found.size >= KEYS_PER_TEXT) break;
  }
  return [...found].sort();
}

/** A text cut into plain runs and the keys that name a known issue. Other keys stay plain text. */
export function splitKeys(text: string, known: ReadonlyMap<string, IssueRef>): (string | IssueRef)[] {
  if (!known.size) return [text];
  const out: (string | IssueRef)[] = [];
  let last = 0;
  for (const m of text.matchAll(KEY)) {
    const issue = known.get(m[1]);
    if (!issue) continue;
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(issue);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** The link a known key becomes in Markdown, read back by the renderer's `a`. */
export const ISSUE_LINK = 'issue:';

type MdNode = { type: string; value?: string; url?: string; children?: MdNode[] };
// Places where a key is not a reference: code, and text that is already a link.
const LEAVE = new Set(['code', 'inlineCode', 'link', 'linkReference', 'definition', 'html']);

/** A remark plugin that turns known keys in text into `issue:KEY` links, outside code and links. */
export function remarkIssueKeys(known: ReadonlyMap<string, IssueRef>) {
  const walk = (node: MdNode) => {
    if (LEAVE.has(node.type) || !node.children) return;
    node.children = node.children.flatMap((child): MdNode[] => {
      if (child.type !== 'text') {
        walk(child);
        return [child];
      }
      return splitKeys(child.value ?? '', known).map((part) =>
        typeof part === 'string'
          ? { type: 'text', value: part }
          : { type: 'link', url: ISSUE_LINK + part.key, children: [{ type: 'text', value: part.key }] },
      );
    });
  };
  return () => (tree: MdNode) => {
    if (known.size) walk(tree);
  };
}
