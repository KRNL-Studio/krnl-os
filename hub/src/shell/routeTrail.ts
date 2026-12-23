import { matchPath } from 'react-router';
import type { Crumb } from '@/components/ui/breadcrumb';
import { homeCrumb } from './crumbs';
import type { WorkspaceData } from './workspace';

/** The workspace's own pages, by their first path segment, and what the trail calls each. */
const WORKSPACE: Record<string, string> = {
  inbox: 'Inbox',
  'my-issues': 'My issues',
  chat: 'Chat',
  docs: 'Docs',
  about: 'About me',
  decided: 'Decisions',
  databases: 'Docs',
  boards: 'Docs',
  apps: 'Docs',
  agents: 'Your AIs',
  history: 'History',
  projects: 'All projects',
  today: 'Today',
  settings: 'Settings',
};

/** A project's pages, by their first segment after the project. */
const PROJECT: Record<string, string> = {
  issues: 'Issues',
  chat: 'Chat',
  docs: 'Docs',
  decided: 'Decisions',
  databases: 'Docs',
  f: 'Docs',
  boards: 'Docs',
  apps: 'Docs',
  releases: 'Releases',
  changelog: 'Changelog',
  'product-docs': 'Product docs',
  devmode: 'Dev mode',
  rules: 'Rules',
  archive: 'Archive',
  settings: 'Settings',
};

/**
 * The trail a path stands for, known before any data (docs/design/kernel-ui-spec.md 3.13): a page's header shows at
 * once while its code loads, and stays above the error panel when the page fails (3.18). It names the section,
 * not the record, which only the page itself knows. Workspace trails start with the page (4.4).
 */
export function routeTrail(pathname: string, w: WorkspaceData): Crumb[] {
  const base = `/w/${w.workspace._id}`;
  const inProject = matchPath('/w/:workspaceId/p/:projectId/*', pathname);
  if (inProject) {
    const home = homeCrumb(w, inProject.params.projectId);
    const section = (inProject.params['*'] ?? '').split('/')[0];
    const label = PROJECT[section];
    return label ? [home, { label }] : [{ ...home, to: undefined }];
  }
  const rest = pathname.startsWith(base + '/') ? pathname.slice(base.length + 1) : '';
  const label = WORKSPACE[rest.split('/')[0]];
  return [{ label: label ?? w.workspace.name }];
}
