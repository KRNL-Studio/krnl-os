import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { OptionSelect } from '@/components/OptionSelect';
import { cn } from '@/lib/utils';
import type { HomeEnv } from './connection';
import { normalizeEndpoint } from './endpoint';
import { testConnection, type ProbeResult } from './probe';
import type { HomeRegistry, NewHome } from './registry';
import type { WorkspaceHome } from './types';

const HOSTS = [
  { value: 'vps', label: 'VPS (self-hosted)' },
  { value: 'cloud', label: 'KRNL Cloud' },
];
// WorkOS sign-in needs a browser session the desktop app cannot hold yet, so every home connects with a token.
const AUTHS = [
  { value: 'token', label: 'Bearer token' },
  { value: 'workos', label: 'WorkOS (not in the desktop app yet)', disabled: true },
];

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  registry: HomeRegistry;
  env: HomeEnv;
  /** After the home is saved, with it, so the caller can open it. */
  onAdded?: (home: WorkspaceHome) => void;
};

/** Add Remote Home: a VPS or KRNL Cloud core, by address, with how it signs in. */
export function AddHomeDialog({ open, onOpenChange, ...rest }: Props) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        {/* Mounted only while open, so every opening starts from an empty form. */}
        {open && <AddHomeForm onOpenChange={onOpenChange} {...rest} />}
      </DialogContent>
    </Dialog>
  );
}

function AddHomeForm({ onOpenChange, registry, env, onAdded }: Omit<Props, 'open'>) {
  const [name, setName] = useState('');
  const [hostType, setHostType] = useState<NewHome['hostType']>('vps');
  const [endpoint, setEndpoint] = useState('');
  const [authMode, setAuthMode] = useState<NewHome['authMode']>('token');
  const [token, setToken] = useState('');
  const [urlError, setUrlError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [probe, setProbe] = useState<ProbeResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [busy, setBusy] = useState(false);
  // Each test is numbered; an answer for an earlier one, or for a form changed since, is dropped.
  const probeRun = useRef(0);
  const forgetProbe = () => {
    probeRun.current++;
    setProbe(null);
    setTesting(false);
  };

  const needsToken = authMode === 'token';
  const checkUrl = () => {
    const r = normalizeEndpoint(endpoint);
    setUrlError(r.ok ? null : r.error);
    return r;
  };

  const test = async () => {
    const r = checkUrl();
    if (!r.ok) return;
    const run = ++probeRun.current;
    setTesting(true);
    setProbe(null);
    const result = await testConnection(
      { endpointUrl: r.url, token: needsToken ? token : undefined },
      { bridge: env.bridge },
    );
    if (run !== probeRun.current) return;
    setProbe(result);
    setTesting(false);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!checkUrl().ok) return;
    if (needsToken && !token.trim()) return setError('Paste the bearer token for this server.');
    setBusy(true);
    // The token is kept before the home is listed, so no window ever opens a home with no token behind it,
    // and a token whose home could not be listed is forgotten again.
    let saved: WorkspaceHome | null = null;
    try {
      const home = registry.draft({ name, hostType, endpointUrl: endpoint, authMode });
      if (needsToken) {
        await env.vault.save(home, token);
        saved = home;
      }
      const added = registry.insert(home);
      saved = null;
      onOpenChange(false);
      onAdded?.(added);
    } catch (err) {
      if (saved?.authRef) await env.vault.forget(saved.authRef).catch(() => {});
      setError(err instanceof Error ? err.message : 'The home could not be added.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} noValidate>
      <DialogHeader>
        <DialogTitle>Add remote home</DialogTitle>
        <DialogDescription>
          A KRNL OS server on your own VPS or on KRNL Cloud. Its workspaces show beside your local ones, and each stays
          on its own server.
        </DialogDescription>
      </DialogHeader>
      <div className="my-5 grid gap-4">
        <div className="grid gap-1.5">
          <Label htmlFor="home-name">Name</Label>
          <Input
            id="home-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Work VPS"
            maxLength={60}
            autoComplete="off"
          />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor="home-host">Host type</Label>
            <OptionSelect
              id="home-host"
              value={hostType}
              options={HOSTS}
              onChange={(v) => {
                const next = v as NewHome['hostType'];
                setHostType(next);
                forgetProbe();
              }}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="home-auth">Auth mode</Label>
            <OptionSelect
              id="home-auth"
              value={authMode}
              options={AUTHS}
              onChange={(v) => {
                setAuthMode(v as NewHome['authMode']);
                forgetProbe();
              }}
            />
          </div>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="home-url">Server URL</Label>
          <Input
            id="home-url"
            value={endpoint}
            onChange={(e) => {
              setEndpoint(e.target.value);
              setUrlError(null);
              forgetProbe();
            }}
            onBlur={() => endpoint.trim() && checkUrl()}
            placeholder="https://krnl.example.com"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={!!urlError}
            aria-describedby={urlError ? 'home-url-error' : undefined}
            className="font-mono"
          />
          {urlError && (
            <p id="home-url-error" role="alert" className="text-sm text-destructive">
              {urlError}
            </p>
          )}
        </div>
        {needsToken && (
          <div className="grid gap-1.5">
            <Label htmlFor="home-token">Token</Label>
            <Input
              id="home-token"
              type="password"
              value={token}
              onChange={(e) => {
                setToken(e.target.value);
                forgetProbe();
              }}
              placeholder="The server's bearer token"
              autoComplete="off"
              spellCheck={false}
              className="font-mono"
            />
            <p className="text-sm text-muted-foreground">Kept in your system keychain, never in the app’s storage.</p>
          </div>
        )}
        <div className="flex items-start gap-3">
          <Button type="button" variant="outline" size="sm" onClick={test} disabled={testing || !endpoint.trim()}>
            {testing ? 'Testing…' : 'Test connection'}
          </Button>
          {probe && (
            <p
              role="status"
              data-probe={probe.ok ? 'ok' : probe.kind}
              className={cn('pt-1 text-sm', probe.ok ? 'text-success-fg' : 'text-destructive')}
            >
              {probe.message}
            </p>
          )}
        </div>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </div>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
          Cancel
        </Button>
        <Button type="submit" disabled={busy || !name.trim() || !endpoint.trim()}>
          {busy ? 'Adding…' : 'Add home'}
        </Button>
      </DialogFooter>
    </form>
  );
}
