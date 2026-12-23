// Response bodies read with a byte cap: never more than `max` bytes are held, whatever the sender
// declares or streams.

export const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

export class BodyTooLargeError extends Error {
  constructor(max: number) {
    super(`The response was larger than ${max} bytes`);
    this.name = 'BodyTooLargeError';
  }
}

/**
 * Cancels a body without ever waiting on it for more than `ms`: a misbehaving stream whose cancel
 * never settles cannot hold up a redirect, a retry or an error.
 */
export async function discardBody(res: Response, ms = 1000): Promise<void> {
  if (!res.body) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    res.body.cancel().catch(() => {}),
    new Promise<void>((r) => {
      timer = setTimeout(r, ms);
      timer.unref?.();
    }),
  ]);
  clearTimeout(timer);
}

function boundedCancel(reader: ReadableStreamDefaultReader<Uint8Array>, ms = 1000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    reader.cancel().catch(() => {}),
    new Promise<void>((r) => {
      timer = setTimeout(r, ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

function declaredTooLarge(res: Response, max: number): boolean {
  const n = Number(res.headers.get('content-length'));
  return Number.isFinite(n) && n > max;
}

/** The whole body as bytes, refusing (and cancelling) it past `max`, or once `signal` aborts. */
export async function readBodyCapped(res: Response, max = MAX_RESPONSE_BYTES, signal?: AbortSignal): Promise<Buffer> {
  if (declaredTooLarge(res, max)) {
    await discardBody(res);
    throw new BodyTooLargeError(max);
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  // A body that stalls must not outlive the deadline, whatever transport produced it.
  const aborted = new Promise<never>((_, reject) => {
    if (!signal) return;
    const fail = () => {
      // Reject first: cancelling settles the pending read (as "done"), which must not win the race.
      reject(signal.reason ?? new Error('Aborted'));
      void boundedCancel(reader);
    };
    if (signal.aborted) fail();
    else signal.addEventListener('abort', fail, { once: true });
  });
  aborted.catch(() => {});
  for (;;) {
    const { done, value } = await (signal ? Promise.race([reader.read(), aborted]) : reader.read());
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await boundedCancel(reader);
      throw new BodyTooLargeError(max);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** The same response, whose body errors once more than `max` bytes have been read from it. */
export async function capResponse(res: Response, max = MAX_RESPONSE_BYTES): Promise<Response> {
  if (declaredTooLarge(res, max)) {
    await discardBody(res);
    throw new BodyTooLargeError(max);
  }
  if (!res.body) return res;
  let size = 0;
  const counted = res.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctl) {
        size += chunk.byteLength;
        if (size > max) ctl.error(new BodyTooLargeError(max));
        else ctl.enqueue(chunk);
      },
    }),
  );
  return new Response(counted, { status: res.status, statusText: res.statusText, headers: res.headers });
}
