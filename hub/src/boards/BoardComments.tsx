/* Comments on a board's cards (KOB-107), beside the board. Opened for one card from its badge or the Comment
   button over it, it shows that card's threads and a box to start another; opened from Board actions, it shows
   every thread on the board, each under the card it is on. Writing here never changes the board.

   Drawn as the app's thread panel (docs/design/kernel-ui-spec.md 7, Chat): 400 px, comments as plain blocks
   (avatar, name, time, body), threads parted by a hairline, no cards and no explanations. */
import { useMemo, useState } from 'react';
import { useConvex, useMutation } from 'convex/react';
import { stamp } from '@/lib/dates';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import type { FunctionReturnType } from 'convex/server';
import type { Id } from '../../shared/api';
import { Button } from '@/components/ui/button';
import { Empty } from '@/components/ui/empty';
import { ListSkeleton } from '@/components/ui/skeleton';
import { Avatar } from '@/shell/Avatar';
import { useSkeletonDelay } from '@/shell/QueryState';
import { useWorkspace } from '@/shell/workspace';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { Composer } from '@/chat/Composer';
import { chatDraftKey } from '@/chat/drafts';
import { useMentionables } from '@/chat/mentionables';
import { Markdown } from '@/chat/Markdown';
import { decodeMentions, firstLine } from '@/chat/mentionText';
import { ConfirmDialog } from '@/components/ConfirmDialog';

type BoardCommentsData = NonNullable<FunctionReturnType<typeof api.boardComments.list>>;
type Thread = BoardCommentsData['threads'][number];

