import { useId, useState, type ReactNode, type Ref } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { ChevronDown, ChevronLeft } from 'lucide-react';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { api, type Handoff, type Id } from '../../shared/api';
import { noticeKind } from '../../shared/inbox';
import { staleSince } from '../../shared/issueAge';
import type { Request } from '@/agents/RunRequests';
import { AttachedFiles } from '@/attachments/AttachUI';
import type { ComposerHandle } from '@/chat/Composer';
import { Markdown } from '@/chat/Markdown';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { dueWords, isClosed, priorityOf, priorityWords, STATUS } from '@/issues/meta';
import { aiName } from '@/lib/aiName';
import { cameIn, when } from '@/lib/dates';
import { signedBy } from '@/lib/signed';
import { useMinute } from '@/lib/useMinute';
import { Avatar } from '@/shell/Avatar';
import { useWorkspace } from '@/shell/workspace';
import type { OtherSpace } from '@/spaces/context';
import { placed, useSpaceName } from '@/spaces/name';
import { Answers } from './Answers';
import { useDecide, type Approval as Asked, type Decision } from './Approvals';
import { always, sent, wants } from './call';
import { handoffLine, KIND, placeOf, placeToOpen, QUICK_SNOOZE, type Actions, type Mode, type RowSpec } from './model';
import type { Review } from './reviews';
import { SnoozeItems } from './SnoozeItems';
import { Story } from './Story';
import { OwnWords, useUnsent } from './OwnWords';
import { headline, ready, spoken, subjectOf, titleOf, toRun } from './words';

/** One thing in the Inbox, whatever it is. `key` is its own id, so an address can name it. `space` is where it is, when that is not
 *  the open one. */
export type Thing = { key: string; space?: OtherSpace } & (
  | { is: 'approval'; q: Asked }
  | { is: 'request'; q: Request }
  | { is: 'handoff'; note: Handoff }
  | { is: 'notice'; row: RowSpec; review?: Review }
);

type Common = {
  /** It is dealt with: the sheet goes, and the next comes. `work` finds out whether it was. */
  leave: (work: () => Promise<unknown>) => void;
  hold: boolean;
  onBack?: () => void;
};

export type OneProps = Common & { thing: Thing; mode: Mode; act: Actions; box: Ref<ComposerHandle> };

/** One thing at a time: who asks, what they ask in the largest words, and the answers. */
export function One({ thing, mode, act, box, ...p }: OneProps) {
  if (thing.is === 'approval') return <Approval q={thing.q} {...p} />;
  if (thing.is === 'request') return <RunRequest q={thing.q} {...p} />;
  if (thing.is === 'handoff') return <PassedOn note={thing.note} {...p} />;
  return <Notice row={thing.row} review={thing.review} mode={mode} act={act} box={box} {...p} />;
}

const LONG = 64;

function Sheet({
  face,
  from,
  title,
  calm,
  asks,
  onBack,
  children,
}: {
  face?: ReactNode;
  from: ReactNode;
  title: string;
  /** An update, which starts at the top. A question stands in the middle. */
  calm?: boolean;
  /** It asks what may be done, so no theme touches it beyond its colours. */
  asks?: boolean;
  onBack?: () => void;
  children: ReactNode;
}) {
  return (
    <article data-guard={asks || undefined} className="inbox-one" data-calm={calm || undefined}>
      {onBack && (
        <Button variant="ghost" className="inbox-back" onClick={onBack}>
          <ChevronLeft aria-hidden />
          Inbox
        </Button>
      )}
      <p className="inbox-from">
        {face}
        <span>{from}</span>
      </p>
      <h1 data-long={title.length > LONG || undefined}>{title}</h1>
      {children}
    </article>
  );
}

/** Things by name on the left with what is known of each on the right. */
const Things = ({ rows }: { rows: { key: string; name: ReactNode; detail?: ReactNode }[] }) =>
  rows.length > 0 && (
    <ul className="inbox-things">
      {rows.map(({ key, name, detail }) => (
        <li key={key}>
          <span>{name}</span>
          {detail && <span>{detail}</span>}
        </li>
      ))}
    </ul>
  );

