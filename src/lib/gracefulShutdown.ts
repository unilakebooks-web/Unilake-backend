import { logger } from "./logger.js";

export type ShutdownStep = {
  name: string;
  run: () => Promise<unknown> | unknown;
  // Longest this step may take before the next one starts. A step that hangs is left behind, never waited for.
  limitMs: number;
};

/**
 * Runs the shutdown steps one after the other, then ends the process.
 *
 * Cloud Run stops a container 10 seconds after it sends SIGTERM, so the whole shutdown has a hard limit
 * (`hardLimitMs`) after which the process ends whatever is still running. Each step has its own limit as well, so
 * one stuck step (a worker that waits for a long job, a connection that never closes) cannot use up the time of
 * the steps after it. A step that fails is logged and the shutdown goes on.
 *
 * `exit` is a parameter so a test can watch the exit code instead of ending the test run.
 */
export async function runGracefulShutdown(
  signal: string,
  steps: ShutdownStep[],
  hardLimitMs: number,
  exit: (code: number) => void = (code) => process.exit(code)
): Promise<void> {
  logger.info(`Received ${signal}. Shutting down...`);

  const hardTimer = setTimeout(() => {
    logger.error(`Shutdown took longer than ${hardLimitMs} ms, ending the process now.`);
    exit(1);
  }, hardLimitMs);

  for (const step of steps) {
    let stepTimer: NodeJS.Timeout | undefined;
    const outOfTime = new Promise<"timeout">((resolve) => {
      stepTimer = setTimeout(() => resolve("timeout"), step.limitMs);
    });
    try {
      const outcome = await Promise.race([
        Promise.resolve().then(step.run).then(() => "done" as const),
        outOfTime,
      ]);
      if (outcome === "timeout") {
        logger.warn({ step: step.name, limitMs: step.limitMs }, "Shutdown step did not finish in time, moving on");
      }
    } catch (err) {
      logger.error({ err, step: step.name }, "Shutdown step failed, moving on");
    } finally {
      clearTimeout(stepTimer);
    }
  }

  clearTimeout(hardTimer);
  logger.info("Shutdown complete.");
  exit(0);
}

/** The part of a ws server the shutdown needs. */
type ClientSet = { clients: Set<{ close: (code?: number, reason?: string) => void; terminate: () => void }> };

/**
 * Tells every WebSocket visitor the server is going away (close code 1001), then cuts the ones that did not leave
 * within `graceMs`. An open WebSocket keeps `server.close` from ever calling back, so this runs before it.
 */
export async function closeWebSocketClients(wss: ClientSet, graceMs = 300): Promise<void> {
  for (const client of wss.clients) client.close(1001, "Server shutting down");
  await new Promise((resolve) => setTimeout(resolve, graceMs));
  for (const client of wss.clients) client.terminate();
}

/**
 * Stops accepting visitors and resolves when every request being answered has finished. Idle connections are
 * closed so the wait does not hang on them. The step limit in the caller cuts anything still busy.
 */
export async function drainHttpServer(
  server: { close: (cb: () => void) => unknown; closeIdleConnections?: () => void },
  closeClients: () => Promise<void>
): Promise<void> {
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeIdleConnections?.();
  await closeClients();
  server.closeIdleConnections?.();
  await closed;
}
