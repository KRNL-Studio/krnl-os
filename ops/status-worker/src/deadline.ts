export async function withTimeout<T>(
  milliseconds: number,
  run: (signal: AbortSignal) => Promise<T>,
  parent?: AbortSignal,
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), milliseconds);
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  try {
    return await run(signal);
  } finally {
    clearTimeout(timer);
  }
}

export async function abortable<T>(signal: AbortSignal, run: () => Promise<T>) {
  signal.throwIfAborted();
  let abort: () => void = () => {};
  const deadline = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([deadline, run()]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