function Approval({ q, leave, ...p }: Common & { q: Asked }) {
  const now = useMinute();
  const space = useSpaceName();
  const decide = useDecide();
  const { notes, things, facts, words } = sent(q);
  const ai = aiName(q.asker);
  const choose = (decision: Decision) => leave(() => decide(q, decision));
  const opens = (name: string, path?: string) => (path ? <Link to={path}>{name}</Link> : name);
  return (
    <Sheet
      {...p}
      asks
      face={<Avatar name={ai} agent size="lg" />}
      from={
        <>
          <b>{ai}</b> is asking you first{space && ` in ${space}`}, {cameIn(q._creationTime, now)}
        </>
      }
      title={wants(q)}
    >
      {notes.length > 0 && <p className="inbox-sub">{notes.join(' ')}</p>}
      <Things
        rows={[
          ...things.map(({ id, title, place, path }) => ({ key: id, name: opens(title, path), detail: place })),
          ...facts.map(({ name, value, path }, i) => ({ key: `fact-${i}`, name, detail: opens(value, path) })),
        ]}
      />
      {words.map(({ name, text, plain }, i) => (
        <section key={i} className="inbox-sent">
          {(plain || words.length > 1) && <h2>{name}</h2>}
          <div className="inbox-words" tabIndex={0} role="group" aria-label={name}>
            {plain ? <p>{text}</p> : <Markdown body={text} names={{}} />}
          </div>
        </section>
      ))}
      <Answers
        hold={p.hold}
        list={[
          { label: 'Allow once', run: () => choose('once') },
          { label: 'Always allow this', run: () => choose('always') },
          { label: 'No', run: () => choose('no') },
        ]}
      />
      <p className="inbox-fine">
        {always(q)} This question ends {when(q.expiresAt, now)}.
      </p>
    </Sheet>
  );
}

function RunRequest({ q, leave, ...p }: Common & { q: Request }) {
  const w = useWorkspace();
  const now = useMinute();
  const decide = useMutation(api.runRequests.decide);
  const issue = useQuery(api.issues.get, q.issueId ? { issueId: q.issueId } : 'skip');
  const [reason, setReason] = useUnsent(q._id);
  const [refusing, setRefusing] = useState(false);
  const ai = aiName(q.agent);
  const { text, issue: given } = toRun(q);
  const { head, rest } = headline(text);
  const link = issue && `/w/${w.workspace._id}/p/${issue.issue.projectId}/issues/${issue.issue._id}`;
  const place = placed(w.projects.find((x) => x.project._id === q.projectId)?.project.name ?? q.place, useSpaceName());
  const start = (level: 'chat' | 'edit') =>
    leave(async () => {
      await decide({ requestId: q._id, decision: 'send', level });
      toast.success(`${ai} will start on ${q.device}`);
    });
  const refuse = () =>
    leave(async () => {
      await decide({ requestId: q._id, decision: 'dismiss', reason: reason.trim() || undefined });
      setReason('');
      toast.success(`${q.asker} was told no`);
    });
  return (
    <Sheet
      {...p}
      asks
      face={<Avatar name={q.asker} size="lg" />}
      from={
        <>
          <b>{q.asker}</b> wants {ai} to start on {given ? link ? <Link to={link}>{given}</Link> : given : 'this'} in {place},{' '}
          {cameIn(q._creationTime, now)}
        </>
      }
      title={head}
    >
      {rest && (
        <div className="inbox-more">
          <Markdown body={rest} names={{}} />
        </div>
      )}
      <AttachedFiles files={q.files} />
      <p className="inbox-sub">
        {ai} would run on {q.device} with your sign-in. Nothing starts until you say so.
      </p>
      {link && !given && <Things rows={[{ key: 'issue', name: <Link to={link}>{issue.issue.title}</Link>, detail: issue.key }]} />}
      {refusing ? (
        <OwnWords label={`A reason for ${q.asker}, if you like`} action="Say no" most={500} text={reason} onText={setReason} onSend={refuse} onBack={() => setRefusing(false)} />
      ) : (
        <Answers
          hold={p.hold}
          list={[
            { label: 'Start it', run: () => start('chat') },
            { label: 'Start, with my files', run: () => start('edit') },
            { label: 'No', run: () => setRefusing(true) },
          ]}
        />
      )}
      <p className="inbox-fine">
        Start it gives {ai} KRNL OS only. With my files lets it also use the shell and files on {q.device}. This question
        ends {when(q.expiresAt, now)}.
      </p>
    </Sheet>
  );
}

