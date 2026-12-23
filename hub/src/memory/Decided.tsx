import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useAction, useMutation, useQuery } from 'convex/react';
import { Archive, FileText, Pencil, RotateCcw } from 'lucide-react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { api, type Decision, type DecisionList, type Id } from '../../shared/api';
import { PageBar } from '@/components/PageBar';
import { Button } from '@/components/ui/button';
import { MenuArea, MenuMore } from '@/components/ui/menu-area';
import { PageSkeleton } from '@/components/ui/skeleton';
import { aiName } from '@/lib/aiName';
import { toastError } from '@/lib/errors';
import { plainWords } from '@/lib/plainWords';
import { useMinute } from '@/lib/useMinute';
import { useSkeletonDelay } from '@/shell/QueryState';
import { useCan, useWorkspace } from '@/shell/workspace';
import { DecisionForm, isKept, type Words } from './DecisionForm';
import { dayOf, decidedSaid } from './words';
import './memory.css';

/** The decisions about one project, or about the whole workspace, newest first. A changed one stays, struck through. */
export const useDecisions = (projectId?: Id<'projects'>, wanted = true) => {
  const w = useWorkspace();
  return useQuery(api.decisions.list, wanted ? { workspaceId: w.workspace._id, projectId: projectId ?? null, replaced: true } : 'skip');
};

/**
 * What was decided, why, by whom and where. The AIs read it before they start, so nobody asks twice. Each one is a page of its own
 * underneath, for the times a sentence is not enough.
 */
export function Decided() {
  const { projectId } = useParams();
  return <DecidedIn key={projectId ?? 'all'} projectId={projectId as Id<'projects'> | undefined} />;
}

function DecidedIn({ projectId }: { projectId?: Id<'projects'> }) {
  const w = useWorkspace();
  const base = `/w/${w.workspace._id}`;
  const list = useDecisions(projectId);
  const canEdit = useCan('docs', 'edit', projectId);
  const title = useRef<HTMLHeadingElement>(null);
  const late = useSkeletonDelay(!list);
  return (
    <div className="memory">
      <PageBar up={projectId && { label: 'Docs', to: `${base}/p/${projectId}/docs` }} title="Decided" under={title} />
      <article className="memory-page">
        <h1 ref={title}>
          Decided<i>.</i>
        </h1>
        <p className="memory-lede">Your AIs read this before they start, so nobody asks twice.</p>
        {list ? <List {...list} projectId={projectId} canEdit={canEdit && !list.syncs} /> : late && <PageSkeleton kind="doc" />}
        {projectId && list && (
          <p className="memory-note">
            What holds for every project is in <Link to={`${base}/decided`}>the workspace’s own list</Link>.
          </p>
        )}
      </article>
    </div>
  );
}

