export interface ShutdownOptions {
  /** Graceful close of every resource. */
  close: () => Promise<void>;
  /** Last resort when `close` does not finish in time. */
  forceClose: () => void;
  exit: (code: number) => void;
  timeoutMs?: number;
  log?: (message: string) => void;
}

export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

export function crearShutdown({
  close,
  forceClose,
  exit,
  timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS,
  log = console.log,
}: ShutdownOptions): (signal: string) => Promise<void> {
  let started = false;
  return async (signal) => {
    if (started) return;
    started = true;
    log(`${signal} received, shutting down`);

    let timer: NodeJS.Timeout | undefined;
    const timedOut = Symbol("timeout");
    const timeout = new Promise<typeof timedOut>((resolve) => {
      timer = setTimeout(() => resolve(timedOut), timeoutMs);
    });
    try {
      const result = await Promise.race([close(), timeout]);
      if (result === timedOut) {
        log(`graceful shutdown timed out after ${timeoutMs}ms, forcing close`);
        try {
          forceClose();
        } catch {
          // already exiting non-zero
        }
        exit(1);
        return;
      }
      exit(0);
    } catch (err) {
      log(`shutdown failed: ${err instanceof Error ? err.message : String(err)}`);
      try {
        forceClose();
      } catch {
        // already exiting non-zero
      }
      exit(1);
    } finally {
      clearTimeout(timer);
    }
  };
}
