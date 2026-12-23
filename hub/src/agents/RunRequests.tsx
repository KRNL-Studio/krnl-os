import { Link } from 'react-router';
import { useState, type ReactNode } from 'react';
import { useMutation } from 'convex/react';
import type { FunctionReturnType } from 'convex/server';
import { toast } from 'sonner';
import { api, type Id } from '../../shared/api';
import { AttachedFiles } from '@/attachments/AttachUI';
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
import { List, ListRow } from '@/components/ui/list-row';
import { Textarea } from '@/components/ui/textarea';
import { aiName } from '@/lib/aiName';
import { stamp } from '@/lib/dates';
import { errorText } from '@/lib/errors';
import { Avatar } from '@/shell/Avatar';
import { PageSection } from '@/shell/PageBody';
import { useRunRequests } from './useRunAvailability';

export type Request = FunctionReturnType<typeof api.runRequests.list>[number];

function Withdraw({ request }: { request: Request }) {
  const decide = useMutation(api.runRequests.decide);
  return (
    <Button
      requiresServer
      size="xs"
      variant="ghost"
      onClick={() =>
        void decide({ requestId: request._id, decision: 'withdraw' }).catch((e) => toast.error(errorText(e)))
      }
    >
      Withdraw
    </Button>
  );
}

export function SourceRequests({ issueId }: { issueId: Id<'issues'> }) {
  const requests = useRunRequests();
  return <WaitingRequests requests={requests.filter((q) => q.mine && q.issueId === issueId)} />;
}

export function WaitingRequests({ requests }: { requests: Request[] }) {
  return requests.map((q) => q.mine ? (
    <div key={q._id} className="flex flex-wrap items-center gap-1 text-sm text-muted-foreground">
      Waiting for {q.owner} to send your request to {aiName(q.agent)}
      <Withdraw request={q} />
    </div>
  ) : (
    <div key={q._id} className="held-request">
      <i aria-hidden />{aiName(q.agent)} runs on {q.device}. Waiting for you to send it.
      <Button size="xs" variant="ghost" render={<Link to={'/w/' + q.workspaceId + '/inbox?request=' + q._id} />}>Review</Button>
    </div>
  ));
}

export function AgentRequests() {
  const requests = useRunRequests();
  if (!requests.length) return null;
  return (
    <PageSection title="Run requests" count={requests.length}>
      <RunRequests requests={requests} />
    </PageSection>
  );
}

export function RunRequests({ requests }: { requests: Request[] }) {
  if (!requests.length) return null;
  return (
    <List aria-label="Run requests" density="two-line" columns={['24px']}>
      {requests.map((q) => (
        <RequestRow key={q._id} request={q} />
      ))}
    </List>
  );
}

export function RequestRow({ request: q, children }: {
  request: Request;
  children?: (review: (action: 'send' | 'dismiss') => void) => ReactNode;
}) {
  const [review, setReview] = useState<'send' | 'dismiss' | null>(null);
  const [edit, setEdit] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const decide = useMutation(api.runRequests.decide);
  const choose = async (decision: 'send' | 'dismiss') => {
    setBusy(true);
    try {
      await decide({
        requestId: q._id,
        decision,
        ...(decision === 'send' ? { level: edit ? 'edit' : 'chat' } : { reason: reason.trim() || undefined }),
      });
      setReview(null);
      toast.success(decision === 'send' ? 'Run queued' : 'Request dismissed');
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const open = (action: 'send' | 'dismiss') => {
    setEdit(false);
    setReason('');
    setReview(action);
  };
  return (
    <>
      {children ? children(open) : (
        <ListRow
          title={q.mine ? `Waiting for ${q.owner} to send your request` : `${q.asker} asked for a run of ${aiName(q.agent)}`}
          titleWeight={500}
          secondary={`${q.place} · ${q.prompt}`}
          lead={[<Avatar key="a" name={q.mine ? q.owner : q.asker} size="md" />]}
          waiting={!q.mine}
          onOpen={q.mine ? undefined : () => open('send')}
          persistentActions={
            q.mine ? (
              <Withdraw request={q} />
            ) : (
              <>
                <Button size="xs" variant="ghost" onClick={() => open('dismiss')}>
                  Dismiss
                </Button>
                <Button size="xs" variant="secondary" onClick={() => open('send')}>
                  Send
                </Button>
              </>
            )
          }
        />
      )}
      {review && (
        <Dialog open onOpenChange={(o) => !o && setReview(null)}>
          <DialogContent data-guard size="md">
            <DialogHeader>
              <DialogTitle>{review === 'send' ? 'Start a run?' : 'Dismiss this request?'}</DialogTitle>
              <DialogDescription>
                {q.asker} asked {aiName(q.agent)} in {q.place}. This request expires {stamp(q.expiresAt)}.
              </DialogDescription>
            </DialogHeader>
            <div className="max-h-[40vh] overflow-auto text-base whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">
              {q.prompt}
              <AttachedFiles files={q.files} />
            </div>
            {review === 'send' ? (
              <div className="grid gap-2 text-sm">
                <p>This uses your sign-in on {q.device}. Chat only gives the agent KRNL OS tools.</p>
                <label className="flex items-center gap-2">
                  <Checkbox checked={edit} onCheckedChange={(checked) => setEdit(!!checked)} />
                  Allow shell and file access for this run
                </label>
              </div>
            ) : (
              <label className="grid gap-2 text-sm">
                Reason for {q.asker} (optional)
                <Textarea rows={2} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
              </label>
            )}
            <DialogFooter>
              <Button variant="ghost" onClick={() => setReview(null)}>
                Cancel
              </Button>
              {review === 'send' && (
                <Button variant="ghost" onClick={() => open('dismiss')}>
                  Dismiss
                </Button>
              )}
              <Button requiresServer variant="primary" disabled={busy} onClick={() => void choose(review)}>
                {review === 'send' ? 'Send' : 'Dismiss'}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
