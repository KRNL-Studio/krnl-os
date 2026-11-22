import { useEffect, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link, useParams } from 'react-router';
import { Check, Copy, ExternalLink, Pencil, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Kbd } from '@/components/ui/kbd';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { PageHeader } from '@/shell/PageHeader';
import { homeCrumb } from '@/shell/crumbs';
import { useProject, useWorkspace } from '@/shell/workspace';
import { AssigneePicker, PriorityPicker } from '@/issues/pickers';
import { PRIORITIES, priorityOf } from '@/issues/meta';
import { FolderPicker } from '@/folders/FolderUI';
import { useFolders } from '@/folders/model';
import { useMentionables } from '@/chat/Composer';
import { agentDevice, agentOwnName, type Candidate } from '@/chat/mentionPicker';
import { useRunAvailability } from '@/agents/useRunAvailability';
import { errorText } from '@/lib/errors';
import { isMac } from '@/lib/keys';
import { policy, policyText } from './install';
import { APP_ORIGIN } from '../../shared/securityHeaders';
import { memberRequest, nativeDevmodeToken, type MemberPublication } from './member';
import { devmodeShortcut, openWithDevmode } from './open';
import { confirmAction } from '@/lib/confirm';

type Site = {
  _id: Id<'sites'>;
  name: string;
  origins: string[];
  folderId?: Id<'folders'>;
  assigneeId?: Id<'members'>;
  /** What its pins start at: 1 urgent to 4 low. Missing is none. */
  priority?: number;
};

/** A project's dev mode sites: where the pencil works, and where its pins go. */
export function DevmodePage() {
  const { projectId } = useParams();
  const { project } = useProject(projectId)!;
  const w = useWorkspace();
  const data = useQuery(api.devmode.sites, { projectId: project._id });
  const signing = useQuery(api.devmode.signing, {});
  const [publication, setPublication] = useState<MemberPublication | null>(null);
  const member = publication?.workspace === w.workspace._id ? publication : null;
  useEffect(() => {
    const token = nativeDevmodeToken();
    if (!token) return;
    const abort = new AbortController();
    void memberRequest<MemberPublication>(token, undefined, abort.signal)
      .then((value) => { if (!abort.signal.aborted) setPublication(value); })
      .catch(() => {});
    return () => abort.abort();
  }, []);
  const [editing, setEditing] = useState<Site | 'new' | null>(null);
  const canManage = !!data?.canManage;
  return (
    <>
      <PageHeader trail={[homeCrumb(w, project._id), { label: 'Dev mode' }]}>
        {member && (
          <Button size="sm" variant="outline" render={<Link to="/connect/devmode?member=1" />}>
            Enter connection code
          </Button>
        )}
        {canManage && editing === null && (
          <Button size="sm" variant="outline" onClick={() => setEditing('new')}>
            <Plus aria-hidden /> Add a site
          </Button>
        )}
      </PageHeader>
      <div className="mx-auto w-full max-w-3xl space-y-6 px-4 py-6 sm:px-6">
        <p className="text-base text-muted-foreground">
          Dev mode puts a pencil on the apps {project.name} builds. Point at anything on the page, say what is wrong,
          and it becomes an issue here, with the element, screenshots and what led up to it. Only people who can add
          issues in this project can connect.
        </p>
        {signing === false && !member?.signing && (
          <p role="status" className="rounded-lg bg-muted px-3 py-2 text-base text-muted-foreground">
            Signing is not configured on this server. Pins still work, but the Test panel cannot sign anyone in
            until the server has its dev mode keys.
          </p>
        )}
        {editing === 'new' && <SiteForm projectId={project._id} onDone={() => setEditing(null)} />}
        {data === undefined ? (
          <p role="status">Loading…</p>
        ) : data.sites.length === 0 ? (
          editing === null && (
            <Card variant="padded" className="text-base text-muted-foreground">
              {canManage
                ? 'No sites yet. Add the address your app runs at to get its snippet.'
                : 'No sites yet. An owner or admin can add one.'}
            </Card>
          )
        ) : (
          data.sites.map((site) =>
            editing !== null && editing !== 'new' && editing._id === site._id ? (
              <SiteForm key={site._id} projectId={project._id} site={site} onDone={() => setEditing(null)} />
            ) : (
              <SiteCard
                key={site._id}
                projectId={project._id}
                site={site}
                canManage={canManage}
                member={member?.origin}
                onEdit={() => setEditing(site)}
              />
            ),
          )
        )}
        {data !== undefined && data.sites.length > 0 && <PolicyCard member={member?.origin} />}
      </div>
    </>
  );
}

