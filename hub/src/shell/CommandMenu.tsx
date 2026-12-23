import { useServerReason } from '@/components/serverAction';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation } from 'convex/react';
import { matchPath, useLocation, useNavigate } from 'react-router';
import { toast } from 'sonner';
import { api, type Id } from '../../shared/api';
import { errorText } from '@/lib/errors';
import { afterPages, plainKey, type SequenceBinding } from '@/lib/keys';
import { Find as FindWindow, NewIssueDialog } from '@/lib/lazyPages';
import { sequenceOf } from '@/lib/shortcuts';
import { useKeySequences } from '@/lib/useKeys';
import { Arriving } from './Arriving';
import type { Makes, Step } from './find/Find';
import { listedProjects } from './projectPages';
import { placesOf } from './useRail';
import { atLeast, useWorkspace } from './workspace';

/**
 * The command menu, and the keys that work from anywhere in a workspace: G then a letter goes to a page, C makes an issue and N a doc
 * when the page on screen has not taken the key.
 */
export function CommandMenu({
  open,
  onOpenChange,
  onNewProject,
  onNewAppPage,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onNewProject: () => void;
  onNewAppPage: () => void;
}) {
  const w = useWorkspace();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const createDoc = useMutation(api.docs.create);
  const createBoard = useMutation(api.boards.create);

  const base = `/w/${w.workspace._id}`;
  const projects = listedProjects(w);
  const here = matchPath('/w/:workspaceId/p/:projectId/*', pathname)?.params.projectId;
  const current = projects.find((p) => p.project._id === here) ?? null;

  // Where a new thing goes: the project you are in when you may add there, otherwise the workspace or the one project.
  const canIn = (feature: 'issues' | 'docs' | 'boards') => projects.filter((p) => atLeast(p.perms[feature], 'edit'));
  const issueProjects = canIn('issues');
  const homeFor = (feature: 'docs' | 'boards'): { projectId?: Id<'projects'> } | null => {
    if (current && atLeast(current.perms[feature], 'edit')) return { projectId: current.project._id };
    if (atLeast(w.perms[feature], 'edit')) return {};
    const only = canIn(feature);
    return only.length ? { projectId: only[0].project._id } : null;
  };
  const docHome = homeFor('docs');
  const boardHome = homeFor('boards');
  const issue: Makes['issue'] =
    current && atLeast(current.perms.issues, 'edit')
      ? current.project._id
      : issueProjects.length === 1
        ? issueProjects[0].project._id
        : issueProjects.length
          ? 'ask'
          : null;

  const [issueIn, setIssueIn] = useState<Id<'projects'> | null>(null);
  // The step the menu opens on: the root, or "New issue" when C is pressed with several projects to choose from.
  const [start, setStart] = useState<Step>('root');
  const openChange = (o: boolean) => {
    onOpenChange(o);
    if (!o) setStart('root');
  };
  const newIssue = () => {
    if (issue === 'ask') {
      setStart('new-issue');
      onOpenChange(true);
    } else if (issue) setIssueIn(issue);
  };
  // One new doc or board at a time: N pressed twice, or N and then "New doc", made two before the first one opened.
  const reason = useServerReason();
  const making = useRef(false);
  const makeOnce = async (make: () => Promise<void>) => {
    if (reason) {
      toast.error(reason);
      return;
    }
    if (making.current) return;
    making.current = true;
    try {
      await make();
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      making.current = false;
    }
  };
  const newDoc = async () => {
    if (!docHome) return;
    await makeOnce(async () => {
      const id = await createDoc({ workspaceId: w.workspace._id, ...docHome });
      await navigate(`${base}${docHome.projectId ? `/p/${docHome.projectId}` : ''}/docs/${id}?new=1`);
    });
  };
  const newBoard = async () => {
    if (!boardHome) return;
    await makeOnce(async () => {
      const id = await createBoard({ workspaceId: w.workspace._id, ...boardHome });
      await navigate(`${base}${boardHome.projectId ? `/p/${boardHome.projectId}` : ''}/boards/${id}`);
    });
  };

  const bindings = useMemo(
    () =>
      [...placesOf(w), { id: 'settings', keys: 'go.settings' } as const].flatMap((place): SequenceBinding<string>[] => {
        const keys = place.keys && sequenceOf(place.keys);
        return keys ? [{ keys, value: `/w/${w.workspace._id}/${place.id}` }] : [];
      }),
    [w],
  );
  useKeySequences(bindings, (to) => void navigate(to));
  const single = useRef({ newIssue, newDoc, canIssue: !!issue, canDoc: !!docHome });
  useEffect(() => {
    single.current = { newIssue, newDoc, canIssue: !!issue, canDoc: !!docHome };
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!plainKey(e) || e.shiftKey || e.repeat) return;
      const key = e.key.toLowerCase();
      const s = single.current;
      if (key === 'c' && s.canIssue) afterPages(e, () => single.current.newIssue());
      else if (key === 'n' && s.canDoc) afterPages(e, () => void single.current.newDoc());
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Mounted at the first use and kept, so it can fade out.
  const [used, setUsed] = useState(open);
  if (open && !used) setUsed(true);
  const [early, setEarly] = useState('');
  if (early && !open && !issueIn) setEarly('');
  return (
    <Arriving label={open ? 'Find or do anything' : issueIn && 'Issue title'} value={early} onChange={setEarly}>
      {used && (
        <FindWindow
          open={open}
          onOpenChange={openChange}
          start={start}
          early={early}
          makes={{
            issue,
            issueIn: setIssueIn,
            issueProjects,
            doc: docHome && (() => void newDoc()),
            board: boardHome && (() => void newBoard()),
            appPage: onNewAppPage,
            project: onNewProject,
          }}
        />
      )}
      {issueIn && <NewIssueDialog projectId={issueIn} open onOpenChange={(o) => !o && setIssueIn(null)} defaults={early ? { title: early } : undefined} />}
    </Arriving>
  );
}
