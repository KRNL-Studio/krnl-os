import { useState, type ReactElement, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import type { Id } from '../../shared/api';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ImportDialog } from '@/history/import/ImportDialog';
import type { ImportSource } from '@/history/model';
import { useImportDocument } from '@/knowledge/ImportDocument';
import { useWorkspace } from '@/shell/workspace';
import type { Way } from './ways';

/** A button with every way there is to bring something in, and no others. */
export function Bring({
  trigger,
  ways,
  issuesTo,
  pagesTo,
  children,
}: {
  trigger: ReactElement;
  ways: readonly Way[];
  /** The project GitHub issues go to. */
  issuesTo?: Id<'projects'>;
  /** The project pages go to. Without it they belong to the workspace. */
  pagesTo?: Id<'projects'>;
  children: ReactNode;
}) {
  const workspaceId = useWorkspace().workspace._id;
  const base = `/w/${workspaceId}`;
  const navigate = useNavigate();
  const file = useImportDocument({ workspaceId, projectId: pagesTo });
  const [source, setSource] = useState<ImportSource | null>(null);
  const [opened, setOpened] = useState(false);
  const openChats = () => {
    setOpened(true);
    setSource('claude.ai');
  };
  const items: Record<Way, [label: string, open: () => void]> = {
    pages: ['Pages, from Markdown or JSON', file.open],
    chats: ['Chats with your AIs', openChats],
    issues: ['Issues, from GitHub', () => void navigate(`${base}/p/${issuesTo}/changelog?github=manage`)],
  };
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger render={trigger} disabled={file.busy}>
          {children}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" width="md">
          {ways.map((way) => (
            <DropdownMenuItem key={way} onClick={items[way][1]}>
              {items[way][0]}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {file.element}
      {opened && <ImportDialog source={source} onSourceChange={setSource} base={`${base}/history`} />}
    </>
  );
}
