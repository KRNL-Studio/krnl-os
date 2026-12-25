import { useMemo } from 'react';
import { useQuery } from 'convex/react';
import { ArrowUp } from 'lucide-react';
import { useParams, useSearchParams } from 'react-router';
import { api } from '../../shared/api';
import { checkUiPageSpec } from '@/components/intelligent-ui';
import { Button } from '@/components/ui/button';
import { Empty } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { useIsMobile } from '@/hooks/use-mobile';
import { aiName } from '@/lib/aiName';
import { longDay } from '@/lib/dates';
import { errorText } from '@/lib/errors';
import { useTabName } from '@/shell/tabName';
import { useWorkspace } from '@/shell/workspace';
import { usePrintLevel } from '@/theme/useLook';
import { AppPageBody } from './AppPageBody';
import { APP_PAGES_UNAVAILABLE, appsUrl, getAppPage, type AppPage } from './core';
import { CoverSays } from './says';
import { coverTabs, openTab } from './tabs';
import { useAskAbout } from './useAsk';
import { useOptionalQuery } from './useOptionalQuery';
import './app-cover.css';

/** `/w/:workspaceId/apps/:pageId` and `/w/:workspaceId/p/:projectId/apps/:pageId`. Its name, its tabs and what can be done with it are on its
 *  cover (AppCover.tsx), which the shell shows over it. */
export function AppPageRoute() {
  const { pageId } = useParams();
  return <AppPageView key={pageId} pageId={pageId ?? ''} />;
}

export function AppPageView({ pageId }: { pageId: string }) {
  const w = useWorkspace();
  const { projectId } = useParams();
  const result = useOptionalQuery(getAppPage, { pageId });
  if (result.status === 'loading') return null;
  if (result.status === 'ok' && result.value) return <Loaded page={result.value} />;
  return (
    <div className="app-page">
      <Empty
        texture={false}
        line={result.status === 'missing' ? `${APP_PAGES_UNAVAILABLE}.` : result.status === 'error' ? errorText(result.error) : 'It may have been deleted, or it is in a folder you cannot see.'}
        action={{ label: 'All apps', href: appsUrl(w.workspace._id, projectId) }}
      />
    </div>
  );
}

function Loaded({ page }: { page: AppPage }) {
  const [search] = useSearchParams();
  const phone = useIsMobile();
  const plain = usePrintLevel() === 'off';
  useTabName(page.title);
  const spec = useMemo(() => {
    const checked = checkUiPageSpec(page.spec);
    return checked.ok ? checked.value : undefined;
  }, [page.spec]);
  const tabs = coverTabs(spec);
  const tab = openTab(tabs, search);
  const cover = useMemo(() => ({ tabs, tab }), [tabs, tab]);
  return (
    <div className="app-page" data-app-page={page._id}>
      {/* A poster on a phone has room for the headline alone, and a cover with no art for neither. */}
      {(phone || plain) && (
        <CoverSays cover={spec?.cover} locale={spec?.locale}>
          {(words) => {
            const line = words ? words.line : words === null ? spec?.description : undefined;
            const headline = plain ? words?.headline : undefined;
            if (!headline && !line) return null;
            return (
              <p className="app-says">
                {headline && <b>{headline}</b>}
                {line && <span>{line}</span>}
              </p>
            );
          }}
        </CoverSays>
      )}
      <AppPageBody page={page} cover={cover} />
      <Ask page={page} />
      <Made page={page} />
    </div>
  );
}

/** An app is changed by asking for it. */
function Ask({ page }: { page: AppPage }) {
  const { ask, window } = useAskAbout(page);
  if (!ask) return null;
  return (
    <>
      <form
        data-field-frame
        className="app-ask"
        onSubmit={(e) => {
          e.preventDefault();
          const field = e.currentTarget.elements.namedItem('ask') as HTMLInputElement;
          ask(field.value.trim());
          field.value = '';
        }}
      >
        <Input name="ask" aria-label="Ask for a change to this app" placeholder="Ask for a change to this app" autoComplete="off" />
        <Button type="submit" requiresServer={false} variant="ghost" size="icon-sm" aria-label="Ask">
          <ArrowUp aria-hidden />
        </Button>
      </form>
      {window}
    </>
  );
}

function Made({ page }: { page: AppPage }) {
  const members = useQuery(api.members.list, page.createdBy ? { workspaceId: page.workspaceId } : 'skip');
  const maker = members?.find((m) => m.member._id === page.createdBy)?.member;
  if (!page.createdAt) return null;
  return (
    <p className="app-made">
      {maker ? `Made by ${maker.kind === 'agent' ? aiName(maker.name) : maker.name}` : 'Made'}
      <time dateTime={new Date(page.createdAt).toISOString()}> on {longDay(page.createdAt)}</time>
    </p>
  );
}