function List({ decisions, more, syncs, projectId, canEdit }: DecisionList & { projectId?: Id<'projects'>; canEdit: boolean }) {
  const w = useWorkspace();
  const navigate = useNavigate();
  const now = useMinute();
  const [address, setAddress] = useSearchParams();
  const me = w.me.name;
  const create = useMutation(api.decisions.create);
  const update = useAction(api.decisions.update);
  const replace = useMutation(api.decisions.replace);
  const archive = useMutation(api.decisions.remove);
  const restore = useMutation(api.docs.update);
  const place = `${w.me._id}.${projectId ?? ''}`;
  const slot = useCallback((kind: 'change' | 'edit', id: string) => `${place}.${kind}.${id}`, [place]);
  /** The one being changed or corrected: also after a reload, when something was written there. */
  const [doing, setDoing] = useState<{ id: string; kind: 'change' | 'edit' } | undefined>(() => {
    for (const { id } of decisions) for (const kind of ['change', 'edit'] as const) if (isKept(slot(kind, id))) return { id, kind };
    return undefined;
  });
  const byId = useMemo(() => new Map(decisions.map((d) => [d.id as string, d])), [decisions]);

  const add = (words: Words, replaces?: Id<'docs'>) =>
    create({ workspaceId: w.workspace._id, projectId, what: words.what, why: words.why, decidedBy: words.by || undefined, replaces });
  const correct = (d: Decision, words: Words) =>
    update({
      id: d.id,
      ...(words.what !== d.what && { what: words.what }),
      ...(words.by && words.by !== d.decidedBy && { decidedBy: words.by }),
      ...(words.why !== d.why && { why: words.why, revision: d.revision }),
    });
  const put = async (d: Decision) => {
    await archive({ id: d.id });
    toast('Decision archived', { duration: 8000, action: { label: 'Undo', onClick: () => void restore({ docId: d.id, archived: false }).catch(toastError) } });
  };
  const itemsFor = (id: string) => {
    const d = byId.get(id);
    if (!d) return [];
    return [
      { id: 'open', label: 'Open its page', icon: FileText, onSelect: () => void navigate(d.path) },
      ...(canEdit
        ? [
            { id: 'edit', label: 'Correct the words', icon: Pencil, onSelect: () => setDoing({ id, kind: 'edit' }) },
            ...(d.stands ? [] : [{ id: 'stand', label: 'It still stands', icon: RotateCcw, onSelect: () => void replace({ id: d.id, by: null }).catch(toastError) }]),
            { separator: true } as const,
            { id: 'archive', label: 'Archive', icon: Archive, onSelect: () => void put(d).catch(toastError) },
          ]
        : []),
    ];
  };
  const area = useRef<HTMLDivElement>(null);
  const left = useRef<string>(undefined);
  const close = () => {
    left.current = doing?.id;
    setDoing(undefined);
  };
  // The form has gone, so a keyboard goes back to the decision it was about.
  useEffect(() => {
    if (doing || !left.current) return;
    if (document.activeElement === document.body) area.current?.querySelector<HTMLElement>(`[data-menu="${left.current}"] button`)?.focus({ preventScroll: true });
    left.current = undefined;
  }, [doing]);

  return (
    <>
      {syncs && <p className="memory-note">This workspace is kept on several computers. Decisions cannot be written in one of those yet.</p>}
      {canEdit && (
        <DecisionForm
          slot={place}
          start={{ what: '', why: '', by: me }}
          focus={address.has('new')}
          save="Save"
          onSave={(words) => add(words).then(() => address.has('new') && setAddress({}, { replace: true }))}
        />
      )}
      <MenuArea ref={area} className="memory-lines" itemsFor={itemsFor}>
        <ol aria-label="Decisions">
          {decisions.map((d) => {
            const kind = doing?.id === d.id ? doing.kind : undefined;
            if (kind === 'edit')
              return (
                <li key={d.id} className="fact" data-writing>
                  <DecisionForm
                    open
                    focus
                    slot={slot('edit', d.id)}
                    start={{ what: d.what, why: d.why, by: d.decidedBy }}
                    fixed={d.cut || d.why.includes('\n')}
                    save="Save"
                    onSave={(words) => correct(d, words)}
                    onClose={close}
                  />
                </li>
              );
            return (
              <Row
                key={d.id}
                decision={d}
                changedAt={d.replacedBy && byId.get(d.replacedBy.id)?.at}
                me={me}
                now={now}
                onChange={canEdit && d.stands ? () => setDoing({ id: d.id, kind: 'change' }) : undefined}
                changing={kind === 'change'}
              >
                {kind === 'change' && (
                  <DecisionForm
                    open
                    focus
                    slot={slot('change', d.id)}
                    start={{ what: '', why: '', by: me }}
                    save="Save the change"
                    onSave={(words) => add(words, d.id)}
                    onClose={close}
                  />
                )}
              </Row>
            );
          })}
        </ol>
      </MenuArea>
      {!decisions.length && !syncs && <p className="memory-note">Nothing decided yet. Your AIs save one here when you settle something in a chat with them, and you can write one yourself.</p>}
      {more && <p className="memory-note">These are the newest {decisions.length}. Search finds the older ones.</p>}
    </>
  );
}

function Row({
  decision: d,
  changedAt,
  me,
  now,
  onChange,
  changing,
  children,
}: {
  decision: Decision;
  /** When what replaced it was decided. */
  changedAt?: number | null;
  me: string;
  now: number;
  onChange?: () => void;
  changing: boolean;
  /** The form that is changing it. */
  children?: ReactNode;
}) {
  const why = useMemo(() => plainWords(d.why), [d.why]);
  const ai = d.savedBy.includes(' via ') ? aiName(d.savedBy.slice(0, d.savedBy.lastIndexOf(' via '))) : undefined;
  const from = d.source;
  return (
    <li className="fact" data-menu={d.id} data-struck={changing ? 'now' : d.stands ? undefined : ''}>
      <p className="fact-text">
        <span>{d.what}</span>
      </p>
      <p className="fact-said">
        {decidedSaid(d, me, now)}.{' '}
        {d.replacedBy ? (
          <>
            Changed{changedAt ? ` ${dayOf(changedAt, now)}` : ''}: <Link to={d.replacedBy.path}>{d.replacedBy.what}</Link>
          </>
        ) : !d.stands ? (
          'It no longer stands.'
        ) : (
          <>
            {why}
            {d.cut && (
              <>
                {'… '}
                <Link to={d.path}>Read the rest</Link>
              </>
            )}
          </>
        )}
        {(ai || from) && (
          <span className="fact-from">
            {ai && `${ai} noted it`}
            {from && (ai ? ' in ' : 'Decided in ')}
            {from && (from.kind === 'conversation' ? `“${from.title}”` : <Link to={from.path}>{from.title}</Link>)}
          </span>
        )}
      </p>
      {!changing && (
        <div className="fact-tools">
          <MenuMore of={d.id} label={`More for ${d.what}`} className="fact-more" />
          {onChange && (
            <Button variant="secondary" className="fact-true" onClick={onChange}>
              Change
            </Button>
          )}
        </div>
      )}
      {children}
    </li>
  );
}
