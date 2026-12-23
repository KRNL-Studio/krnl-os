import { useMemo, useRef, useState, type ReactNode } from 'react';
import { useConvex, useMutation, useQuery } from 'convex/react';
import type { FunctionReturnType } from 'convex/server';
import { ConvexError } from 'convex/values';
import { Link } from 'react-router';
import { Check, Link2, Mail, X } from 'lucide-react';
import { api, type Doc, type Id, type ShareLevel, type ShareWord } from '../../shared/api';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Hint } from '@/components/Hint';
import { OptionSelect } from '@/components/OptionSelect';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { ListSkeleton } from '@/components/ui/skeleton';
import { useCopy } from '@/lib/clipboard';
import { changePeople, useCloudPeople, type GuestPlaces } from '@/lib/cloudPeople';
import type { ConfirmAsk } from '@/lib/confirm';
import { shortDay } from '@/lib/dates';
import { readableError, toastError } from '@/lib/errors';
import { Avatar } from '@/shell/Avatar';
import { isAdmin, useWorkspace } from '@/shell/workspace';
import { usePrintLevel } from '@/theme/useLook';
import { usePoster } from '@/world/stills';
import { CAN, loss, MEANS, meant, stopLoss, whom } from './levels';
import './share-window.css';

type Sharing = NonNullable<FunctionReturnType<typeof api.sharing.project>>;
type Person = Sharing['people'][number];
/** What KRNL Cloud says of one project (docs/cloud.md): it sends the invitations there, and counts the guests. */
type Cloud = {
  guests?: GuestPlaces;
  levels?: ShareLevel[];
  invitations: { id: string; email: string; level: ShareLevel; expires: number; canCancel: boolean }[];
};
/** An invitation nobody has used yet, from this server or from KRNL Cloud. */
type Invitation = {
  id: string;
  title: string;
  level: ShareWord;
  until?: number;
  path?: string;
  takeBack?: () => Promise<unknown>;
};
type Ask = ConfirmAsk & { act: () => Promise<unknown> };

const absolute = (path: string) => window.location.origin + path;

