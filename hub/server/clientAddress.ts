/**
 * The network address a request's per-client limits are keyed by. This is the only place that decides
 * which address is "the client"; everything else reads it from the request context (Root.client) and
 * hashes it before it becomes a rate-limit key.
 *
 * - On Vercel (`VERCEL` is set) the platform connects every request, so `x-vercel-forwarded-for` holds the
 *   address it saw and replaces any copy the caller sent. `x-real-ip`, then the first hop of
 *   `x-forwarded-for`, are the fallbacks.
 * - Anywhere else (`npm run dev`, tests) nothing sits in front of this process, so forwarded headers are
 *   whatever the caller typed. Only the socket address the server reports counts.
 *
 * Returns null when no usable address is known. Callers then share one bucket, which is still bounded by
 * the global ceiling.
 */
const ADDRESS = /^[0-9a-fA-F:.]{2,64}$/;

function usable(value: string | null | undefined): string | null {
  const address = value?.split(',')[0]?.trim() ?? '';
  return ADDRESS.test(address) ? address : null;
}

export function clientAddress(req: Request, socketAddress?: string | null): string | null {
  if (process.env.VERCEL) {
    return (
      usable(req.headers.get('x-vercel-forwarded-for')) ??
      usable(req.headers.get('x-real-ip')) ??
      usable(req.headers.get('x-forwarded-for'))
    );
  }
  return usable(socketAddress);
}
