import { useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import {
  checkUiPageSpec,
  createStaticDataSource,
  IntelligentUiPage,
  resolveCover,
  type CoverWords,
  type UiAction,
  type UiDatabaseSnapshot,
  type UiPageSpecV1,
  type UiWidgetDefinitionV1,
} from '@/components/intelligent-ui';
import { Skeleton } from '@/components/ui/skeleton';
import { useSkeletonDelay } from '@/shell/QueryState';
import { useWorkspace } from '@/shell/workspace';
import { AppPic } from './AppPic';
import { previewTemplate, type AppTemplate, type TemplatePreview } from './core';
import { exampleDay, withExamples } from './examples';
import { appOfTable, type AppTable } from './fromTable';
import { LiveAnswers, AnswersWorkspace } from './LiveAnswers';
import { usePosterColours, type AppLook } from './look';
import { CoverSays, useAppContext } from './says';
import { useOptionalQuery } from './useOptionalQuery';

/* An app before it is made, as it will be: a template with made-up rows, and a table with its own. */

/** Its cover as it will be, small, with its page under it. */
function Draft({ look, name, words, line, children }: { look: AppLook; name: string; words?: CoverWords | null; line?: string; children: React.ReactNode }) {
  return (
    <>
      <div className="app-draft-cover" style={usePosterColours(look.colour)}>
        <AppPic look={look} />
        <b>{words === undefined ? '\u2007' : (words?.headline ?? name)}</b>
        <p>{(words ? words.line : words === null && line) || '\u2007'}</p>
      </div>
      <div className="app-draft-page">{children}</div>
    </>
  );
}

function Waiting({ what }: { what: string }) {
  const late = useSkeletonDelay(true);
  return (
    <div role="status" aria-busy className="app-draft-wait">
      <span className="sr-only">{what}</span>
      {late && (
        <>
          <Skeleton className="h-44 w-full" />
          <Skeleton className="h-60 w-full" />
        </>
      )}
    </div>
  );
}

/** A template with its made-up rows. What is pressed and filled in works, and is kept nowhere. */
export function TemplateDraft({ template, look }: { template: AppTemplate; look: AppLook }) {
  const w = useWorkspace();
  const found = useOptionalQuery(previewTemplate, { workspaceId: w.workspace._id, template: template.template });
  if (found.status === 'loading') return <Waiting what={`Reading ${template.name}`} />;
  if (found.status !== 'ok' || !found.value?.bundle.pages.length) return <p className="app-draft-none">It cannot be tried here. You can still make it.</p>;
  return <Tried key={template.template} preview={found.value} name={template.name} look={look} />;
}

/** There is no row to open yet. */
const later = () => void toast('Rows open once the app is made.');

const LABELS = { u1: 'Asha Rao', u2: 'Kabir Sen', u3: 'Meera Iyer' };

function Tried({ preview: { bundle, examples }, name, look }: { preview: TemplatePreview; name: string; look: AppLook }) {
  const page = bundle.pages[0];
  const spec = useMemo(() => {
    const checked = checkUiPageSpec(page.spec);
    return checked.ok ? checked.value : undefined;
  }, [page]);
  const now = useAppContext(spec?.locale);
  const context = useMemo(() => ({ ...now, today: exampleDay(now.today) }), [now]);
  const [tables, setTables] = useState<UiDatabaseSnapshot[]>();
  useEffect(() => {
    let left = false;
    void withExamples(bundle.databases, examples ?? {}, context.today, LABELS).then((made) => !left && setTables(made));
    return () => {
      left = true;
    };
  }, [bundle, examples, context.today]);
  const data = useMemo(() => tables && createStaticDataSource(tables), [tables]);
  const widgets = useMemo(() => (bundle.widgets ?? []).map((widget): UiWidgetDefinitionV1 => ({ ...widget, id: widget.manifest.slug })), [bundle]);
  const act = useCallback((action: UiAction) => {
    if (action.type !== 'db_row_update' && action.type !== 'db_row_create') return;
    setTables((all) =>
      all?.map((table) => {
        if (table.id !== action.databaseId) return table;
        const rows =
          action.type === 'db_row_create'
            ? [...table.rows, { id: `new_${table.rows.length}`, values: action.values ?? {} }]
            : table.rows.map((row) => (row.id === action.rowId ? { ...row, values: { ...row.values, ...action.values } } : row));
        return { ...table, rows };
      }),
    );
  }, []);
  if (!data) return <Waiting what={`Reading ${name}`} />;
  return (
    <Draft look={look} name={name} words={resolveCover(spec?.cover, data, context)} line={spec?.description}>
      <IntelligentUiPage spec={page.spec} hideHeader data={data} context={context} widgets={widgets} onExecuteAction={act} onOpenRow={later} />
    </Draft>
  );
}

/** What a table makes of itself, with the rows that are in it now. */
export function TableDraft({ table, look }: { table: AppTable; look: AppLook }) {
  const w = useWorkspace();
  const spec: UiPageSpecV1 = useMemo(() => appOfTable(table), [table]);
  const context = useAppContext();
  return (
    <CoverSays cover={spec.cover}>
      {(words) => (
        <Draft look={look} name={spec.title} words={words}>
          <AnswersWorkspace value={w.workspace._id}>
            <IntelligentUiPage spec={spec} hideHeader Answers={LiveAnswers} context={context} />
          </AnswersWorkspace>
        </Draft>
      )}
    </CoverSays>
  );
}
