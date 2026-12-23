import { Suspense } from 'react';
import { lazyPage as lazy, DatabasePage, BoardRoute, DocPage, AppPageRoute, Decided, IssuesPage } from '@/lib/lazyPages';
import { Navigate, Route, Routes, useParams } from 'react-router';
import { ProjectChat } from '@/chat/ChatPage';
import { ChangelogPage } from '@/github/ChangelogPage';
import { ReleasesPage } from '@/releases/ReleasesPage';
import { ReleaseDetail } from '@/releases/ReleaseDetail';
import { ProductDocsPage } from '@/productDocs/ProductDocsPage';
import { ProjectDocs } from '@/docs/DocsPage';
import { homeCrumb } from '@/shell/crumbs';
import { PageLoading } from '@/shell/Loading';
import { NotFound, RouteNotFound } from '@/shell/NotFound';
import { useProject, useWorkspace } from '@/shell/workspace';
import { FolderPage } from '@/folders/FolderPage';
import { Now } from './Now';
import { ProjectSettings } from './ProjectSettings';

const RowPage = lazy(() => import('@/databases/RowPage').then((m) => ({ default: m.RowPage })));
const DevmodePage = lazy(() => import('@/devmode/DevmodePage').then((m) => ({ default: m.DevmodePage })));

export function ProjectPage() {
  const { projectId } = useParams();
  const entry = useProject(projectId);
  if (!entry) return <ProjectNotFound />;
  // Nothing in a project being deleted for good opens, or asks the server about it, while it goes (KOB-35).
  if (entry.project.deletingAt) return <ProjectNotFound />;
  return (
    <Routes>
      <Route index element={<Now key={projectId} />} />
      <Route path="chat/:channelId?" element={<ProjectChat />} />
      <Route path="issues/:issueId?" element={<Suspense fallback={<PageLoading />}><IssuesPage /></Suspense>} />
      <Route path="changelog" element={<ChangelogPage />} />
      <Route path="releases" element={<ReleasesPage />} />
      <Route path="releases/:releaseId" element={<ReleaseDetail />} />
      <Route path="product-docs" element={<ProductDocsPage />} />
      <Route path="devmode" element={<Suspense fallback={<PageLoading />}><DevmodePage /></Suspense>} />
      <Route path="docs" element={<ProjectDocs />} />
      <Route path="docs/:docId" element={<Suspense fallback={<PageLoading />}><DocPage /></Suspense>} />
      <Route path="decided" element={<Suspense fallback={<PageLoading />}><Decided /></Suspense>} />
      <Route path="databases/:databaseId/rows/:rowId" element={<Suspense fallback={<PageLoading />}><RowPage /></Suspense>} />
      <Route path="databases/:databaseId" element={<Suspense fallback={<PageLoading />}><DatabasePage /></Suspense>} />
      <Route path="apps" element={<Navigate to="../docs?kind=app" relative="path" replace />} />
      <Route path="apps/:pageId" element={<Suspense fallback={<PageLoading />}><AppPageRoute /></Suspense>} />
      <Route path="boards" element={<Navigate to="../docs?kind=canvas" relative="path" replace />} />
      <Route path="settings/:tab?" element={<ProjectSettings />} />
      {/* The archive and the rules moved into project settings: the old addresses still lead there. */}
      <Route path="archive" element={<Navigate to="../settings/archive" relative="path" replace />} />
      <Route path="rules" element={<Navigate to="../settings/rules" relative="path" replace />} />
      <Route path="f/:folderId" element={<FolderPage />} />
      <Route path="boards/:boardId" element={<Suspense fallback={<PageLoading />}><BoardRoute /></Suspense>} />
      <Route path="*" element={<ProjectRouteNotFound />} />
    </Routes>
  );
}

/** A project id that is not here, or not yours, or a project being deleted: say so, rather than landing somewhere else. */
function ProjectNotFound() {
  const w = useWorkspace();
  return <NotFound kind="record" noun="project" back={{ label: 'Go to Today', href: `/w/${w.workspace._id}/today` }} />;
}

/** A path inside a project that names nothing: Not found, with the project in the trail and the way to its overview. */
function ProjectRouteNotFound() {
  const { projectId } = useParams();
  const w = useWorkspace();
  const home = homeCrumb(w, projectId);
  return <RouteNotFound parent={[home]} back={{ label: 'Go to the project', href: home.to ?? `/w/${w.workspace._id}/today` }} />;
}
