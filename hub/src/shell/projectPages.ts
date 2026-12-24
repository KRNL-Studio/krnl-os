import { AppWindow, CircleDot, FileCheck2, FileText, Hash, LayoutDashboard, MapPin, Rocket, ScrollText, type LucideIcon } from 'lucide-react';
import type { Perms } from '../../shared/api';
import { atLeast, type WorkspaceData } from './workspace';

export type ProjectPage = {
  key: string;
  label: string;
  icon: LucideIcon;
  /** Whether the person with these permissions is offered the page. */
  show: boolean;
  to: string;
  /**
   * Where the page is listed. 'home' is the project's first page, Now, and 'nav' pages are its other tabs.
   * 'tool' pages are set-up tools (Product docs, Releases, Dev mode, Changelog): reached from project
   * settings, the cover's "⋯" menu and the command menu (docs/design/kernel-ui-spec.md 4.2).
   */
  place: 'home' | 'nav' | 'tool';
};

/** Every page of a project, in order, and who is offered each one. Their icons stay grey: the chrome is quiet so
 *  that what waits on you stands out. Releases and Changelog have an icon each (spec 2.9). A local workspace
 *  (`local`, from `useLocality()`) is not offered Product docs or Releases: both need an online service the desktop
 *  app does not have, so they could only ever say "not set up" there (owner decision D4: hide). */
export function projectPages(root: string, perms: Perms, local = false): ProjectPage[] {
  return [
    { key: 'overview', label: 'Now', icon: LayoutDashboard, show: true, to: root, place: 'home' },
    { key: 'issues', label: 'Issues', icon: CircleDot, show: perms.issues !== 'none', to: `${root}/issues`, place: 'nav' },
    { key: 'chat', label: 'Chat', icon: Hash, show: perms.chat !== 'none', to: `${root}/chat`, place: 'nav' },
    // The library: pages, tables, canvases, apps and files (src/knowledge/Library.tsx). It lists what the person may see.
    { key: 'docs', label: 'Docs', icon: FileText, show: perms.docs !== 'none' || perms.boards !== 'none', to: `${root}/docs`, place: 'nav' },
    // The apps among them, on a page of their own: what an AI has built out of the project's tables.
    { key: 'apps', label: 'Apps', icon: AppWindow, show: perms.docs !== 'none', to: `${root}/apps`, place: 'nav' },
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

/** A project's working pages after Now: Issues, Chat, Docs and Apps, as far as the person may see them. They are the tabs
 *  after Now. */
export const projectNav = (root: string, perms: Perms) =>
  projectPages(root, perms).filter((p) => p.place === 'nav' && p.show);

/** The set-up tools a person may open in a project. Shown only where the spec allows (settings, "⋯", command menu).
 *  A local workspace has Dev mode and Changelog only. */
export const projectTools = (root: string, perms: Perms, local = false) =>
  projectPages(root, perms, local).filter((p) => p.place === 'tool' && p.show);

/** The projects the navigation lists: an archived one is reached from Settings, Archive. */
export const listedProjects = (w: WorkspaceData) => w.projects.filter((p) => p.project.status !== 'archived');

/** Whether the workspace's Docs is offered: someone who can read pages or canvases somewhere. */
export const offersKnowledge = (w: WorkspaceData) =>
  [w, ...w.projects].some(({ perms }) => atLeast(perms.docs, 'view') || atLeast(perms.boards, 'view'));

/** Whether Apps is offered: an app is read with the docs, in the workspace or in one project. */
export const offersApps = (w: WorkspaceData) => [w, ...w.projects].some(({ perms }) => atLeast(perms.docs, 'view'));

/** Whether the Agents page is offered: someone who can see agents' runs in the workspace or in one project. The
 *  page lists the runs the server lets them see (lib/access.ts runVisible), so a project grant is enough. */
export const offersAgents = (w: WorkspaceData) =>
  atLeast(w.perms.agents, 'view') || w.projects.some((p) => atLeast(p.perms.agents, 'view'));
