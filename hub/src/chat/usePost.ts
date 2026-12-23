import { toast } from 'sonner';
import type { FileArg } from '@/attachments/files';
import { errorText } from '@/lib/errors';
import type { Id } from '../../shared/api';
import { useReport, useSend, type SendTo } from './send';

/** What a box does with a message: it goes into the channel, or into a thread of it, and whoever it did not reach is named. */
export function usePost(channelId: Id<'channels'>, { parentId, onSent, onFailed }: {
  parentId?: Id<'messages'>;
  /** The message is in the feed, on its way. */
  onSent: () => void;
  /** Told the stand-in id of one that failed, so nothing stays open on a row that has gone. */
  onFailed: (standIn: string) => void;
}) {
  const send = useSend(onFailed);
  const report = useReport();
  return async (body: string, { needsReply, files, sendId, to }: { needsReply: boolean; files: FileArg[]; sendId?: string; to?: SendTo }) => {
    try {
      const going = send({ channelId, body, sendId, files, ...(parentId ? { parentId } : { needsReply }) }, to);
      onSent();
      const sent = await going;
      report(sent.id, sent, body);
    } catch (e) {
      toast.error(navigator.onLine ? errorText(e) : 'You are offline. Your message is still in the box.');
      throw e;
    }
  };
}
