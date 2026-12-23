import { useRef, useState } from 'react';
import { toast } from 'sonner';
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
import { cloudHomeOf, openable } from './cloud';
import { useCloudAnswers, useCloudCommands } from './cloudAsk';
import { CloudSignIn } from './CloudSignIn';
import type { HomeEnv } from './connection';
import { normalizeEndpoint } from './endpoint';
import { deviceName, parseInvite, signInMessage } from './invite';
import { testConnection, type ProbeResult } from './probe';
import type { HomeRegistry, NewHome } from './registry';
import type { WorkspaceHome } from './types';

const HOSTS = [
  { value: 'vps', label: 'VPS (self-hosted)' },
  { value: 'cloud', label: 'KRNL Cloud' },
];

export type AddHost = NewHome['hostType'];

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  registry: HomeRegistry;
  env: HomeEnv;
  /** The host the form starts on: a VPS unless the caller asks for KRNL Cloud (the person chose it already). */
  host?: AddHost;
  /** After the home is saved, with it, so the caller can open it. */
  onAdded?: (home: WorkspaceHome) => void;
};

export function AddHomeDialog({ open, onOpenChange, ...rest }: Props) {
  // While a home is being added it cannot be called off: its token or invite is already on its way, and closing
  // the dialog then still added the home and switched to it. Escape, a click outside and Cancel wait for it.
  const [adding, setAdding] = useState(false);
  return (
    <Dialog open={open} onOpenChange={(next) => (next || !adding) && onOpenChange(next)}>
      <DialogContent data-guard size="md">
        {/* Mounted only while open, so every opening starts from an empty form. */}
        {open && <AddHomeForm onOpenChange={onOpenChange} onAdding={setAdding} {...rest} />}
      </DialogContent>
    </Dialog>
  );
}

