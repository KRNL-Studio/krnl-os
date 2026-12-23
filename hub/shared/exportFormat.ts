// How an export is laid out, for the server that makes its pages and the browser that zips them.
// Nothing here reads data or decides who may see it: it only names files and writes text.

export type ExportFile = { path: string; text: string };

/** What the server says about an export before the first page. */
export type ExportPlan = {
  scope: 'workspace' | 'personal';
  /** The workspace's name; for a personal export, the person's. */
  name: string;
  /** Who asked, by the name the app shows. */
  by: string;
  /** Tables in the order they are exported. */
  tables: string[];
  /** Tables left out, and why. */
  skipped: { table: string; why: string }[];
  /** Fields removed from every row of a table. */
  removed: { table: string; fields: string[] }[];
};

const SLUG_MAX = 60;

/** A name safe to use in a file path on any system: lower case letters, digits and hyphens. */
export function slug(text: string, fallback = 'untitled') {
  const clean = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX)
    .replace(/-+$/g, '');
  return clean || fallback;
}

/** The end of an id: enough to tell two pages with the same title apart. */
export const shortId = (id: string) => id.slice(-8);

/** A file name from a person's own, without anything that would climb out of its folder. */
export function safeName(name: string) {
  const clean = Array.from(name)
    .map((c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 || '/\\:*?"<>|'.includes(c) ? '_' : c))
    .join('')
    .replace(/^\.+/, '_')
    .trim()
    .slice(0, 120);
  return clean || 'file';
}

/** Where an attachment goes in the ZIP. The id comes first, so two files with one name never meet. */
export const attachmentPath = (storageId: string, name: string) => `files/${storageId}-${safeName(name)}`;

const pad = (n: number) => String(n).padStart(2, '0');
/** 2026-10-03 14:22 UTC */
export function stamp(ms: number) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}
/** 2026-10 */
export const monthOf = (ms: number) => new Date(ms).toISOString().slice(0, 7);

type Front = Record<string, string | number | boolean | string[] | undefined>;
/** A block of YAML front matter. Every string is quoted, so a title with a colon in it stays a title. */
export function frontMatter(fields: Front) {
  const lines = Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== '' && !(Array.isArray(v) && !v.length))
    .map(
      ([k, v]) => `${k}: ${Array.isArray(v) ? `[${v.map((x) => JSON.stringify(x)).join(', ')}]` : JSON.stringify(v)}`,
    );
  return `---\n${lines.join('\n')}\n---\n`;
}

export type DocMeta = {
  project?: string;
  folder?: string;
  updatedBy?: string;
  docType?: string;
  status?: string;
  tags?: string[];
  archived?: boolean;
};

/** Where a page goes, and its text. A project's pages share a folder named by its key. */
export function docFile(
  doc: { _id: string; title: string; markdown: string; updatedAt: number },
  meta: DocMeta,
): ExportFile {
  const head = frontMatter({
    title: doc.title,
    id: doc._id,
    project: meta.project,
    folder: meta.folder,
    type: meta.docType,
    status: meta.status,
    tags: meta.tags,
    updated: new Date(doc.updatedAt).toISOString(),
    updatedBy: meta.updatedBy,
    archived: meta.archived || undefined,
  });
  const body = doc.markdown.trim();
  const title =
    body.split('\n', 1)[0]?.trim() === `# ${doc.title.trim()}` ? '' : `# ${doc.title.trim() || 'Untitled'}\n\n`;
  return {
    path: `docs/${meta.project ?? 'workspace'}/${slug(doc.title)}-${shortId(doc._id)}.md`,
    text: `${head}\n${title}${body}\n`,
  };
}

const PRIORITY = ['None', 'Urgent', 'High', 'Medium', 'Low'];

export type IssueMeta = {
  key: string;
  project?: string;
  assignee?: string;
  creator?: string;
  comments: { author: string; at: number; kind: 'comment' | 'change'; body: string }[];
  /** More activity than was written out. */
  more?: boolean;
};

export function issueFile(
  issue: {
    _id: string;
    title: string;
    description?: string;
    status: string;
    priority: number;
    labels: string[];
    dueDate?: string;
    completedAt?: number;
    _creationTime: number;
    createdAt?: number;
  },
  meta: IssueMeta,
): ExportFile {
  const head = frontMatter({
    key: meta.key,
    id: issue._id,
    project: meta.project,
    status: issue.status,
    priority: PRIORITY[issue.priority] ?? String(issue.priority),
    assignee: meta.assignee,
    creator: meta.creator,
    labels: issue.labels,
    due: issue.dueDate,
    created: new Date(issue.createdAt ?? issue._creationTime).toISOString(),
    completed: issue.completedAt ? new Date(issue.completedAt).toISOString() : undefined,
  });
  const activity = meta.comments.map((c) =>
    c.kind === 'comment'
      ? `**${c.author}** commented on ${stamp(c.at)}\n\n${c.body.trim()}\n`
      : `*${c.author}, ${stamp(c.at)}: ${c.body.trim()}*\n`,
  );
  const more = meta.more ? '\nThere is more activity than fits here. It is all in tables/issueActivity.json.\n' : '';
  return {
    path: `issues/${meta.key}.md`,
    text:
      `${head}\n# ${meta.key} ${issue.title.trim()}\n\n${issue.description?.trim() ?? ''}\n` +
      (activity.length ? `\n## Activity\n\n${activity.join('\n')}${more}` : ''),
  };
}

