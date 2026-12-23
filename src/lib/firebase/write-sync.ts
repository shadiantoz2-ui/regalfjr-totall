export const LOCAL_WRITE_ACK_GRACE_MS = 700;

export type LocalWriteOutcome<T> = { settled: true; value: T } | { settled: false };

/**
 * Awaits a Firestore write up to a tight grace window so fast responses return exact server
 * errors synchronously, while slow/stalled mobile connections do not freeze the UI once
 * Firestore's persistentLocalCache has queued the mutation locally.
 */
export async function commitLocalFirstWrite<T>(
  runWrite: () => Promise<T>,
  options: {
    graceMs?: number;
    onDeferredError?: (error: unknown) => void;
    onDeferredSuccess?: (value: T) => void;
  } = {},
): Promise<LocalWriteOutcome<T>> {
  const graceMs = options.graceMs ?? LOCAL_WRITE_ACK_GRACE_MS;
  const writePromise = runWrite();

  if (typeof window === "undefined" || graceMs <= 0) {
    const value = await writePromise;
    return { settled: true, value };
  }

  let timerId: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const timeoutPromise = new Promise<{ kind: "timeout" }>((resolve) => {
    timerId = setTimeout(() => {
      timedOut = true;
      resolve({ kind: "timeout" });
    }, graceMs);
  });

  const settledPromise = writePromise.then(
    (value) => ({ kind: "resolved" as const, value }),
    (error: unknown) => ({ kind: "rejected" as const, error }),
  );

  // If the write finishes after the grace window, process deferred success/error in background.
  void writePromise.then(
    (value) => {
      if (timedOut) options.onDeferredSuccess?.(value);
    },
    (error: unknown) => {
      if (timedOut) options.onDeferredError?.(error);
    },
  );

  const race = await Promise.race([settledPromise, timeoutPromise]);
  if (timerId !== undefined) clearTimeout(timerId);

  if (race.kind === "resolved") {
    return { settled: true, value: race.value };
  }
  if (race.kind === "rejected") {
    throw race.error;
  }
  return { settled: false };
}
