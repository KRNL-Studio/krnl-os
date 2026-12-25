import { lazy, useEffect, useState, type ComponentType } from 'react';

export class PageLoadError extends Error {}

async function checked<Module extends { default: unknown }>(load: () => Promise<Module>): Promise<Module> {
  try {
    const module = await load();
    if (!module.default) throw new Error('Missing page component');
    return module;
  } catch (cause) {
    const error = new PageLoadError(cause instanceof Error ? cause.message : String(cause));
    if (cause instanceof Error) {
      error.name = cause.name;
      error.stack = cause.stack;
    }
    throw error;
  }
}

// React keeps a failed import. Only errors after the component loads can be retried by rendering again.
export const lazyPage: typeof lazy = (load) => lazy(() => checked(load));

// Let the browser share successful imports. A failed prefetch must never become the page's result.
function page<Props extends object>(load: () => Promise<ComponentType<Props>>) {
  type Module = { default: ComponentType<Props> };
  let here: Module | undefined;
  const get = async () => {
    const module = { default: await load() };
    if (module.default) here = module;
    return module;
  };
  // Code that is here already is given to React there and then. React holds back what it has to wait for, if only for a moment, and
  // the first Command K came a third of a second after its key.
  const now = { then: (take: (module: Module) => void) => take(here!) } as Promise<Module>;
  const component = lazy(() => (here ? now : checked(get)));
  /** Loads it ahead of time, and says when it is here, or is not going to be. */
  const warm = () => get().then(() => {}, () => {});
  return Object.assign(component, { warm, prefetch: () => void warm(), ready: () => !!here });
}

/** Whether a part's code is here, asking for it once it is wanted. For a part that waits for its data as well, and shows that wait: React
 *  would hold it back for a third of a second if a Suspense showed the wait. */
export function useReady({ warm, ready }: { warm: () => Promise<void>; ready: () => boolean }, wanted: boolean) {
  const [here, setHere] = useState(ready);
  useEffect(() => {
    if (wanted && !here) void warm().then(() => setHere(true));
  }, [wanted, here, warm]);
  return here;
}

