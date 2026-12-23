import {
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react';
import { useQuery } from 'convex/react';
import { Link } from 'react-router';
import { ChevronDown, Settings } from 'lucide-react';
import { api } from '../../shared/api';
import { useAuth } from '@/auth';
import { Button } from '@/components/ui/button';
import { useIsMobile } from '@/hooks/use-mobile';
import { aiName } from '@/lib/aiName';
import { AccountMenu } from '@/shell/AccountMenu';
import { Avatar } from '@/shell/Avatar';
import { PlusGlyph } from '@/shell/glyphs';
import { useLocality } from '@/shell/locality';
import { listedProjects } from '@/shell/projectPages';
import { useRail, type RailProject } from '@/shell/useRail';
import { isAdmin, useShellActions, useWorkspace, type WorkspaceData } from '@/shell/workspace';
import { WorkspaceMenu } from '@/shell/WorkspaceMenu';
import { linkTo, useAway, useOtherSpace, useSpaces, type OtherSpace } from '@/spaces/context';
import { useGoTo } from '@/spaces/go';
import { InSpace } from '@/spaces/InSpace';
import { SpaceLink } from '@/spaces/SpaceLink';
import { stateLine } from '@/spaces/words';
import { activeWorld } from '@/theme/resolver';
import { usePrintLevel } from '@/theme/useLook';
import { ProjectPrint } from '@/world/ProjectPrint';
import { usePoster } from '@/world/stills';
import { isLongName, projectNow } from './projectNow';
import './projects-page.css';

/** The places a phone's bar already has. */
const IN_BAR = ['today', 'inbox', 'chat'];

/** As many posters as the first screen has room for. */
const FIRST = 16;

/** Every project as its own poster, with one line about what is going on in it. On a phone it is also the way to the places its bar
 *  has no room for. */
export function ProjectsPage() {
  const w = useWorkspace();
  const { own, items } = useRail(w);
  const { others } = useSpaces();
  const { newProject } = useShellActions();
  const phone = useIsMobile();
  const base = `/w/${w.workspace._id}`;
  const archived = w.projects.map((p) => p.project).filter((p) => p.status === 'archived');
  return (
    <div className="wall">
      <header>
        <h1>Projects</h1>
        {w.me.role !== 'guest' && (
          <Button variant="secondary" onClick={newProject}>
            <PlusGlyph /> New project
          </Button>
        )}
      </header>
      <div className="wall-spaces">
        <Space
          projects={own.projects}
          name={
            phone && (
              <WorkspaceMenu data={w} trigger={<Button variant="ghost" />}>
                {own.name}
                <ChevronDown aria-hidden />
              </WorkspaceMenu>
            )
          }
        />
        {others.map((space) => (
          <OtherWall key={space.id} space={space} />
        ))}
      </div>
      {archived.length > 0 && (
        <Archived count={archived.length} admin={isAdmin(w)} base={base}>
          <Posters projects={archived} />
        </Archived>
      )}
      {phone && (
        <ul aria-label="More places" className="wall-places">
          {[
            ...items.filter(({ id }) => !IN_BAR.includes(id)),
            { id: 'settings', label: 'Settings', icon: Settings },
          ].map(({ id, label, icon: Icon }) => (
            <li key={id}>
              <Link to={`${base}/${id}`}>
                <Icon aria-hidden />
                {label}
              </Link>
            </li>
          ))}
          <li>
            <Account w={w} />
          </li>
        </ul>
      )}
    </div>
  );
}

/** One space's projects under its name. One with a single project leaves room beside it for the next. */
function Space({ projects, name }: { projects: RailProject[]; name?: ReactNode }) {
  const w = useWorkspace();
  return (
    <section aria-label={w.workspace.name} data-small={projects.length === 1 || undefined}>
      <h2>
        {name || w.workspace.name}
        <Members w={w} />
      </h2>
      {projects.length ? <Posters projects={projects} /> : <p className="wall-none">{noneYet(w)}</p>}
    </section>
  );
}

/** The first screen of them is there at once, and the rest come a moment later in a piece of their own. */
function Posters({ projects }: { projects: RailProject[] }) {
  const w = useWorkspace();
  const now = useNow(w);
  const space = useOtherSpace();
  const base = space ? linkTo(space, 'p') : `/w/${w.workspace._id}/p`;
  return (
    <ul className="posters">
      {useDeferredValue(projects, projects.slice(0, FIRST)).map((project) => (
        <Poster key={project._id} project={project} line={now(project)} to={`${base}/${project._id}`} />
      ))}
    </ul>
  );
}

/** Another space's projects, or why they are not here and the way to it. */
function OtherWall({ space }: { space: OtherSpace }) {
  const { name, data, state, count } = space;
  const goTo = useGoTo();
  const why = state !== 'ready' ? stateLine(state, count) : undefined;
  const unread = (
    <section aria-label={name} data-small>
      <h2>
        {name}
        <span>{why}</span>
      </h2>
      {why && (
        <Button variant="secondary" onClick={() => goTo(linkTo(space, 'projects'))}>
          Open {name}
        </Button>
      )}
    </section>
  );
  if (!data) return unread;
  return (
    <InSpace space={space} failed={unread}>
      <Space projects={listedProjects(data).map((p) => p.project)} />
    </InSpace>
  );
}

const noneYet = (w: WorkspaceData) =>
  w.projects.length
    ? 'Every project here is archived.'
    : w.me.role === 'guest'
      ? 'Nothing is shared with you yet. Ask the person who invited you.'
      : 'Nothing here yet. A project keeps its issues, docs and chat in one place.';

/** How many people have the whole workspace, as far as this person is told. */
function Members({ w }: { w: WorkspaceData }) {
  const space = useOtherSpace();
  const alone = useLocality() === 'local' || space?.kind === 'personal';
  const guest = w.me.role === 'guest';
  // A space on another server does not say who is in it.
  const everyone = useQuery(api.members.list, alone || guest || space?.address ? 'skip' : { workspaceId: w.workspace._id });
  const people = alone
    ? 1
    : everyone?.filter(({ member }) => member.kind === 'human' && member.role !== 'guest').length;
  return <span>{guest ? (space ? 'Shared with you' : 'You are a guest') : people === 1 ? 'Only you' : people && `${people} people`}</span>;
}

/** What is going on in each project. Both answers are live and cover every project at once. A space on another server gives neither. */
function useNow(w: WorkspaceData) {
  const args = useAway() ? 'skip' : { workspaceId: w.workspace._id };
  const runs = useQuery(api.runs.list, args);
  const counts = useQuery(api.issues.openCounts, args);
  const told = useMemo(() => {
    const working = new Map<string, Set<string>>();
    for (const { run, agent } of runs ?? [])
      if (run.status === 'running' && run.projectId)
        working.set(run.projectId, (working.get(run.projectId) ?? new Set()).add(aiName(agent.name)));
    return { working, open: new Map(counts?.map((c) => [c.projectId, c.open])) };
  }, [runs, counts]);
  const blind = new Set(w.projects.filter((p) => p.perms.issues === 'none').map((p) => p.project._id));
  return ({ _id, status }: RailProject) =>
    projectNow({
      status,
      working: runs && [...(told.working.get(_id) ?? [])],
      open: blind.has(_id) ? null : counts && (told.open.get(_id) ?? 0),
    });
}

/** Says whether something is on screen or a screen away, until that no longer matters. */
function useNear(ref: RefObject<Element | null>, tell: (near: boolean) => void, done: boolean) {
  useEffect(() => {
    if (done) return;
    const el = ref.current!;
    const seen = new IntersectionObserver(([entry]) => tell(entry.isIntersecting), {
      root: el.closest('main'),
      rootMargin: '100% 0px',
    });
    seen.observe(el);
    return () => seen.disconnect();
  }, [ref, tell, done]);
}

/** A project in its own colours, with its print beside its name. Without art it is a card with its small mark. */
function Poster({ project: { name, color }, line, to }: { project: RailProject; line?: string; to: string }) {
  const card = useRef<HTMLLIElement>(null);
  const [near, setNear] = useState(false);
  const plain = usePrintLevel() === 'off';
  const picture = usePoster({ name, colour: color }, near && !plain);
  useNear(card, setNear, plain || !!picture);
  // One drawn before is there in the first frame. One drawn just now comes up.
  const [late] = useState(!picture);
  const { surfaces, text, controls } = activeWorld(color).theme.values.frame;
  const colours = plain
    ? undefined
    : { '--poster': surfaces.bg, '--poster-ink': text.fg, '--poster-stop': controls.focus };
  return (
    <li ref={card}>
      <SpaceLink
        to={to}
        className="poster"
        style={colours as CSSProperties}
      >
        {plain ? (
          <ProjectPrint name={name} color={color} />
        ) : (
          picture && <img src={picture} alt="" draggable={false} decoding="async" data-late={late || undefined} />
        )}
        <b dir="auto" data-long={isLongName(name) || undefined}>
          {name}
          {/[\p{L}\p{N}\p{M}]$/u.test(name) && <i aria-hidden>.</i>}
        </b>
        <small>{line}</small>
      </SpaceLink>
    </li>
  );
}

function Archived({
  count,
  admin,
  base,
  children,
}: {
  count: number;
  admin: boolean;
  base: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <section className="wall-archived" aria-label="Archived">
      <Button variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
        {count} archived
        <ChevronDown aria-hidden />
      </Button>
      {open && children}
      {open && admin && (
        <p>
          Restore or delete one in <Link to={`${base}/settings/archive`}>Settings, Archive</Link>.
        </p>
      )}
    </section>
  );
}

function Account({ w }: { w: WorkspaceData }) {
  const { user } = useAuth();
  return (
    <AccountMenu data={w} trigger={<Button variant="ghost" />}>
      <Avatar name={w.me.name} url={user?.profilePictureUrl ?? undefined} size="md" />
      {w.me.name}
    </AccountMenu>
  );
}
