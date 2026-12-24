import {
  lazyPage as lazy,
  AppPageRoute,
  BoardRoute,
  ChangelogPage,
  DatabasePage,
  Decided,
  DocPage,
  FolderPage,
  IssuesPage,
  ProductDocsPage,
  ProjectApps,
  ProjectChat,
  ProjectDocs,
  ProjectSettings,
  ReleaseDetail,
  ReleasesPage,
} from '@/lib/lazyPages';
import { Navigate, Route, Routes, useParams } from 'react-router';
import { homeCrumb } from '@/shell/crumbs';
import { NotFound, RouteNotFound } from '@/shell/NotFound';
import { useProject, useWorkspace } from '@/shell/workspace';
import { Now } from './Now';

const RowPage = lazy(() => import('@/databases/RowPage').then((m) => ({ default: m.RowPage })));
const DevmodePage = lazy(() => import('@/devmode/DevmodePage').then((m) => ({ default: m.DevmodePage })));

export function ProjectPage() {
  const { projectId } = useParams();
  const entry = useProject(projectId);
  if (!entry) return <ProjectNotFound />;
  // Nothing in a project being deleted for good opens, or asks the server about it, while it goes (KOB-35).
  if (entry.project.deletingAt) return <ProjectNotFound />;
  // The shell keeps the last page up until the code of the next is here. A wait of our own would show at once, and React then holds the
  // page back for a third of a second.
  return (
    <Routes>
      <Route index element={<Now key={projectId} />} />
      <Route path="chat/:channelId?" element={<ProjectChat />} />
      <Route path="issues/:issueId?" element={<IssuesPage />} />
      <Route path="changelog" element={<ChangelogPage />} />
      <Route path="releases" element={<ReleasesPage />} />
      <Route path="releases/:releaseId" element={<ReleaseDetail />} />
      <Route path="product-docs" element={<ProductDocsPage />} />
      <Route path="devmode" element={<DevmodePage />} />
      <Route path="docs" element={<ProjectDocs />} />
      <Route path="docs/:docId" element={<DocPage />} />
      <Route path="decided" element={<Decided />} />
      <Route path="databases/:databaseId/rows/:rowId" element={<RowPage />} />
      <Route path="databases/:databaseId" element={<DatabasePage />} />
      <Route path="apps" element={<ProjectApps />} />
      <Route path="apps/:pageId" element={<AppPageRoute />} />
      <Route path="boards" element={<Navigate to="../docs?kind=canvas" relative="path" replace />} />
      <Route path="settings/:tab?" element={<ProjectSettings />} />
      {/* The archive and the rules moved into project settings: the old addresses still lead there. */}
      <Route path="archive" element={<Navigate to="../settings/archive" relative="path" replace />} />
      <Route path="rules" element={<Navigate to="../settings/rules" relative="path" replace />} />
      <Route path="f/:folderId" element={<FolderPage />} />
      <Route path="boards/:boardId" element={<BoardRoute />} />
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
