// Telling OpenHub that the add-on has started.

/** Waits between tries, in milliseconds. */
export const READY_RETRY_MS = [1000, 3000, 6000, 15_000];

/**
 * Send `ready` to OpenHub once. OpenHub runs on the workspace side (in WSL, over SSH or in a
 * container that is another machine) and may register its event command a little after the add-on
 * starts, so this asks again a few times, then gives up: OpenHub also looks for the add-on by
 * itself. Returns a function that stops the tries.
 */
export function announceReady(o: { hasOpenHub: () => Promise<boolean>; send: () => void; waits?: number[] }): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const attempt = (waits: number[]): void => {
    void o
      .hasOpenHub()
      .catch(() => false)
      .then((yes) => {
        if (stopped) return;
        if (yes) return o.send();
        const next = waits[0];
        if (next !== undefined) timer = setTimeout(() => attempt(waits.slice(1)), next);
      });
  };
  attempt(o.waits ?? READY_RETRY_MS);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
