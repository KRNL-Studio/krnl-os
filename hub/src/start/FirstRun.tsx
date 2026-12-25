import {
  Activity,
  startTransition,
  useEffect,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type ReactNode,
} from 'react';
import { useMutation, useQuery } from 'convex/react';
import { ChevronLeft } from 'lucide-react';
import { toast } from 'sonner';
import { api, type Doc } from '../../shared/api';
import { Hint } from '@/components/Hint';
import { Button } from '@/components/ui/button';
import { welcomeHold } from '@/export/welcomeHold';
import { errorText } from '@/lib/errors';
import { FirstDay, Shell, Today } from '@/lib/lazyPages';
import { shapeFor } from '@/print/app/initial';
import { Front, FrontTitle } from '@/shell/Front';
import { freshColour } from '@/shell/projectColour';
import { BringAIs } from './BringAIs';
import { BigField, ProjectFields, useNamedScene } from './fields';
import { HowLoud } from './HowLoud';
import { keep } from './kept';
import { CodeLink, Imported, ImportLink, ServerLink } from './OtherWays';
import type { Kept, Start, Step } from './steps';
import './start.css';

type Me = Doc<'users'>;
type Asked = { me: Me; start: Start; kept: Kept | null; head: ReactNode; next: () => void };

/** First run: at most three questions and no tour. What each one is comes from steps.ts, and Home opens the app when they are over. */
export function FirstRun({ me, start, kept }: { me: Me; start: Start; kept: Kept | null }) {
  // The first question without an answer, and then the one after it, whatever is kept meanwhile.
  const [asked, ask] = useState<Step>(start.at);
  const imported = useSyncExternalStore(welcomeHold.subscribe, welcomeHold.report);
  if (imported) return <Imported report={imported} />;
  const { steps } = start;
  const step = steps.includes(asked) ? asked : start.at;
  const at = steps.indexOf(step);
  const head = (
    <div className="front-step">
      {at > 0 && (
        <Hint label="Back">
          <Button variant="ghost" size="icon" aria-label="Back" onClick={() => ask(steps[at - 1])}>
            <ChevronLeft aria-hidden />
          </Button>
        </Hint>
      )}
      {at + 1} of {steps.length}
    </div>
  );
  // The next question is drawn out of sight while this one is answered, so it only has to be shown.
  return steps.slice(at, at + 2).map((one) => {
    const Question = QUESTIONS[one];
    return (
      <Activity key={one} mode={one === step ? 'visible' : 'hidden'}>
        <Question
          me={me}
          start={start}
          kept={kept}
          head={head}
          next={() => startTransition(() => ask(steps[at + 1]))}
        />
      </Activity>
    );
  });
}

const QUESTIONS = { name: Name, work: Work, ais: AIs };

/** What the core calls someone it has no name for. */
const NAMELESS = new Set(['Someone', 'You']);

function Name({ me, head, next }: Asked) {
  const rename = useMutation(api.users.rename);
  const [name, setName] = useState(NAMELESS.has(me.name) ? '' : me.name);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const said = name.trim();
    if (!said) return;
    // Nothing waits for it. Someone let in to one workspace only is called what their account says.
    if (said !== me.name) rename({ name: said }).catch((err) => toast.error(errorText(err)));
    keep(me._id, { named: true });
    next();
  };
  return (
    <Front kind="ask" shape={shapeFor(name)}>
      {head}
      <FrontTitle stop="">
        <label htmlFor="your-name">What should we call you?</label>
      </FrontTitle>
      <form onSubmit={submit}>
        <BigField
          id="your-name"
          placeholder="Your name"
          maxLength={60}
          autoComplete="name"
          value={name}
          onChange={setName}
        />
        <div className="front-acts" data-toast-clear>
          <Button type="submit" requiresServer={false} disabled={!name.trim()}>
            Next
          </Button>
        </div>
      </form>
      <HowLoud />
      <div className="front-more">
        <ServerLink />
        <CodeLink />
      </div>
    </Front>
  );
}

function Work({ me, start, kept, head, next }: Asked) {
  const createWorkspace = useMutation(api.workspaces.create);
  const create = useMutation(api.projects.create);
  const update = useMutation(api.projects.update);
  const [name, setName] = useState(kept?.work ?? '');
  const [colour, setColour] = useState(kept?.colour ?? freshColour([]));
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const work = name.trim();
  // Each thing made is kept as it is made, so trying again, or coming back to change the name, makes nothing twice.
  const make = async (project: boolean) => {
    setBusy(true);
    setError(undefined);
    try {
      keep(me._id, { making: true, ...(project && { work, colour }) });
      const workspaceId =
        start.workspaceId ??
        kept?.workspaceId ??
        (await createWorkspace({
          name: NAMELESS.has(me.name) ? 'My workspace' : `${me.name.slice(0, 48)}'s workspace`,
        }));
      keep(me._id, { workspaceId });
      if (!project) return keep(me._id, { over: `/w/${workspaceId}/today` });
      if (kept?.projectId) await update({ projectId: kept.projectId, name: work, color: colour });
      else keep(me._id, { projectId: await create({ workspaceId, name: work, color: colour }) });
      next();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Front kind="ask" {...useNamedScene(name, colour)}>
      {head}
      <FrontTitle stop="">
        <label htmlFor="your-work">What are you working on?</label>
      </FrontTitle>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (work && !busy) void make(true);
        }}
      >
        <ProjectFields
          id="your-work"
          placeholder="Give it a name"
          name={name}
          colour={colour}
          onName={setName}
          onColour={setColour}
          aria-invalid={!!error}
          aria-describedby="your-work-error"
        />
        <p id="your-work-error" role="alert" className="front-error">
          {error}
        </p>
        <div className="front-acts" data-toast-clear>
          <Button type="submit" disabled={!work || busy}>
            Next
          </Button>
          {!kept?.projectId && (
            <Button requiresServer variant="secondary" disabled={busy} onClick={() => void make(false)}>
              I'll look around first
            </Button>
          )}
        </div>
      </form>
      <div className="front-more">
        <ImportLink />
      </div>
    </Front>
  );
}

function AIs({ me, start: { steps, workspaceId }, kept, head }: Asked) {
  // Someone KRNL Cloud let in was asked into a project, and it is the one they can see.
  const invited = !steps.includes('work') && !kept?.to;
  // The first day is next. Its code and the workspace are here before it is asked for.
  const inside = useQuery(api.workspaces.get, workspaceId ? { workspaceId } : 'skip');
  useEffect(() => [Shell, Today, FirstDay].forEach((page) => page.prefetch()), []);
  const only = invited && inside?.projects.length === 1 ? `/p/${inside.projects[0].project._id}` : '/today';
  return (
    <Front kind="ask">
      {head}
      <BringAIs
        workspaceId={workspaceId}
        cloud={!!inside?.cloudPlan}
        busy={!workspaceId || (invited && !inside)}
        done={() => keep(me._id, { over: kept?.to ?? `/w/${workspaceId}${only}` })}
      />
    </Front>
  );
}