function PassedOn({ note, leave, ...p }: Common & { note: Handoff }) {
  const w = useWorkspace();
  const close = useMutation(api.inbox.closeHandoff);
  const space = useSpaceName();
  const [outcome, setOutcome] = useUnsent(note.id);
  const { head, rest } = headline(aiName(note.doing));
  return (
    <Sheet
      {...p}
      calm
      face={<Avatar name={note.writtenBy} agent size="lg" />}
      from={placed(handoffLine(note), space)}
      title={head}
    >
      {rest && <p className="inbox-more whitespace-pre-wrap">{rest}</p>}
      <dl className="inbox-state">
        <dt>Where it is</dt>
        <dd>{aiName(note.state)}</dd>
        <dt>What is next</dt>
        <dd>{aiName(note.next)}</dd>
      </dl>
      <Things rows={note.links.map(({ title, path }, i) => ({ key: `${i}`, name: <Link to={path}>{title || 'Untitled'}</Link> }))} />
      <OwnWords
        label="What came of it?"
        action="Close hand-off"
        most={800}
        needed
        still
        text={outcome}
        onText={setOutcome}
        onSend={() =>
          leave(async () => {
            await close({ workspaceId: w.workspace._id, id: note.id, outcome });
            setOutcome('');
            toast.success('Hand-off closed');
          })
        }
      />
    </Sheet>
  );
}

function Notice({
  row,
  review,
  mode,
  act,
  box,
  leave,
  ...p
}: Common & { row: RowSpec; review?: Review; mode: Mode; act: Actions; box: Ref<ComposerHandle> }) {
  const w = useWorkspace();
  const now = useMinute();
  const [item, ...others] = row.items;
  const { n, actor } = item;
  const kind = KIND[noticeKind(n)];
  const by = actor && signedBy(n, actor.name);
  const subject = subjectOf(item, w.me.name);
  const { head, rest } = headline(subject.text);
  const asked = n.kind === 'question' && mode === 'open';
  const place = placed(placeOf(item, w), useSpaceName());
  const opens = placeToOpen(item, `/w/${w.workspace._id}`);
  const whyId = useId();
  const done = () => leave(() => act.done(row.items));
  /** The rest of its group, but for what the conversation above has said already. */
  const also = (told: readonly string[]) => {
    const rest = others.filter(({ n: { preview } }) => !preview || !told.some((words) => words.startsWith(aiName(preview).slice(0, 80))));
    return (
      rest.length > 0 && (
        <section className="inbox-talk" aria-label="Also here">
          <h2>Also here</h2>
          <Things
            rows={rest.map((i) => ({
              key: i.n._id,
              name: titleOf(i, w.me.name),
              detail: [i.actor && signedBy(i.n, i.actor.name), cameIn(i.n._creationTime, now)].filter(Boolean).join(',\u00a0'),
            }))}
          />
        </section>
      )
    );
  };
  return (
    <Sheet
      {...p}
      calm={!asked && !review}
      face={actor ? <Avatar name={actor.name} agent={actor.kind === 'agent' || !!n.mcpClient} size="lg" /> : <kind.icon aria-hidden />}
      from={
        <>
          <b>{by ?? kind.label}</b>
          {place && ` in ${place}`}, {cameIn(n._creationTime, now)}
        </>
      }
      title={review ? ready(review.title) : head}
    >
      {/* The list of what has waited too long says how long for itself. */}
      {subject.note && !(n.kind === 'stale' && n.issueIds?.length) && <p className="inbox-sub">{subject.note}</p>}
      {review ? (
        <Look review={review} hold={p.hold} onAnswer={(sending) => leave(() => sending().then(() => act.done(row.items)))} />
      ) : subject.said ? (
        <Story
          key={n._id}
          item={item}
          text={subject.text}
          rest={(all) => (all === subject.text ? rest : restOf(all, head, w.me.name))}
          to={by ?? 'them'}
          asked={asked}
          onAnswer={(sending) => leave(() => sending.then(() => act.done(row.items)))}
          hold={p.hold}
          box={box}
          also={also}
        />
      ) : (
        <>
          {!!n.issueIds?.length && <Named ids={n.issueIds} now={n.kind === 'stale' ? now : undefined} />}
          {n.issueId && !others.length && <Now issueId={n.issueId} />}
        </>
      )}
      {(review || !subject.said) && also([])}
      <footer className="inbox-foot">
        {mode === 'done' ? (
          <Button variant="secondary" onClick={done}>
            Put it back
          </Button>
        ) : (
          <>
            {mode === 'snoozed' && (
              <Button variant="secondary" onClick={() => leave(() => act.wake(row.items))}>
                Bring it back
              </Button>
            )}
            <Button variant="secondary" onClick={done}>
              Done with this
            </Button>
            {mode === 'open' && (
              <span className="inbox-later">
                <Button variant="secondary" onClick={() => leave(() => act.snooze(row.items, QUICK_SNOOZE))}>
                  Remind me tomorrow
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger render={<Button variant="secondary" aria-label="Remind me at another time" />}>
                    <ChevronDown aria-hidden />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent width="md">
                    <SnoozeItems onSnooze={(choice) => leave(() => act.snooze(row.items, choice))} />
                  </DropdownMenuContent>
                </DropdownMenu>
              </span>
            )}
          </>
        )}
        <Button variant="ghost" disabled={!!opens.why} aria-describedby={opens.why && whyId} onClick={() => act.open(row.items)}>
          {opens.label}
        </Button>
        {opens.why && <p id={whyId} className="inbox-why">{opens.why}</p>}
      </footer>
    </Sheet>
  );
}