export function BoardComments({
  boardId,
  data,
  cardId,
  onClose,
  onCard,
  cardName,
  showCard,
  mobile,
}: {
  boardId: Id<'boards'>;
  data: BoardCommentsData | null | undefined;
  /** One card's threads, or every thread when null. */
  cardId: string | null;
  onClose: () => void;
  /** Show one card's threads instead, or every thread. */
  onCard: (cardId: string | null) => void;
  /** A card's name, or null when it is no longer on the board. */
  cardName: (cardId: string) => string | null;
  showCard: (cardId: string) => void;
  mobile: boolean;
}) {
  const threads = (data?.threads ?? []).filter((t) => !cardId || t.cardId === cardId);
  // Open threads first; resolved ones after, oldest first within each.
  const ordered = [...threads.filter((t) => !t.resolved), ...threads.filter((t) => t.resolved)];
  const name = cardId ? cardName(cardId) : null;
  const canComment = !!data?.canComment;
  const skeleton = useSkeletonDelay(data === undefined);
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent
        side={mobile ? 'bottom' : 'right'}
        className={cn('flex flex-col gap-0 p-0', mobile ? 'max-h-[85dvh] rounded-t-2xl' : 'w-full sm:max-w-100')}
      >
        <SheetHeader className="shrink-0 gap-2 border-b border-border px-4 pt-3 pb-3 pr-12">
          <SheetTitle className="truncate">{cardId ? `Comments on ${name ?? 'a removed card'}` : 'Comments'}</SheetTitle>
          <SheetDescription className="sr-only">
            {cardId ? 'The comments on this card. They never change what it says.' : "Every comment on this canvas's cards."}
          </SheetDescription>
          {cardId && (
            <div className="-ml-2 flex flex-wrap gap-1">
              {name && (
                <Button size="xs" variant="ghost" onClick={() => showCard(cardId)}>
                  Show the card
                </Button>
              )}
              <Button size="xs" variant="ghost" onClick={() => onCard(null)}>
                All comments
              </Button>
            </div>
          )}
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {data === undefined && skeleton && <ListSkeleton density="two-line" rows={3} />}
          {cardId && canComment && name && (
            <div className="border-b border-border p-4">
              <NewThread key={cardId} boardId={boardId} cardId={cardId} />
            </div>
          )}
          {data && !ordered.length && (
            <Empty
              line={cardId ? 'No comments on this card yet' : 'No comments on this canvas yet'}
              hint={!cardId && canComment ? 'Select a card and press Comment in the bar over it' : undefined}
              texture={false}
            />
          )}
          {ordered.map((t) => (
            <ThreadView
              key={t._id}
              thread={t}
              canComment={canComment}
              cardName={cardId ? null : (cardName(t.cardId) ?? 'a removed card')}
              onCard={cardId ? null : () => onCard(t.cardId)}
            />
          ))}
          {data?.truncated && (
            <p className="px-4 py-3 text-xs text-subtle-foreground">Only the newest 2,000 comments on this canvas are shown</p>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

/** Says what went wrong, and keeps the words in the box for another try. */
const orSay = async (send: Promise<unknown>) => {
  try {
    await send;
  } catch (e) {
    toast.error(errorText(e));
    throw e;
  }
};

/** Where words not sent yet are kept, as chat keeps its own, so closing the comments does not cost them. */
function useDraftKey(place: string) {
  return chatDraftKey(useConvex().homeId, useWorkspace().me._id, place);
}

function NewThread({ boardId, cardId }: { boardId: Id<'boards'>; cardId: string }) {
  const add = useMutation(api.boardComments.add);
  return (
    <Composer
      draft={useDraftKey(`${boardId}.${cardId}`)}
      compact
      noRuns
      allowQuestion={false}
      label="Comment on this card"
      placeholder="Write a comment. @mention someone to tell them"
      action="Comment"
      onSend={(body) => orSay(add({ boardId, cardId, body }))}
    />
  );
}

function ThreadView({
  thread,
  canComment,
  cardName,
  onCard,
}: {
  thread: Thread;
  canComment: boolean;
  cardName: string | null;
  onCard: (() => void) | null;
}) {
  const people = useMentionables();
  const names = useMemo(() => Object.fromEntries(people.map((p) => [p.id, p.name])), [people]);
  const reply = useMutation(api.boardComments.reply);
  const resolve = useMutation(api.boardComments.resolve);
  const remove = useMutation(api.boardComments.remove);
  const draft = useDraftKey(thread._id);
  const [replying, setReplying] = useState(false);
  // Removing asks first, as deleting a chat message does. The thread's first comment takes its replies with it.
  const [removing, setRemoving] = useState<{ id: Id<'boardComments'>; line: string; replies: number; open: boolean } | null>(null);
  const first = thread.comments[0];
  const label = `Thread by ${first?.author ?? 'someone'}${cardName ? ` on ${cardName}` : ''}${thread.resolved ? ', resolved' : ''}`;
  return (
    <article aria-label={label} className="space-y-3 border-b border-border px-4 py-4 last:border-b-0">
      {(onCard || thread.resolved) && (
        <div className="flex min-h-6 items-center justify-between gap-2 text-xs text-subtle-foreground">
          {onCard && cardName ? (
            <Button size="xs" variant="ghost" className="-ml-2 min-w-0 text-muted-foreground" onClick={onCard}>
              <span className="truncate">On {cardName}</span>
            </Button>
          ) : (
            <span />
          )}
          {thread.resolved && <span>Resolved{thread.resolvedBy ? ` by ${thread.resolvedBy}` : ''}</span>}
        </div>
      )}
      <div className={cn('space-y-3', thread.resolved && 'opacity-70')}>
        {thread.comments.map((c) => (
          <div key={c._id} className="group/comment flex items-start gap-2">
            <Avatar name={c.author} size="sm" />
            <div className="min-w-0 flex-1">
              <p className="flex items-baseline gap-2 text-sm font-medium">
                <span className="truncate">{c.author}</span>
                <span className="shrink-0 text-xs font-normal text-subtle-foreground tabular-nums">
                  {stamp(c.at)}
                </span>
              </p>
              <Markdown body={c.body} names={names} className="text-sm leading-5 break-words" />
              {c.canRemove && (
                <Button
                  size="xs"
                  variant="ghost"
                  aria-haspopup="dialog"
                  className="-ml-2 text-subtle-foreground hover:text-danger-fg"
                  onClick={(e) => {
                    // Safari does not focus a tapped button, and the question returns the focus to it.
                    e.currentTarget.focus({ preventScroll: true });
                    const replies = c._id === thread._id ? thread.comments.length - 1 : 0;
                    setRemoving({ id: c._id, line: firstLine(decodeMentions(c.body, names).text), replies, open: true });
                  }}
                >
                  {c._id === thread._id && thread.comments.length > 1 ? 'Remove thread' : 'Remove comment'}
                </Button>
              )}
            </div>
          </div>
        ))}
      </div>
      {canComment &&
        (replying ? (
          <Composer
            compact
            noRuns
            allowQuestion={false}
            label="Reply"
            placeholder="Write a reply"
            action="Reply"
            onSend={async (body) => {
              await orSay(reply({ threadId: thread._id, body }));
              setReplying(false);
            }}
            draft={draft}
            onCancel={() => setReplying(false)}
          />
        ) : (
          <div className="-ml-2 flex gap-1 pl-7">
            <Button size="xs" variant="ghost" onClick={() => setReplying(true)}>
              Reply
            </Button>
            <Button
              size="xs"
              variant="ghost"
              onClick={() =>
                void resolve({ threadId: thread._id, resolved: !thread.resolved }).catch((e) =>
                  toast.error(errorText(e)),
                )
              }
            >
              {thread.resolved ? 'Reopen' : 'Resolve'}
            </Button>
          </div>
        ))}
      <ConfirmDialog
        open={!!removing?.open}
        onOpenChange={(open) => !open && setRemoving((r) => r && { ...r, open: false })}
        title={removing?.replies ? 'Remove this thread?' : 'Remove this comment?'}
        description={
          <>
            {removing?.line && <span className="mb-2 block rounded-md bg-muted px-2.5 py-1.5 break-words text-foreground">“{removing.line}”</span>}
            {removing?.replies
              ? `Its ${removing.replies === 1 ? 'reply goes' : `${removing.replies} replies go`} with it, for everyone, and this can’t be undone.`
              : 'It goes for everyone, and this can’t be undone.'}
          </>
        }
        confirmLabel="Remove"
        destructive
        onConfirm={() => removing && remove({ commentId: removing.id })}
      />
    </article>
  );
}
