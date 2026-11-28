import { CircleDot, FileCheck2, FileText, Hash, LayoutDashboard, MapPin, ScrollText, Waypoints, type LucideIcon } from 'lucide-react';
import type { Perms } from '../../convex/lib/access';
import { atLeast, type WorkspaceData } from './workspace';

export type ProjectPage = {
  key: string;
  label: string;
  icon: LucideIcon;
  /** Whether the person with these permissions is offered the page. */
  show: boolean;
  to: string;
};

/** The pages in a project's own navigation, in order, and who is offered each one. Their icons stay grey:
 *  the sidebar is quiet so that what waits on you stands out. */
export function projectPages(root: string, perms: Perms): ProjectPage[] {
  return [
    { key: 'overview', label: 'Overview', icon: LayoutDashboard, show: true, to: root },
    { key: 'chat', label: 'Chat', icon: Hash, show: perms.chat !== 'none', to: `${root}/chat` },
    {
      key: 'issues',
      label: 'Issues',
      icon: CircleDot,
      show: perms.issues !== 'none',
      to: `${root}/issues`,
    },
    // The docs what's true? keeps true (convex/whatsTrue.ts). Anyone who can see the project's knowledge reads them.
    {
      key: 'product-docs',
      label: 'Product docs',
      icon: FileCheck2,
      show: perms.docs !== 'none',
      to: `${root}/product-docs`,
    },
    {
      key: 'releases',
      label: 'Releases',
      icon: ScrollText,
      show: perms.issues !== 'none' && perms.docs !== 'none',
      to: `${root}/releases`,
    },
    // Anyone who can see the issues can see which apps are connected (convex/devmode.ts, sites).
    {
      key: 'devmode',
      label: 'Dev mode',
      icon: MapPin,
      show: perms.issues !== 'none',
      to: `${root}/devmode`,
    },
    {
      key: 'changelog',
      label: 'Changelog',
      icon: ScrollText,
      show: perms.issues !== 'none',
      to: `${root}/changelog`,
    },
    {
      key: 'docs',
      label: 'Knowledge',
      icon: FileText,
      show: perms.docs !== 'none',
      to: `${root}/docs`,
    },
    {
      key: 'boards',
      label: 'Boards',
      icon: Waypoints,
      show: perms.boards !== 'none',
      to: `${root}/boards`,
    },
  ];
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
