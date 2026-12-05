import { useEffect, useRef, useState } from 'react';
import { formatDistanceToNowStrict } from 'date-fns';
import { Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { ListSkeleton } from '@/components/ui/skeleton';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Hint } from '@/components/Hint';
import { OptionSelect } from '@/components/OptionSelect';
import { SettingsGroup, SettingsRow } from '@/pages/SettingsSection';
import { useSkeletonDelay } from '@/shell/QueryState';
import { confirmAction } from '@/lib/confirm';
import { errorText } from '@/lib/errors';
import { isMac } from '@/lib/keys';
import { cn } from '@/lib/utils';
import { useWorkspace } from '@/shell/workspace';
import type { ConnectorsState } from './useConnectorsStatus';
import { connectors, type ConnectorId, type ConnectorState, type ConnectorsCommand, type ConnectorsStatus } from './nativeConnectors';

/*
 * Settings > Connectors (docs/design/kernel-ui-spec.md 7, Settings): hairline groups of 56 px rows with the control on
 * the right. The first group says whether connectors can run here and where they write; the next holds one row per
 * connector this computer runs; the last names the ones that need a server. Status is a word, not a pill (2.5).
 */

const NAMES: Record<ConnectorId, { name: string; what: string }> = {
  'github': { name: 'GitHub billing', what: 'Actions and other GitHub spend, every 6 hours' },
  'stripe': { name: 'Stripe', what: "Stripe's own fees, every 6 hours" },
  'burn-alerts': { name: 'Burn alerts', what: 'Warns in #burn-alerts about renewals, spend spikes and caps' },
  'webhooks': { name: 'Webhooks', what: 'Vercel spend and other spend webhooks' },
  'gmail': { name: 'Gmail', what: 'Receipts and invoices from billing senders' },
  'calendar': { name: 'Calendar', what: 'Renewals as calendar events' },
};

/** Where connectors run, in the words of copy rule 6. */
const HERE = isMac ? 'this Mac' : 'this computer';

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

/** A connector's state as one word, and whether it is a problem. */
function statusWord(c: ConnectorState, running: boolean): { word: string; problem?: boolean } {
  if (!c.available) return { word: 'Server or Cloud' };
  if (!c.configured) return { word: 'Not set up' };
  if (!c.enabled) return { word: 'Off' };
  if (!running) return { word: 'Not running' };
  if (c.loaded === false) return { word: 'Did not load', problem: true };
  if (c.syncing) return { word: 'Syncing' };
  if ((c.failures ?? 0) > 0) return { word: 'Failing', problem: true };
  return { word: 'Running' };
}

function StatusWord({ c, running }: { c: ConnectorState; running: boolean }) {
  const { word, problem } = statusWord(c, running);
  return <span className={cn('text-xs whitespace-nowrap', problem ? 'text-danger-fg' : 'text-subtle-foreground')}>{word}</span>;
}

/** What stops connectors running on this computer, if anything, as one row with Check again. */
function RuntimeRow({ status, onCheck }: { status: ConnectorsStatus; onCheck: () => void }) {
  const { node, minimumNode, bundled } = status.runtime;
  if (!bundled) {
    return <SettingsRow title="This build of KRNL OS does not include the connectors runtime" description="Install the latest release of KRNL OS to use connectors" />;
  }
  if (node.state === 'ready') return null;
  return (
    <SettingsRow
      title={node.state === 'missing' ? 'Node.js is not installed' : `Node.js ${node.version} is too old`}
      description={
        <>
          Connectors need Node.js {minimumNode} or newer. Install it from nodejs.org, or with <code className="font-mono">brew install node</code>
        </>
      }
      wide
    >
      <Button variant="secondary" size="sm" onClick={onCheck}>
        Check again
      </Button>
    </SettingsRow>
  );
}

