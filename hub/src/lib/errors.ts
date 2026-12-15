import { ConvexError } from 'convex/values';
import { toast } from 'sonner';

/** The message a person should read for a failed call. */
export function errorText(e: unknown): string {
  if (e instanceof ConvexError) {
    const d = e.data as { message?: string } | string;
    return typeof d === 'string' ? d : d?.message || 'Something went wrong';
  }
  return 'Something went wrong. Try again.';
}

/** A failure's own message when it is one of ours (a plain Error with words in it), and `fallback` otherwise. A
 *  ConvexError's `message` is its data as JSON, so it always goes to the fallback, which reads the data. */
export function readableError(error: unknown, fallback: (error: unknown) => string = errorText) {
  return error instanceof Error && !(error instanceof ConvexError) && error.message ? error.message : fallback(error);
}

export function toastError(e: unknown) {
  toast.error(errorText(e));
}
