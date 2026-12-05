import { useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Check, Copy, Link2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented';
import { OptionSelect } from '@/components/OptionSelect';
import { errorText } from '@/lib/errors';
import { useCopy } from '@/lib/clipboard';
import { INVITE_DEFAULTS, INVITE_EXPIRY, INVITE_USES } from './access';
import { PermsEditor } from './PermsEditor';
import { useWorkspace } from './workspace';
import { agentInviteIntro, agentInviteMessage, isLocalOrigin } from './agentInvite';

type Who = 'person' | 'agent';

/**
 * Invite people (spec 7, Dialogs; hosted only): the invite-code flow in a 520 px dialog. Where the code lets them in,
 * the access it gives, how often it works and for how long, then "Create invite code"; the code shows at 20/500 mono
 * with Copy. Its second mode pairs an agent with a one-time code. No email field: nothing sends invites by email.
 */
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
  const [place, setPlace] = useState<string>(initialProject ?? 'workspace');
  const [perms, setPerms] = useState(INVITE_DEFAULTS.perms);
  const [uses, setUses] = useState(INVITE_DEFAULTS.uses);
  const [days, setDays] = useState(INVITE_DEFAULTS.days);
  const [made, setMade] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { copied, copy } = useCopy<'code' | 'link'>();
  // The link is not on screen until copying it is refused: then it is shown, so it can be selected by hand.
  const [linkShown, setLinkShown] = useState(false);
  const [who, setWho] = useState<Who>('person');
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

  /* An invite code always goes through sign-in: it is for people. An agent gets a one-time code it
     trades for its own key, with no browser and no account (Settings, Devices, Connect a device uses the same). */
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
        projectId: place === 'workspace' ? undefined : (place as Id<'projects'>),
        role: place === 'workspace' ? 'member' : 'guest',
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
  const placeName = place === 'workspace' ? w.workspace.name : w.projects.find((p) => p.project._id === place)?.project.name;
  const title = agentInvite ? 'Agent invite ready' : made ? 'Invite code ready' : who === 'agent' ? 'Invite an agent' : 'Invite people';

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) close();
      }}
    >
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {/* An agent invite on a workspace only this computer reaches says so, so nobody hands the code to a hosted bot. */}
          {(agentInvite || (who === 'agent' && !made)) && (
            <DialogDescription className="text-sm">
              {agentInvite
                ? isLocalOrigin(window.location.origin)
                  ? `Give this to ${agentInvite.name} on this computer. It joins as its own agent with no sign-in.`
                  : `Send this to ${agentInvite.name}. It joins as its own agent with no sign-in.`
                : agentInviteIntro(window.location.origin)}
            </DialogDescription>
          )}
        </DialogHeader>

        {!made && !agentInvite && (
          <SegmentedControl<Who>
            aria-label="Who to invite"
            block
            value={who}
            onValueChange={setWho}
            items={[
              { value: 'person', label: 'A person' },
              { value: 'agent', label: 'An agent' },
            ]}
          />
        )}

        {agentInvite ? (
          <AgentInviteReady invite={agentInvite} workspace={w.workspace.name} />
        ) : who === 'agent' && !made ? (
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="invite-agent-name">Agent name</Label>
              <Input
                id="invite-agent-name"
                value={agentName}
                maxLength={60}
                placeholder={isLocalOrigin(window.location.origin) ? 'My script' : 'Grok'}
                onChange={(e) => setAgentName(e.target.value)}
              />
            </div>
            <PermsEditor idPrefix="invite-agent" value={perms} onChange={setPerms} />
            <p className="text-xs text-muted-foreground">It joins with its own key, no sign-in. Revoke it any time in Settings, Devices.</p>
          </div>
        ) : made ? (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">Anyone who enters it joins {placeName}.</p>
            <div className="flex items-center gap-3 rounded-lg border border-border px-4 py-3">
              <span className="min-w-0 flex-1 font-mono text-xl font-medium tabular-nums" aria-label={`Invite code ${made.split('').join(' ')}`}>
                {made}
              </span>
              <Button variant="ghost" size="sm" onClick={() => void copy(link, 'link').then((ok) => ok || setLinkShown(true))}>
                {copied === 'link' ? <Check aria-hidden /> : <Link2 aria-hidden />} Copy link
              </Button>
              <Button variant="secondary" size="sm" onClick={() => void copy(made, 'code')}>
                {copied === 'code' ? <Check aria-hidden /> : <Copy aria-hidden />} Copy
              </Button>
            </div>
            {linkShown && (
              <Input readOnly value={link} autoFocus aria-label="Invite link" className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
            )}
            <p className="text-xs text-subtle-foreground" aria-live="polite">
              {copied ? 'Copied' : 'Revoke it any time in Settings, Invite codes.'}
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="invite-place">Joins</Label>
              <OptionSelect
                id="invite-place"
                aria-label="Joins"
                className="w-56"
                value={place}
                onChange={setPlace}
                options={[
                  { value: 'workspace', label: 'Whole workspace' },
                  ...w.projects.filter((p) => p.project.status !== 'archived').map((p) => ({ value: p.project._id, label: `${p.project.name} only` })),
                ]}
              />
            </div>
            <PermsEditor idPrefix="invite" value={perms} onChange={setPerms} />
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="invite-uses">Works</Label>
              <OptionSelect id="invite-uses" aria-label="Works" className="w-56" value={uses} onChange={setUses} options={INVITE_USES} />
            </div>
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="invite-days">Ends</Label>
              <OptionSelect id="invite-days" aria-label="Ends" className="w-56" value={days} onChange={setDays} options={INVITE_EXPIRY} />
            </div>
          </div>
        )}

        <DialogFooter>
          {agentInvite ? (
            <Button onClick={() => onOpenChange(false)}>Done</Button>
          ) : who === 'agent' && !made ? (
            <>
              <Button variant="ghost" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button onClick={() => void inviteAgent()} disabled={busy}>
                Create agent invite
              </Button>
            </>
          ) : made ? (
            <>
              <Button variant="ghost" onClick={reset}>
                Make another
              </Button>
              <Button onClick={() => onOpenChange(false)}>Done</Button>
            </>
          ) : (
            <>
              <Button variant="ghost" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button onClick={() => void generate()} disabled={busy}>
                Create invite code
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** What to paste to the agent, and whether it has connected yet. */
function AgentInviteReady({ invite, workspace }: { invite: { pairingId: Id<'pairings'>; code: string; name: string }; workspace: string }) {
  const status = useQuery(api.keys.pairing, { pairingId: invite.pairingId });
  const { copied, copy } = useCopy();
  const message = agentInviteMessage({ origin: window.location.origin, workspace, name: invite.name, code: invite.code });
  const state = status?.state ?? 'waiting';
  return (
    <div className="min-w-0 space-y-3">
      <pre className="max-h-64 w-full min-w-0 overflow-auto rounded-lg border border-border p-3 font-mono text-xs break-words whitespace-pre-wrap text-muted-foreground">{message}</pre>
      <div className="flex items-center gap-3">
        <p className="min-w-0 flex-1 text-xs text-subtle-foreground" aria-live="polite">
          {state === 'connected'
            ? `${invite.name} has its key. It appears in Agents once it checks in.`
            : state === 'expired'
              ? 'This code ended unused. Make another.'
              : 'Waiting for the agent to use the code'}
        </p>
        <Button variant="secondary" size="sm" onClick={() => void copy(message)}>
          {copied ? <Check aria-hidden /> : <Copy aria-hidden />} {copied ? 'Copied' : 'Copy message'}
        </Button>
      </div>
    </div>
  );
}
