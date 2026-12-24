import { useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { Settings2, Text, UserPlus } from 'lucide-react';
import { Hint } from '@/components/Hint';
import { Button } from '@/components/ui/button';
import type { MenuItemSpec } from '@/components/ui/context-menu';
import { useIsMobile } from '@/hooks/use-mobile';
import { aiNameOn } from '@/lib/aiName';
import { usePrintLevel } from '@/theme/useLook';
import { ProjectPrint } from '@/world/ProjectPrint';
import { usePeople } from '@/pages/people';
import { useProjectTools } from '@/pages/projectTools';
import { Avatar } from './Avatar';
import { useTitleBar } from './desktopWindow';
import { Description } from './ProjectLine';
import { ProjectTabs } from './ProjectTabs';
import { besidePrint, headline } from './title';
import { useFold } from './useFold';
import { useRise } from './useRise';
import { useRoom } from './useRoom';
import { useScene } from '@/world/useScene';
import { useShare } from './useShare';
import { isAdmin, useWorkspace, type WorkspaceData } from './workspace';
import './project-cover.css';

/* What stands over every page of a project: its name, its tabs and its print. On the first page it is a poster. Go into a tab, or
   scroll, and the poster folds to a band. The print is not drawn here: it is the one under the whole app (src/world). */

type Entry = WorkspaceData['projects'][number];

/** What the panel under a poster begins with: a part that the poster shows through, and the sheet that rises over it. */
export function UnderPoster() {
  const mac = useTitleBar().platform === 'macos';
  return (
    <>
      <div className="cover-gap" aria-hidden data-tauri-drag-region={mac ? '' : undefined} />
      <div className="cover-sheet" data-surface="page" aria-hidden />
    </>
  );
}

export function Cover({ entry: { project, perms }, tall: first }: { entry: Entry; tall: boolean }) {
  const w = useWorkspace();
  const navigate = useNavigate();
  const phone = useIsMobile();
  const plain = usePrintLevel() === 'off';
  const mac = useTitleBar().platform === 'macos';
  const cover = useRef<HTMLElement>(null);
  const [describing, setDescribing] = useState(false);
  const admin = isAdmin(w);
  // The same rule as projects.update: an admin, or anyone who can edit the project's issues.
  const canManage = admin || perms.issues === 'edit';
  const root = `/w/${w.workspace._id}/p/${project._id}`;
  // Which tools are set up is asked when someone comes near the menu that lists them.
  const [near, setNear] = useState(first);
  const tools = useProjectTools(project._id, root, perms, admin, near);
  const { raised, risen } = useRise(cover, first && !plain, describing);
  const tall = first && !raised;
  useFold(cover, tall ? 'poster' : raised ? 'raised' : 'band', risen);
  useRoom(cover, !phone && !plain, first);
  useScene({ still: raised || undefined });

  const { share, label, near: nearShare, window } = useShare(project);
  // A phone's cover and a plain one have no room for a line under the name. The first page has it instead.
  const line = tall && !phone && !plain;
  const describe = !first || phone || plain ? () => void navigate(`${root}/settings`) : () => setDescribing(true);
  const on = tools.filter((t) => t.on && t.key !== 'github');
  const more: MenuItemSpec[] = [
    ...on.map((t) => ({ id: t.key, label: t.label, icon: t.icon, onSelect: () => void navigate(t.to) })),
    { separator: true },
    ...(phone && share ? [{ id: 'share', label, icon: UserPlus, onSelect: share }] : []),
    ...(first && canManage && !project.description ? [{ id: 'describe', label: 'Add description', icon: Text, onSelect: describe }] : []),
    { id: 'settings', label: 'Settings', icon: Settings2, onSelect: () => void navigate(`${root}/settings`) },
  ];
  return (
    <header
      ref={cover}
      className="cover"
      data-tall={tall ? '' : undefined}
      data-raised={raised ? '' : undefined}
      data-surface="frame"
      onPointerEnter={() => setNear(true)}
      onFocus={() => setNear(true)}
      data-tauri-drag-region={mac ? 'deep' : undefined}
    >
      {plain && !phone && <ProjectPrint name={project.name} color={project.color} />}
      <Name name={plain && phone ? project.name : besidePrint(project.name)} to={first ? undefined : root} whole={raised} />
      {line && <Description project={project} canManage={canManage} editing={describing} onEditing={setDescribing} />}
      <ProjectTabs project={project} perms={perms} root={root} more={more} tall={tall} />
      {share && !phone && (
        <div className="cover-share" data-fold="share">
          {tall && <Here projectId={project._id} />}
          <Button variant="ghost" className="cover-tab" aria-haspopup="dialog" onPointerEnter={nearShare} onFocus={nearShare} onClick={share}>
            {/* In a band the tabs stand against it, and would move when the number arrives. */}
            {tall && !plain ? label : 'Share'}
          </Button>
        </div>
      )}
      {window}
    </header>
  );
}

/** The project's name: the page's heading on the poster, and the way back to it in the band. `whole` keeps the heading on one line. */
function Name({ name, to, whole }: { name: string; to?: string; whole?: boolean }) {
  const { lines, wide } = useMemo(() => (whole ? { lines: [name], wide: 0 } : headline(name)), [name, whole]);
  const stop = /[\p{L}\p{N}\p{M}]$/u.test(name) && <i aria-hidden>.</i>;
  if (to)
    return (
      <Link to={to} className="cover-name" data-fold="name" dir="auto">
        <span>
          {name}
          {stop}
        </span>
      </Link>
    );
  return (
    <h1
      className="cover-name"
      data-fold="name"
      data-lines={lines.length}
      dir="auto"
      style={{ '--wide': wide, '--letters': Math.max(...lines.map((line) => line.length)), '--lines': lines.length } as React.CSSProperties}
    >
      {lines.map((line, i) => (
        <span key={i}>
          {line}
          {i < lines.length - 1 ? ' ' : stop}
        </span>
      ))}
    </h1>
  );
}

/** Who is here now, as a stack of three faces, when someone else is. */
function Here({ projectId }: { projectId: Entry['project']['_id'] }) {
  const people = (usePeople(projectId) ?? []).filter((p) => p.live);
  if (people.length < 2) return null;
  const label = `Here now: ${people.map((p) => aiNameOn(p.name)).join(', ')}`;
  return (
    <Hint label={label}>
      <span role="img" aria-label={label} className="cover-here">
        {people.slice(0, 3).map((p) => (
          <Avatar key={p.id} name={p.name} url={p.avatarUrl} agent={p.kind === 'agent'} size="sm" />
        ))}
        {people.length > 3 && <span>+{people.length - 3}</span>}
      </span>
    </Hint>
  );
}
