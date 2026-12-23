import { useContext } from 'react';
import { useMatch } from 'react-router';
import { WorkspaceContext } from '@/shell/workspace';
import { usePrintLevel } from '@/theme/useLook';
import { usePoster } from './stills';

/** The print of the project the page is in, or the mark at home, as a square picture. None in a theme without art. */
export function HerePrint({ className }: { className?: string }) {
  const id = useMatch('/w/:workspaceId/p/:projectId/*')?.params.projectId;
  const project = useContext(WorkspaceContext)?.projects.find((p) => p.project._id === id)?.project;
  const plain = usePrintLevel() === 'off';
  const src = usePoster(project ? { name: project.name, colour: project.color } : null, !plain);
  if (plain) return null;
  return <span aria-hidden className={className} style={{ backgroundImage: src && `url("${src}")` }} />;
}