/** Whether the connectors process runs, in one line. */
function sidecarText(status: ConnectorsStatus) {
  const s = status.sidecar;
  if (s.state === 'running') return `Connectors are running on ${HERE}.`;
  if (s.state === 'starting') return 'Connectors are starting.';
  if (s.state === 'restarting') {
    const why = s.lastError ?? `The connectors process ${s.lastExit}.`;
    return `Connectors stopped: ${why} They start again ${formatDistanceToNowStrict(new Date(s.retryAt), { addSuffix: true })}.`;
  }
  return 'Connectors start once one is set up and on.';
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
  const [project, setProject] = useState<string>((sameWorkspace && status.workspace?.projectId) || projects[0]?.project._id || '');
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
          <DialogDescription className="text-sm">
            Keys are kept in this computer&apos;s keychain. They are never shown again, and never leave this computer except to the service they are for.
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-5"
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
            <p className="text-xs text-muted-foreground">Connectors write spend to its Expenses and Metered Infra databases, and only reach this project.</p>
          </div>
          {fields.map((f) => {
            const id = `connector-${c.id}-${f.key}`;
            const kept = f.kind === 'secret' && c.secrets[f.key];
            return (
              <div key={f.key} className="space-y-2">
                <Label htmlFor={id}>
                  {f.label}
                  {f.optional && <span className="font-normal text-subtle-foreground"> (optional)</span>}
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
                {f.hint && <p className="text-xs text-muted-foreground">{f.hint}</p>}
              </div>
            );
          })}
          {error && (
            <p className="text-sm text-danger-fg" role="alert">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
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

/** The skeleton while the core is first asked: a group of rows, as the page will draw them. */
function ConnectorsSkeleton() {
  const late = useSkeletonDelay(true);
  if (!late) return null;
  return (
    <div className="rounded-lg border border-border">
      <ListSkeleton density="two-line" rows={4} columns={[]} trailingColumns={['64px']} />
    </div>
  );
}

/** Settings, Connectors: the desktop app's connectors sidecar. `state` is Settings' own `useConnectorsStatus`. */
export function ConnectorsSettings({ state }: { state: ConnectorsState }) {
  const w = useWorkspace();
  const { token, status, setStatus, refresh } = state;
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
  if (status === undefined) return <ConnectorsSkeleton />;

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
  // The core lets only an owner set a connector up; an admin can still turn one on or off.
  const owner = w.me.role === 'owner';
  const keyEnding = keyEndingText(status.workspace?.keyEndsAt);
  const elsewhere = status.workspace && status.workspace.id !== w.workspace._id;
  const editingState = status.connectors.find((c) => c.id === editing);
  const here = status.connectors.filter((c) => c.available);
  const server = status.connectors.filter((c) => !c.available);
  const remove = (c: ConnectorState, name: string) =>
    void confirmAction({
      title: `Remove ${name}?`,
      description: 'Its keys are deleted from this computer. What it already wrote stays in the workspace.',
      confirmLabel: 'Remove',
      destructive: true,
    }).then((yes) => {
      if (yes) return run({ operation: 'remove', connector: c.id }, `${name} removed`);
    });

  return (
    <>
      <SettingsGroup>
        <RuntimeRow status={status} onCheck={() => void refresh()} />
        <SettingsRow
          title={running ? 'Running' : 'Not running'}
          description={sidecarText(status)}
          help={`Connectors bring spend from other services into this workspace's burn tracker. They run on ${HERE} while KRNL OS is open, and their keys stay in its keychain.`}
        />
        {status.workspace && (
          <SettingsRow
            title="Project"
            description={
              elsewhere
                ? 'Connectors on this computer write to another workspace. Setting one up here moves them to this one.'
                : `Connectors write to the ${status.workspace.projectName} project.`
            }
          >
            {!elsewhere && <span className="text-sm text-muted-foreground">{status.workspace.projectName}</span>}
          </SettingsRow>
        )}
        {keyEnding && <SettingsRow title={<span className="text-danger-fg">Access key not renewed</span>} description={<span role="status">{keyEnding}</span>} />}
        {!owner && <SettingsRow title="Set-up" description="Only an owner of this workspace can set up connectors." />}
      </SettingsGroup>
      <SettingsGroup title={`On ${HERE}`}>
        {here.map((c) => {
          const name = NAMES[c.id]?.name ?? c.id;
          const problem = c.loadError ?? c.lastError;
          const synced = c.configured && c.enabled && running && c.loaded !== false;
          return (
            <SettingsRow
              key={c.id}
              attrs={{ 'data-connector': c.id }}
              wide
              title={name}
              description={synced ? `${NAMES[c.id]?.what}. ${lastSync(c)}` : NAMES[c.id]?.what}
              below={
                c.configured && problem ? (
                  <p className="text-xs text-danger-fg" role="status">
                    {problem}
                  </p>
                ) : undefined
              }
            >
              <StatusWord c={c} running={running} />
              {c.configured && c.enabled && (
                <Button variant="ghost" size="sm" disabled={!running || c.syncing} onClick={() => void run({ operation: 'sync', connector: c.id }, `${name} is syncing`)}>
                  Sync now
                </Button>
              )}
              {owner && (
                <Button variant={c.configured ? 'ghost' : 'secondary'} size="sm" aria-haspopup="dialog" onClick={() => setEditing(c.id)}>
                  {c.configured ? 'Edit' : 'Set up'}
                </Button>
              )}
              {c.configured && (
                <Hint label="Remove">
                  <Button variant="ghost" size="icon-sm" aria-label="Remove" aria-haspopup="dialog" onClick={() => remove(c, name)}>
                    <Trash2 aria-hidden />
                  </Button>
                </Hint>
              )}
              {c.configured && (
                <Switch
                  checked={c.enabled}
                  aria-label={`${name} on`}
                  onCheckedChange={(on) => void run({ operation: 'enable', connector: c.id, enabled: on }, on ? `${name} is on` : `${name} is off`)}
                />
              )}
            </SettingsRow>
          );
        })}
      </SettingsGroup>
      <SettingsGroup title="On a server">
        {server.map((c) => (
          <SettingsRow key={c.id} attrs={{ 'data-connector': c.id }} title={NAMES[c.id]?.name ?? c.id} description={c.note}>
            <StatusWord c={c} running={running} />
          </SettingsRow>
        ))}
      </SettingsGroup>
      {editingState && <SetupDialog c={editingState} status={status} token={token} onClose={() => setEditing(null)} onSaved={setStatus} />}
    </>
  );
}
