import { useEffect, useRef, useState } from 'react';
import { formatDistanceToNowStrict } from 'date-fns';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { Empty } from '@/components/ui/empty';
import { ListSkeleton } from '@/components/ui/skeleton';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { OptionSelect } from '@/components/OptionSelect';
import { SettingsList } from '@/pages/SettingsSection';
import { confirmAction } from '@/lib/confirm';
import { errorText } from '@/lib/errors';
import { useWorkspace } from '@/shell/workspace';
import type { ConnectorsState } from './useConnectorsStatus';
import {
  connectors,
  type ConnectorId,
  type ConnectorState,
  type ConnectorsCommand,
  type ConnectorsStatus,
} from './nativeConnectors';

const NAMES: Record<ConnectorId, { name: string; what: string }> = {
  'github': { name: 'GitHub billing', what: 'Actions and other GitHub spend, every 6 hours.' },
  'stripe': { name: 'Stripe', what: "Stripe's own fees, every 6 hours." },
  'burn-alerts': { name: 'Burn alerts', what: 'Warns in #burn-alerts about renewals, spend spikes and caps.' },
  'webhooks': { name: 'Webhooks', what: 'Vercel spend and other spend webhooks.' },
  'gmail': { name: 'Gmail', what: 'Receipts and invoices from billing senders.' },
  'calendar': { name: 'Calendar', what: 'Renewals as calendar events.' },
};

/** How often the section asks again while it is open, for Running, last sync and errors. */
const REFRESH_MS = 5000;
/** The core renews the connectors' key a month before it ends. Two weeks left means renewing failed. */
const KEY_WARN_MS = 14 * 24 * 60 * 60 * 1000;

/** What to say about the connectors' access key, if it ends within KEY_WARN_MS: it was not renewed. */
function keyEndingText(endsAt: number | undefined) {
  if (typeof endsAt !== 'number') return null;
  const left = endsAt - Date.now();
  if (left >= KEY_WARN_MS) return null;
  return `The connectors' access key ${left < 0 ? 'has ended' : 'ends soon'}, and KRNL OS could not renew it. An owner of this workspace can set a connector up again to renew it.`;
}

function lastSync(c: ConnectorState) {
  if (!c.lastSuccessAt) return 'Not synced yet';
  return `Synced ${formatDistanceToNowStrict(new Date(c.lastSuccessAt), { addSuffix: true })}`;
}

function StatusBadge({ c, running }: { c: ConnectorState; running: boolean }) {
  if (!c.available) return <Badge tone="neutral">Server or Cloud</Badge>;
  if (!c.configured) return <Badge tone="neutral">Not set up</Badge>;
  if (!c.enabled) return <Badge tone="neutral">Off</Badge>;
  if (!running) return <Badge tone="backlog">Not running</Badge>;
  if (c.loaded === false) return <Badge tone="blocked">Did not load</Badge>;
  if (c.syncing) return <Badge tone="progress">Syncing</Badge>;
  if ((c.failures ?? 0) > 0) return <Badge tone="blocked">Failing</Badge>;
  return <Badge tone="done">Running</Badge>;
}

/** Megabytes, as a person reads a download's size. */
function mb(bytes: number) {
  return `${Math.max(0, Math.round(bytes / 1_000_000))} MB`;
}

