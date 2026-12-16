import { AppWindow, CircleDot, FileCheck2, FileText, Hash, LayoutDashboard, MapPin, Rocket, ScrollText, Waypoints, type LucideIcon } from 'lucide-react';
import type { Perms } from '../../convex/lib/access';
import { atLeast, type WorkspaceData } from './workspace';

export type ProjectPage = {
  key: string;
  label: string;
  icon: LucideIcon;
  /** Whether the person with these permissions is offered the page. */
  show: boolean;
  to: string;
  /**
   * Where the page is listed. 'home' is the Overview and 'nav' pages are the other header tabs (ProjectTabs).
   * 'tool' pages are set-up tools (Product docs, Releases, Dev mode, Changelog): never tabs, reached from project
   * settings, the project's "⋯" menu and the command menu (docs/design/kernel-ui-spec.md 4.2).
   */
  place: 'home' | 'nav' | 'tool';
};

/** Every page of a project, in order, and who is offered each one. Their icons stay grey: the chrome is quiet so
 *  that what waits on you stands out. Releases and Changelog have an icon each (spec 2.9). Apps is offered only where
 *  the backend has App Pages (`appPages`): the core does, the legacy hosted backend does not. A local workspace
 *  (`local`, from `useLocality()`) is not offered Product docs or Releases: both need an online service the desktop
 *  app does not have, so they could only ever say "not set up" there (owner decision D4: hide). */
export function projectPages(root: string, perms: Perms, appPages = false, local = false): ProjectPage[] {
  return [
    { key: 'overview', label: 'Overview', icon: LayoutDashboard, show: true, to: root, place: 'home' },
    { key: 'issues', label: 'Issues', icon: CircleDot, show: perms.issues !== 'none', to: `${root}/issues`, place: 'nav' },
    { key: 'chat', label: 'Chat', icon: Hash, show: perms.chat !== 'none', to: `${root}/chat`, place: 'nav' },
    { key: 'docs', label: 'Knowledge', icon: FileText, show: perms.docs !== 'none', to: `${root}/docs`, place: 'nav' },
    { key: 'boards', label: 'Boards', icon: Waypoints, show: perms.boards !== 'none', to: `${root}/boards`, place: 'nav' },
    // The App Pages agents make (hub/src/appPages). They read databases and sit with the project's knowledge.
    { key: 'apps', label: 'Apps', icon: AppWindow, show: appPages && perms.docs !== 'none', to: `${root}/apps`, place: 'nav' },
    // The docs Product docs keeps true (convex/whatsTrue.ts). Anyone who can see the project's knowledge reads them.
    { key: 'product-docs', label: 'Product docs', icon: FileCheck2, show: !local && perms.docs !== 'none', to: `${root}/product-docs`, place: 'tool' },
    {
      key: 'releases',
      label: 'Releases',
      icon: Rocket,
      show: !local && perms.issues !== 'none' && perms.docs !== 'none',
      to: `${root}/releases`,
      place: 'tool',
    },
    // Anyone who can see the issues can see which apps are connected (convex/devmode.ts, sites).
    { key: 'devmode', label: 'Dev mode', icon: MapPin, show: perms.issues !== 'none', to: `${root}/devmode`, place: 'tool' },
    { key: 'changelog', label: 'Changelog', icon: ScrollText, show: perms.issues !== 'none', to: `${root}/changelog`, place: 'tool' },
  ];
}

/** A project's working pages after its Overview: Issues, Chat, Knowledge, Boards and Apps, as far as the person may
 *  see them. They are the project's header tabs (ProjectTabs), after Overview. */
export const projectNav = (root: string, perms: Perms, appPages = false) =>
  projectPages(root, perms, appPages).filter((p) => p.place === 'nav' && p.show);

/** The set-up tools a person may open in a project. Shown only where the spec allows (settings, "⋯", command menu).
 *  A local workspace has Dev mode and Changelog only. */
export const projectTools = (root: string, perms: Perms, local = false) =>
  projectPages(root, perms, false, local).filter((p) => p.place === 'tool' && p.show);

/**
 * Whether a sidebar link is the page on screen. Knowledge also owns its folders and databases (`f/…`,
 * `databases/…`), whose trail reads Knowledge, so its link stays lit there. `to` ends in `/docs` for Knowledge.
 */
export function navActive(pathname: string, to: string): boolean {
  if (pathname === to || pathname.startsWith(to + '/')) return true;
  if (!to.endsWith('/docs')) return false;
  const root = to.slice(0, -'/docs'.length);
  return pathname.startsWith(`${root}/f/`) || pathname.startsWith(`${root}/databases/`);
}

/** The projects the navigation lists: an archived one is reached from Settings, Archive. */
export const listedProjects = (w: WorkspaceData) => w.projects.filter((p) => p.project.status !== 'archived');

/** Whether the workspace's Knowledge page is offered: someone who can read docs somewhere. */
export const offersKnowledge = (w: WorkspaceData) =>
  atLeast(w.perms.docs, 'view') || w.projects.some((p) => atLeast(p.perms.docs, 'view'));

/** Whether the Agents page is offered: someone who can see agents' runs in the workspace or in one project. The
 *  page lists the runs the server lets them see (lib/access.ts runVisible), so a project grant is enough. */
export const offersAgents = (w: WorkspaceData) =>
  atLeast(w.perms.agents, 'view') || w.projects.some((p) => atLeast(p.perms.agents, 'view'));
