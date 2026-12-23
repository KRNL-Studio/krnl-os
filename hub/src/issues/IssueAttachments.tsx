import { useEffect, useRef, type ReactNode } from 'react';
import { useMutation } from 'convex/react';
import type { Id } from '../../shared/api';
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
  showButton = true,
  children,
}: {
  issueId: Id<'issues'>;
  files: IssueFile[] | undefined;
  uploads: Uploads;
  canEdit: boolean;
  showButton?: boolean;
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
      className={drop.over ? 'rounded-md ring-2 ring-primary ring-offset-4 ring-offset-background' : undefined}
    >
      {children}
      {uploads.enabled && (own.length > 0 || uploads.uploads.length > 0 || drop.over) && (
        <section aria-label="Attachments" className="mt-3 md:mt-(--shell-item)">
          <AttachedFiles
            files={own}
            onRemove={(f) => remove({ issueId, storageId: f.storageId })}
            canRemove={mayRemove}
          />
          <UploadTray uploads={uploads} className="mt-2" />
          {canEdit && showButton && (
            <div className="mt-1 flex items-center gap-2">
              <AttachButton uploads={uploads} size="sm" label="Attach files" accessibleLabel="Attach files to issue" className="px-0 text-muted-foreground" />
              {drop.over && <span className="text-xs text-muted-foreground">Drop to attach</span>}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
