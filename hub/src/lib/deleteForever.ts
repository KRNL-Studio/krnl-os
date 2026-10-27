import { isAdmin, type WorkspaceData } from '@/shell/workspace';

/** Whether to offer Delete forever on a doc, database, board or issue: whoever made it, or an owner or admin. */
export const mayDeleteForever = (w: WorkspaceData, madeBy: string | undefined) => isAdmin(w) || madeBy === w.me._id;