/** Work that waits to be looked at: where to see it, and whether it is right. */
function Look({ review: r, hold, onAnswer }: { review: Review; hold: boolean; onAnswer: (send: () => Promise<unknown>) => void }) {
  const send = useMutation(api.workQueue.review);
  const [note, setNote] = useUnsent(r.issueId);
  const [asking, setAsking] = useState(false);
  const say = (accept: boolean, words: string) =>
    onAnswer(async () => {
      await send({ issueId: r.issueId, revision: r.revision, accept, note: words });
      setNote('');
    });
  return (
    <>
      <Things
        rows={[
          { name: 'The pull request', url: r.pullRequest },
          { name: 'What was checked', url: r.evidenceUrl },
        ].flatMap(({ name, url }) => (url ? { key: name, name: <a href={url} target="_blank" rel="noreferrer">{name}</a>, detail: hostOf(url) } : []))}
      />
      {asking ? (
        <OwnWords
          label="What should change?"
          action="Send it back"
          most={2000}
          needed
          text={note}
          onText={setNote}
          onSend={() => say(false, note.trim())}
          onBack={() => setAsking(false)}
        />
      ) : (
        <Answers
          hold={hold}
          list={[
            { label: 'Looks right', run: () => say(true, 'Looks right') },
            { label: 'Ask for a change', run: () => setAsking(true) },
          ]}
        />
      )}
    </>
  );
}

const hostOf = (url: string) => /^https?:\/\/(?:www\.)?([^/]+)/.exec(url)?.[1];

/** What is left of the whole message once `head` has been said. The names it opens with went from the headline too. */
function restOf(all: string, head: string, me: string) {
  const text = spoken(all, me);
  const own = headline(text);
  return own.head === head ? own.rest : text;
}

/** An issue as it is now, for a notice that only says what happened to it. */
function Now({ issueId }: { issueId: Id<'issues'> }) {
  const issue = useQuery(api.issues.get, { issueId })?.issue;
  if (!issue) return null;
  const { status, priority, dueDate, description } = issue;
  const level = priorityOf(priority);
  const due = dueDate && dueWords(dueDate, isClosed(status));
  return (
    <>
      <p className="inbox-sub">
        {[STATUS[status].label, level > 0 && priorityWords(level), due && (due.overdue ? due.text : `due ${due.text}`)].filter(Boolean).join(', ')}
      </p>
      {description && (
        <div className="inbox-more">
          <Markdown body={description} names={{}} />
        </div>
      )}
    </>
  );
}

/** Several issues in one notice, by name. With `now`, how long each has waited. */
function Named({ ids, now }: { ids: Id<'issues'>[]; now?: number }) {
  const w = useWorkspace();
  return (
    <ul className="inbox-things">
      {ids.slice(0, 20).map((id) => (
        <NamedIssue key={id} id={id} base={`/w/${w.workspace._id}`} now={now} />
      ))}
    </ul>
  );
}

function NamedIssue({ id, base, now }: { id: Id<'issues'>; base: string; now?: number }) {
  const found = useQuery(api.issues.get, { issueId: id });
  if (!found) return null;
  const since = now && staleSince(found.issue, now);
  return (
    <li>
      <span>
        <Link to={`${base}/p/${found.issue.projectId}/issues/${id}`}>{found.issue.title}</Link>
      </span>
      <span>
        {found.key}
        {since && `, ${Math.floor((now - since) / 86_400_000)}\u00a0days`}
      </span>
    </li>
  );
}
