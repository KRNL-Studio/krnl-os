import { useState } from 'react';
import { Link } from 'react-router';
import { Markdown } from '@/chat/Markdown';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useDecide, type Approval, type Decision } from '@/inbox/Approvals';
import { always, sent, wants } from '@/inbox/call';
import { when } from '@/lib/dates';
import { toastError } from '@/lib/errors';

const Opens = ({ path, children }: { path?: string; children: string }) =>
  path ? (
    <Link className="font-medium underline" to={path}>
      {children}
    </Link>
  ) : (
    <span className="font-medium">{children}</span>
  );

/** Everything the app sent, and the three answers, over the page that asks. */
export function ApprovalDialog({ request, onClose }: { request?: Approval; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const decide = useDecide();
  const choose = async (q: Approval, decision: Decision) => {
    setBusy(true);
    try {
      await decide(q, decision);
      onClose();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };
  const call = request && sent(request);
  return (
    <Dialog open={!!request} onOpenChange={(open) => !open && onClose()}>
      {request && call && (
        <DialogContent data-guard size="md" className="wrap-anywhere">
          <DialogHeader>
            <DialogTitle>{wants(request)}</DialogTitle>
            <DialogDescription>Nothing has changed yet. This question ends {when(request.expiresAt)}.</DialogDescription>
          </DialogHeader>
          <div className="grid max-h-[40vh] gap-3 overflow-auto text-sm">
            {call.notes.length > 0 && <p>{call.notes.join(' ')}</p>}
            {call.things.map(({ id, title, place, path }) => (
              <p key={id}>
                <Opens path={path}>{title}</Opens>
                {place && <span className="text-muted-foreground"> in {place}</span>}
              </p>
            ))}
            {(call.facts.length > 0 || call.words.length > 0) && (
              <dl className="grid gap-3">
                {call.facts.map(({ name, value, path }, i) => (
                  <div key={i}>
                    <dt className="text-muted-foreground">{name}</dt>
                    <dd>{path ? <Opens path={path}>{value}</Opens> : value}</dd>
                  </div>
                ))}
                {call.words.map(({ name, text, plain }, i) => (
                  <div key={i}>
                    <dt className="text-muted-foreground">{name}</dt>
                    {/* A formatted text has its own spaces between its parts. */}
                    <dd className={plain ? 'whitespace-pre-wrap' : undefined}>{plain ? text : <Markdown body={text} names={{}} />}</dd>
                  </div>
                ))}
              </dl>
            )}
          </div>
          <p className="text-sm text-muted-foreground">{always(request)}</p>
          <DialogFooter>
            <Button requiresServer variant="ghost" disabled={busy} onClick={() => void choose(request, 'no')}>
              No
            </Button>
            <Button requiresServer variant="secondary" disabled={busy} onClick={() => void choose(request, 'always')}>
              Always allow this
            </Button>
            <Button requiresServer variant="primary" disabled={busy} onClick={() => void choose(request, 'once')}>
              Allow once
            </Button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}
