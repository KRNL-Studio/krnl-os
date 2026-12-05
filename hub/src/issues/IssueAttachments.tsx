import { useEffect, useRef, type ReactNode } from 'react';
import { useMutation } from 'convex/react';
import type { Id } from '../../convex/_generated/dataModel';
import { errorText } from '@/lib/errors';
import { AttachButton, AttachedFiles, UploadTray } from '@/attachments/AttachUI';
import { attachToIssue, removeFromIssue, type IssueFile } from '@/attachments/files';
import { useFileDrop, useMayRemoveIssueFile, type Uploads } from '@/attachments/useUploads';

/** The files on an issue's description. An editor adds them by the button, by pasting into the description
 *  or by dropping them here: each is attached as soon as it has uploaded. */
export function IssueAttachments({
  issueId,
  files,
  uploads,
  canEdit,
  children,
}: {
  issueId: Id<'issues'>;
  files: IssueFile[] | undefined;
  uploads: Uploads;
  canEdit: boolean;
  /** The description, which a drop lands on too. */
  children: ReactNode;
}) {
  const attach = useMutation(attachToIssue);
  const remove = useMutation(removeFromIssue);
  const mayRemove = useMayRemoveIssueFile();
  const drop = useFileDrop(uploads, !canEdit);
  const claiming = useRef(new Set<string>());
  // An upload that has finished is attached to the issue at once, and leaves the box when it is.
  useEffect(() => {
    for (const u of uploads.uploads) {
      if (u.status !== 'ready' || !u.storageId || claiming.current.has(u.key)) continue;
      claiming.current.add(u.key);
      attach({ issueId, files: [{ storageId: u.storageId, name: u.name }] })
        .then(() => uploads.cancel(u.key))
        .catch((error: unknown) => uploads.fail(u.key, errorText(error)))
        .finally(() => claiming.current.delete(u.key));
    }
  }, [uploads, attach, issueId]);
  const own = (files ?? []).filter((f) => !f.activityId);
  return (
    <div
      onDragOver={drop.onDragOver}
      onDragLeave={drop.onDragLeave}
      onDrop={drop.onDrop}
      data-file-drop={drop.over ? 'over' : undefined}
    >
      {children}
      {uploads.enabled && (
        <section aria-label="Attachments" className="mt-2 flex flex-col gap-2">
          <AttachedFiles
            files={own}
            className="mt-0"
            onRemove={(f) => remove({ issueId, storageId: f.storageId })}
            canRemove={mayRemove}
          />
          <UploadTray uploads={uploads} />
          {canEdit && (
            <div className="flex items-center gap-2">
              <AttachButton uploads={uploads} className="-ml-2" />
              {drop.over && <span className="text-xs text-subtle-foreground">Drop to attach</span>}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
