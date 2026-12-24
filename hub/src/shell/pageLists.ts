import { matchPath } from 'react-router';

/* The lists that stand beside a page's sheet, by address. A page draws its own list, with ShellView or FrameIndex. This is for the
   moment before its code has arrived, so the sheet is the right width from the start. */

type PageList = {
  title: string;
  /** Whether something in the list is open at this address. In a window with no room beside the sheet it is then on screen alone. */
  open: boolean;
  /** It only goes along with the page, which has the window to itself where there is no room for both. */
  companion?: boolean;
};

const TITLES: Record<string, string> = { inbox: 'Inbox', chat: 'Chat' };
const COMPANIONS: Record<string, string> = { settings: 'Settings', history: 'History' };
/** Beside what is open from the workspace's library (src/docs/DocsPage.tsx). */
const LIBRARY = ['docs', 'about', 'decided', 'databases', 'boards', 'apps'];
/** Pages of History that are no session of it, so have the whole sheet (src/history/HistoryPage.tsx). */
const HISTORY_PAGES = ['map', 'sessions', 'support'];

export function listAt(pathname: string): PageList | null {
  const inProject = matchPath('/w/:workspaceId/p/:projectId/:section/*', pathname);
  const at = inProject ?? matchPath('/w/:workspaceId/:section/*', pathname);
  const { section = '', '*': record } = at?.params ?? {};
  // Most projects have one channel, and then its messages have the whole sheet.
  if (TITLES[section] && !(inProject && section === 'chat')) return { title: TITLES[section], open: !!record };
  // The library itself fills the sheet, as a row's own page does.
  if (LIBRARY.includes(section))
    return inProject || record?.includes('/') || (!record && !['about', 'decided'].includes(section)) ? null : { title: section === 'apps' ? 'Apps' : 'Docs', open: true };
  // Settings has its list beside all of them, and History beside a session.
  if (COMPANIONS[section] && (section === 'settings' || (!!record && !HISTORY_PAGES.includes(record)))) return { title: COMPANIONS[section], open: true, companion: true };
  return null;
}

/** One sheet that starts with its own large title: Issues, in a project or your own, the library with its folders and what it leads
 *  with, and a document. */
const TITLED = [
  'my-issues/*', 'p/:projectId/issues/*', 'docs/:docId?', 'p/:projectId/docs/:docId?', 'p/:projectId/f/:folderId',
  'about/:memberId?', 'decided', 'p/:projectId/decided', 'apps', 'p/:projectId/apps',
];
export const titled = (pathname: string) => TITLED.some((page) => matchPath(`/w/:workspaceId/${page}`, pathname));
