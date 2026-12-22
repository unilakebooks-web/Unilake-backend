import type { Pool } from "@neondatabase/serverless";

// Opening a database connection sometimes fails outright: the WebSocket
// handshake is answered with an error ("Received network error or non-101
// status code") or the socket is reset, typically while the process is starved
// of CPU. Nothing has been sent to the database at that point, so asking the
// pool for a connection again is safe for reads and writes alike. Without this
// one failed handshake is a 500 for the visitor whose request needed it.
//
// Only the step of getting a connection is retried. Once the pool has handed
// out a client this code is out of the picture, so a query that was sent is
// never sent twice. A failure while waiting for a free connection in a full
// pool ("timeout exceeded when trying to connect") is also not retried: it
// would only make the wait three times longer.
const CONNECT_RETRIES = 3;
const CONNECT_BACKOFF_MS = [150, 300, 600];
const CONNECT_FAILURE =
  /non-101|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|due to connection timeout|All attempts to open a WebSocket/i;

// A connection that hangs already cost the full connect timeout, so it is tried
// once more and no further: three more waits would hold the visitor for half a
// minute.
const HANG_RETRIES = 1;
const HANG = /due to connection timeout/i;

export function isConnectFailure(err: unknown): boolean {
  const e = err as { message?: unknown; code?: unknown } | null;
  return CONNECT_FAILURE.test(`${e?.code ?? ""} ${e?.message ?? err}`);
}

function shouldRetry(err: unknown, attempt: number): boolean {
  if (attempt >= CONNECT_RETRIES || !isConnectFailure(err)) return false;
  return attempt < HANG_RETRIES || !HANG.test(String((err as Error)?.message));
}

// 150, 300 and 600 ms, each stretched or shrunk by up to a quarter so that
// requests that failed together do not retry together.
const backoff = (attempt: number) =>
  CONNECT_BACKOFF_MS[attempt]! * (0.75 + Math.random() * 0.5);

type ConnectArgs = unknown[];

// Wraps connect() on this one pool object (not on the shared Pool class).
// pool.query() takes its connection through connect(callback) and an
// interactive transaction through connect(), so both forms are covered.
export function retryPoolConnect(pool: Pool): Pool {
  const connect = pool.connect.bind(pool) as (...args: ConnectArgs) => unknown;

  pool.connect = function (...args: ConnectArgs) {
    const callback = args[0];
    if (typeof callback === "function") {
      const attempt = (n: number): void => {
        connect((err: unknown, ...rest: unknown[]) => {
          if (err && shouldRetry(err, n)) {
            setTimeout(() => attempt(n + 1), backoff(n));
            return;
          }
          callback(err, ...rest);
        });
      };
      attempt(0);
      return undefined;
    }
    return (async () => {
      for (let n = 0; ; n++) {
        try {
          return await (connect(...args) as Promise<unknown>);
        } catch (err) {
          if (!shouldRetry(err, n)) throw err;
          await new Promise((resolve) => setTimeout(resolve, backoff(n)));
        }
      }
    })();
  } as Pool["connect"];

  return pool;
}
