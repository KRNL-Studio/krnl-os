import { useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Check, Copy, Link2 } from 'lucide-react';
import { api, type Id } from '../../shared/api';
import { OptionSelect } from '@/components/OptionSelect';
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
import { SegmentedControl } from '@/components/ui/segmented';
import { useCopy } from '@/lib/clipboard';
import { toastError } from '@/lib/errors';
import { INVITE_DEFAULTS, INVITE_EXPIRY, INVITE_USES } from '@/shell/access';
import { agentInviteIntro, agentInviteMessage, isLocalOrigin } from '@/shell/agentInvite';
import { PermsEditor } from '@/shell/PermsEditor';
import { useWorkspace } from '@/shell/workspace';
import { CloudInvite } from './CloudPeople';

type Who = 'person' | 'agent';
type AgentInvite = { pairingId: Id<'pairings'>; code: string; name: string };

/**
 * Invites a person to the whole workspace, or an agent that has no sign-in of its own (Settings, People). One project is shared from
 * its own window (share/Share.tsx). It is made anew each time it opens, so nothing picked for one code is carried to the next.
 */
export function InvitePeople({ onClose }: { onClose: () => void }) {
  const w = useWorkspace();
  const [who, setWho] = useState<Who>('person');
  const [code, setCode] = useState<string>();
  const [agent, setAgent] = useState<AgentInvite>();
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent data-guard size="md">
        <DialogHeader>
          <DialogTitle>
            {agent ? 'Agent invite ready' : code ? 'Invite code ready' : `Invite to ${w.workspace.name}`}
          </DialogTitle>
          {who === 'agent' && !agent && (
            <DialogDescription>{agentInviteIntro(window.location.origin)}</DialogDescription>
          )}
        </DialogHeader>
        {!code && !agent && (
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
        {agent ? (
          <AgentReady invite={agent} close={onClose} />
        ) : who === 'agent' ? (
          <NewAgent made={setAgent} close={onClose} />
        ) : w.cloudPlan ? (
          <CloudInvite close={onClose} />
        ) : code ? (
          <CodeReady code={code} again={() => setCode(undefined)} close={onClose} />
        ) : (
          <NewCode made={setCode} close={onClose} />
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Runs one call, and says whether it is still going. */
function useBusy() {
  const [busy, setBusy] = useState(false);
  const run = (work: () => Promise<void>) => {
    setBusy(true);
    void work()
      .catch(toastError)
      .finally(() => setBusy(false));
  };
  return { busy, run };
}

function NewCode({ made, close }: { made: (code: string) => void; close: () => void }) {
  const w = useWorkspace();
  const createCode = useMutation(api.rooms.createCode);
  const [perms, setPerms] = useState(INVITE_DEFAULTS.perms);
  const [uses, setUses] = useState(INVITE_DEFAULTS.uses);
  const [days, setDays] = useState(INVITE_DEFAULTS.days);
  const { busy, run } = useBusy();
  const create = () =>
    run(async () => {
      const { display } = await createCode({
        workspaceId: w.workspace._id,
        role: 'member',
        perms,
        maxUses: Number(uses) || undefined,
        expiresInDays: Number(days) || undefined,
      });
      made(display);
    });
  return (
    <>
      <div className="space-y-4">
        <PermsEditor idPrefix="invite" value={perms} onChange={setPerms} />
        <div className="flex items-center justify-between gap-3">
          <Label htmlFor="invite-uses">Works</Label>
          <OptionSelect
            id="invite-uses"
            aria-label="Works"
            className="w-56"
            value={uses}
            onChange={setUses}
            options={INVITE_USES}
          />
        </div>
        <div className="flex items-center justify-between gap-3">
          <Label htmlFor="invite-days">Ends</Label>
          <OptionSelect
            id="invite-days"
            aria-label="Ends"
            className="w-56"
            value={days}
            onChange={setDays}
            options={INVITE_EXPIRY}
          />
        </div>
        <p className="text-sm text-muted-foreground">
          To let someone into one project only, press Share in that project.
        </p>
      </div>
      <DialogFooter>
        <Button variant="ghost" onClick={close}>
          Cancel
        </Button>
        <Button requiresServer onClick={create} disabled={busy}>
          Create invite code
        </Button>
      </DialogFooter>
    </>
  );
}

function CodeReady({ code, again, close }: { code: string; again: () => void; close: () => void }) {
  const w = useWorkspace();
  const link = `${window.location.origin}/join/${code}`;
  const { copied, copy } = useCopy<'code' | 'link'>();
  // The link shows only once copying it is refused, so it can be selected by hand.
  const [shown, setShown] = useState(false);
  return (
    <>
      <div className="space-y-3">
        <p className="text-sm text-muted-foreground">Anyone who enters it joins {w.workspace.name}.</p>
        <div className="flex items-center gap-3 rounded-lg border border-border px-4 py-3">
          <span
            className="min-w-0 flex-1 font-mono text-xl font-medium tabular-nums"
            aria-label={`Invite code ${code.split('').join(' ')}`}
          >
            {code}
          </span>
          <Button variant="ghost" size="sm" onClick={() => void copy(link, 'link').then((ok) => ok || setShown(true))}>
            {copied === 'link' ? <Check aria-hidden /> : <Link2 aria-hidden />} Copy link
          </Button>
          <Button variant="secondary" size="sm" onClick={() => void copy(code, 'code')}>
            {copied === 'code' ? <Check aria-hidden /> : <Copy aria-hidden />} Copy
          </Button>
        </div>
        {shown && (
          <Input
            readOnly
            value={link}
            autoFocus
            aria-label="Invite link"
            className="font-mono text-xs"
            onFocus={(e) => e.currentTarget.select()}
          />
        )}
        <p className="text-xs text-subtle-foreground" aria-live="polite">
          {copied ? 'Copied' : 'Revoke it any time in Settings, People, Invite codes.'}
        </p>
      </div>
      <DialogFooter>
        <Button variant="ghost" onClick={again}>
          Make another
        </Button>
        <Button onClick={close}>Done</Button>
      </DialogFooter>
    </>
  );
}

/** A code always goes through sign-in, so it is for people. An agent gets a one-time code that it trades for a key of its own. */
function NewAgent({ made, close }: { made: (invite: AgentInvite) => void; close: () => void }) {
  const w = useWorkspace();
  const startPairing = useMutation(api.keys.startPairing);
  const [name, setName] = useState('');
  const [perms, setPerms] = useState(INVITE_DEFAULTS.perms);
  const { busy, run } = useBusy();
  const label = name.trim();
  return (
    <form
      className="contents"
      onSubmit={(e) => {
        e.preventDefault();
        run(async () =>
          made({ ...(await startPairing({ workspaceId: w.workspace._id, label, perms, invited: true })), name: label }),
        );
      }}
    >
      <div className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="invite-agent-name">Agent name</Label>
          <Input
            id="invite-agent-name"
            value={name}
            required
            maxLength={60}
            placeholder={isLocalOrigin(window.location.origin) ? 'My script' : 'Grok'}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <PermsEditor idPrefix="invite-agent" value={perms} onChange={setPerms} />
        <p className="text-xs text-muted-foreground">
          It joins with its own key, no sign-in. Revoke it any time in Settings, Devices.
        </p>
      </div>
      <DialogFooter>
        <Button variant="ghost" onClick={close}>
          Cancel
        </Button>
        <Button type="submit" disabled={busy || !label}>
          Create agent invite
        </Button>
      </DialogFooter>
    </form>
  );
}

/** What to paste to the agent, and whether it has connected yet. */
function AgentReady({ invite, close }: { invite: AgentInvite; close: () => void }) {
  const w = useWorkspace();
  const state = useQuery(api.keys.pairing, { pairingId: invite.pairingId })?.state ?? 'waiting';
  const { copied, copy } = useCopy();
  const message = agentInviteMessage({
    origin: window.location.origin,
    workspace: w.workspace.name,
    name: invite.name,
    code: invite.code,
  });
  return (
    <>
      <div className="min-w-0 space-y-3">
        <pre className="max-h-64 w-full min-w-0 overflow-auto rounded-lg border border-border p-3 font-mono text-xs break-words whitespace-pre-wrap text-muted-foreground">
          {message}
        </pre>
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
      <DialogFooter>
        <Button onClick={close}>Done</Button>
      </DialogFooter>
    </>
  );
}
