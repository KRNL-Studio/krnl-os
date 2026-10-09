import { createRoot } from 'react-dom/client';
import { useState } from 'react';
import { MemoryRouter } from 'react-router';
import { BlockNoteEditor } from '@blocknote/core';
import { ConvexProvider, ConvexReactClient } from '../../src/backend/react';
import { DatabaseView, type DatabaseData } from '../../src/databases/DatabasePage';
import { ThemeProvider } from '../../src/lib/theme';
import { SidebarProvider } from '../../src/components/ui/sidebar';
import { WorkspaceContext, type WorkspaceData } from '../../src/shell/workspace';
import { DatabaseBlockContext, atlasDocumentSchema } from '../../src/docs/databaseBlock';
import { BlockNoteRender } from '../../src/docs/BlockNoteRender';
import '../../src/index.css';
import '../../src/mobile.css';

declare global {
  interface Window {
    fixture: {
      data: DatabaseData;
      docId: string;
      timelineView: string;
      personalView: string;
      workspace: WorkspaceData;
    };
    benchmark: {
      show: (mode: 'timeline' | 'table' | 'doc' | 'personal' | 'viewer') => void;
      client: ConvexReactClient;
      replaceEmbed: (index: number, type: 'table' | 'list') => void;
      useData: (data: DatabaseData, docId: string) => void;
      caughtErrors: string[];
    };
  }
}
const client = new ConvexReactClient('', { realtimeUrl: '', realtimeKey: '' });
const caughtErrors: string[] = [];
const data = window.fixture.data;
const editor = BlockNoteEditor.create({
  schema: atlasDocumentSchema,
  initialContent: [
    { type: 'paragraph', content: 'Three live database views' },
    ...(['table', 'list', 'timeline'] as const).map((type) => {
      const view = data.views.find((v) => v.type === type)!;
      return {
        type: 'databaseView' as const,
        props: { databaseId: data.database._id, viewId: view._id, config: JSON.stringify(view.config) },
      };
    }),
  ],
});
function App() {
  const [override, setOverride] = useState<{ data: DatabaseData; docId: string }>();
  const data = override?.data ?? window.fixture.data;
  const timeline = data.views.find((v) => v.type === 'timeline')!;
  const [mode, setMode] = useState<'timeline' | 'table' | 'doc' | 'personal' | 'viewer'>('timeline');
  window.benchmark = {
    show: setMode,
    client,
    caughtErrors,
    useData: (data, docId) => {
      editor.replaceBlocks(editor.document, [
        { type: 'paragraph', content: 'Combined nested and computed views' },
        ...data.views
          .filter((view) => view.type === 'table')
          .map((view) => ({
            type: 'databaseView' as const,
            props: { databaseId: data.database._id, viewId: view._id, config: JSON.stringify(view.config) },
          })),
      ]);
      setOverride({ data, docId });
      setMode('doc');
    },
    replaceEmbed: (index, type) => {
      const view = data.views.find((v) => v.type === type)!;
      editor.updateBlock(editor.document[index + 1], {
        props: { viewId: view._id, config: JSON.stringify(view.config) },
      });
    },
  };
  return (
    <ConvexProvider client={client}>
      <MemoryRouter>
        <ThemeProvider>
          <WorkspaceContext value={window.fixture.workspace}>
            <SidebarProvider defaultOpen={false}>
              <main className="p-5 w-full min-w-0" data-mode={mode}>
                {mode !== 'doc' ? (
                  <DatabaseView
                    key={mode}
                    data={mode === 'viewer' ? { ...data, canEdit: false } : data}
                    view={
                      mode === 'timeline'
                        ? timeline
                        : mode === 'personal'
                          ? data.views.find((v) =>
                              override ? v.visibility === 'personal' : v._id === window.fixture.personalView,
                            )!
                          : data.views[0]
                    }
                  />
                ) : (
                  <DatabaseBlockContext.Provider
                    value={{
                      docId: (override?.docId ?? window.fixture.docId) as never,
                      workspaceId: data.database.workspaceId,
                      editable: true,
                    }}
                  >
                    <BlockNoteRender editor={editor} editable onInsertLink={() => {}} linkPickerOpen={false} />
                  </DatabaseBlockContext.Provider>
                )}
              </main>
            </SidebarProvider>
          </WorkspaceContext>
        </ThemeProvider>
      </MemoryRouter>
    </ConvexProvider>
  );
}
createRoot(document.getElementById('root')!, {
  onCaughtError: (error) => caughtErrors.push(error instanceof Error ? error.message : String(error)),
}).render(<App />);