export type MessageMeta = {
  author: string;
  /** The folder path of the channel: its project's key (or "workspace"), then its name. */
  channelDir: string;
  /** For a reply, who it answers and when. */
  replyTo?: { author: string; at: number };
};

/** A reply can match only a root from its own workspace and channel. */
export async function messageThreadKey(workspaceId: string, channelId: string, id: string) {
  const bytes = new TextEncoder().encode(`${workspaceId}\n${channelId}\n${id}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** One message as a block of a channel's month file. */
export function messageBlock(
  m: { _id: string; body: string; kind: string; createdAt?: number; _creationTime: number },
  meta: MessageMeta,
): ExportFile {
  const at = m.createdAt ?? m._creationTime;
  const kind = m.kind === 'note' ? '' : ` · ${m.kind}`;
  const reply = meta.replyTo ? `↳ ` : '';
  const to = meta.replyTo ? ` · replying to ${meta.replyTo.author}, ${stamp(meta.replyTo.at)}` : '';
  return {
    path: `channels/${meta.channelDir}/${monthOf(at)}.md`,
    text: `${reply}**${meta.author}** · ${stamp(at)}${kind}${to}\n\n${m.body.trim()}\n\n`,
  };
}

/* ------------------------------------------------------------------ README */

const LAYOUT_WORKSPACE = [
  '- `tables/<table>.json`: the rows of one table, as the app stores them, in a JSON array. Ids are the',
  "  app's own, so a row's `workspaceId`, `projectId` and the like point at rows in the other files.",
  '- `docs/<project key>/<title>-<id>.md`: a page as Markdown, with its details at the top. Pages that',
  '  belong to the whole workspace are under `docs/workspace/`.',
  '- `issues/<KEY-n>.md`: an issue with its description and its comments and changes.',
  '- `channels/<project key>/<channel>/<year-month>.md`: what was said in a channel, one file a month.',
  '- `files/<id>-<name>`: attachments. A row of `docMedia`, `issueMedia` or `boardMedia` names the file by',
  '  its `storageId`, and the file name starts with it.',
];

const LAYOUT_PERSONAL = [
  '- `tables/<table>.json`: the rows of one table, as the app stores them, in a JSON array.',
  '  `users` is your profile, `members` your place in each workspace, `workspaces` those workspaces, and',
  '  `messages`, `issueActivity` and `databaseComments` what you wrote there. The History tables are',
  '  your imported transcripts, decisions and open items.',
];

export function readme(
  plan: ExportPlan,
  done: { exportedAt: number; counts: Record<string, number>; warnings: string[] },
) {
  const workspace = plan.scope === 'workspace';
  const lines = [
    workspace ? `# ${plan.name}: workspace export` : `# ${plan.name}: your data`,
    '',
    `Exported from KRNL OS on ${stamp(done.exportedAt)} by ${plan.by}.`,
    '',
    '## What is in it',
    '',
    ...(workspace ? LAYOUT_WORKSPACE : LAYOUT_PERSONAL),
    '',
    workspace
      ? 'Only what the person who exported it can read in the app is here, and nothing that is a secret.'
      : 'Only what you can read in the app is here, and nothing that is a secret.',
    ...(workspace
      ? []
      : ['Messages and comments are those you wrote in workspaces you are in now, in places you can still open.']),
    'The export is taken page by page while the app is in use, so a change made meanwhile may be in it',
    'in part, or not at all.',
    '',
    '## Rows per table',
    '',
    ...plan.tables.map((t) => `- ${t}: ${done.counts[t] ?? 0}`),
    '',
    '## Fields that are never exported',
    '',
    'Keys, codes, hashes and sealed credentials are removed from every row before it leaves the server:',
    '',
    ...(plan.removed.length ? plan.removed.map((r) => `- ${r.table}: ${r.fields.join(', ')}`) : ['- none']),
    '',
    ...(plan.skipped.length ? ['## Tables left out', '', ...plan.skipped.map((s) => `- ${s.table}: ${s.why}`)] : []),
  ];
  if (done.warnings.length) lines.push('', '## Not exported', '', ...done.warnings.map((w) => `- ${w}`));
  return `${lines.join('\n')}\n`;
}