/** A snippet with its copy button. `label` says what is copied, for screen readers. */
function CopyBlock({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error('Could not copy. Select the text and copy it.');
    }
  };
  return (
    <div className="flex items-start gap-2">
      <code className="block min-w-0 flex-1 whitespace-pre-wrap break-all rounded-md bg-muted px-3 py-2 font-mono text-xs">
        {text}
      </code>
      <Button size="sm" variant="outline" onClick={() => void copy()} aria-label={`Copy ${label}`}>
        {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
      </Button>
    </div>
  );
}

/** What an app that sets a Content-Security-Policy has to allow for dev mode. */
function PolicyCard({ member }: { member?: string }) {
  const os = member ? APP_ORIGIN : window.location.origin;
  return (
    <Card variant="padded" render={<section />} aria-label="Content-Security-Policy">
      <h2 className="font-display text-lg font-semibold">If the app sets a Content-Security-Policy</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        {member
          ? 'Allow the local loader and the pinned overlay script. The frame uses the home device address.'
          : <>Add these to the matching directives. The snippet is a file from {new URL(os).host}, so every page needs
            script-src; the rest are used only while dev mode is open.</>}
      </p>
      <div className="mt-3">
        <CopyBlock text={policyText(os, member)} label="the directives" />
      </div>
      <ul className="mt-3 space-y-1 text-sm text-muted-foreground">
        {policy(os, member).map((p) => (
          <li key={p.directive}>
            <code className="font-mono text-xs">{p.directive}</code>: {p.why}.
          </li>
        ))}
      </ul>
    </Card>
  );
}