export const Shell = page(() => import('@/shell/Shell').then((m) => m.Shell));
export const Today = page(() => import('@/today/Today').then((m) => m.Today));
/** Today, for someone new. */
export const FirstDay = page(() => import('@/today/FirstDay').then((m) => m.FirstDay));
export const Inbox = page(() => import('@/inbox/Inbox').then((m) => m.Inbox));
export const ProjectPage = page(() => import('@/pages/Project').then((m) => m.ProjectPage));
/** What a project's page opens. Each is code of its own, so its first page does not wait for the others. */
export const ProjectChat = page(() => import('@/chat/ChatPage').then((m) => m.ProjectChat));
export const ProjectDocs = page(() => import('@/docs/DocsPage').then((m) => m.ProjectDocs));
export const ProjectApps = page(() => import('@/docs/DocsPage').then((m) => m.ProjectApps));
export const FolderPage = page(() => import('@/folders/FolderPage').then((m) => m.FolderPage));
export const ChangelogPage = page(() => import('@/github/ChangelogPage').then((m) => m.ChangelogPage));
export const ReleasesPage = page(() => import('@/releases/ReleasesPage').then((m) => m.ReleasesPage));
export const ReleaseDetail = page(() => import('@/releases/ReleaseDetail').then((m) => m.ReleaseDetail));
export const ProductDocsPage = page(() => import('@/productDocs/ProductDocsPage').then((m) => m.ProductDocsPage));
export const ProjectSettings = page(() => import('@/pages/ProjectSettings').then((m) => m.ProjectSettings));
export const Settings = page(() => import('@/pages/Settings').then((m) => m.Settings));
export const WorkspaceChat = page(() => import('@/chat/ChatPage').then((m) => m.WorkspaceChat));
export const IssuesPage = page(() => import('@/issues/IssuesPage').then((m) => m.IssuesPage));
/** Opened from many places, so it is one import for all of them. Its Suspense shows nothing: it comes over the page. */
export const NewIssueDialog = page(() => import('@/issues/NewIssue').then((m) => m.NewIssueDialog));
/** What an issue shows under its title, and what can be done to it. */
export const IssueBody = page(() => import('@/issues/IssueBody').then((m) => m.IssueBody));
export const IssueMenu = page(() => import('@/issues/IssueBody').then((m) => m.IssueMenu));
/** The markdown parser is about 40 KB, so words that need none of it never wait for it. */
export const MarkdownRich = page(() => import('@/chat/MarkdownRich').then((m) => m.MarkdownRich));
export const ProjectsPage = page(() => import('@/pages/Projects').then((m) => m.ProjectsPage));
export const WorkspaceDocs = page(() => import('@/docs/DocsPage').then((m) => m.WorkspaceDocs));
export const AboutMe = page(() => import('@/memory/AboutMe').then((m) => m.AboutMe));
export const AboutOf = page(() => import('@/memory/AboutOf').then((m) => m.AboutOf));
export const Decided = page(() => import('@/memory/Decided').then((m) => m.Decided));
export const Share = page(() => import('@/share/Share').then((m) => m.Share));
export const NewProject = page(() => import('@/start/NewProject').then((m) => m.NewProject));
export const MyIssues = page(() => import('@/issues/MyIssues').then((m) => m.MyIssues));
export const AgentsPage = page(() => import('@/agents/AgentsPage').then((m) => m.AgentsPage));
export const Runs = page(() => import('@/agents/Runs').then((m) => m.Runs));
export const DatabasePage = page(() => import('@/databases/DatabasePage').then((m) => m.DatabasePage));
export const BoardRoute = page(() => import('@/boards/BoardPage').then((m) => m.BoardRoute));
export const DocPage = page(() => import('@/docs/DocPage').then((m) => m.DocPage));
export const AppPageRoute = page(() => import('@/appPages/AppPageRoute').then((m) => m.AppPageRoute));
/** An app's cover. The shell shows it over the app. */
export const AppCover = page(() => import('@/appPages/AppCover').then((m) => m.AppCover));
export const DocEditor = page(() => import('@/docs/DocEditor').then((m) => m.DocEditor));
export const BlockNoteRender = page(() => import('@/docs/BlockNoteRender').then((m) => m.BlockNoteRender));
/** A database or an app inside a page. Most pages hold neither, and the two were a third of the editor's code. */
export const DatabaseView = page(() => import('@/databases/DatabasePage').then((m) => m.DatabaseView));
export const AppPageBlockView = page(() => import('@/docs/AppPageBlockView').then((m) => m.AppPageBlockView));
export const NewAppPageDialog = page(() => import('@/appPages/NewAppPageDialog').then((m) => m.NewAppPageDialog));
/** What comes over a page once something is ticked, and before an AI is started. Few visits see either. */
export const SelectionBar = page(() => import('@/components/SelectionBar').then((m) => m.SelectionBar));
export const RunConfirm = page(() => import('@/chat/RunConfirm').then((m) => m.RunConfirm));
/** Command K. */
export const Find = page(() => import('@/shell/find/Find').then((m) => m.Find));
/** Make it yours. */
export const Tune = page(() => import('@/shell/tune/Tune').then((m) => m.Tune));
export const CustomiseRail = page(() => import('@/shell/CustomiseRail').then((m) => m.CustomiseRail));
export const ShortcutSheet = page(() => import('@/shell/ShortcutSheet').then((m) => m.ShortcutSheet));
/** Only the desktop app opens these, and only when asked. */
export const AddHomeDialog = page(() => import('@/homes/AddHomeDialog').then((m) => m.AddHomeDialog));
export const ManageHomesDialog = page(() => import('@/homes/ManageHomesDialog').then((m) => m.ManageHomesDialog));
export const CloudSignIn = page(() => import('@/homes/CloudSignIn').then((m) => m.CloudSignIn));
export const UpdateDialog = page(() => import('@/shell/UpdateStatus').then((m) => m.UpdateDialog));
