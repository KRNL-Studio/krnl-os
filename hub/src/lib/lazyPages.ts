import { lazy, type ComponentType } from 'react';

/** Vite remembers a stylesheet it tried to preload, even if the request failed. Keep the original
 *  promise so opening the page still throws that error. Only the speculative caller ignores it. */
function page<Props extends object>(load: () => Promise<ComponentType<Props>>) {
  let pending: Promise<{ default: ComponentType<Props> }> | undefined;
  const open = () => (pending ??= load().then((component) => ({ default: component })));
  function prefetch() {
    if (!pending) void open().catch(() => {});
  }
  return Object.assign(lazy(open), { prefetch });
}

export const Shell = page(() => import('@/shell/Shell').then((m) => m.Shell));
export const Inbox = page(() => import('@/inbox/Inbox').then((m) => m.Inbox));
export const ProjectPage = page(() => import('@/pages/Project').then((m) => m.ProjectPage));
export const Settings = page(() => import('@/pages/Settings').then((m) => m.Settings));
export const WorkspaceChat = page(() => import('@/chat/ChatPage').then((m) => m.WorkspaceChat));
export const MyIssues = page(() => import('@/issues/MyIssues').then((m) => m.MyIssues));
export const AgentsPage = page(() => import('@/agents/AgentsPage').then((m) => m.AgentsPage));
export const DatabasePage = page(() => import('@/databases/DatabasePage').then((m) => m.DatabasePage));
export const BoardRoute = page(() => import('@/boards/BoardPage').then((m) => m.BoardRoute));
export const DocPage = page(() => import('@/docs/DocPage').then((m) => m.DocPage));
export const AppPageRoute = page(() => import('@/appPages/AppPageRoute').then((m) => m.AppPageRoute));
export const DocEditor = page(() => import('@/docs/DocEditor').then((m) => m.DocEditor));
export const BlockNoteRender = page(() => import('@/docs/BlockNoteRender').then((m) => m.BlockNoteRender));
