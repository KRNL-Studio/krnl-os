import { whenSettled } from './idle';
import * as pages from './lazyPages';
import { questions, type Client } from './opens';

/** Opening a doc loads these one after another, so ask for all three now. */
function prefetchDocs() {
  pages.DocPage.prefetch();
  pages.DocEditor.prefetch();
  pages.BlockNoteRender.prefetch();
}

/** An issue: what is under its title, whose words are most often marked up. */
export function prefetchIssue() {
  pages.IssueBody.prefetch();
  pages.IssueMenu.prefetch();
  pages.MarkdownRich.prefetch();
}

/** The person has asked the browser to save data, so a page's code is fetched when the page opens and not before. */
const line = () => (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
const savingData = () => !!line()?.saveData;

/** What nobody has asked for yet is not worth a slow line: it would hold up what they do ask for. Safari and Firefox do not say how
 *  fast theirs is. */
const sparing = () => savingData() || /2g|3g/.test(line()?.effectiveType ?? '');

/** The project page: its own code, under every page of a project. */
export function prefetchProject() {
  if (!savingData()) pages.ProjectPage.prefetch();
}

/** Where the sidebar leads, the likeliest first, and what the Inbox brings up over itself. An editor or a canvas is not among them: a link to one asks for it. */
const PLACES = () => [
  pages.Today,
  pages.Inbox,
  pages.SelectionBar,
  pages.RunConfirm,
  pages.ProjectPage,
  pages.IssuesPage,
  pages.Find,
  pages.Tune,
  pages.MyIssues,
  pages.WorkspaceDocs,
  pages.AboutMe,
  pages.Decided,
  pages.WorkspaceChat,
  pages.AgentsPage,
  pages.ProjectsPage,
  pages.NewProject,
  pages.Share,
  pages.Settings,
  // Then what a project leads to and none of those brought: chat and the library are theirs too.
  pages.ProjectSettings,
  pages.FolderPage,
  pages.ReleasesPage,
  pages.ReleaseDetail,
  pages.ChangelogPage,
  pages.ProductDocsPage,
];

/** Once the page has settled, load the code of these, so the first visit to one is as quick as the next. One at a time, each when
    the page has a moment. Returns a function that stops it. */
function warm(left: { warm: () => Promise<void> }[]): () => void {
  let stop = () => {};
  const wait = () => {
    if (left.length) stop = whenSettled(() => void left.shift()?.warm().then(wait));
  };
  wait();
  return () => {
    left.length = 0;
    stop();
  };
}

/** The other places in the sidebar: first their answers, in one request, and then their code. Today's answers cost the core more than
 *  all the others together, so they wait until someone comes near the way there. A finger gives no such sign. */
export function warmPlaces(client: unknown, base: string) {
  if (sparing()) return () => {};
  const ask = (...places: string[]) => places.forEach((place) => prefetchData(client, `${base}/${place}`));
  const finger = matchMedia('(hover: none)').matches;
  const answers = async () => ask(...(finger ? ['today'] : []), 'inbox', 'my-issues', 'docs', 'chat', 'agents');
  // Twice: what the Inbox and Chat open on is in the first answers.
  const [today, inbox, ...rest] = PLACES();
  const stop = warm([{ warm: answers }, today, inbox, { warm: answers }, ...rest]);
  const near = ({ target }: Event) => {
    if (!(target instanceof Element && target.closest('nav')?.querySelector(`[href="${base}/today"]`))) return;
    leave();
    ask('today');
  };
  // A sidebar that is drawn under a resting pointer hears pointerover, and nobody has come near.
  const events = ['pointermove', 'focusin'];
  const leave = () => events.forEach((event) => document.removeEventListener(event, near, true));
  for (const event of events) document.addEventListener(event, near, true);
  return () => (leave(), stop());
}

/** What a page opens with, for a library whose reader is about to choose one. */
export const warmDocs = () => warm(sparing() ? [] : [pages.DocPage, pages.DocEditor, pages.BlockNoteRender]);

type Page = { warm: () => Promise<void> };
const named = (all: Record<string, Page | Page[]>, place: string) => Object.entries(all).flatMap(([name, page]) => (name === place ? page : []));

/** The code a path is drawn with: its page, and the one that sits in. What is in a project opens through the project's page, and what the
 *  library holds opens beside its list. Each is code of its own (KOB-83). */
function pagesAt(path: string): Page[] {
  // A signed-in visit to / lands on Today; any other path outside /w/ is a public page.
  const at = /^\/w\/[^/]+(\/p\/[^/]+)?(?:\/([^/?#]+))?(\/[^/].*)?/.exec(path === '/' ? '/w/last' : path);
  if (!at) return [];
  const [, project, place = project ? 'now' : 'today', one] = at;
  const { DocPage, DatabasePage, AppPageRoute, BoardRoute, Decided, WorkspaceDocs, IssuesPage } = pages;
  const opened = one ? named({ docs: DocPage, databases: DatabasePage, apps: [AppPageRoute, pages.AppCover], boards: BoardRoute }, place) : [];
  if (project) {
    const { ProjectChat, ProjectDocs, ProjectApps, FolderPage, ChangelogPage, ProductDocsPage, ProjectSettings } = pages;
    const releases = one ? pages.ReleaseDetail : pages.ReleasesPage;
    const inside = { 'chat': ProjectChat, 'issues': IssuesPage, 'docs': ProjectDocs, 'apps': ProjectApps, 'boards': ProjectDocs, 'decided': Decided, 'f': FolderPage, 'changelog': ChangelogPage, releases, 'product-docs': ProductDocsPage, 'settings': ProjectSettings };
    return [...(savingData() ? [] : [pages.ProjectPage]), ...(opened.length ? opened : named(inside, place))];
  }
  // A row has the page to itself.
  if (opened.length) return one.includes('/rows/') ? opened : [WorkspaceDocs, ...opened];
  if (place === 'about') return [WorkspaceDocs, one ? pages.AboutOf : pages.AboutMe];
  if (place === 'decided') return [WorkspaceDocs, Decided];
  const { Today, Inbox, WorkspaceChat, MyIssues, AgentsPage, Settings } = pages;
  return named({ 'today': Today, 'inbox': Inbox, 'chat': WorkspaceChat, 'docs': WorkspaceDocs, 'apps': WorkspaceDocs, 'my-issues': MyIssues, 'agents': AgentsPage, 'settings': Settings }, place);
}

/** Load the page a path will open, ahead of the click. Only the one page, never the lot. Done once the page can be drawn, or its code is
 *  not going to come: what is slow inside it, such as an editor, may still be on its way. */
export function prefetchRoute(path: string): Promise<unknown> {
  const drawn = pagesAt(path);
  if (drawn.includes(pages.DocPage)) prefetchDocs();
  if (drawn.includes(pages.WorkspaceChat)) pages.MarkdownRich.prefetch();
  if (drawn.length && /issues\/[^/]/.test(path)) prefetchIssue();
  return Promise.all(drawn.map((page) => page.warm()));
}

/** Ask for what the page at a path opens with, all of it in one request. What is here already is not asked for again. */
export function prefetchData(client: unknown, path: string) {
  const { prefetch } = client as Client;
  if (prefetch) questions(client as Client, path, (ref, args) => prefetch.call(client, ref, args));
}

/** A pointer that stays on a link this long is on its way to it, and not to the one behind it. */
const REST_MS = 50;

/**
 * Someone who points at a link, tabs to it or presses it is about to open it, so its page is asked for then: the code at once, and the
 * answers when they stay. One listener, for every link in the app. Returns a function that stops it.
 */
export function warmLinks(client: unknown): () => void {
  let on: Element | null | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const near = ({ type, target }: Event) => {
    const link = target instanceof Element ? target.closest('a[href^="/w/"]') : null;
    const pressed = type === 'pointerdown';
    if (link === on && !pressed) return;
    on = link;
    clearTimeout(timer);
    const path = link?.getAttribute('href');
    if (!path) return;
    void prefetchRoute(path);
    if (pressed) prefetchData(client, path);
    else if (!savingData()) timer = setTimeout(() => prefetchData(client, path), REST_MS);
  };
  const events = ['pointerover', 'focusin', 'pointerdown'];
  for (const event of events) document.addEventListener(event, near, true);
  return () => {
    clearTimeout(timer);
    for (const event of events) document.removeEventListener(event, near, true);
  };
}
