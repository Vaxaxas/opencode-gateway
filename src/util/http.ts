/**
 * Run `fn` with an AbortSignal bounded by `timeoutMs` and an optional `parentSignal`.
 * Clears timers and parent listeners on settlement and suppresses late rejections
 * from `fn` if the timeout or parent abort wins the race.
 */
export async function raceWithAbort<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
  parentSignal?: AbortSignal,
): Promise<T> {
  if (parentSignal?.aborted) {
    const reason = parentSignal.reason;
    throw reason instanceof Error ? reason : new Error(String(reason ?? "aborted"));
  }

  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onParentAbort: (() => void) | undefined;

  const deadline = new Promise<never>((_, reject) => {
    if (parentSignal) {
      onParentAbort = () => {
        const reason = parentSignal.reason;
        const err = reason instanceof Error ? reason : new Error(String(reason ?? "aborted"));
        ctrl.abort(err);
        reject(err);
      };
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
    const ms = Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs) : 0;
    timer = setTimeout(() => {
      const err = new Error(timeoutMessage);
      ctrl.abort(err);
      reject(err);
    }, ms);
  });

  try {
    const work = Promise.resolve().then(() => fn(ctrl.signal));
    // Prevent unhandled rejections if the deadline/parent abort wins first.
    work.catch(() => {});
    return await Promise.race([work, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (parentSignal && onParentAbort) {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  }
}