function SiteCard({
  projectId,
  site,
  canManage,
  member,
  onEdit,
}: {
  projectId: Id<'projects'>;
  site: Site;
  canManage: boolean;
  member?: string;
  onEdit: () => void;
}) {
  const archive = useMutation(api.devmode.archiveSite);
  const folders = useFolders(projectId);
  const people = useMentionables();
  const assignee = people.find((p) => p.id === site.assigneeId);
  const snippet = member
    ? `<script src="/devmode-loader.js" data-site="${site._id}" data-member-origin="${member}" defer></script>`
    : `<script src="${window.location.origin}/devmode.js" data-site="${site._id}" async></script>`;
  const shortcut = devmodeShortcut(isMac).join('+');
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
  return (
    <Card render={<section />} variant="padded" aria-label={site.name}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-md font-semibold">{site.name}</h2>
          <p className="text-sm text-muted-foreground">
            Pins go to {site.folderId ? folders.path(site.folderId) : 'the backlog'}
            {assignee ? `, assigned to ${assignee.name}` : ''}
            {site.priority ? `, ${PRIORITIES[priorityOf(site.priority)].label.toLowerCase()} priority` : ''}.
          </p>
          {assignee?.kind === 'agent' && <PinsStartRuns agent={assignee} />}
        </div>
        {canManage && (
          <div className="flex gap-1">
            <Button size="sm" variant="ghost" onClick={onEdit}>
              <Pencil aria-hidden /> Edit
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void remove()} aria-label={`Remove ${site.name}`}>
              <Trash2 aria-hidden />
            </Button>
          </div>
        )}
      </div>
      <ul className="mt-3 space-y-1">
        {site.origins.map((origin) => (
          <li key={origin} className="flex min-w-0 items-center gap-2 text-base">
            <span className="truncate font-mono text-sm">{origin}</span>
            <a
              className="inline-flex shrink-0 items-center gap-1 text-sm font-medium text-primary hover:underline"
              href={openWithDevmode(origin)}
              target="_blank"
              rel="noopener noreferrer"
            >
              Open with dev mode <ExternalLink className="size-3.5" aria-hidden />
            </a>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-sm text-muted-foreground">
        On the app, press <Kbd>{shortcut}</Kbd> to open or close dev mode.
      </p>
      <div className="mt-4">
        <p className="mb-1 text-sm font-medium">Add this to the app's pages</p>
        {member && (
          <p className="mb-2 text-sm text-muted-foreground">
            Copy dist/devmode-loader.js from the pinned @krnl/devmode package to the app's public folder.
          </p>
        )}
        <CopyBlock text={snippet} label="the snippet" />
        <p className="mt-2 text-xs text-muted-foreground">
          It does nothing until someone opens dev mode with #krnl in the address or {shortcut}. If the app sets a
          Content-Security-Policy, it needs the directives listed under the sites.
        </p>
      </div>
    </Card>
  );
}

/** Pins assigned to an agent each start a run of it as whoever adds them, and the overlay on the site
 *  asks nothing (it is a released file that cannot change), so the site says so here (KOB-66). */
function PinsStartRuns({ agent }: { agent: Candidate }) {
  const run = useRunAvailability()?.find((a) => a.agentId === agent.id);
  const own = agentOwnName(agent.name);
  const device = run?.device ?? agentDevice(agent.name);
  return (
    <p className="text-sm text-muted-foreground">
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
    <Card
      render={<form onSubmit={(e) => void submit(e)} aria-label={site ? `Edit ${site.name}` : 'Add a site'} />}
      variant="padded"
      className="space-y-4"
    >
      <h2 className="text-md font-semibold">{site ? `Edit ${site.name}` : 'Add a site'}</h2>
      <div className="space-y-1.5">
        <Label htmlFor="devmode-name">Name</Label>
        <Input
          id="devmode-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="ResumeGuru app"
          maxLength={80}
          required
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="devmode-origins">Addresses</Label>
        <Textarea
          id="devmode-origins"
          value={origins}
          onChange={(e) => setOrigins(e.target.value)}
          placeholder={'https://app.example.com\nhttps://staging.example.com\nhttp://localhost:5173'}
          rows={3}
          className="font-mono text-sm"
        />
        <p className="text-xs text-muted-foreground">
          One per line, exactly as the browser shows them: https, or http on localhost. Dev mode works only on these.
        </p>
      </div>
      <dl className="grid grid-cols-[96px_1fr] items-center gap-y-2 text-base">
        <dt className="text-muted-foreground">Folder</dt>
        {/* The picker and its hint wrap as two pieces, so a phone puts the hint under the picker, not around it. */}
        <dd className="flex min-w-0 flex-wrap items-center gap-x-2">
          <FolderPicker
            projectId={projectId}
            value={folderId}
            onChange={(id) => setFolderId(id ?? undefined)}
            className="max-w-full"
          />
          {!folderId && <span className="text-sm text-muted-foreground"> Pins go to the backlog</span>}
        </dd>
        <dt className="text-muted-foreground">Assign to</dt>
        <dd>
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
        <dt className="text-muted-foreground">Priority</dt>
        <dd className="flex min-w-0 flex-wrap items-center gap-x-2">
          <PriorityPicker value={priority} onChange={setPriority} />
          {!priority && <span className="text-sm text-muted-foreground"> Pins start with none</span>}
        </dd>
      </dl>
      {error && (
        <p role="alert" className="text-base text-destructive">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" disabled={busy || !name.trim() || !origins.trim()}>
          {busy ? 'Saving…' : 'Save'}
        </Button>
      </div>
    </Card>
  );
}
