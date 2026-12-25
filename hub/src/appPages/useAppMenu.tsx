import { lazy, Suspense, useCallback, useMemo, useState, type ReactNode } from 'react';
import { useMutation } from 'convex/react';
import { Link2, Pencil, Pin, PinOff, Table2, Trash2 } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router';
import { toast } from 'sonner';
import type { MenuItemSpec } from '@/components/ui/context-menu';
import { copyText } from '@/lib/clipboard';
import { confirmAction } from '@/lib/confirm';
import { errorText } from '@/lib/errors';
import { useWorkspace } from '@/shell/workspace';
import { appPageUrl, appsUrl, removeAppPage, updateAppPage, type AppPage } from './core';

// It comes when someone names something. As a part of the menu it came with every page's first files.
const NameDialog = lazy(() => import('@/components/NameDialog').then((m) => ({ default: m.NameDialog })));

/** The longest title the core keeps (ui_pages.rs TITLE_MAX). */
const TITLE_MAX = 200;

/** As much of an app as its menu needs. A card in the list knows this too. */
export type AppAt = { id: string; title: string; version: number; projectId?: string; pinned?: boolean };

/** What someone who may change an app can do with it, wherever it is shown, and the window that asks for its name. */
export function useAppActions() {
  const w = useWorkspace();
  const workspaceId = w.workspace._id;
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const update = useMutation(updateAppPage);
  const remove = useMutation(removeAppPage);
  const [naming, setNaming] = useState<AppAt>();

  const onDelete = useCallback(
    async ({ id, title, version, projectId }: AppAt) => {
      const yes = await confirmAction({
        title: `Delete “${title}”?`,
        description: 'The app goes for everyone who can see it. The tables it shows, and their rows, stay as they are.',
        confirmLabel: 'Delete app',
        destructive: true,
      });
      if (!yes) return;
      try {
        await remove({ pageId: id, expectedVersion: version });
        toast.success('App deleted');
        if (pathname.endsWith(`/apps/${id}`)) void navigate(appsUrl(workspaceId, projectId));
      } catch (e) {
        toast.error(errorText(e));
      }
    },
    [remove, navigate, pathname, workspaceId],
  );

  const change = useCallback(
    (app: AppAt): MenuItemSpec[] => [
      {
        id: 'pin',
        label: app.pinned ? 'Unpin' : 'Pin',
        icon: app.pinned ? PinOff : Pin,
        onSelect: () => void update({ pageId: app.id, expectedVersion: app.version, pinned: !app.pinned }).catch((e: unknown) => toast.error(errorText(e))),
      },
      { id: 'rename', label: 'Rename', icon: Pencil, onSelect: () => setNaming(app) },
    ],
    [update],
  );
  const end = useCallback((app: AppAt): MenuItemSpec[] => [{ separator: true }, { id: 'delete', label: 'Delete', icon: Trash2, danger: true, onSelect: () => void onDelete(app) }], [onDelete]);

  const window: ReactNode = naming && (
    <Suspense>
      <NameDialog
        title="Rename app"
        label="App name"
        verb="Rename"
        value={naming.title}
        maxLength={TITLE_MAX}
        onSave={(title) => update({ pageId: naming.id, expectedVersion: naming.version, title })}
        onClose={() => setNaming(undefined)}
      />
    </Suspense>
  );
  return { change, end, window };
}

/** The menu of the app that is open. */
export function useAppMenu(page: AppPage | undefined): { items: MenuItemSpec[]; window: ReactNode } {
  const navigate = useNavigate();
  const { change, end, window } = useAppActions();
  const tables = useMemo(() => tablesOf(page), [page]);
  if (!page) return { items: [], window: null };
  // The page is read live, so a save names the version it was made against, even after a change elsewhere.
  const app: AppAt = { id: page._id, title: page.title, version: page.version, projectId: page.projectId, pinned: page.pinned };
  const place = `/w/${page.workspaceId}${page.projectId ? `/p/${page.projectId}` : ''}`;
  const open = (id: string) => void navigate(`${place}/databases/${id}`);
  const items: MenuItemSpec[] = [
    ...(page.canEdit ? change(app) : []),
    ...(tables.length === 1
      ? [{ id: 'tables', label: `Open ${tables[0].name}`, icon: Table2, onSelect: () => open(tables[0].id) }]
      : tables.length
        ? [{ id: 'tables', label: 'Tables', icon: Table2, items: tables.map((t) => ({ id: t.id, label: t.name, icon: Table2, onSelect: () => open(t.id) })) }]
        : []),
    {
      id: 'link',
      label: 'Copy link',
      icon: Link2,
      onSelect: () => void copyText(new URL(appPageUrl(page), location.origin).href).then((ok) => ok && toast.success('Link copied')),
    },
    ...(page.canEdit ? end(app) : []),
  ];
  return { items, window };
}

/** The tables an app reads, each once, by name. */
function tablesOf(page: AppPage | undefined): { id: string; name: string }[] {
  const names = new Map((page?.bindings ?? []).flatMap((b) => (b.databaseName ? [[b.databaseId, b.databaseName] as const] : [])));
  return [...names].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
}
