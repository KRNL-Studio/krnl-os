/* Comments on a board's cards (KOB-107), beside the board. Opened for one card from its badge or the Comment
   button over it, it shows that card's threads and a box to start another; opened from Board actions, it shows
   every thread on the board, each under the card it is on. Writing here never changes the board. */
import { useMemo, useState } from 'react';
import { useMutation } from 'convex/react';
import { format } from 'date-fns';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { FunctionReturnType } from 'convex/server';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Avatar } from '@/shell/Avatar';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { Composer, useMentionables } from '@/chat/Composer';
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
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent
        side={mobile ? 'bottom' : 'right'}
        className={cn('flex flex-col gap-0 p-0', mobile ? 'max-h-[85dvh] rounded-t-2xl' : 'w-full sm:max-w-md')}
      >
        <SheetHeader className="shrink-0 border-b pr-12">
          <SheetTitle>{cardId ? `Comments on ${name ?? 'a removed card'}` : 'Comments'}</SheetTitle>
          <SheetDescription>
            {cardId
              ? 'Comments sit beside the card and never change what it says.'
              : "Every comment on this board's cards."}
          </SheetDescription>
          {cardId && (
            <div className="flex flex-wrap gap-2 pt-1">
              {name && (
                <Button size="sm" variant="outline" onClick={() => showCard(cardId)}>
                  Show the card
                </Button>
              )}
              <Button size="sm" variant="ghost" onClick={() => onCard(null)}>
                All comments
              </Button>
            </div>
          )}
        </SheetHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4">
          {data === undefined && <p className="text-sm text-muted-foreground">Loading…</p>}
          {cardId && canComment && name && <NewThread key={cardId} boardId={boardId} cardId={cardId} />}
          {data && !ordered.length && (
            <p className="text-sm text-muted-foreground">
              {cardId
                ? 'No comments on this card yet.'
                : canComment
                  ? 'No comments on this board yet. Select a card and press Comment in the bar over it.'
                  : 'No comments on this board yet.'}
            </p>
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
            <p className="text-xs text-muted-foreground">Only the newest 2,000 comments on this board are shown.</p>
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

function NewThread({ boardId, cardId }: { boardId: Id<'boards'>; cardId: string }) {
  const add = useMutation(api.boardComments.add);
  return (
    <Composer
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
  const [replying, setReplying] = useState(false);
  // Removing asks first, as deleting a chat message does. The thread's first comment takes its replies with it.
  const [removing, setRemoving] = useState<{ id: Id<'boardComments'>; line: string; replies: number; open: boolean } | null>(null);
  const first = thread.comments[0];
  const label = `Thread by ${first?.author ?? 'someone'}${cardName ? ` on ${cardName}` : ''}${thread.resolved ? ', resolved' : ''}`;
  return (
    <Card render={<article />} aria-label={label} className={cn('space-y-3 p-3', thread.resolved && 'bg-muted/40')}>
      {(onCard || thread.resolved) && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          {onCard && cardName ? (
            <button
              type="button"
              className="truncate rounded font-medium text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              onClick={onCard}
            >
              On {cardName}
            </button>
          ) : (
            <span />
          )}
          {thread.resolved && <span>Resolved{thread.resolvedBy ? ` by ${thread.resolvedBy}` : ''}</span>}
        </div>
      )}
      {thread.comments.map((c) => (
        <div key={c._id} className="flex items-start gap-2.5">
          <Avatar name={c.author} size={26} />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">
              {c.author}
              <span className="ml-2 text-xs font-normal text-muted-foreground">
                {format(new Date(c.at), 'd MMM, HH:mm')}
              </span>
            </p>
            <Markdown body={c.body} names={names} className="text-sm leading-6 break-words" />
            {c.canRemove && (
              <button
                type="button"
                aria-haspopup="dialog"
                className="mt-0.5 text-xs text-muted-foreground hover:text-destructive"
                onClick={(e) => {
                  // Safari does not focus a tapped button, and the question returns the focus to it.
                  e.currentTarget.focus({ preventScroll: true });
                  const replies = c._id === thread._id ? thread.comments.length - 1 : 0;
                  setRemoving({ id: c._id, line: firstLine(decodeMentions(c.body, names).text), replies, open: true });
                }}
              >
                {c._id === thread._id && thread.comments.length > 1 ? 'Remove thread' : 'Remove comment'}
              </button>
            )}
          </div>
        </div>
      ))}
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
            onCancel={() => setReplying(false)}
          />
        ) : (
          <div className="flex gap-2">
            <Button size="sm" variant="outline" onClick={() => setReplying(true)}>
              Reply
            </Button>
            <Button
              size="sm"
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
    </Card>
  );
}
