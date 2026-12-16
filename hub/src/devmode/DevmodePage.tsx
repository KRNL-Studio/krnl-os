import { useEffect, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { useParams } from 'react-router';
import { Check, CircleHelp, Copy, ExternalLink, Globe, Pencil, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Empty } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { KbdKeys } from '@/components/ui/kbd';
import { Label } from '@/components/ui/label';
import { List, ListRow } from '@/components/ui/list-row';
import { ListSkeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { Hint } from '@/components/Hint';
import { PageBody, PageHeader } from '@/shell/PageHeader';
import { useSkeletonDelay } from '@/shell/QueryState';
import { homeCrumb } from '@/shell/crumbs';
import { useLocality } from '@/shell/locality';
import { useProject, useWorkspace } from '@/shell/workspace';
import { AssigneePicker, PriorityPicker } from '@/issues/pickers';
import { PRIORITIES, priorityOf } from '@/issues/meta';
import { FolderPicker } from '@/folders/FolderUI';
import { useFolders } from '@/folders/model';
import { useCopy } from '@/lib/clipboard';
import { useMentionables } from '@/chat/Composer';
import { agentDevice, agentOwnName, type Candidate } from '@/chat/mentionPicker';
import { useRunAvailability } from '@/agents/useRunAvailability';
import { errorText } from '@/lib/errors';
import { isMac } from '@/lib/keys';
import { useIsMobile } from '@/hooks/use-mobile';
import { policy, policyText } from './install';
import { devmodeShortcut, onThisComputer, openWithDevmode } from './open';
import { fetchHandoffMode, NO_APP_BEFORE, type HandoffMode } from './handoffMode';
import { confirmAction } from '@/lib/confirm';

/** How Connect is approved on this KRNL OS, once its config has said (undefined until then). */
function useHandoffMode(): HandoffMode | undefined {
  const [mode, setMode] = useState<HandoffMode>();
  useEffect(() => {
    const stop = new AbortController();
    void fetchHandoffMode(stop.signal).then((m) => {
      if (!stop.signal.aborted) setMode(m);
    });
    return () => stop.abort();
  }, []);
  return mode;
}

type Site = {
  _id: Id<'sites'>;
  name: string;
  origins: string[];
  folderId?: Id<'folders'>;
  assigneeId?: Id<'members'>;
  /** What its pins start at: 1 urgent to 4 low. Missing is none. */
  priority?: number;
};

/**
 * A project's dev mode sites (spec 7, Dev mode): where the pencil works and where its pins go. Read width; each site
 * is a row with its addresses, its snippet and the key that opens dev mode under it. Before the first site the page
 * is one line and "Set up dev mode".
 */
export function DevmodePage() {
  const { projectId } = useParams();
  const { project } = useProject(projectId)!;
  const w = useWorkspace();
  const mobile = useIsMobile();
  const local = useLocality() === 'local';
  // Whether Connect on a site can be approved here at all: not from a browser on a core with no window (F22).
  const handoff = useHandoffMode();
  const data = useQuery(api.devmode.sites, { projectId: project._id });
  const signing = useQuery(api.devmode.signing, {});
  const [editing, setEditing] = useState<Site | 'new' | null>(null);
  const late = useSkeletonDelay(data === undefined);
  const canManage = !!data?.canManage;
  const add = canManage && !!data?.sites.length && (
    <Hint label={mobile ? 'Add a site' : undefined}>
      <Button
        variant="ghost"
        size={mobile ? 'icon-sm' : 'sm'}
        aria-label={mobile ? 'Add a site' : undefined}
        onClick={() => setEditing('new')}
      >
        <Plus aria-hidden />
        {!mobile && 'Add a site'}
      </Button>
    </Hint>
  );
  return (
    <>
      <PageHeader trail={[homeCrumb(w, project._id), { label: 'Dev mode' }]} actions={add} />
      {data && !data.sites.length ? (
        <Empty
          line={canManage ? 'Dev mode is not set up' : 'No sites yet'}
          action={canManage ? { label: 'Set up dev mode', icon: Plus, onClick: () => setEditing('new') } : undefined}
        />
      ) : (
        <PageBody width="read">
          {data === undefined ? (
            late && <ListSkeleton density="default" rows={3} columns={['16px']} />
          ) : (
            <>
              {onThisComputer(window.location.origin) && (
                <div role="note" className="mb-6 grid gap-1 text-xs leading-5 text-subtle-foreground">
                  <p>
                    This KRNL OS runs on this computer, at {window.location.host}. The snippet and the Test panel work
                    only for apps that run on this computer too, such as one at http://localhost:5173, opened in a
                    browser here. Nobody else can reach them.
                  </p>
                  <p>
                    For the Test panel, give the app's dev mode handler this issuer:{' '}
                    <code className="font-mono">{window.location.origin}</code>. It checks each pass against that
                    address, so the app's server must run here as well.
                  </p>
                  {local && (
                    <p>
                      Connect on a site asks you to approve it here, in the KRNL OS window. Your browser is never signed
                      in to this KRNL OS: it waits for your answer and then connects.
                    </p>
                  )}
                  {!local && handoff === 'app' && (
                    <p data-slot="devmode-no-app">
                      Connect on a site is approved in the KRNL OS app, and this KRNL OS has no app window. {NO_APP_BEFORE}
                    </p>
                  )}
                </div>
              )}
              {signing === false && (
                <p role="status" className="mb-6 text-xs text-subtle-foreground">
                  Signing is not configured, so the Test panel cannot sign anyone in. Pins still work.
                </p>
              )}
              {data.sites.map((site) => (
                <SiteBlock
                  key={site._id}
                  projectId={project._id}
                  site={site}
                  canManage={canManage}
                  onEdit={() => setEditing(site)}
                />
              ))}
              <PolicySection />
            </>
          )}
        </PageBody>
      )}
      {editing !== null && (
        <Dialog open onOpenChange={(o) => !o && setEditing(null)}>
          <DialogContent size="md">
            <SiteForm
              projectId={project._id}
              site={editing === 'new' ? undefined : editing}
              onDone={() => setEditing(null)}
            />
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

/** A snippet with its copy button. `label` says what is copied, for screen readers. */
function CopyBlock({ text, label }: { text: string; label: string }) {
  const { copied, copy } = useCopy();
  return (
    <div className="flex items-start gap-1 rounded-lg bg-raised py-1 pr-1 pl-3">
      <code className="block min-w-0 flex-1 py-1 font-mono text-xs break-all whitespace-pre-wrap">{text}</code>
      <Hint label={`Copy ${label}`}>
        <Button size="icon-sm" variant="ghost" onClick={() => void copy(text)} aria-label={`Copy ${label}`}>
          {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
        </Button>
      </Hint>
    </div>
  );
}

/** What an app that sets a Content-Security-Policy has to allow for dev mode: one row per directive. */
function PolicySection() {
  const os = window.location.origin;
  return (
    <section aria-label="Content-Security-Policy" className="mt-10">
      <div className="mb-3 flex h-7 items-center">
        <h2 className="type-section">Content-Security-Policy</h2>
      </div>
      <CopyBlock text={policyText(os)} label="the directives" />
      {/* One muted line (spec 6.1); why each directive is there lives in the Hint. */}
      <p className="mt-2 flex items-center gap-1 text-xs text-subtle-foreground">
        Only if the app sets one: every page needs script-src, the rest apply while dev mode is open.
        <Hint label={policy(os).map((p) => `${p.directive}: ${p.why}`).join('. ')}>
          <Button variant="ghost" size="icon-xs" aria-label="Why each directive" className="text-faint-foreground max-md:hidden">
            <CircleHelp aria-hidden />
          </Button>
        </Hint>
      </p>
    </section>
  );
}

function SiteBlock({
  projectId,
  site,
  canManage,
  onEdit,
}: {
  projectId: Id<'projects'>;
  site: Site;
  canManage: boolean;
  onEdit: () => void;
}) {
  const archive = useMutation(api.devmode.archiveSite);
  const folders = useFolders(projectId);
  const people = useMentionables();
  const assignee = people.find((p) => p.id === site.assigneeId);
  const snippet = `<script src="${window.location.origin}/devmode.js" data-site="${site._id}" async></script>`;
  // The same key as the overlay listens for, as caps: ⌥ ⇧ K on a Mac, Alt Shift K elsewhere.
  const shortcut = [devmodeShortcut(isMac).map((k) => (k === 'Option' ? 'Alt' : k))];
  const remove = async () => {
    const yes = await confirmAction({
      title: `Remove ${site.name}?`,
      description: 'Dev mode stops working on it at once. Its issues stay.',
      confirmLabel: 'Remove',
      destructive: true,
    });
    if (!yes) return;
    try {
      await archive({ siteId: site._id });
    } catch (e) {
      toast.error(errorText(e));
    }
  };
  const goes = [
    `Pins go to ${site.folderId ? folders.path(site.folderId) : 'the backlog'}`,
    assignee && `assigned to ${assignee.name}`,
    site.priority && `${PRIORITIES[priorityOf(site.priority)].label.toLowerCase()} priority`,
  ]
    .filter(Boolean)
    .join(', ');
  return (
    <section aria-label={site.name} className="mb-10">
      <List aria-label={site.name} density="two-line" columns={['16px']}>
        <ListRow
          title={site.name}
          titleWeight={500}
          secondary={goes}
          lead={[<Globe key="i" className="size-4 text-faint-foreground" aria-hidden />]}
          persistentActions={
            canManage ? (
              <span className="flex items-center">
                <Hint label="Edit">
                  <Button size="icon-sm" variant="ghost" onClick={onEdit} aria-label="Edit">
                    <Pencil aria-hidden />
                  </Button>
                </Hint>
                <Hint label="Remove">
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    onClick={() => void remove()}
                    aria-label={`Remove ${site.name}`}
                  >
                    <Trash2 aria-hidden />
                  </Button>
                </Hint>
              </span>
            ) : undefined
          }
        />
      </List>
      <div className="mt-2 grid gap-3">
        {assignee?.kind === 'agent' && <PinsStartRuns agent={assignee} />}
        <ul className="grid gap-1">
          {site.origins.map((origin) => (
            <li key={origin} className="flex min-h-8 min-w-0 items-center gap-3 text-base">
              <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{origin}</span>
              <a
                className="ml-auto inline-flex shrink-0 items-center gap-1 text-sm text-foreground underline-offset-2 hover:underline"
                href={openWithDevmode(origin)}
                target="_blank"
                rel="noopener noreferrer"
              >
                Open with dev mode <ExternalLink className="size-3.5 text-faint-foreground" aria-hidden />
              </a>
            </li>
          ))}
        </ul>
        <CopyBlock text={snippet} label="the snippet" />
        {/* Plain inline text, so the line wraps as a sentence and the key cap stays in it. */}
        <p className="text-xs leading-5 text-subtle-foreground">
          Add it to the app's pages. It does nothing until someone opens dev mode: press{' '}
          <KbdKeys keys={shortcut} mac={isMac} className="align-middle" /> on the app or add #krnl to the address.
          {onThisComputer(window.location.origin) && ' It loads from this computer, so it works only here.'}
        </p>
      </div>
    </section>
  );
}

/** Pins assigned to an agent each start a run of it as whoever adds them, and the overlay on the site
 *  asks nothing (it is a released file that cannot change), so the site says so here (KOB-66). */
function PinsStartRuns({ agent }: { agent: Candidate }) {
  const run = useRunAvailability()?.find((a) => a.agentId === agent.id);
  const own = agentOwnName(agent.name);
  const device = run?.device ?? agentDevice(agent.name);
  return (
    <p className="text-xs text-subtle-foreground">
      {run && !run.runner
        ? `${own} has no runner connected, so no run starts: it finds each pin in its inbox.`
        : `Each pin added here starts a run of ${own}${device ? ` on ${device}` : ''}, as the person who adds it. Dev mode does not ask first.`}
    </p>
  );
}

function SiteForm({ projectId, site, onDone }: { projectId: Id<'projects'>; site?: Site; onDone: () => void }) {
  const save = useMutation(api.devmode.saveSite);
  const people = useMentionables();
  const [name, setName] = useState(site?.name ?? '');
  const [origins, setOrigins] = useState(site?.origins.join('\n') ?? '');
  const [folderId, setFolderId] = useState<Id<'folders'> | undefined>(site?.folderId);
  const [assigneeId, setAssigneeId] = useState<Id<'members'> | undefined>(site?.assigneeId);
  const [priority, setPriority] = useState(site?.priority ?? 0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const who = people.find((p) => p.id === assigneeId);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await save({
        projectId,
        siteId: site?._id,
        name,
        origins: origins.split(/[\s,]+/).filter(Boolean),
        folderId,
        assigneeId,
        priority: priority || undefined,
      });
      onDone();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  return (
    <form
      onSubmit={(e) => void submit(e)}
      aria-label={site ? `Edit ${site.name}` : 'Add a site'}
      className="grid gap-4"
    >
      <DialogHeader>
        <DialogTitle>{site ? `Edit ${site.name}` : 'Add a site'}</DialogTitle>
      </DialogHeader>
      <div className="grid gap-1.5">
        <Label htmlFor="devmode-name">Name</Label>
        <Input
          id="devmode-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Customer app"
          maxLength={80}
          required
        />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="devmode-origins">Addresses</Label>
        <Textarea
          id="devmode-origins"
          value={origins}
          onChange={(e) => setOrigins(e.target.value)}
          placeholder={'https://app.example.com\nhttp://localhost:5173'}
          rows={3}
        />
        <p className="text-xs text-subtle-foreground">
          One a line, as the browser shows them: https, or http on localhost
        </p>
      </div>
      <dl className="grid grid-cols-[88px_1fr] items-center gap-y-1 text-base">
        <dt className="text-xs text-subtle-foreground">Folder</dt>
        {/* The picker and its hint wrap as two pieces, so a phone puts the hint under the picker, not around it. */}
        <dd className="flex min-h-8 min-w-0 flex-wrap items-center gap-x-2">
          <FolderPicker
            projectId={projectId}
            value={folderId}
            onChange={(id) => setFolderId(id ?? undefined)}
            className="max-w-full"
          />
          {!folderId && <span className="text-xs text-subtle-foreground">Pins go to the backlog</span>}
        </dd>
        <dt className="text-xs text-subtle-foreground">Assign to</dt>
        <dd className="min-h-8">
          {/* Choosing who pins go to starts nothing, so it does not ask; the line below says what each pin will do. */}
          <AssigneePicker
            askBeforeRun={false}
            projectId={projectId}
            folderId={folderId}
            value={who ? { _id: who.id, name: who.name, kind: who.kind, avatarUrl: who.avatarUrl } : undefined}
            onChange={(id) => setAssigneeId(id ?? undefined)}
          />
          {who?.kind === 'agent' && <PinsStartRuns agent={who} />}
        </dd>
        <dt className="text-xs text-subtle-foreground">Priority</dt>
        <dd className="flex min-h-8 min-w-0 flex-wrap items-center gap-x-2">
          <PriorityPicker value={priority} onChange={setPriority} />
          {!priority && <span className="text-xs text-subtle-foreground">Pins start with none</span>}
        </dd>
      </dl>
      {error && (
        <p role="alert" className="text-base text-danger-fg">
          {error}
        </p>
      )}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" disabled={busy || !name.trim() || !origins.trim()}>
          {site ? 'Save' : 'Add site'}
        </Button>
      </DialogFooter>
    </form>
  );
}
