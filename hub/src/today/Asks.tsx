import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useMutation } from 'convex/react';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import { RequestRow } from '@/agents/RunRequests';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { AnswerLine } from '@/chat/AnswerLine';
import { useSend } from '@/chat/send';
import { useRunConfirm } from '@/chat/useRunConfirm';
import { plainReply, useThreadAnswers } from '@/chat/useThreadAnswers';
import { useDecide } from '@/inbox/Approvals';
import { useMarkDone, useSnooze } from '@/inbox/actions';
import { saysItAll } from '@/inbox/call';
import { QUICK_SNOOZE } from '@/inbox/model';
import { holder } from '@/lib/awake';
import { toastError } from '@/lib/errors';
import { useGlide } from '@/lib/glide';
import { composing } from '@/lib/keys';
import { useWorkspace } from '@/shell/workspace';
import { ApprovalDialog } from './ApprovalDialog';
import { askPath, type Ask } from './askModel';

type Answer = (ask: Ask, send: () => Promise<unknown>) => Promise<void>;

/** How long an answered row takes to leave. The row is drawn for that long after the thing it stands for has gone. */
const LEAVING_MS = 350;

/** The rows on show, and the ones that have just gone, each where it was. */
function useLeaving(asks: Ask[]) {
  const [now, setNow] = useState({ asks, rows: asks.map((ask) => ({ ask, gone: false })) });
  if (now.asks !== asks) {
    const rows = asks.map((ask) => ({ ask, gone: false }));
    now.rows.forEach(({ ask }, i) => {
      if (!asks.some((a) => a.id === ask.id)) rows.splice(Math.min(i, rows.length), 0, { ask, gone: true });
    });
    setNow({ asks, rows });
  }
  const leaving = now.rows.some((row) => row.gone);
  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => setNow((was) => ({ ...was, rows: was.rows.filter((row) => !row.gone) })), LEAVING_MS);
    return () => clearTimeout(timer);
  }, [leaving, now.asks]);
  return now.rows;
}

/** What waits on the person, each with its answer beside it. */
export function Asks({ asks, answer }: { asks: Ask[]; answer: Answer }) {
  const list = useRef<HTMLUListElement>(null);
  const rows = useLeaving(asks);
  useGlide(list, rows.map((row) => row.ask.id).join());
  return (
    <ul ref={list} className="today-asks" aria-label="Waiting on you">
      {rows.map(({ ask, gone }) => (
        <li key={ask.id} data-guard={ask.kind === 'approval' || undefined} data-glide data-gone={gone || undefined} inert={gone}>
          <Row ask={ask} answer={answer} />
        </li>
      ))}
    </ul>
  );
}

/** What can be done about an ask. The buttons have the same names in every row, so the group carries the row's own words. */
function Acts({ ask, children }: { ask: Ask; children: ReactNode }) {
  return (
    <div className="today-acts" role="group" aria-labelledby={`ask-${ask.id}`}>
      {children}
    </div>
  );
}

function Row({ ask, answer }: { ask: Ask; answer: Answer }) {
  if (ask.kind === 'approval') return <Permission ask={ask} answer={answer} />;
  if (ask.kind === 'question') return <Question ask={ask} answer={answer} />;
  if (ask.kind === 'review') return <Review ask={ask} answer={answer} />;
  if (ask.kind === 'handoff') return <HandoffAsk ask={ask} />;
  return (
    <>
      <Words ask={ask} />
      <Acts ask={ask}>
        <RequestRow request={ask.request}>
          {(review) => (
            <>
              <Button variant="attention" aria-haspopup="dialog" onClick={() => review('send')}>
                Start it
              </Button>
              <Button variant="secondary" aria-haspopup="dialog" onClick={() => review('dismiss')}>
                Not now
              </Button>
            </>
          )}
        </RequestRow>
      </Acts>
    </>
  );
}

/** The ask, and where it came from. The words open the whole thing in the Inbox. */
function Words({ ask }: { ask: Ask }) {
  const w = useWorkspace();
  return (
    <div className="today-ask">
      <Link id={`ask-${ask.id}`} to={askPath(`/w/${w.workspace._id}`, ask)}>
        {ask.title}
      </Link>
      <small>{ask.from}</small>
    </div>
  );
}

function Question({ ask, answer }: { ask: Ask & { kind: 'question' }; answer: Answer }) {
  const deliver = useSend();
  const markDone = useMarkDone();
  const snooze = useSnooze();
  const [writing, setWriting] = useState(false);
  const { n, threadId } = ask.item;
  const { channelId } = n;
  // An AI that asked gets the answer, as a reply in its thread does.
  const answers = useThreadAnswers(threadId, writing && ask.item.actor?.kind === 'agent');
  const confirm = useRunConfirm({ answers });
  const to = plainReply(answers);
  const send = (body: string, sendId: string) =>
    answer(ask, async () => {
      if (!channelId) return;
      await deliver({ channelId, parentId: threadId, body, sendId }, to);
      await markDone([n._id], `${ask.who} has your answer`);
    });
  return (
    <>
      <Words ask={ask} />
      {!writing && (
        <Acts ask={ask}>
          {channelId && (
            <Button variant="attention" onClick={() => setWriting(true)}>
              Answer
            </Button>
          )}
          <Button requiresServer variant="secondary" onClick={() => void answer(ask, () => snooze([n._id], QUICK_SNOOZE))}>
            Tomorrow
          </Button>
        </Acts>
      )}
      {writing && <Reply id={ask.id} label={`Your answer to ${ask.who}`} placeholder="Your answer" action="Send" send={send} before={(go) => confirm.ask(to.starts ?? [], go)} line={answers && <AnswerLine answers={answers} named={[]} />} close={() => setWriting(false)} />}
      {confirm.dialog}
    </>
  );
}