/** What stops connectors running on this computer, if anything, in plain words. */
function RuntimeNotice({
  status,
  onCheck,
  onRetry,
}: {
  status: ConnectorsStatus;
  onCheck: () => void;
  onRetry: () => void;
}) {
  const { node, minimumNode, bundled, download, downloadVersion } = status.runtime;
  if (!bundled) {
    return (
      <Card className="mb-4 p-4 text-base" role="status">
        <p className="font-medium">Connectors are not part of this copy of KRNL OS</p>
        <p className="mt-1 text-muted-foreground">
          It was built without them, so none can be set up here. The KRNL OS desktop release has them: install it to
          use connectors.
        </p>
      </Card>
    );
  }
  if (node.state === 'ready') return null;
  if (download?.state === 'downloading') {
    const { received, total } = download;
    return (
      <Card className="mb-4 p-4 text-base" role="status">
        <p className="font-medium">Downloading Node.js {downloadVersion} for connectors</p>
        {total ? (
          <>
            <progress className="mt-2 w-full" max={total} value={received} aria-label="Node.js download" />
            <p className="mt-1 text-muted-foreground">
              {mb(received)} of {mb(total)}. Connectors start once it is in place.
            </p>
          </>
        ) : (
          <p className="mt-1 text-muted-foreground">{mb(received)} so far. Connectors start once it is in place.</p>
        )}
      </Card>
    );
  }
  const install = (lead: string) => (
    <>
      {lead} Node.js {minimumNode} or newer from nodejs.org (on a Mac,{' '}
      <code className="font-mono text-sm">brew install node</code> works too), then check again.
    </>
  );
  if (download?.state === 'failed') {
    return (
      <Card className="mb-4 flex flex-wrap items-center gap-3 p-4 text-base" role="status">
        <div className="min-w-0 flex-1 basis-72">
          <p className="font-medium">Node.js could not be downloaded</p>
          <p className="mt-1">{download.message}</p>
          <p className="mt-1 text-muted-foreground">Connectors need it to run. {install('Or install')}</p>
        </div>
        <Button size="sm" onClick={onRetry}>
          Try again
        </Button>
        <Button variant="secondary" size="sm" onClick={onCheck}>
          Check again
        </Button>
      </Card>
    );
  }
  return (
    <Card className="mb-4 flex flex-wrap items-center gap-3 p-4 text-base" role="status">
      <div className="min-w-0 flex-1 basis-72">
        <p className="font-medium">
          {node.state === 'missing' ? 'Node.js is not installed' : `Node.js ${node.version} is too old`}
        </p>
        <p className="mt-1 text-muted-foreground">
          Connectors run on Node.js {minimumNode} or newer on this computer.{' '}
          {downloadVersion ? (
            <>
              KRNL OS downloads Node.js {downloadVersion} for connectors the first time you turn one on.{' '}
              {install('Or install')}
            </>
          ) : (
            install('Install')
          )}
        </p>
      </div>
      <Button variant="secondary" size="sm" onClick={onCheck}>
        Check again
      </Button>
    </Card>
  );
}

function SidecarLine({ status }: { status: ConnectorsStatus }) {
  const s = status.sidecar;
  if (s.state === 'running')
    return <p className="mb-4 text-base text-muted-foreground">Connectors are running on this computer.</p>;
  if (s.state === 'starting') return <p className="mb-4 text-base text-muted-foreground">Connectors are starting.</p>;
  if (s.state === 'restarting') {
    const why = s.lastError ?? `The connectors process ${s.lastExit}.`;
    return (
      <p className="mb-4 text-base" role="status">
        Connectors stopped: {why} They start again {formatDistanceToNowStrict(new Date(s.retryAt), { addSuffix: true })}
        .
      </p>
    );
  }
  return null;
}

type Field = {
  key: string;
  label: string;
  hint?: string;
  kind: 'text' | 'number' | 'secret' | 'owner-type';
  optional?: boolean;
};

const FIELDS: Partial<Record<ConnectorId, Field[]>> = {
  'github': [
    { key: 'owner', label: 'GitHub user or organisation', kind: 'text', hint: 'Whose billing to read, such as acme.' },
    { key: 'ownerType', label: 'Account type', kind: 'owner-type' },
    {
      key: 'usdToInrRate',
      label: 'Rupees per US dollar',
      kind: 'number',
      hint: 'GitHub bills in US dollars and the ledger is kept in rupees, so this rate is needed.',
    },
    {
      key: 'pat',
      label: 'Personal access token',
      kind: 'secret',
      hint: 'A fine-grained token that can read billing (Plan: read for a user, Administration: read for an organisation).',
    },
  ],
  'stripe': [
    {
      key: 'api_key',
      label: 'Restricted key',
      kind: 'secret',
      hint: 'rk_live_ or rk_test_, with read access to balance transactions. A secret key (sk_) is refused.',
    },
    {
      key: 'account',
      label: 'Account name',
      kind: 'text',
      optional: true,
      hint: 'A short name for this Stripe account, if you have more than one.',
    },
    {
      key: 'usdToInrRate',
      label: 'Rupees per US dollar',
      kind: 'number',
      optional: true,
      hint: 'Needed when Stripe charges its fees in US dollars.',
    },
  ],
  'burn-alerts': [],
};

const SECRET_KEYS = new Set(['pat', 'api_key']);

