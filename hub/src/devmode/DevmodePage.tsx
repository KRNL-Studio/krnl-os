import { useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { useParams } from 'react-router';
import { Check, Copy, ExternalLink, Pencil, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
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
import { errorText } from '@/lib/errors';
import { isMac } from '@/lib/keys';
import { bundlerSnippet, COPY_LOADER, INSTALL, policy, policyText, scriptSnippet } from './install';
import { devmodeShortcut, openWithDevmode } from './open';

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
  const [editing, setEditing] = useState<Site | 'new' | null>(null);
  const canManage = !!data?.canManage;
  return (
    <>
      <PageHeader trail={[homeCrumb(w, project._id), { label: 'Dev mode' }]}>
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
        {signing === false && (
          <p role="status" className="rounded-lg border border-dashed p-4 text-base text-muted-foreground">
            Signing is not configured on this server. Pins still work, but the Test panel cannot sign anyone in
            until the server has its dev mode keys.
          </p>
        )}
        {editing === 'new' && <SiteForm projectId={project._id} onDone={() => setEditing(null)} />}
        {data === undefined ? (
          <p role="status">Loading…</p>
        ) : data.sites.length === 0 ? (
          editing === null && (
            <div className="rounded-lg border border-dashed p-6 text-base text-muted-foreground">
              {canManage
                ? 'No sites yet. Add the address your app runs at to get its snippet.'
                : 'No sites yet. An owner or admin can add one.'}
            </div>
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
                onEdit={() => setEditing(site)}
              />
            ),
          )
        )}
        {data !== undefined && data.sites.length > 0 && <PolicyCard />}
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

/** What an app that sets a Content-Security-Policy has to allow while dev mode is open. */
function PolicyCard() {
  const os = window.location.origin;
  return (
    <section className="rounded-lg border p-4" aria-label="Content-Security-Policy">
      <h2 className="font-display text-lg font-semibold">If the app sets a Content-Security-Policy</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        While dev mode is open, add these to the matching directives. While it is closed, the app needs nothing from{' '}
        {new URL(os).host}: the loader is the app's own file.
      </p>
      <div className="mt-3">
        <CopyBlock text={policyText(os)} label="the directives" />
      </div>
      <ul className="mt-3 space-y-1 text-sm text-muted-foreground">
        {policy(os).map((p) => (
          <li key={p.directive}>
            <code className="font-mono text-xs">{p.directive}</code>: {p.why}.
          </li>
        ))}
      </ul>
    </section>
  );
}

function SiteCard({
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
  const shortcut = devmodeShortcut(isMac).join('+');
  const remove = async () => {
    if (!confirm(`Remove ${site.name}? Dev mode stops working on it at once. Its issues stay.`)) return;
    try {
      await archive({ siteId: site._id });
    } catch (e) {
      toast.error(errorText(e));
    }
  };
  return (
    <section className="rounded-lg border p-4" aria-label={site.name}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="font-display text-lg font-semibold">{site.name}</h2>
          <p className="text-sm text-muted-foreground">
            Pins go to {site.folderId ? folders.path(site.folderId) : 'the backlog'}
            {assignee ? `, assigned to ${assignee.name}` : ''}
            {site.priority ? `, ${PRIORITIES[priorityOf(site.priority)].label.toLowerCase()} priority` : ''}.
          </p>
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
      <div className="mt-4 space-y-3">
        <div>
          <p className="mb-1 text-sm font-medium">Add dev mode to the app</p>
          <p className="mb-2 text-sm text-muted-foreground">
            The loader is part of the app, so the code every visitor runs is the version the app installed.
          </p>
          <CopyBlock text={INSTALL} label="the install command" />
        </div>
        <div>
          <p className="mb-1 text-sm font-medium">With a bundler, where the app starts</p>
          <CopyBlock text={bundlerSnippet(site._id)} label="the import" />
        </div>
        <div>
          <p className="mb-1 text-sm font-medium">Without one, copy the file and include it</p>
          <div className="space-y-2">
            <CopyBlock text={COPY_LOADER} label="the copy command" />
            <CopyBlock text={scriptSnippet(site._id)} label="the script tag" />
          </div>
        </div>
        <p className="text-xs text-muted-foreground">
          It does nothing until someone opens dev mode with #krnl in the address or {shortcut}, and sends nothing to
          KRNL OS before then. Add <code className="font-mono">build</code> (the commit, to record which build a pin was
          left on) or <code className="font-mono">mount</code> (where the app serves its handler) as options, or as{' '}
          <code className="font-mono">data-build</code> and <code className="font-mono">data-mount</code> on the script.
        </p>
      </div>
    </section>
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
    <form onSubmit={(e) => void submit(e)} className="space-y-4 rounded-lg border p-4">
      <h2 className="font-display text-lg font-semibold">{site ? `Edit ${site.name}` : 'Add a site'}</h2>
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
        <dd className="min-w-0">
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
          <AssigneePicker
            projectId={projectId}
            folderId={folderId}
            value={who ? { _id: who.id, name: who.name, kind: who.kind, avatarUrl: who.avatarUrl } : undefined}
            onChange={(id) => setAssigneeId(id ?? undefined)}
          />
        </dd>
        <dt className="text-muted-foreground">Priority</dt>
        <dd>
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
    </form>
  );
}
