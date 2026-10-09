import { createRoot } from 'react-dom/client';
import { BrowserRouter, Routes, Route, useNavigate } from 'react-router';
import { BlockNoteEditor } from '@blocknote/core';
import { ConvexProvider, ConvexReactClient } from '../../src/backend/react';
import { DatabasePage } from '../../src/databases/DatabasePage';
import { RowPage } from '../../src/databases/RowPage';
import { ViewSkeleton } from '../../src/databases/ViewSkeleton';
import { ThemeProvider } from '../../src/lib/theme';
import { SidebarProvider } from '../../src/components/ui/sidebar';
import { WorkspaceContext } from '../../src/shell/workspace';
import { DatabaseBlockContext, atlasDocumentSchema } from '../../src/docs/databaseBlock';
import { BlockNoteRender } from '../../src/docs/BlockNoteRender';
import { Toaster } from 'sonner';
import '../../src/index.css';
import '../../src/mobile.css';

const manifest = (window as any).tourFixture;
const client = new ConvexReactClient('', { realtimeUrl: '', realtimeKey: '' });
const caughtErrors: string[] = [];
const editor = BlockNoteEditor.create({
  schema: atlasDocumentSchema,
  initialContent: [
    { type: 'heading', content: 'Pipeline review' },
    { type: 'paragraph', content: 'Our active leads, upcoming conversations and delivery schedule.' },
    ...manifest.embeds.map((view: any) => ({
      type: 'databaseView',
      props: { databaseId: manifest.databaseId, viewId: view._id, config: JSON.stringify(view.config) },
    })),
  ],
});
function App() {
  const navigate = useNavigate();
  (window as any).tour = {
    show: (path: string) => navigate(path),
    caughtErrors,
    ready: () =>
      [...(client as any).entries.values()].every(
        (entry: any) => !entry.listeners.size || (!entry.inflight && entry.value !== undefined),
      ),
    notify: (notices: { topic: string; tables: string[] }[]) => {
      for (const notice of notices) (client as any).changed(notice.topic, notice.tables);
    },
  };
  return (
    <Routes>
      <Route path="/w/:workspaceId/databases/:databaseId" element={<DatabasePage />} />
      <Route path="/w/:workspaceId/databases/:databaseId/rows/:rowId" element={<RowPage />} />
      <Route
        path="/loading"
        element={
          <div className="p-5">
            <ViewSkeleton />
          </div>
        }
      />
      <Route
        path="/doc"
        element={
          <div className="min-w-0 p-4 sm:p-6">
            <DatabaseBlockContext.Provider
              value={{ docId: manifest.docId, workspaceId: manifest.workspaceId, editable: true }}
            >
              <BlockNoteRender editor={editor} editable onInsertLink={() => {}} linkPickerOpen={false} />
            </DatabaseBlockContext.Provider>
          </div>
        }
      />
    </Routes>
  );
}
createRoot(document.getElementById('root')!, {
  onCaughtError: (error) => caughtErrors.push(error instanceof Error ? error.message : String(error)),
}).render(
  <ConvexProvider client={client}>
    <BrowserRouter>
      <ThemeProvider>
        <WorkspaceContext value={manifest.workspace}>
          {/* Standalone pages scroll with the document so full-page shots include row notes and every embed. */}
          <SidebarProvider defaultOpen={false} style={{ position: 'relative', height: 'auto' }}>
            <main className="w-full min-w-0">
              <App />
            </main>
          </SidebarProvider>
        </WorkspaceContext>
        <Toaster />
      </ThemeProvider>
    </BrowserRouter>
  </ConvexProvider>,
);
