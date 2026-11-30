export const PDF_DEADLINE_MS = 45_000;
export const MODEL_CALL_MS = 20_000;
export const LOCAL_ANALYSIS_MS = 60_000;

export class StatementDeadlineError extends Error {}

/** Bound the UI's wait even when the underlying browser API cannot be interrupted. */
export async function beforeDeadline<T>(
  parent: AbortSignal | undefined,
  milliseconds: number,
  work: (signal: AbortSignal) => Promise<T>,
  message = 'Processing took too long.',
): Promise<T> {
  parent?.throwIfAborted();
  const deadline = new AbortController();
  const { signal } = deadline;
  const cancel = () => deadline.abort(parent?.reason);
  parent?.addEventListener('abort', cancel, { once: true });
  let stopWaiting!: () => void;
  const canceled = new Promise<never>((_, reject) => {
    stopWaiting = () => reject(signal.reason);
    signal.addEventListener('abort', stopWaiting, { once: true });
  });
  const timer = setTimeout(() => deadline.abort(new StatementDeadlineError(message)), milliseconds);
  try {
    return await Promise.race([canceled, work(signal)]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stopWaiting);
    parent?.removeEventListener('abort', cancel);
  }
}

let modelPending = false;

export function modelAttemptPending(): boolean {
  return modelPending;
}

/** Keep the slot until the SDK promise settles, even if its caller has stopped waiting. */
export async function runModelAttempt<T>(work: () => Promise<T>): Promise<T> {
  if (modelPending) throw new Error('A previous model request is still running.');
  modelPending = true;
  try {
    return await work();
  } finally {
    modelPending = false;
  }
}
