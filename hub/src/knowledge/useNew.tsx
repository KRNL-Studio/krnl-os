import { useEffect, useEffectEvent, useState, type ReactNode } from 'react';
import { useAction, useMutation } from 'convex/react';
import { useNavigate } from 'react-router';
import { FileUp, FolderPlus, ListChecks, Shapes, Sheet as SheetIcon } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import type { Id, LibraryKind } from '../../shared/api';
import type { MenuItemSpec } from '@/components/ui/context-menu';
import { useAppPagesAvailable } from '@/appPages/useAppPages';
import { NewBoardDialog } from '@/boards/NewBoard';
import type { BoardTemplate } from '@/boards/templates';
import { FolderNameDialog } from '@/folders/FolderUI';
import { useCanOrganise } from '@/folders/model';
import { errorText } from '@/lib/errors';
import { plainKey } from '@/lib/keys';
import { useCan, useShellActions, useWorkspace } from '@/shell/workspace';
import { useImportDocument } from './ImportDocument';
import { templates, type DocType } from './templates';

/** A note is a page like any other, and a decision is written in the list of them. */
type Template = Exclude<DocType, 'note' | 'decision'>;
const TEMPLATES = (Object.keys(templates) as DocType[]).filter((t): t is Template => t !== 'note' && t !== 'decision');

/** One of the four things a person starts from. */
export type Start = { kind: Exclude<LibraryKind, 'file'>; label: string; hint: string; make: () => void };

/**
 * Everything that can be made in a place: the workspace, a project or a folder of one. `starts` are the four kinds, `more` the
 * other ways in (a template, a file, a folder), and `element` holds their dialogs. N makes a page. Among the apps an app is all there
 * is to make, and N makes that.
 */
export function useNew({ projectId, folderId, apps }: { projectId?: Id<'projects'>; folderId?: Id<'folders'>; apps?: boolean }): {
  starts: Start[];
  more: MenuItemSpec[];
  busy: boolean;
  element: ReactNode;
} {
  const w = useWorkspace();
  const workspaceId = w.workspace._id;
  const navigate = useNavigate();
  const canWrite = useCan('docs', 'edit', projectId);
  const canDraw = useCan('boards', 'edit', projectId);
  const canOrganise = useCanOrganise(projectId ?? '');
  const hasApps = useAppPagesAvailable(workspaceId);
  const { newAppPage } = useShellActions();
  const createDoc = useMutation(api.docs.create);
  const createTable = useMutation(api.databases.create);
  const createBoard = useMutation(api.boards.create);
  const importDocument = useAction(api.knowledge.importDocument);
  const importer = useImportDocument({ workspaceId, projectId, folderId });
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<'canvas' | 'folder' | null>(null);
  const base = `/w/${workspaceId}${projectId ? `/p/${projectId}` : ''}`;
  const place = { workspaceId, projectId, folderId };

  const making = async (make: () => Promise<string>) => {
    if (busy) return;
    setBusy(true);
    try {
      navigate(base + (await make()));
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const page = (template?: Template) =>
    void making(async () => {
      if (!template) return `/docs/${await createDoc(place)}?new=1`;
      const id = crypto.randomUUID();
      const { docId } = await importDocument({
        ...place,
        title: 'Untitled',
        markdown: templates[template].markdown,
        docType: template,
        sourceId: `template:${id}`,
        sourceHash: id,
      });
      return `/docs/${docId}?new=1`;
    });
  const table = (after = '') => void making(async () => `/databases/${await createTable({ ...place, name: 'Untitled table' })}${after}`);
  const canvas = (template: BoardTemplate | null) =>
    making(async () => {
      const id = await createBoard({ ...place, ...(template && { name: template.name, board: JSON.stringify(template.make(template.name)) }) });
      setAsking(null);
      return `/boards/${id}`;
    });

  const app = () => newAppPage({ projectId, folderId });

  const onKey = useEffectEvent((e: KeyboardEvent) => {
    if (e.key.toLowerCase() !== 'n' || e.shiftKey || !plainKey(e) || !canWrite || (apps && !hasApps)) return;
    e.preventDefault();
    if (apps) app();
    else page();
  });
  useEffect(() => {
    const listen = (e: KeyboardEvent) => onKey(e);
    window.addEventListener('keydown', listen);
    return () => window.removeEventListener('keydown', listen);
  }, []);

  const starts: Start[] = apps ? [] : [
    ...(canWrite
      ? [
          { kind: 'page' as const, label: 'Page', hint: 'Words, pictures, anything', make: () => page() },
          { kind: 'table' as const, label: 'Table', hint: 'Rows you can sort and count', make: () => table() },
        ]
      : []),
    ...(canDraw ? [{ kind: 'canvas' as const, label: 'Canvas', hint: 'Room to draw and think', make: () => setAsking('canvas') }] : []),
  ];
  if (canWrite && hasApps) starts.push({ kind: 'app', label: 'App', hint: 'Ask an AI to build it', make: app });
  const more: MenuItemSpec[] = apps ? [] : [
    ...(canWrite
      ? [
          {
            id: 'template',
            label: 'Page from a template',
            icon: Shapes,
            items: TEMPLATES.map((t) => ({ id: t, label: templates[t].label, onSelect: () => page(t) })),
          },
          ...(folderId ? [] : [{ id: 'decision', label: 'Decision', icon: ListChecks, onSelect: () => void navigate(`${base}/decided?new=1`) }]),
          { id: 'import', label: 'Markdown or JSON file', icon: FileUp, onSelect: importer.open },
          { id: 'sheet', label: 'Google Sheet', icon: SheetIcon, onSelect: () => table('?import=sheet') },
        ]
      : []),
    ...(projectId && canOrganise ? [{ id: 'folder', label: 'Folder', icon: FolderPlus, onSelect: () => setAsking('folder') }] : []),
  ];

  return {
    starts,
    more,
    busy: busy || importer.busy,
    element: (
      <>
        {importer.element}
        <NewBoardDialog open={asking === 'canvas'} onOpenChange={(open) => setAsking(open ? 'canvas' : null)} onPick={canvas} />
        {asking === 'folder' && projectId && (
          <FolderNameDialog
            projectId={projectId}
            parentId={folderId}
            onClose={(id) => {
              setAsking(null);
              if (id) navigate(`${base}/f/${id}`);
            }}
          />
        )}
      </>
    ),
  };
}