function AddHomeForm({
  onOpenChange,
  onAdding,
  registry,
  env,
  onAdded,
  host = 'vps',
}: Omit<Props, 'open'> & { onAdding: (adding: boolean) => void }) {
  // This device's own answer (its keychain): no request leaves it.
  const hasCloud = useCloudCommands(env.bridge) === true;
  const [name, setName] = useState('');
  const [chosenHost, setHostType] = useState<NewHome['hostType']>(host);
  const hostType = hasCloud ? chosenHost : 'vps';
  // KRNL Cloud is asked whether it answers only once the person has chosen it.
  const cloudAnswers = useCloudAnswers(env.bridge, hostType === 'cloud');
  // KRNL Cloud's workspaces are added by signing in, so its form shows only once its dashboard answers. A home
  // added by address while it is down would be a server labelled KRNL Cloud.
  const form = hostType === 'vps';
  const [mode, setMode] = useState<'token' | 'workos' | null>(null);
  const [endpoint, setEndpoint] = useState('');
  const [token, setToken] = useState('');
  const [urlError, setUrlError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [probe, setProbe] = useState<ProbeResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [busy, setBusyState] = useState(false);
  const setBusy = (next: boolean) => {
    setBusyState(next);
    onAdding(next);
  };
  // Each test is numbered; an answer for an earlier one, or for a form changed since, is dropped.
  const probeRun = useRef(0);
  const forgetProbe = () => {
    probeRun.current++;
    setProbe(null);
    setTesting(false);
  };

  // The token field also takes an invite, as a link or a code: it is traded for this device's own token.
  const invite = parseInvite(token);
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
      { endpointUrl: r.url, token: mode === 'token' && !invite ? token : undefined },
      { bridge: env.bridge },
    );
    if (run !== probeRun.current) return;
    if (result.ok && !mode) {
      setTesting(false);
      // Earlier token cores have no homeAuth field.
      if (result.homeAuth && result.homeAuth !== 'workos' && result.homeAuth !== 'token') {
        setError('This server does not offer desktop sign-in.');
        return;
      }
      setMode(result.homeAuth === 'workos' ? 'workos' : 'token');
      return;
    }
    // An invite works once, so the test does not spend it: it is used when the home is added.
    setProbe(
      result.ok && invite
        ? { ok: true, message: 'Connected. The server is up. The invite is used when you add the home.' }
        : result,
    );
    setTesting(false);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (busy || testing || !form) return;
    const url = checkUrl();
    if (!url.ok) return;
    if (!mode) return test();
    if (mode === 'token' && !token.trim()) return setError('Paste an invite or the bearer token for this server.');
    if (mode === 'token' && invite?.origin && invite.origin !== url.url)
      return setError(`This invite is for ${invite.origin}, not this server.`);
    setBusy(true);
    // The token is kept before the home is listed, so no window ever opens a home with no token behind it,
    // and a token whose home could not be listed is forgotten again.
    let saved: WorkspaceHome | null = null;
    try {
      const home = registry.draft({
        name: name.trim() || new URL(url.url).host.slice(0, 60),
        hostType,
        endpointUrl: url.url,
        authMode: mode,
      });
      let email = '';
      if (mode === 'workos') email = await env.vault.signIn(home, deviceName());
      else if (invite) await env.vault.redeem(home, invite.code, deviceName());
      else await env.vault.save(home, token);
      saved = home;
      const added = registry.insert(home);
      saved = null;
      onOpenChange(false);
      onAdded?.(added);
      if (mode === 'workos') toast.success(signInMessage(added.name, email));
    } catch (err) {
      if (saved) await env.vault.forget(saved).catch(() => {});
      setError(err instanceof Error ? err.message : 'The home could not be added.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} noValidate>
      <DialogHeader>
        <DialogTitle>Add a remote home</DialogTitle>
        <DialogDescription>
          {hasCloud ? 'A KRNL OS server on your own VPS or on KRNL Cloud.' : 'A KRNL OS server on your own VPS.'}
        </DialogDescription>
      </DialogHeader>
      <div className="my-4 grid gap-4">
        {hasCloud && (
          <div className="grid gap-1.5">
            <Label htmlFor="home-host">Host type</Label>
            <OptionSelect
              id="home-host"
              value={hostType}
              options={HOSTS}
              onChange={(v) => {
                if (busy) return;
                setHostType(v as NewHome['hostType']);
                setMode(null);
                setToken('');
                setError(null);
                forgetProbe();
              }}
            />
          </div>
        )}
        {hostType === 'cloud' && cloudAnswers === null && (
          <p className="text-sm text-muted-foreground" role="status" data-testid="cloud-checking">
            Checking that KRNL Cloud is open
          </p>
        )}
        {hostType === 'cloud' && cloudAnswers === false && (
          <p className="text-sm text-muted-foreground" role="status" data-testid="cloud-closed">
            KRNL Cloud does not answer right now. Try again later, or choose VPS to add your own server.
          </p>
        )}
        {hostType === 'cloud' && cloudAnswers === true && (
          <CloudSignIn
            registry={registry}
            env={env}
            className="grid gap-1 border-b border-border pb-4"
            onSignedIn={(account, added) => {
              // Open what the sign-in added, or the account's first workspace already listed.
              const first =
                added[0] ??
                account.workspaces
                  .filter(openable)
                  .map((w) => cloudHomeOf(registry, w.id))
                  .find((h) => !!h);
              if (!first) return;
              onOpenChange(false);
              onAdded?.(first);
            }}
          />
        )}
        {form && (
          <>
            <div className="grid gap-1.5">
              <Label htmlFor="home-url">Server URL</Label>
              <Input
                id="home-url"
                disabled={busy}
                value={endpoint}
                onChange={(e) => {
                  // An invite link pasted here: its server goes here, and the link to the invite field.
                  const pasted = parseInvite(e.target.value);
                  if (pasted?.origin) {
                    setEndpoint(pasted.origin);
                    setToken(e.target.value.trim());
                  } else {
                    setToken('');
                    setEndpoint(e.target.value);
                  }
                  setMode(null);
                  setError(null);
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
                className="font-mono placeholder:font-sans"
              />
              {urlError && (
                <p id="home-url-error" role="alert" className="text-xs text-danger-fg">
                  {urlError}
                </p>
              )}
            </div>
            {mode && (
              <div className="grid gap-1.5">
                <Label htmlFor="home-name">Name (optional)</Label>
                <Input
                  id="home-name"
                  disabled={busy}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Work VPS"
                  maxLength={60}
                  autoComplete="off"
                />
              </div>
            )}
            {mode === 'token' && (
              <>
                <div className="grid gap-1.5">
                  <Label htmlFor="home-token">Invite or token</Label>
                  <Input
                    id="home-token"
                    type="password"
                    disabled={busy}
                    value={token}
                    onChange={(e) => {
                      const next = e.target.value;
                      setToken(next);
                      // An invite link names its server: fill the address in if it is empty.
                      const pasted = parseInvite(next);
                      if (pasted?.origin && !endpoint.trim()) setEndpoint(pasted.origin);
                      forgetProbe();
                    }}
                    placeholder="An invite link or code, or a bearer token"
                    autoComplete="off"
                    spellCheck={false}
                    className="font-mono placeholder:font-sans"
                  />
                  <p className="text-xs text-subtle-foreground" data-testid="home-token-hint">
                    {invite
                      ? 'An invite works once. This device gets a token of its own, kept in your system keychain.'
                      : 'Kept in your system keychain, never in the app’s storage.'}
                  </p>
                </div>
                <div className="flex items-center gap-3">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={test}
                    disabled={busy || testing || !endpoint.trim()}
                  >
                    {testing ? 'Testing…' : 'Test connection'}
                  </Button>
                </div>
              </>
            )}
            {probe && (
              <p
                role="status"
                data-probe={probe.ok ? 'ok' : probe.kind}
                className={cn('text-sm', probe.ok ? 'text-success-fg' : 'text-danger-fg')}
              >
                {probe.message}
              </p>
            )}
          </>
        )}
        {error && (
          <p role="alert" className="text-sm text-danger-fg">
            {error}
          </p>
        )}
      </div>
      <DialogFooter>
        <Button
          type="button"
          variant="ghost"
          disabled={busy && mode !== 'workos'}
          onClick={() => (busy ? void env.vault.cancelSignIn() : onOpenChange(false))}
        >
          Cancel
        </Button>
        {form && (
          <Button type="submit" variant="primary" disabled={busy || testing || !endpoint.trim()}>
            {mode === 'workos'
              ? busy
                ? 'Waiting for your browser'
                : 'Sign in with your browser'
              : mode === 'token'
                ? busy
                  ? 'Adding…'
                  : 'Add home'
                : testing
                  ? 'Checking…'
                  : 'Continue'}
          </Button>
        )}
      </DialogFooter>
    </form>
  );
}
