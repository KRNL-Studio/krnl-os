import { useCallback, useEffect, useState } from 'react';
import { formatDistanceToNowStrict } from 'date-fns';
import { Copy, KeyRound, Plus, X } from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '@/auth';
import { Button } from '@/components/ui/button';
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
import { List, ListRow } from '@/components/ui/list-row';
import { Empty } from '@/components/ui/empty';
import { OptionSelect } from '@/components/OptionSelect';
import { confirmAction } from '@/lib/confirm';
import { activeHomeClient, activeHomeOrigin, fetchOn } from '@/homes/active';
import { inviteLink } from '@/homes/invite';
import { HOME_BEARER } from '@/homes/transport';
import { SettingsList } from '@/pages/SettingsSection';

/*
 * Settings, Devices, on a self-hosted server in token mode (krnl-api remote_auth/invites.rs): the devices signed in
 * with an invite, to revoke one by one, the invites not yet used, and a new invite. Only that server's admin gets
 * an answer from these routes. Anywhere else (this computer's own core, KRNL Cloud, an older server, someone who
 * is not its admin) the first request is refused and nothing here is shown.
 */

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
const ago = (ms: number) => formatDistanceToNowStrict(ms, { addSuffix: true });

export function SettingsServerDevices() {
  const call = useAdminFetch();
  const [state, setState] = useState<{ devices: Device[]; invites: Invite[] } | null>(null);
  const [inviting, setInviting] = useState(false);

  const load = useCallback(async () => {
    try {
      const [devices, invites] = await Promise.all([call('/api/admin/devices'), call('/api/admin/invites')]);
      if (!devices.ok || !invites.ok) return setState(null);
      setState({ devices: devices.body.devices as Device[], invites: invites.body.invites as Invite[] });
    } catch {
      setState(null);
    }
  }, [call]);
  useEffect(() => {
    void load();
  }, [load]);

  // Nothing until this server answers its admin: anywhere else these routes refuse, and the tab has no such part.
  if (!state) return null;

  const remove = async (path: string, title: string, description: string, label: string, done: string) => {
    if (!(await confirmAction({ title, description, confirmLabel: label, destructive: true }))) return;
    const r = await call(path, { method: 'DELETE' }).catch(() => null);
    if (r?.ok) toast.success(done);
    else toast.error(said(r?.body, 'That did not work. Try again.'));
    await load();
  };

  return (
    <>
      <SettingsList
        title="Devices on this server"
        count={state.devices.length || undefined}
        action={
          <Button variant="ghost" size="sm" aria-haspopup="dialog" onClick={() => setInviting(true)}>
            <Plus aria-hidden />
            Invite a device
          </Button>
        }
      >
        {state.devices.length === 0 ? (
          <Empty line="No device has used an invite yet" texture={false} />
        ) : (
          <div data-testid="server-devices">
            <List aria-label="Devices on this server" density="compact" columns={[]} trailingColumns={['128px']} reserve={{ menu: true }}>
              {state.devices.map((d) => (
                <ListRow
                  key={d.id}
                  title={d.device}
                  meta={
                    <>
                      {who(d.user)}
                      {d.user.admin && ' · admin'}
                      {d.signsIn === false && ' · no longer signs in'}
                    </>
                  }
                  trailing={[<span key="u">{d.lastUsedAt ? `Seen ${ago(d.lastUsedAt)}` : 'Never used'}</span>]}
                  menuLabel={`Actions for ${d.device}`}
                  menu={[
                    {
                      id: 'revoke',
                      label: 'Revoke',
                      icon: KeyRound,
                      danger: true,
                      onSelect: () =>
                        void remove(
                          `/api/admin/devices/${d.id}`,
                          `Revoke ${d.device}?`,
                          `${d.device} is signed out of this server at once, and any invite made from it that is not yet used is withdrawn. To come back it needs a new invite.`,
                          'Revoke',
                          `${d.device} is signed out`,
                        ),
                    },
                  ]}
                />
              ))}
            </List>
          </div>
        )}
      </SettingsList>
      <SettingsList title="Invites not yet used" count={state.invites.length} empty={state.invites.length === 0}>
        <div data-testid="server-invites">
          <List aria-label="Invites not yet used" density="compact" columns={[]} trailingColumns={['128px']} reserve={{ menu: true }}>
            {state.invites.map((i) => (
              <ListRow
                key={i.id}
                title={who(i.user)}
                meta="Works once"
                trailing={[<span key="e">Runs out {ago(i.expiresAt)}</span>]}
                menuLabel={`Actions for the invite for ${i.user.name}`}
                menu={[
                  {
                    id: 'withdraw',
                    label: 'Withdraw',
                    icon: X,
                    danger: true,
                    onSelect: () =>
                      void remove(
                        `/api/admin/invites/${i.id}`,
                        'Withdraw this invite?',
                        `The invite for ${who(i.user)} can no longer be used.`,
                        'Withdraw',
                        'Invite withdrawn',
                      ),
                  },
                ]}
              />
            ))}
          </List>
        </div>
      </SettingsList>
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
      <DialogContent size="md">
        {open && <InviteForm make={make} onDone={() => onOpenChange(false)} />}
      </DialogContent>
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
            Send this link to {made.user.name}. In the KRNL OS desktop app they choose Add a remote home and paste it. It
            works once and runs out {ago(made.expiresAt)}. It is shown only now.
          </DialogDescription>
        </DialogHeader>
        <div className="flex gap-2 max-md:flex-col">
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
            <Copy aria-hidden />
            Copy
          </Button>
        </div>
        <DialogFooter>
          <Button type="button" variant="primary" onClick={onDone}>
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
    <form onSubmit={submit} noValidate className="grid gap-4">
      <DialogHeader>
        <DialogTitle>Invite a device</DialogTitle>
        <DialogDescription>
          A link that lets one computer sign in to this server with a token of its own.
        </DialogDescription>
      </DialogHeader>
      <div className="grid gap-4">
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
            <div className="flex items-start gap-2">
              <Checkbox id="invite-admin" className="mt-px" checked={admin} onCheckedChange={(v) => setAdmin(v === true)} />
              <Label htmlFor="invite-admin" className="leading-snug">
                Admin of this server: can invite and revoke devices, and pause the server for a move
              </Label>
            </div>
            <p className="text-xs text-muted-foreground">
              This adds a new person to the server. To give someone who already has a token another device, they choose
              Another device of mine, or you use <span className="font-mono">krnl-serve invite create --id</span> on the server.
            </p>
          </>
        )}
        <div className="grid gap-1.5">
          <Label htmlFor="invite-expires">Runs out after</Label>
          <OptionSelect id="invite-expires" value={expires} options={EXPIRY} onChange={setExpires} />
        </div>
        {error && (
          <p role="alert" className="text-sm text-danger-fg">
            {error}
          </p>
        )}
      </div>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" disabled={busy}>
          {busy ? 'Making…' : 'Make invite'}
        </Button>
      </DialogFooter>
    </form>
  );
}