function Review({ ask, answer }: { ask: Ask & { kind: 'review' }; answer: Answer }) {
  const w = useWorkspace();
  const review = useMutation(api.workQueue.review);
  const markDone = useMutation(api.inbox.markManyDone);
  const [writing, setWriting] = useState(false);
  const { issueId, revision } = ask;
  const say = (accept: boolean, note: string) =>
    answer(ask, async () => {
      await review({ issueId, revision, accept, note });
      await markDone({ workspaceId: w.workspace._id, ids: [ask.item.n._id] });
      toast.success(accept ? `${ask.who} heard you: ${note}` : `${ask.who} has your change`);
    });
  return (
    <>
      <Words ask={ask} />
      {!writing && (
        <Acts ask={ask}>
          <Button requiresServer variant="attention" onClick={() => void say(true, 'Looks right').catch(toastError)}>
            Looks right
          </Button>
          <Button variant="secondary" onClick={() => setWriting(true)}>
            Ask for a change
          </Button>
        </Acts>
      )}
      {writing && (
        <Reply id={ask.id} label="What should change?" placeholder="What should change?" action="Send it back" send={(note) => say(false, note)} close={() => setWriting(false)} />
      )}
    </>
  );
}

/** An app may do this only when the person says so. It is allowed from the row when the row says all that was sent. */
function Permission({ ask, answer }: { ask: Ask & { kind: 'approval' }; answer: Answer }) {
  const [open, setOpen] = useState(false);
  const decide = useDecide();
  const say = (decision: 'once' | 'no') => void answer(ask, () => decide(ask.request, decision)).catch(toastError);
  return (
    <>
      <Opener ask={ask} open={() => setOpen(true)} />
      <Acts ask={ask}>
        {saysItAll(ask.request) ? (
          <Button variant="attention" onClick={() => say('once')}>
            Allow once
          </Button>
        ) : (
          <Button variant="attention" aria-haspopup="dialog" onClick={() => setOpen(true)}>
            See what it sent
          </Button>
        )}
        <Button variant="secondary" onClick={() => say('no')}>
          No
        </Button>
      </Acts>
      <ApprovalDialog request={open ? ask.request : undefined} onClose={() => setOpen(false)} />
    </>
  );
}

/** The ask, where its words open a dialog and not a page. */
function Opener({ ask, open }: { ask: Ask; open: () => void }) {
  return (
    <div className="today-ask">
      <Button id={`ask-${ask.id}`} variant="link" aria-haspopup="dialog" onClick={open}>
        {ask.title}
      </Button>
      <small>{ask.from}</small>
    </div>
  );
}

function HandoffAsk({ ask }: { ask: Ask & { kind: 'handoff' } }) {
  const w = useWorkspace();
  return (
    <>
      <Words ask={ask} />
      <Acts ask={ask}>
        <Button variant="attention" render={<Link to={`/w/${w.workspace._id}/inbox?request=${ask.id}`} />}>
          Read it
        </Button>
      </Acts>
    </>
  );
}

/** What was typed for each ask, kept while the page is open, so a send that fails or a second thought loses nothing. A second try
 *  goes out under the first one's id, so an answer that did arrive is not said twice. */
const drafts = new Map<string, { body: string; sendId: string }>();
const stay = holder();
const held = () => stay([...drafts.values()].some((d) => d.body));

/** A few words back, in the row itself. Enter sends, Shift and Enter makes a new line, Escape puts it away. */
function Reply({ id, label, placeholder, action, send, before = (go) => go(), line, close }: {
  id: string;
  label: string;
  placeholder: string;
  action: string;
  send: (body: string, sendId: string) => Promise<void>;
  /** What has to be settled before it goes. */
  before?: (go: () => void) => void;
  /** Said above the box. */
  line?: ReactNode;
  close: () => void;
}) {
  const box = useRef<HTMLFormElement>(null);
  const [draft, setDraft] = useState(() => drafts.get(id) ?? { body: '', sendId: crypto.randomUUID() });
  const { body, sendId } = draft;
  useEffect(() => box.current?.querySelector('textarea')?.focus(), []);
  const write = (next: string) => {
    drafts.set(id, { body: next, sendId });
    held();
    setDraft({ body: next, sendId });
  };
  const sent = () => {
    drafts.delete(id);
    held();
  };
  const submit = () => {
    const words = body.trim();
    if (!words) return;
    before(() => void send(words, sendId).then(sent, toastError));
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (composing(e)) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
    if (e.key === 'Escape') {
      e.stopPropagation();
      close();
    }
  };
  return (
    <form
      ref={box}
      className="today-reply"
      data-field-frame
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      {line}
      <Textarea variant="bare" aria-label={label} placeholder={placeholder} rows={1} maxLength={2000} value={body} onChange={(e) => write(e.target.value)} onKeyDown={onKeyDown} />
      <Button variant="ghost" onClick={close}>
        Cancel
      </Button>
      <Button type="submit" variant="attention" disabled={!body.trim()}>
        {action}
      </Button>
    </form>
  );
}
