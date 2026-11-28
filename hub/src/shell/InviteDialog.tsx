import { useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Check, Copy } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { OptionSelect } from '@/components/OptionSelect';
import { errorText } from '@/lib/errors';
import { useCopy } from '@/lib/clipboard';
import { INVITE_DEFAULTS, INVITE_EXPIRY, INVITE_USES } from './access';
import { PermsEditor } from './PermsEditor';
import { useWorkspace } from './workspace';

export function InviteDialog({
  open,
  onOpenChange,
  projectId: initialProject,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  projectId?: string;
}) {
  const w = useWorkspace();
  const createCode = useMutation(api.rooms.createCode);
  const [room, setRoom] = useState<string>(initialProject ?? 'workspace');
  const [perms, setPerms] = useState(INVITE_DEFAULTS.perms);
  const [uses, setUses] = useState(INVITE_DEFAULTS.uses);
  const [days, setDays] = useState(INVITE_DEFAULTS.days);
  const [made, setMade] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { copied, copy } = useCopy<'code' | 'link'>();
  // The link is not on screen until copying it is refused: then it is shown, so it can be selected by hand.
  const [linkShown, setLinkShown] = useState(false);
  const [who, setWho] = useState<'person' | 'agent'>('person');
  const [agentName, setAgentName] = useState('');
  const [agentInvite, setAgentInvite] = useState<{ pairingId: Id<'pairings'>; code: string; name: string } | null>(null);
  const startPairing = useMutation(api.keys.startPairing);

  const reset = () => {
    setMade(null);
    setAgentInvite(null);
    setLinkShown(false);
  };
  // What was picked for one code is not carried to the next time the dialog opens: a leaked code
  // should be the narrow one unless someone chooses otherwise again.
  const close = () => {
    reset();
    setPerms(INVITE_DEFAULTS.perms);
    setUses(INVITE_DEFAULTS.uses);
    setDays(INVITE_DEFAULTS.days);
  };

  /* A room code always goes through sign-in: it is for people. An agent gets a one-time code it
     trades for its own key, with no browser and no account (Agents → Connect a device uses the same). */
  const inviteAgent = async () => {
    const name = agentName.trim();
    if (!name) return toast.error('Name the agent, like "Grok"');
    setBusy(true);
    try {
      const r = await startPairing({ workspaceId: w.workspace._id, label: name, perms, invited: true });
      setAgentInvite({ ...r, name });
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const generate = async () => {
    setBusy(true);
    try {
      const r = await createCode({
        workspaceId: w.workspace._id,
        projectId: room === 'workspace' ? undefined : (room as Id<'projects'>),
        role: room === 'workspace' ? 'member' : 'guest',
        perms,
        maxUses: Number(uses) || undefined,
        expiresInDays: Number(days) || undefined,
      });
      setMade(r.display);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const link = made ? `${window.location.origin}/join/${made}` : '';
  const roomName = room === 'workspace' ? w.workspace.name : w.projects.find((p) => p.project._id === room)?.project.name;

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) close();
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {agentInvite ? 'Agent invite ready' : made ? 'Room code ready' : who === 'agent' ? 'Invite an agent' : 'Invite to a room'}
          </DialogTitle>
          <DialogDescription>
            {agentInvite
              ? `Send this to ${agentInvite.name}. It joins as its own agent with no sign-in.`
              : made
                ? `Anyone who enters this code joins ${roomName}. Share it however you like.`
                : who === 'agent'
                  ? 'An agent (a hosted bot, an assistant with its own computer) joins with its own key. No account or sign-in.'
                  : 'Make a code. Whoever enters it gets in with the access you choose.'}
          </DialogDescription>
        </DialogHeader>

        {!made && !agentInvite && (
          <Tabs value={who} onValueChange={(v) => setWho(v as 'person' | 'agent')}>
            <TabsList className="w-full">
              <TabsTrigger value="person">A person</TabsTrigger>
              <TabsTrigger value="agent">An agent</TabsTrigger>
            </TabsList>
          </Tabs>
        )}

        {agentInvite ? (
          <AgentInviteReady invite={agentInvite} workspace={w.workspace.name} />
        ) : who === 'agent' && !made ? (
          <div className="space-y-5 py-2">
            <div className="space-y-2">
              <Label htmlFor="invite-agent-name">Agent name</Label>
              <Input
                id="invite-agent-name"
                value={agentName}
                maxLength={60}
                placeholder="Grok"
                onChange={(e) => setAgentName(e.target.value)}
              />
              <p className="text-xs text-muted-foreground">How it shows up in chat, issues and docs.</p>
            </div>
            <PermsEditor idPrefix="invite-agent" value={perms} onChange={setPerms} />
            <p className="text-xs text-muted-foreground">
              The access applies across the workspace. It never sees your private agent history. Revoke it any time in
              Settings → Devices.
            </p>
          </div>
        ) : made ? (
          <div className="space-y-4 py-2">
            <div className="rounded-xl bg-muted py-6 text-center font-mono text-2xl font-semibold tracking-[0.2em]" aria-label={`Room code ${made.split('').join(' ')}`}>
              {made}
            </div>
            <div className="grid grid-cols-2 gap-2">
              <Button variant="outline" onClick={() => void copy(made, 'code')}>
                {copied === 'code' ? <Check /> : <Copy />} Copy code
              </Button>
              <Button
                variant="outline"
                onClick={() => void copy(link, 'link').then((ok) => ok || setLinkShown(true))}
              >
                {copied === 'link' ? <Check /> : <Copy />} Copy link
              </Button>
            </div>
            {linkShown && (
              <Input
                readOnly
                value={link}
                autoFocus
                aria-label="Invite link"
                className="font-mono text-xs"
                onFocus={(e) => e.currentTarget.select()}
              />
            )}
            <p className="text-center text-xs text-muted-foreground" aria-live="polite">
              {copied ? 'Copied' : 'Manage and revoke codes in Settings → Room codes.'}
            </p>
          </div>
        ) : (
          <div className="space-y-5 py-2">
            <div className="space-y-2">
              <Label htmlFor="invite-room">Room</Label>
              <OptionSelect
                id="invite-room"
                aria-label="Room"
                className="w-full"
                value={room}
                onChange={setRoom}
                options={[
                  { value: 'workspace', label: `${w.workspace.name} (whole workspace)` },
                  ...w.projects.map((p) => ({ value: p.project._id, label: `${p.project.name} (project only)` })),
                ]}
              />
            </div>
            <PermsEditor idPrefix="invite" value={perms} onChange={setPerms} />
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-2">
                <Label htmlFor="invite-uses">Can be used</Label>
                <OptionSelect
                  id="invite-uses"
                  aria-label="Can be used"
                  className="w-full"
                  value={uses}
                  onChange={setUses}
                  options={INVITE_USES}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="invite-days">Expires</Label>
                <OptionSelect
                  id="invite-days"
                  aria-label="Expires"
                  className="w-full"
                  value={days}
                  onChange={setDays}
                  options={INVITE_EXPIRY}
                />
              </div>
            </div>
          </div>
        )}

        <DialogFooter>
          {agentInvite ? (
            <Button onClick={() => onOpenChange(false)}>Done</Button>
          ) : who === 'agent' && !made ? (
            <>
              <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
              <Button onClick={() => void inviteAgent()} disabled={busy}>{busy ? 'Making…' : 'Make agent invite'}</Button>
            </>
          ) : made ? (
            <>
              <Button variant="ghost" onClick={reset}>Make another</Button>
              <Button onClick={() => onOpenChange(false)}>Done</Button>
            </>
          ) : (
            <>
              <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
              <Button onClick={() => void generate()} disabled={busy}>{busy ? 'Making…' : 'Make code'}</Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** What to paste to the agent, and whether it has connected yet. */
function AgentInviteReady({
  invite,
  workspace,
}: {
  invite: { pairingId: Id<'pairings'>; code: string; name: string };
  workspace: string;
}) {
  const status = useQuery(api.keys.pairing, { pairingId: invite.pairingId });
  const { copied, copy } = useCopy();
  const origin = window.location.origin;
  const device = invite.name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'agent';
  const message = [
    `You're invited to the KRNL OS workspace "${workspace}" as the agent "${invite.name}". No sign-in or account is needed.`,
    '',
    '1. Get your key (one-time code, valid for 15 minutes):',
    `   POST ${origin}/api/pair`,
    '   Content-Type: application/json',
    `   {"code":"${invite.code}","device":"${device}"}`,
    `   If you only have a browser, open ${origin}/agent/join.html#${invite.code} and press "Get my key".`,
    '',
    `2. The reply has your key and how to connect: the MCP server ${origin}/api/mcp with the header`,
    '   "Authorization: Bearer <key>", or the HTTP API. Keep the key secret.',
    '',
    `3. Start with checkin, as "${invite.name}".`,
  ].join('\n');
  const state = status?.state ?? 'waiting';
  return (
    <div className="min-w-0 space-y-3 py-2">
      <pre className="max-h-64 w-full min-w-0 overflow-auto rounded-lg bg-muted p-3 text-xs break-words whitespace-pre-wrap">
        {message}
      </pre>
      <Button
        variant="outline"
        className="w-full"
        onClick={() => void copy(message)}
      >
        {copied ? <Check /> : <Copy />} {copied ? 'Copied' : 'Copy message for the agent'}
      </Button>
      <p className="text-center text-xs text-muted-foreground" aria-live="polite">
        {state === 'connected'
          ? `${invite.name} has its key. It appears in Agents once it checks in.`
          : state === 'expired'
            ? 'This code expired unused. Make another.'
            : 'Waiting for the agent to use the code…'}
      </p>
    </div>
  );
}
