import { useQuery } from 'convex/react';
import { GitBranch, type LucideIcon } from 'lucide-react';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import type { Perms } from '../../shared/api';
import { useLocality } from '@/shell/locality';
import { projectTools } from '@/shell/projectPages';

/** A set-up tool of a project, and whether it is set up here (spec 7, Project settings > Tools). */
export type ToolState = {
  key: string;
  label: string;
  icon: LucideIcon;
  /** The tool's own page. */
  to: string;
  /** Where setting it up, or managing it, happens. */
  setUp: string;
  /** undefined while it is being asked. */
  on: boolean | undefined;
  /** One fact about it when it is on, such as the product or the repositories. */
  detail?: string;
  /** Whether this person may set it up or change it. */
  canManage: boolean;
};

/**
 * Releases, Changelog, Product docs, Dev mode and GitHub for one project, each with its state. A tool the person may
 * not open is not listed, and its question is never asked. Each answer comes from a core query. The
 * local app lists no Releases or Product docs (`projectTools`), so it never asks about them either.
 * Nothing is listed or asked until `ask`.
 */
export function useProjectTools(projectId: Id<'projects'>, root: string, perms: Perms, admin: boolean, ask = true): ToolState[] {
  const local = useLocality() === 'local';
  const pages = ask ? projectTools(root, perms, local) : [];
  const shown = (key: string) => pages.some((p) => p.key === key);
  const releases = useQuery(api.whatChanged.status, shown('releases') ? { projectId } : 'skip');
  const docs = useQuery(api.whatsTrue.status, shown('product-docs') ? { projectId } : 'skip');
  const sites = useQuery(api.devmode.sites, shown('devmode') ? { projectId } : 'skip');
  const github = useQuery(api.github.forProject, shown('changelog') ? { projectId } : 'skip');
  const repos = github === undefined ? undefined : (github?.repos ?? []);
  const repoNames = repos?.map((r) => r.fullName).join(', ');
  const tools: ToolState[] = pages.map((p) => {
    switch (p.key) {
      case 'releases':
        return {
          ...base(p),
          setUp: p.to,
          on: releases?.linked,
          detail: releases?.products.map((x) => x.name ?? x.slug ?? 'A product').join(', '),
          canManage: !!releases?.canManage,
        };
      case 'product-docs':
        return { ...base(p), setUp: p.to, on: docs === undefined ? undefined : !!docs.product, detail: docs?.product?.name, canManage: !!docs?.canManage };
      case 'devmode':
        return {
          ...base(p),
          setUp: p.to,
          on: sites === undefined ? undefined : sites.sites.length > 0,
          detail: sites?.sites.length ? `${sites.sites.length} ${sites.sites.length === 1 ? 'site' : 'sites'}` : undefined,
          canManage: !!sites?.canManage,
        };
      default:
        return { ...base(p), setUp: `${p.to}?github=manage`, on: repos === undefined ? undefined : repos.length > 0, detail: repoNames, canManage: admin };
    }
  });
  if (shown('changelog'))
    tools.push({
      key: 'github',
      label: 'GitHub',
      icon: GitBranch,
      to: `${root}/changelog?github=manage`,
      setUp: `${root}/changelog?github=manage`,
      on: repos === undefined ? undefined : repos.length > 0,
      detail: repoNames,
      canManage: admin,
    });
  return tools;
}

const base = (p: { key: string; label: string; icon: LucideIcon; to: string }) => ({ key: p.key, label: p.label, icon: p.icon, to: p.to });
