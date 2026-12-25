import { useCallback, useEffect, useState } from 'react';
import { ago, shortAgo } from '@/lib/dates';
import { Copy, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '@/auth';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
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
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { OptionSelect } from '@/components/OptionSelect';
import { confirmAction } from '@/lib/confirm';
import { activeHomeClient, activeHomeOrigin, fetchOn } from '@/homes/active';
import { useHomesContext } from '@/homes/context';
import type { WorkspaceHome } from '@/homes/types';
import { useLocality } from '@/shell/locality';
import { inviteLink } from '@/homes/invite';
import { HOME_BEARER } from '@/homes/transport';
import { SettingsGroup, SettingsList, SettingsRow } from '@/pages/SettingsSection';

type User = { id: string; name: string; email: string; admin: boolean };
type Device = {
  id: string;
  device: string;
  user: User;
  /** False when the tokens file no longer names the person the device was invited as. */
  signsIn?: boolean;
  createdAt: number;
  lastUsedAt: number | null;
};
type Invite = { id: string; user: User; note: string; createdAt: number; expiresAt: number };
type Made = { code: string; link: string | null; user: User; expiresAt: number };

const EXPIRY = [
  { value: String(60 * 60), label: '1 hour' },
  { value: String(24 * 60 * 60), label: '1 day' },
  { value: String(7 * 24 * 60 * 60), label: '7 days' },
];

/** A request to the open home's invite routes, signed as the person: on a remote home its transport signs it. */
function useAdminFetch() {
  const { getAccessToken } = useAuth();
  return useCallback(
    async (path: string, init: { method?: string; body?: unknown } = {}) => {
      const client = activeHomeClient();
      const token = client?.transport.remote ? HOME_BEARER : await getAccessToken();
      if (!token) throw new Error('Sign in again to manage this server.');
      const res = await fetchOn(client, path, {
        method: init.method ?? 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      return { ok: res.ok, status: res.status, body };
    },
    [getAccessToken],
  );
}

/** The server's own words for a refusal, or `fallback`. */
const said = (body: Record<string, unknown> | undefined, fallback: string) =>
  typeof body?.errorMessage === 'string' ? body.errorMessage : fallback;
const who = (u: User) => (u.email && u.email !== u.name ? `${u.name} (${u.email})` : u.name);

/** A remote home already knows how it signed in. A browser asks the core it came from. */
async function deviceMode(home: WorkspaceHome | undefined, local: boolean) {
  if (local) return null;
  const client = activeHomeClient();
  if (client?.transport.remote) return home?.authMode;
  const res = await fetchOn(client, '/api/config');
  if (!res.ok) return null;
  const config = (await res.json().catch(() => null)) as { invites?: unknown; desktopGrants?: unknown } | null;
  if (config?.desktopGrants === true) return 'workos';
  return config?.invites === true ? 'token' : null;
}

export function SettingsServerDevices({ personal = false, explain = false }: { personal?: boolean; explain?: boolean }) {
  const call = useAdminFetch();
  const home = useHomesContext()?.home;
  const local = useLocality() === 'local';
  const [state, setState] = useState<{ devices: Device[]; invites: Invite[]; browser: boolean } | null>();
  const [inviting, setInviting] = useState(false);

  const load = useCallback(async () => {
    try {
      const mode = await deviceMode(home, local);
      if (mode === 'workos') {
        const devices = await call(personal ? '/api/admin/devices?mine=true' : '/api/admin/devices');
        return setState(devices.ok ? { devices: devices.body.devices as Device[], invites: [], browser: true } : null);
      }
      if (personal || mode !== 'token') return setState(null);
      const [devices, invites] = await Promise.all([call('/api/admin/devices'), call('/api/admin/invites')]);
      if (!devices.ok || !invites.ok) return setState(null);
      setState({
        browser: false,
        devices: devices.body.devices as Device[],
        invites: invites.body.invites as Invite[],
      });
    } catch {
      setState(null);
    }
  }, [call, home, local, personal]);
  useEffect(() => {
    void load();
  }, [load]);

  if (!state) return explain && state === null ? (
    <p className="text-sm text-muted-foreground">Ask a workspace admin to manage devices here.</p>
  ) : null;

  const remove = async (path: string, title: string, description: string, label: string, done: string) => {
    if (!(await confirmAction({ title, description, confirmLabel: label, destructive: true }))) return;
    const r = await call(path, { method: 'DELETE' }).catch(() => null);
    if (r?.ok) toast.success(done);
    else toast.error(said(r?.body, 'That did not work. Try again.'));
    await load();
  };

  if (personal) {
    return (
      <SettingsGroup title="Your desktop apps">
        {state.devices.length === 0 && <SettingsRow title="No desktop apps signed in" />}
        {state.devices.map((d) => (
          <SettingsRow
            key={d.id}
            title={<bdi className="wrap-anywhere">{d.device}</bdi>}
            description={d.lastUsedAt ? `Last used ${ago(d.lastUsedAt)}` : 'Never used'}
          >
            <Button
              variant="secondary"
              size="sm"
              aria-label={`Sign out ${d.device}`}
              onClick={() =>
                void remove(
                  `/api/admin/devices/${d.id}?mine=true`,
                  `Sign out ${d.device}?`,
                  'You will need to sign in again on that computer to use this server.',
                  'Sign out',
                  `${d.device} is signed out`,
                )
              }
            >
              Sign out
            </Button>
          </SettingsRow>
        ))}
      </SettingsGroup>
    );
  }

  return (
    <>
      <SettingsList
        title="Devices on this server"
        action={
          !state.browser && (
            <Button variant="secondary" size="sm" onClick={() => setInviting(true)}>
              <Plus />
              Invite a device
            </Button>
          )
        }
      >
        <p className="mb-3 text-xs text-subtle-foreground">
          {state.browser
            ? 'Revoke a device to sign it out of this server.'
            : 'Computers signed in to this server with an invite, each with a token of its own. Revoke one to sign it out at once.'}
        </p>
        <Card className="overflow-hidden p-0">
          {state.devices.length === 0 ? (
            <p className="p-4 text-base text-muted-foreground">
              {state.browser ? 'No desktop apps signed in' : 'No device has used an invite yet.'}
            </p>
          ) : (
            <Table data-testid="server-devices">
              <TableHeader>
                <TableRow>
                  <TableHead>Device</TableHead>
                  <TableHead>Signs in as</TableHead>
                  <TableHead>Last used</TableHead>
                  <TableHead className="w-0" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {state.devices.map((d) => (
                  <TableRow key={d.id}>
                    <TableCell>{d.device}</TableCell>
                    <TableCell>
                      {who(d.user)}
                      {d.user.admin && <span className="text-muted-foreground"> · admin</span>}
                      {d.signsIn === false && <span className="text-muted-foreground"> · no longer signs in</span>}
                    </TableCell>
                    <TableCell className="text-muted-foreground">
                      {d.lastUsedAt ? shortAgo(d.lastUsedAt) : 'Never'}
                    </TableCell>
                    <TableCell>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-destructive"
                        onClick={() =>
                          void remove(
                            `/api/admin/devices/${d.id}`,
                            `Revoke ${d.device}?`,
                            state.browser
                              ? `${d.device} will need to sign in again in a browser.`
                              : `${d.device} is signed out of this server at once, and any invite made from it that is not yet used is withdrawn. To come back it needs a new invite.`,
                            'Revoke',
                            `${d.device} is signed out`,
                          )
                        }
                      >
                        Revoke
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </Card>
      </SettingsList>
      {state.invites.length > 0 && (
        <SettingsList title="Invites not yet used">
          <p className="mb-3 text-xs text-subtle-foreground">Each works once, until it runs out.</p>
          <Card className="overflow-hidden p-0">
            <Table data-testid="server-invites">
              <TableHeader>
                <TableRow>
                  <TableHead>For</TableHead>
                  <TableHead>Runs out</TableHead>
                  <TableHead className="w-0" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {state.invites.map((i) => (
                  <TableRow key={i.id}>
                    <TableCell>{who(i.user)}</TableCell>
                    <TableCell className="text-muted-foreground">{ago(i.expiresAt)}</TableCell>
                    <TableCell>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          void remove(
                            `/api/admin/invites/${i.id}`,
                            'Withdraw this invite?',
                            `The invite for ${who(i.user)} can no longer be used.`,
                            'Withdraw',
                            'Invite withdrawn',
                          )
                        }
                      >
                        Withdraw
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
        </SettingsList>
      )}
      <InviteDialog
        open={inviting}
        onOpenChange={(open) => {
          setInviting(open);
          if (!open) void load();
        }}
        make={(body) => call('/api/admin/invites', { method: 'POST', body })}
      />
    </>
  );
}

function InviteDialog({
  open,
  onOpenChange,
  make,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  make: (body: Record<string, unknown>) => Promise<{ ok: boolean; body: Record<string, unknown> }>;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-guard size="md">{open && <InviteForm make={make} onDone={() => onOpenChange(false)} />}</DialogContent>
    </Dialog>
  );
}

function InviteForm({
  make,
  onDone,
}: {
  make: (body: Record<string, unknown>) => Promise<{ ok: boolean; body: Record<string, unknown> }>;
  onDone: () => void;
}) {
  const [forSelf, setForSelf] = useState(true);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [admin, setAdmin] = useState(false);
  const [expires, setExpires] = useState(EXPIRY[1].value);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState<Made | null>(null);

  if (made) {
    // The server names the link when it knows its public address; otherwise it is this home's own.
    const link = made.link ?? inviteLink(activeHomeOrigin() ?? location.origin, made.code);
    return (
      <>
        <DialogHeader>
          <DialogTitle>Invite ready</DialogTitle>
          <DialogDescription>
            Send this link to {made.user.name}. In the KRNL OS desktop app they choose Connect to a server, or Add a
            remote home in the workspace menu (under Add…), and paste it. It works once and runs out{' '}
            {ago(made.expiresAt)}. It is shown only now.
          </DialogDescription>
        </DialogHeader>
        <div className="my-5 flex gap-2">
          <Label htmlFor="invite-link" className="sr-only">
            Invite link
          </Label>
          <Input id="invite-link" readOnly value={link} className="font-mono" onFocus={(e) => e.target.select()} />
          <Button
            type="button"
            variant="secondary"
            onClick={() =>
              void navigator.clipboard.writeText(link).then(
                () => toast.success('Invite link copied'),
                () => toast.error('Could not copy. Select the link and copy it.'),
              )
            }
          >
            <Copy />
            Copy
          </Button>
        </div>
        <DialogFooter>
          <Button type="button" onClick={onDone}>
            Done
          </Button>
        </DialogFooter>
      </>
    );
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!forSelf && !email.trim()) return setError('Enter the email of the person this invite is for.');
    setBusy(true);
    const body = forSelf
      ? { forSelf: true, expiresInSecs: Number(expires) }
      : { email: email.trim(), name: name.trim() || undefined, admin, expiresInSecs: Number(expires) };
    try {
      const r = await make(body);
      if (r.ok) setMade(r.body as unknown as Made);
      else setError(said(r.body, 'The invite could not be made.'));
    } catch {
      setError('The invite could not be made. Check the connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} noValidate>
      <DialogHeader>
        <DialogTitle>Invite a device</DialogTitle>
        <DialogDescription>
          The invite is a link that lets one computer sign in to this server with a token of its own.
        </DialogDescription>
      </DialogHeader>
      <div className="my-5 grid gap-4">
        <RadioGroup value={forSelf ? 'self' : 'other'} onValueChange={(v) => setForSelf(v === 'self')}>
          <div className="flex items-center gap-2">
            <RadioGroupItem id="invite-self" value="self" />
            <Label htmlFor="invite-self">Another device of mine</Label>
          </div>
          <div className="flex items-center gap-2">
            <RadioGroupItem id="invite-other" value="other" />
            <Label htmlFor="invite-other">Someone else</Label>
          </div>
        </RadioGroup>
        {!forSelf && (
          <>
            <div className="grid gap-1.5">
              <Label htmlFor="invite-name">Name</Label>
              <Input id="invite-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="invite-email">Email</Label>
              <Input id="invite-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
            </div>
            <div className="flex items-center gap-2">
              <Checkbox id="invite-admin" checked={admin} onCheckedChange={(v) => setAdmin(v === true)} />
              <Label htmlFor="invite-admin">
                Admin of this server: can invite and revoke devices, and pause the server for a move
              </Label>
            </div>
            <p className="text-sm text-muted-foreground">
              This adds a new person to the server. To give someone who already has a token another device, they choose
              Another device of mine, or you use krnl-serve invite create --id on the server.
            </p>
          </>
        )}
        <div className="grid gap-1.5">
          <Label htmlFor="invite-expires">Runs out after</Label>
          <OptionSelect id="invite-expires" value={expires} options={EXPIRY} onChange={setExpires} />
        </div>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </div>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" disabled={busy}>
          {busy ? 'Making…' : 'Make invite'}
        </Button>
      </DialogFooter>
    </form>
  );
}
