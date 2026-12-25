import { useCallback, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { TooltipProvider } from '@/components/ui/tooltip';
import { applyTheme, resolveTheme } from '@/theme/resolver';
import { shipped } from '@/theme/builtins';
import { IntelligentUiPage, createStaticDataSource, type UiAction } from '@/components/intelligent-ui';
import { withExamples, type TemplateDatabase, type TemplateExamples } from '@/appPages/examples';
import '@/index.css';
import '@/mobile.css';
import '@/krnl-ui.css';

/* The shipped templates with their example rows, drawn by the real engine with no backend, to look at a change to
   a block or a template in any theme.
   npx vite --config preview/templates/vite.config.ts --port 5199
   http://localhost:5199/preview/templates/#t=health&theme=plain-dark   (add &empty for no rows, &phone for a phone's margins) */
type Bundle = { key: string; name: string; databases: TemplateDatabase[]; pages: { spec: unknown }[] };
const at = '../../../krnl/crates/krnl-api/src/functions/ui_templates';
const bundles = import.meta.glob<{ default: Bundle }>('../../../krnl/crates/krnl-api/src/functions/ui_templates/*.json', { eager: true });
const examples = import.meta.glob<{ default: TemplateExamples }>('../../../krnl/crates/krnl-api/src/functions/ui_templates/examples/*.json', { eager: true });
const params = new URLSearchParams(location.hash.slice(1));
const name = params.get('t') ?? 'health';
const theme = shipped.themes.find((t) => t.id === (params.get('theme') ?? 'mixed'))!;
applyTheme(resolveTheme({ systemDark: false, device: { themeId: theme.id, mode: theme.id === 'mixed' ? 'mixed' : theme.appearance, density: 'regular' } }));
const TODAY = '2026-12-25';
const PEOPLE = { u1: 'Asha Rao', u2: 'Kabir Sen', u3: 'Meera Iyer' };

const bundle = bundles[`${at}/${name}_v1.json`].default;
const start = await withExamples(bundle.databases, examples[`${at}/examples/${name}.json`].default, TODAY, PEOPLE);

function Template() {
  const [databases, setDatabases] = useState(params.has('empty') ? start.map((d) => ({ ...d, rows: [] })) : start);
  const data = useMemo(() => createStaticDataSource(databases), [databases]);
  const run = useCallback((a: UiAction) => {
    if (a.type === 'db_row_update') setDatabases((all) => all.map((d) => (d.id === a.databaseId ? { ...d, rows: d.rows.map((r) => (r.id === a.rowId ? { ...r, values: { ...r.values, ...a.values } } : r)) } : d)));
    if (a.type === 'db_row_create') setDatabases((all) => all.map((d) => (d.id === a.databaseId ? { ...d, rows: [...d.rows, { id: `new_${d.rows.length}`, values: a.values ?? {} }] } : d)));
  }, []);
  return (
    <main data-surface="page" style={{ maxWidth: 1180, margin: '0 auto', padding: params.has('phone') ? '20px 18px 60px' : '40px 44px 90px' }}>
      <IntelligentUiPage spec={bundle.pages[0].spec} data={data} context={{ today: TODAY, locale: 'en-IN' }} onExecuteAction={run} onOpenRow={() => {}} />
    </main>
  );
}
document.documentElement.style.background = 'var(--background)';
createRoot(document.getElementById('root')!).render(
  <MemoryRouter>
    <TooltipProvider>
      <Template />
    </TooltipProvider>
  </MemoryRouter>,
);