/** One window for one project: who is in, what they can do, and the ways to let someone else in. */
export function Share({ project, onClose }: { project: Doc<'projects'>; onClose: () => void }) {
  const sharing = useQuery(api.sharing.project, { projectId: project._id });
  const plain = usePrintLevel() === 'off';
  const poster = usePoster({ name: project.name, colour: project.color }, !plain);
  const field = useRef<HTMLInputElement>(null);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        data-guard
        size="lg"
        className="share p-0"
        aria-describedby={undefined}
        // A phone's keyboard would cover the people who are in.
        initialFocus={(how) => (how === 'touch' ? true : (field.current ?? true))}
      >
        {!plain && (
          <div className="share-print" data-surface="frame" aria-hidden>
            {poster && <img src={poster} alt="" draggable={false} />}
          </div>
        )}
        <div className="share-body">
          <DialogTitle className="share-title">Share {project.name}</DialogTitle>
          {sharing ? (
            <Who project={project} sharing={sharing} field={field} />
          ) : (
            <ListSkeleton rows={4} density="two-line" />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Who({
  project,
  sharing,
  field,
}: {
  project: Doc<'projects'>;
  sharing: Sharing;
  field: React.RefObject<HTMLInputElement | null>;
}) {
  const w = useWorkspace();
  const client = useConvex();
  const projectId = project._id;
  const setLevel = useMutation(api.sharing.setLevel);
  const stop = useMutation(api.sharing.stop);
  const cancel = useMutation(api.sharing.cancelInvitation);
  const byCloud = sharing.canShare && sharing.invite === 'cloud';
  // Someone leaving frees a place, so a change in who is here asks again.
  const inside = useMemo(() => sharing.people.map((p) => p.memberId).join(), [sharing.people]);
  const cloud = useCloudPeople<Cloud>(byCloud ? `?project=${projectId}` : null, inside);
  const levels = byCloud ? (cloud.data?.levels ?? []) : sharing.levels;
  const [asking, setAsking] = useState<Ask | null>(null);
  const invitations: Invitation[] = byCloud
    ? (cloud.data?.invitations ?? []).map((i) => ({
        id: i.id,
        title: i.email,
        level: i.level,
        until: i.expires * 1000,
        takeBack: i.canCancel ? () => changePeople(client, { action: 'remove', id: i.id }) : undefined,
      }))
    : sharing.invitations.map((c) => ({
        id: c.codeId,
        title: c.email ?? `Code ${c.code}`,
        level: c.level,
        until: c.expiresAt,
        path: c.path,
        takeBack: () => cancel({ codeId: c.codeId }),
      }));

  const change = (person: Person, level: ShareLevel, startAgents?: boolean) => {
    const act = () => setLevel({ projectId, memberId: person.memberId, level, startAgents });
    const less = startAgents === undefined && loss(person.name, person.level ?? 'none', level, person.agents);
    if (!less) return void act().catch(toastError);
    setAsking({ title: `Change ${person.name} to ${CAN[level]}?`, description: less, confirmLabel: 'Change', act });
  };
  const end = (person: Person) =>
    setAsking({
      title: `Stop sharing with ${person.name}?`,
      description: stopLoss(person.role === 'guest'),
      confirmLabel: 'Stop sharing',
      destructive: true,
      act: () => stop({ projectId, memberId: person.memberId }),
    });

  return (
    <>
      {!sharing.canShare ? (
        <p className="share-note">{sharing.reason}.</p>
      ) : byCloud && cloud.failed && !cloud.data ? (
        <p className="share-note">
          KRNL Cloud did not answer, so nobody new can be invited.{' '}
          <Button requiresServer variant="link" disabled={cloud.retrying} onClick={cloud.retry}>
            {cloud.retrying ? 'Checking…' : 'Ask again'}
          </Button>
        </p>
      ) : byCloud && w.cloudPlan === 'solo' && cloud.data && !levels.length ? (
        <p className="share-note">
          This workspace needs an update before it can have guests. Contact support@krnl.studio.
        </p>
      ) : (
        <Invite projectId={projectId} people={sharing.people} levels={levels} field={field} />
      )}
      <ul className="share-list" aria-label="Who is in">
        {sharing.people.map((person) => (
          <Row
            key={person.memberId}
            face={<Avatar name={person.name} url={person.avatarUrl} size="lg" />}
            title={person.name}
            line={[
              person.you
                ? 'You'
                : person.via === 'project'
                  ? person.role === 'guest'
                    ? 'Guest'
                    : 'This project only'
                  : w.workspace.name,
              person.role === 'guest' && person.email,
              person.via === 'project' && person.agents === 'start' && 'Can start agents',
            ]}
          >
            <Level person={person} sharing={sharing} change={change} end={end} />
          </Row>
        ))}
        {invitations.map((invitation) => (
          <Waiting
            key={invitation.id}
            invitation={invitation}
            takeBack={
              invitation.takeBack &&
              (() =>
                setAsking({
                  title: `Take back the invitation to ${invitation.title}?`,
                  description: 'The link they have stops working.',
                  confirmLabel: 'Take back',
                  destructive: true,
                  act: invitation.takeBack!,
                }))
            }
          />
        ))}
        {sharing.canLink && (
          <AnyoneWithTheLink projectId={projectId} link={sharing.link} levels={sharing.levels} ask={setAsking} />
        )}
      </ul>
      {cloud.data?.guests && (
        <p className="share-places">
          {cloud.data.guests.left > 0
            ? `${cloud.data.guests.left} of ${cloud.data.guests.limit} guest places left.`
            : `All ${cloud.data.guests.limit} guest places are taken. Stop sharing with someone to free one.`}
        </p>
      )}
      {asking && (
        <ConfirmDialog
          open
          onOpenChange={() => setAsking(null)}
          {...asking}
          onConfirm={() => asking.act().catch(plainly)}
        />
      )}
    </>
  );
}

/** KRNL Cloud's own words for a failure, which the question shows as it shows the server's. */
const plainly = (e: unknown): never => {
  throw new ConvexError(readableError(e));
};

/** A name or an address, what they can do, and one button. */
function Invite({
  projectId,
  people,
  levels,
  field,
}: {
  projectId: Id<'projects'>;
  people: Person[];
  levels: ShareLevel[];
  field: React.RefObject<HTMLInputElement | null>;
}) {
  const w = useWorkspace();
  const client = useConvex();
  const share = useMutation(api.sharing.share);
  // Only an owner or admin is told addresses, so only they can pick someone here by name.
  const everyone = useQuery(api.members.list, isAdmin(w) ? { workspaceId: w.workspace._id } : 'skip');
  const known = useMemo(() => {
    const inside = new Set(people.map((p) => p.memberId));
    return (everyone ?? [])
      .filter(({ member, email }) => member.kind === 'human' && !!email && !inside.has(member._id))
      .map(({ member, email, avatarUrl }) => ({ id: member._id, name: member.name, email, avatarUrl }));
  }, [everyone, people]);
  const [typed, setTyped] = useState('');
  const [picked, setPicked] = useState<ShareLevel>('view');
  const level = levels.includes(picked) ? picked : 'view';
  const [problem, setProblem] = useState('');
  const [done, setDone] = useState<{ said: string; path?: string }>();
  const [busy, setBusy] = useState(false);
  const found = typed.includes('@') ? [] : meant(typed, known);

  const send = async (email: string) => {
    if (busy) return;
    setBusy(true);
    setProblem('');
    try {
      const answer = await share({ projectId, email, level });
      const name = 'memberId' in answer ? (known.find((k) => k.id === answer.memberId)?.name ?? email) : email;
      if (answer.status === 'cloud') {
        const mailed = await changePeople(client, {
          action: 'invite',
          role: 'guest',
          email,
          projects: [projectId],
          level,
        });
        setDone({
          said: mailed
            ? `We sent ${email} an invitation.`
            : `The invitation ${email} already has now says ${CAN[level].toLowerCase()}.`,
        });
      } else if (answer.status === 'invited')
        setDone({
          said: `Send ${answer.email} this link. It works once, until ${shortDay(answer.expiresAt)}.`,
          path: answer.path,
        });
      else if (answer.status === 'already')
        setDone({ said: `${name} already has this project. ${CAN[answer.level]}.` });
      else setDone({ said: `${name} is in.` });
      setTyped('');
      field.current?.focus();
    } catch (e) {
      setDone(undefined);
      setProblem(readableError(e));
    } finally {
      setBusy(false);
    }
  };
  const submit = () => {
    const who = whom(typed, known, people);
    if ('email' in who) return void send(who.email);
    setDone(undefined);
    setProblem(who.problem);
    field.current?.focus();
  };

  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="share-field" data-field-frame>
        <Input
          ref={field}
          value={typed}
          placeholder="Name or email"
          aria-label="Name or email"
          aria-invalid={!!problem}
          aria-describedby="share-said"
          maxLength={254}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          onChange={(e) => {
            setTyped(e.target.value);
            setProblem('');
          }}
        />
        {levels.length > 1 && (
          <OptionSelect
            aria-label="What they can do"
            value={level}
            onChange={(next) => setPicked(next as ShareLevel)}
            options={levels.map((l) => ({ value: l, label: CAN[l] }))}
          />
        )}
        <Button type="submit" disabled={busy}>
          Invite
        </Button>
      </div>
      {found.length > 0 && (
        <ul className="share-found" aria-label="People here">
          {found.map((person) => (
            <li key={person.id}>
              <Button requiresServer variant="ghost" onClick={() => void send(person.email!)}>
                <Avatar name={person.name} url={person.avatarUrl} size="md" />
                <b>{person.name}</b>
                <span>{person.email}</span>
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div
        id="share-said"
        className="share-said"
        role={problem ? 'alert' : 'status'}
        data-problem={problem ? '' : undefined}
      >
        {problem || (done?.said ?? MEANS[level])}
        {!problem && done?.path && <CopyLink path={done.path} />}
      </div>
    </form>
  );
}

function Row({
  face,
  title,
  line,
  children,
}: {
  face: ReactNode;
  title: string;
  line: (string | false | undefined)[];
  children: ReactNode;
}) {
  return (
    <li>
      <span className="share-face">{face}</span>
      <span className="share-name">
        <b>{title}</b>
        <small>{line.filter(Boolean).join(', ')}</small>
      </span>
      {children}
    </li>
  );
}

/** What one person can do: words, or a menu where it can be changed here or elsewhere. */
function Level({
  person,
  sharing: { levels, canStartAgents, canShare },
  change,
  end,
}: {
  person: Person;
  sharing: Sharing;
  change: (person: Person, level: ShareLevel, startAgents?: boolean) => void;
  end: (person: Person) => void;
}) {
  const w = useWorkspace();
  const can =
    person.via === 'admin' ? (person.role === 'owner' ? 'Owner' : 'Admin') : person.level && CAN[person.level];
  const elsewhere = canShare && isAdmin(w) && !person.you && person.via === 'workspace';
  if (!can) return null;
  if (!person.canChange && !elsewhere) return <span className="share-can">{can}</span>;
  const level = person.level === 'comment' || person.level === 'edit' ? person.level : null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button variant="ghost" className="share-can" aria-label={`${person.name}: ${can}`} />}
      >
        {can}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" width="md">
        {elsewhere ? (
          <DropdownMenuGroup>
            <DropdownMenuLabel>{person.name} has the whole workspace</DropdownMenuLabel>
            <DropdownMenuItem render={<Link to={`/w/${w.workspace._id}/settings/people`} />}>
              Change in Settings, People
            </DropdownMenuItem>
          </DropdownMenuGroup>
        ) : (
          <>
            <DropdownMenuRadioGroup value={person.level} onValueChange={(next) => change(person, next as ShareLevel)}>
              {levels.map((l) => (
                <DropdownMenuRadioItem key={l} value={l} closeOnClick>
                  {CAN[l]}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
            {canStartAgents && level && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuCheckboxItem
                  closeOnClick
                  checked={person.agents === 'start'}
                  onCheckedChange={(on) => change(person, level, on)}
                >
                  Can start agents
                </DropdownMenuCheckboxItem>
              </>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onClick={() => end(person)}>
              Stop sharing
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Waiting({
  invitation: { title, level, until, path },
  takeBack,
}: {
  invitation: Invitation;
  takeBack?: () => void;
}) {
  return (
    <Row
      face={<Mail aria-hidden />}
      title={title}
      line={[`Invited. ${CAN[level]}`, !!until && `until ${shortDay(until)}`]}
    >
      {path && <CopyLink path={path} />}
      {takeBack && (
        <Hint label="Take back">
          <Button requiresServer variant="ghost" size="icon" aria-label={`Take back the invitation to ${title}`} onClick={takeBack}>
            <X aria-hidden />
          </Button>
        </Hint>
      )}
    </Row>
  );
}

const OFF = 'off';

/** The project's own link: a guest place for anyone who has it, any number of times. */
function AnyoneWithTheLink({
  projectId,
  link,
  levels,
  ask,
}: {
  projectId: Id<'projects'>;
  link: Sharing['link'];
  levels: ShareLevel[];
  ask: (ask: Ask) => void;
}) {
  const setLink = useMutation(api.sharing.setLink);
  const pick = (next: string) => {
    if (next !== OFF) return void setLink({ projectId, level: next as ShareLevel }).catch(toastError);
    ask({
      title: 'Turn the link off?',
      description: 'It stops working for good. If you turn it on again you get a new one. People who used it stay.',
      confirmLabel: 'Turn off',
      destructive: true,
      act: () => setLink({ projectId, level: null }),
    });
  };
  return (
    <Row face={<Link2 aria-hidden />} title="Anyone with the link" line={['They see only this project']}>
      {link && <CopyLink path={link.path} />}
      <OptionSelect
        aria-label="What anyone with the link can do"
        className="share-can"
        value={link?.level ?? OFF}
        onChange={pick}
        options={[
          { value: OFF, label: 'Off' },
          ...levels.map((l) => ({ value: l, label: CAN[l] })),
          ...(link && !levels.some((l) => l === link.level)
            ? [{ value: link.level, label: CAN[link.level], disabled: true }]
            : []),
        ]}
      />
    </Row>
  );
}

function CopyLink({ path }: { path: string }) {
  const { copied, copy } = useCopy();
  return (
    <Button variant="ghost" className="share-copy" onClick={() => void copy(absolute(path))}>
      {copied && <Check aria-hidden />}
      {copied ? 'Copied' : 'Copy link'}
    </Button>
  );
}
