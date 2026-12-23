import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { Button } from '@/components/ui/button';
import { useIsMobile } from '@/hooks/use-mobile';
import { ChatGlyph, FindGlyph, InboxGlyph, ProjectsGlyph, TodayGlyph } from './glyphs';
import type { inboxBadge } from './inboxBadge';
import { useShellActions, type WorkspaceData } from './workspace';

/** A phone's navigation: four places and Find, on the frame under every page. Projects stays lit inside a project. Everything else the
 *  sidebar has on a computer is reached from the Projects page, and nothing is lit there. It makes way for the keyboard, and stands
 *  down the side when the phone is turned. */
export function PhoneBar({ data, inbox }: { data: WorkspaceData; inbox: ReturnType<typeof inboxBadge> }) {
  const { pathname } = useLocation();
  const { openPalette } = useShellActions();
  if (!useIsMobile()) return null;
  const base = `/w/${data.workspace._id}`;
  const general = data.channels.find((c) => !c.projectId);
  const at = (path: string) => pathname === `${base}/${path}` || pathname.startsWith(`${base}/${path}/`);
  const place = (to: string, label: string, icon: ReactNode, current: boolean, spoken = label) => (
    <Link to={`${base}/${to}`} state={{ list: true }} aria-label={spoken} aria-current={current ? 'page' : undefined}>
      {icon}
      <span data-word>{label}</span>
    </Link>
  );
  return (
    <nav className="phone-bar" aria-label="Workspace navigation" data-surface="frame" data-toast-clear>
      {place('today', 'Today', <TodayGlyph />, at('today'))}
      {place(
        'inbox',
        'Inbox',
        <span data-dotted>
          <InboxGlyph />
          {inbox.waiting && <i data-slot="waiting-dot" aria-hidden />}
        </span>,
        at('inbox'),
        inbox.label ? `Inbox, ${inbox.label}` : undefined,
      )}
      {place('projects', 'Projects', <ProjectsGlyph />, at('projects') || at('p'))}
      {general && place(`chat/${general._id}`, 'Chat', <ChatGlyph />, at('chat'))}
      <Button variant="ghost" aria-haspopup="dialog" onClick={openPalette}>
        <FindGlyph />
        <span data-word>Find</span>
      </Button>
    </nav>
  );
}
