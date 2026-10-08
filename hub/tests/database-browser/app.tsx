import { createRoot } from 'react-dom/client';
import { BrowserRouter, Route, Routes } from 'react-router';
import { ConvexProvider, ConvexReactClient } from '../../src/backend/react';
import { WorkspaceContext } from '../../src/shell/workspace';
import { DatabasePage } from '../../src/databases/DatabasePage';
import { api } from '../../convex/_generated/api';
import { SidebarProvider } from '../../src/components/ui/sidebar';
import { Toaster } from 'sonner';
import '../../src/index.css';

const manifest = await fetch('/benchmark/manifest').then((r) => r.json());
const root = createRoot(document.getElementById('root')!);
let client: ConvexReactClient;
let version = 0;
let events: EventSource;
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
function render(databaseId = manifest.databaseId) {
  events?.close();
  client?.close();
  client = new ConvexReactClient('', { realtimeUrl: '', realtimeKey: '' });
  // Only notification delivery is a stand-in: the normal client handles real
  // engine notice payloads, dependencies, changedRows and optimistic updates.
  events = new EventSource('/benchmark/events');
  events.onmessage = (event) => {
    const notice = JSON.parse(event.data);
    (client as any).changed(notice.topic, notice.tables);
  };
  history.replaceState({}, '', `/w/${manifest.workspaceId}/databases/${databaseId}`);
  root.render(
    <ConvexProvider key={++version} client={client}>
      <WorkspaceContext value={manifest.workspace}>
        <SidebarProvider defaultOpen={false}>
          <main className="w-full min-w-0">
            <BrowserRouter>
              <Routes>
                <Route path="/w/:workspaceId/databases/:databaseId" element={<DatabasePage />} />
              </Routes>
            </BrowserRouter>
          </main>
        </SidebarProvider>
        <Toaster />
      </WorkspaceContext>
    </ConvexProvider>,
  );
}
let measurement: Promise<number>;
let savedStart = 0,
  savedElapsed = 0;
function arm(selector: string, event?: string, text?: string, start?: number) {
  const previous = document.querySelector(selector);
  measurement = new Promise<number>((resolve) => {
    let began = start ?? (event ? undefined : performance.now());
    let scheduled = false;
    const observer = new MutationObserver(check);
    function valid() {
      const el = document.querySelector(selector);
      return el && (text ? el.textContent?.includes(text) : el !== previous) && el.getBoundingClientRect().width > 0;
    }
    function check() {
      if (began === undefined || scheduled || !valid()) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        if (!valid()) return;
        observer.disconnect();
        if (event) document.removeEventListener(event, begin, true);
        resolve(performance.now() - began!);
      });
    }
    function begin() {
      began = performance.now();
      if (event === 'keydown') savedStart = began;
      check();
    }
    if (event) document.addEventListener(event, begin, { once: true, capture: true });
    observer.observe(document.getElementById('root')!, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
    check();
  });
}
const fetchOriginal = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const writesCell =
    String(input).endsWith('/api/rpc') &&
    typeof init?.body === 'string' &&
    JSON.parse(init.body).calls.some((c: any) => c.path === 'databases:rowsUpdate');
  const response = await fetchOriginal(input, init);
  if (writesCell && savedStart) savedElapsed = performance.now() - savedStart;
  return response;
};
(window as any).benchmark = {
  manifest,
  api,
  arm,
  get measurement() {
    return measurement;
  },
  get savedElapsed() {
    return savedElapsed;
  },
  get client() {
    return client;
  },
  fresh: render,
  frame,
  createImport: async () => {
    const databaseId = await client.mutation(api.databases.create, {
      workspaceId: manifest.workspaceId,
      name: 'CSV benchmark',
      properties: manifest.properties,
    });
    render(databaseId);
    return databaseId;
  },
  query: (request: Record<string, unknown>) =>
    client.query(api.databases.view, { databaseId: manifest.databaseId, request }),
  close: () => {
    events?.close();
    client?.close();
    root.unmount();
  },
  cacheRows: () =>
    [...(client as any).entries.values()]
      .filter((e: any) => e.name === 'databases:view')
      .reduce((n: number, e: any) => n + (e.value?.rows.length ?? 0), 0),
};
arm('.db-grid-canvas[data-first-row]', undefined, undefined, 0);
render();