function SetupDialog({
  c,
  status,
  token,
  onClose,
  onSaved,
}: {
  c: ConnectorState;
  status: ConnectorsStatus;
  token: string;
  onClose: () => void;
  onSaved: (s: ConnectorsStatus) => void;
}) {
  const w = useWorkspace();
  const projects = w.projects.filter((p) => p.project.status !== 'archived');
  const fields = FIELDS[c.id] ?? [];
  const initial: Record<string, string> = {};
  for (const f of fields) {
    const v = c.config?.[f.key];
    const shown = typeof v === 'string' || typeof v === 'number' ? String(v) : '';
    initial[f.key] = f.kind === 'secret' ? '' : shown || (f.kind === 'owner-type' ? 'user' : '');
  }
  const [values, setValues] = useState(initial);
  const sameWorkspace = status.workspace?.id === w.workspace._id;
  const [project, setProject] = useState<string>(
    (sameWorkspace && status.workspace?.projectId) || projects[0]?.project._id || '',
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    setBusy(true);
    setError(null);
    const config: Record<string, unknown> = {};
    const secrets: Record<string, string> = {};
    for (const f of fields) {
      const v = values[f.key]?.trim() ?? '';
      if (SECRET_KEYS.has(f.key)) {
        if (v) secrets[f.key] = v;
      } else if (f.kind === 'number') {
        if (v) config[f.key] = Number(v);
      } else if (v) {
        config[f.key] = v;
      }
    }
    try {
      const next = await connectors(token, {
        operation: 'save',
        workspaceId: w.workspace._id,
        projectId: project,
        connector: c.id,
        enabled: true,
        config,
        secrets,
      });
      // The typed keys are gone from the page once the core has them.
      setValues(initial);
      if (next) onSaved(next);
      toast.success(`${NAMES[c.id].name} is set up`);
      onClose();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>Set up {NAMES[c.id].name}</DialogTitle>
          <DialogDescription>
            Keys are kept in this computer&apos;s keychain. They are never shown again, and never leave this computer
            except to the service they are for.
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-5 py-2"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <div className="space-y-2">
            <Label htmlFor="connector-project">Project for the burn tracker</Label>
            <OptionSelect
              id="connector-project"
              value={project}
              onChange={setProject}
              options={projects.map(({ project: p }) => ({ value: p._id, label: p.name }))}
            />
            <p className="text-sm text-muted-foreground">
              Connectors write spend to its Expenses and Metered Infra databases, and only reach this project.
            </p>
          </div>
          {fields.map((f) => {
            const id = `connector-${c.id}-${f.key}`;
            const kept = f.kind === 'secret' && c.secrets[f.key];
            return (
              <div key={f.key} className="space-y-2">
                <Label htmlFor={id}>
                  {f.label}
                  {f.optional && <span className="font-normal text-muted-foreground"> (optional)</span>}
                </Label>
                {f.kind === 'owner-type' ? (
                  <OptionSelect
                    id={id}
                    value={values[f.key] ?? 'user'}
                    onChange={(v) => setValues({ ...values, [f.key]: v })}
                    options={[
                      { value: 'user', label: 'A user' },
                      { value: 'org', label: 'An organisation' },
                    ]}
                  />
                ) : (
                  <Input
                    id={id}
                    type={f.kind === 'secret' ? 'password' : f.kind === 'number' ? 'number' : 'text'}
                    inputMode={f.kind === 'number' ? 'decimal' : undefined}
                    step={f.kind === 'number' ? 'any' : undefined}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={kept ? 'Saved. Leave blank to keep it' : undefined}
                    value={values[f.key] ?? ''}
                    onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
                  />
                )}
                {f.hint && <p className="text-sm text-muted-foreground">{f.hint}</p>}
              </div>
            );
          })}
          {error && (
            <p className="text-base text-destructive" role="alert">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || !project}>
              {busy ? 'Saving' : 'Save'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Settings, Connectors: the desktop app's connectors sidecar. `state` is Settings' own `useConnectorsStatus`. */
export function ConnectorsSettings({ state }: { state: ConnectorsState }) {
  const w = useWorkspace();
  const { token, status, setStatus, refresh, failed } = state;
  const [editing, setEditing] = useState<ConnectorId | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    const timer = setInterval(() => void refresh(), REFRESH_MS);
    return () => {
      live.current = false;
      clearInterval(timer);
    };
  }, [refresh]);

  if (!token || status === null) return null;
  // Until the first answer: the rows' skeleton, or, when the ask failed, one line and a way to ask again.
  if (status === undefined)
    return failed ? (
      <Empty line="The connectors did not answer" texture={false} action={{ label: 'Try again', onClick: () => void refresh() }} />
    ) : (
      <ListSkeleton density="two-line" rows={3} />
    );

  const run = async (command: ConnectorsCommand, done?: string) => {
    try {
      const next = await connectors(token, command);
      if (next && live.current) setStatus(next);
      if (done) toast.success(done);
    } catch (e) {
      toast.error(errorText(e));
    }
  };
  const running = status.sidecar.state === 'running';
  // Without the runtime nothing here can run, so the rows only list what connectors do: the notice above says, once,
  // what is missing and how to get it, rather than each row offering a Set up that cannot work.
  const blocked = !status.runtime.bundled;
  // The core lets only an owner set a connector up; an admin can still turn one on or off.
  const owner = w.me.role === 'owner';
  const keyEnding = keyEndingText(status.workspace?.keyEndsAt);
  const elsewhere = status.workspace && status.workspace.id !== w.workspace._id;
  const editingState = status.connectors.find((c) => c.id === editing);

  return (
    <SettingsList>
      <p className="mb-3 text-xs text-subtle-foreground">
        Bring spend from other services into this workspace's burn tracker.
        {!blocked && ' They run on this computer while KRNL OS is open, and their keys stay in its keychain.'}
      </p>
      <RuntimeNotice
        status={status}
        onCheck={() => void refresh()}
        onRetry={() => void run({ operation: 'installNode' })}
      />
      <SidecarLine status={status} />
      {status.workspace && (
        <p className="mb-4 text-base text-muted-foreground">
          {elsewhere
            ? 'Connectors on this computer write to another workspace. Setting one up here moves them to this one.'
            : `Connectors write to the ${status.workspace.projectName} project.`}
        </p>
      )}
      {keyEnding && !blocked && (
        <p className="mb-4 text-base" role="status">
          {keyEnding}
        </p>
      )}
      {!owner && !blocked && (
        <p className="mb-4 text-base text-muted-foreground">Only an owner of this workspace can set up connectors.</p>
      )}
      <Card variant="list">
        {status.connectors.map((c) => {
          const name = NAMES[c.id]?.name ?? c.id;
          const problem = c.loadError ?? c.lastError;
          return (
            <div key={c.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3" data-connector={c.id}>
              <div className="min-w-0 flex-1 basis-64">
                <div className="flex items-center gap-2">
                  <span className="text-base font-medium">{name}</span>
                  {!blocked && <StatusBadge c={c} running={running} />}
                </div>
                <p className="mt-0.5 text-sm text-muted-foreground">
                  {c.available || blocked ? NAMES[c.id]?.what : c.note}
                </p>
                {c.configured && c.enabled && running && c.loaded !== false && (
                  <p className="mt-0.5 text-sm text-muted-foreground">{lastSync(c)}</p>
                )}
                {c.configured && problem && !blocked && (
                  <p className="mt-0.5 text-sm text-destructive" role="status">
                    {problem}
                  </p>
                )}
              </div>
              {c.available && !blocked && (
                <div className="flex shrink-0 items-center gap-2">
                  {c.configured && (
                    <Switch
                      checked={c.enabled}
                      aria-label={`${name} on`}
                      onCheckedChange={(on) =>
                        void run(
                          { operation: 'enable', connector: c.id, enabled: on },
                          on ? `${name} is on` : `${name} is off`,
                        )
                      }
                    />
                  )}
                  {c.configured && c.enabled && (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={!running || c.syncing}
                      onClick={() => void run({ operation: 'sync', connector: c.id }, `${name} is syncing`)}
                    >
                      Sync now
                    </Button>
                  )}
                  {owner && (
                    <Button
                      variant={c.configured ? 'ghost' : 'secondary'}
                      size="sm"
                      aria-haspopup="dialog"
                      onClick={() => setEditing(c.id)}
                    >
                      {c.configured ? 'Edit' : 'Set up'}
                    </Button>
                  )}
                  {c.configured && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="text-destructive"
                      aria-haspopup="dialog"
                      onClick={() =>
                        void confirmAction({
                          title: `Remove ${name}?`,
                          description:
                            'Its keys are deleted from this computer. What it already wrote stays in the workspace.',
                          confirmLabel: 'Remove',
                          destructive: true,
                        }).then((yes) => {
                          if (yes) return run({ operation: 'remove', connector: c.id }, `${name} removed`);
                        })
                      }
                    >
                      Remove
                    </Button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </Card>
      {editingState && (
        <SetupDialog
          c={editingState}
          status={status}
          token={token}
          onClose={() => setEditing(null)}
          onSaved={setStatus}
        />
      )}
    </SettingsList>
  );
}
