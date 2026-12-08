import { createContext } from 'react';
import type { Id } from '../../convex/_generated/dataModel';

/** The doc a custom block (a database view, an App Page) is drawn in, and whether the reader may change it. */
export const DatabaseBlockContext = createContext<{
  docId: Id<'docs'>;
  workspaceId: Id<'workspaces'>;
  editable: boolean;
} | null>(null);
