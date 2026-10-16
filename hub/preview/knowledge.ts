/* Knowledge sample data for the design preview: folders, pages with type and status, databases,
   and the library, search, folder and collection queries that read them. */

type Any = any;

const day = 24 * 60 * 60 * 1000;
const hour = 60 * 60 * 1000;

const folder = (_id: string, name: string, parentId: string | undefined, order: number, restricted = false, NOW = Date.now()): Any => ({
  _id,
  _creationTime: NOW - 20 * day,
  workspaceId: 'ws1',
  projectId: 'p_vale',
  parentId,
  name,
  order,
  restrictedTo: restricted ? ['mmaya00000'] : undefined,
});

export function knowledgeFolders(NOW: number): Any[] {
  return [
    folder('f_mkt', 'Marketing', undefined, 1, false, NOW),
    folder('f_li', 'LinkedIn posts', 'f_mkt', 1, false, NOW),
    folder('f_ctx', 'Working context', undefined, 2, false, NOW),
    folder('f_src', 'Source archive', undefined, 3, true, NOW),
    folder('f_drafts', 'Drafts', undefined, 4, false, NOW),
  ];
}

export function knowledgeAnswers({ NOW }: { NOW: number }): Record<string, (a: Any) => Any> {
  // Pages in the workspace. `folderId` is the page's own folder (top pages only), `projectId` its project.
  const pages: Any[] = [
    { _id: 'k1', title: 'ResumeGuru product brief', icon: '📘', docType: 'brief', status: 'approved', folderId: 'f_ctx', updatedAt: NOW - 3 * day, excerpt: 'Who ResumeGuru is for, what it does on day one, and what we are not building yet.', updatedByLabel: 'Maya Chen', projectId: 'p_vale' },
    { _id: 'k2', title: 'Launch plan', icon: '🚀', docType: 'brief', status: 'in_review', folderId: 'f_mkt', updatedAt: NOW - 3 * hour, excerpt: 'Dates, owners and the checklist for the public launch in October.', updatedByLabel: 'Claude Opus', projectId: 'p_vale', reviewDueAt: NOW - 2 * day },
    { _id: 'k3', title: 'Interview notes: students', docType: 'note', status: 'draft', updatedAt: NOW - 2 * day, excerpt: 'Twelve conversations with final year students about how they write their first resume.', updatedByLabel: 'Sam Okafor', projectId: 'p_vale' },
    { _id: 'k4', title: 'Brand voice', icon: '✍️', docType: 'reference', status: 'approved', folderId: 'f_ctx', updatedAt: NOW - 6 * day, excerpt: 'Plain, warm and direct. Short sentences. No jargon.', updatedByLabel: 'Rohit Goyal', projectId: 'p_vale' },
    { _id: 'k5', title: 'Export margins decision', docType: 'decision', status: 'approved', updatedAt: NOW - 5 * day, excerpt: 'A4 and Letter share one margin. The preview and the download must match.', updatedByLabel: 'Maya Chen', projectId: 'p_vale' },
    { _id: 'k6', title: 'Onboarding email sequence', docType: 'procedure', status: 'in_review', folderId: 'f_mkt', updatedAt: NOW - 1 * hour, excerpt: 'Day 0 welcome, Day 3 resume tips, Day 7 export reminder.', updatedByLabel: 'Sam Okafor', projectId: 'p_vale', reviewDueAt: NOW + 4 * day },
    { _id: 'k7', title: 'Pricing and pilot offers', docType: 'reference', status: 'in_review', folderId: 'f_mkt', updatedAt: NOW - 9 * hour, excerpt: 'Free tier limits, the pilot for campuses and the annual plan.', updatedByLabel: 'Rohit Goyal', projectId: 'p_vale' },
    { _id: 'k8', title: 'Source: ResumeGuru code history, May', docType: 'reference', status: 'draft', folderId: 'f_src', updatedAt: NOW - 30 * day, excerpt: 'Imported from ChatGPT Spaces.', updatedByLabel: 'Rohit Goyal', projectId: 'p_vale' },
    { _id: 'k9', title: 'Source: ResumeGuru launch', docType: 'reference', status: 'draft', folderId: 'f_src', updatedAt: NOW - 31 * day, excerpt: 'Imported from ChatGPT Spaces.', updatedByLabel: 'Rohit Goyal', projectId: 'p_vale' },
    { _id: 'k10', title: 'Bounce handling', docType: 'procedure', status: 'draft', updatedAt: NOW - 4 * day, excerpt: 'What to do when an address bounces: retire it, log it, never retry.', updatedByLabel: 'sol', projectId: 'p_vale' },
    { _id: 'k11', title: 'Reply rules', docType: 'procedure', status: 'approved', updatedAt: NOW - 6 * day, excerpt: 'Who answers, and when to stop.', updatedByLabel: 'Rohit Goyal', projectId: 'p_vale' },
    { _id: 'k12', title: 'Weekly review notes', docType: 'note', status: 'draft', folderId: 'f_drafts', updatedAt: NOW - 12 * day, excerpt: 'What shipped, what slipped, what we will change next week.', updatedByLabel: 'Maya Chen', projectId: 'p_vale' },
    { _id: 'k13', title: 'Migration plan', docType: 'decision', status: 'draft', folderId: 'f_ctx', updatedAt: NOW - 8 * day, excerpt: 'Move the last tables before the launch. Keep the old API for one month.', updatedByLabel: 'Rohit Goyal', projectId: 'p_vale' },
    { _id: 'k14', title: 'Launch plan: FAQ', docType: 'note', status: 'draft', updatedAt: NOW - 2 * hour, excerpt: 'Questions people will ask on launch day.', updatedByLabel: 'Claude Opus', projectId: 'p_vale', parentId: 'k2' },
    { _id: 'k15', title: 'Start here: shared KRNL OS knowledge', docType: 'reference', status: 'draft', updatedAt: NOW - 10 * day, excerpt: 'Where things live and how to use them.', updatedByLabel: 'Rohit Goyal' },
    { _id: 'k16', title: 'Outreach database overview', docType: 'note', status: 'draft', updatedAt: NOW - 1 * day, excerpt: 'How the outreach tables fit together.', updatedByLabel: 'sol', projectId: 'p_site' },
  ].map((doc) => ({
    _creationTime: doc.updatedAt - day,
    workspaceId: 'ws1',
    updatedBy: 'mrohit0000',
    archived: false,
    ...doc,
  }));

  // A page's place: its folder, or its parent's folder when it is a child page.
  const placeOf = (doc: Any) => {
    if (doc.parentId) return pages.find((p) => p._id === doc.parentId)?.folderId;
    return doc.folderId;
  };
  const withPlace = pages.map((doc) => ({ ...doc, effectiveFolderId: placeOf(doc) }));

  const databases: Any[] = [
    { _id: 'db_leads', workspaceId: 'ws1', projectId: 'p_vale', folderId: 'f_mkt', name: 'Leads', icon: '▦', description: '', rowCount: 844, properties: [], archived: false, createdBy: 'mrohit0000' },
    { _id: 'db_touch', workspaceId: 'ws1', projectId: 'p_vale', name: 'Email Touches', description: '', rowCount: 199, properties: [], archived: false, createdBy: 'mrohit0000' },
    { _id: 'db_activity', workspaceId: 'ws1', projectId: 'p_vale', folderId: 'f_src', name: 'Activity log', description: '', rowCount: 159, properties: [], archived: false, createdBy: 'mrohit0000' },
    { _id: 'db_ws', workspaceId: 'ws1', name: 'Team calendar', description: '', rowCount: 12, properties: [], archived: false, createdBy: 'mrohit0000' },
  ];

  const page = (a: Any) => {
    const archived = !!a.archived;
    let rows = withPlace.filter((doc) => !doc.archived === !archived);
    if (a.projectId !== undefined) rows = rows.filter((doc) => doc.projectId === a.projectId);
    if (a.status) rows = rows.filter((doc) => (doc.status ?? 'draft') === a.status);
    if (a.docType) rows = rows.filter((doc) => (doc.docType ?? 'note') === a.docType);
    if (a.folderId === null) rows = rows.filter((doc) => !doc.effectiveFolderId);
    else if (typeof a.folderId === 'string') rows = rows.filter((doc) => doc.effectiveFolderId === a.folderId);
    if (a.folderIds) rows = rows.filter((doc) => a.folderIds.includes(doc.effectiveFolderId));
    const numItems = a.paginationOpts?.numItems ?? 40;
    return { page: rows.slice(0, numItems).map((doc) => ({ ...doc, markdown: '' })), isDone: rows.length <= numItems, continueCursor: '' };
  };

  return {
    'knowledge:page': page,
    'knowledge:search': (a: Any) => {
      const q = String(a.q ?? '').toLowerCase();
      const hits = withPlace
        .filter((doc) => (a.projectId === undefined || doc.projectId === a.projectId))
        .filter((doc) => `${doc.title} ${doc.excerpt ?? ''}`.toLowerCase().includes(q))
        .map((doc) => ({
          type: 'doc',
          id: doc._id,
          title: doc.title,
          snippet: doc.excerpt ?? '',
          url: `/w/ws1${doc.projectId ? `/p/${doc.projectId}` : ''}/docs/${doc._id}`,
          projectId: doc.projectId,
          folderId: doc.effectiveFolderId,
        }));
      return { page: hits, isDone: true, continueCursor: '' };
    },
    'databases:list': (a: Any) => databases.filter((d) => (a.projectId === undefined ? !d.projectId : d.projectId === a.projectId)),
    'folders:contents': () => [
      ...withPlace.filter((doc) => doc.effectiveFolderId && !doc.parentId).map((doc) => ({ kind: 'doc', id: doc._id, folderId: doc.effectiveFolderId, title: doc.title, icon: doc.icon, status: doc.status, docType: doc.docType, updatedAt: doc.updatedAt })),
      ...databases.filter((d) => d.folderId).map((d) => ({ kind: 'database', id: d._id, folderId: d.folderId, title: d.name, icon: d.icon, rowCount: d.rowCount })),
      { kind: 'channel', id: 'c_vale_launch', folderId: 'f_mkt', title: 'resumeguru-launch' },
      { kind: 'issue', id: 'i_launch', folderId: 'f_mkt', title: 'Make a Reel', key: 'RG-2', status: 'in_progress' },
    ],
    'folders:audience': () => null,
  };
}
