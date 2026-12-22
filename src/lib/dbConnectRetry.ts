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
// never sent twice. Not retried, because a retry only adds waiting: a failure
// while waiting for a free connection in a full pool ("timeout exceeded when
// trying to connect"), a connect that ran into the connect timeout, and errors
// that will not go away (refused connection, name lookup, bad password).
const CONNECT_RETRIES = 2;
const CONNECT_BACKOFF_MS = [150, 300];
const CONNECT_FAILURE =
  /non-101|ECONNRESET|ETIMEDOUT|57P03|the database system is starting up|Control plane request failed|All attempts to open a WebSocket/i;

export function isConnectFailure(err: unknown): boolean {
  const e = err as { message?: unknown; code?: unknown } | null;
  return CONNECT_FAILURE.test(`${e?.code ?? ""} ${e?.message ?? err}`);
}

function shouldRetry(err: unknown, attempt: number): boolean {
  return attempt < CONNECT_RETRIES && isConnectFailure(err);
}

// 150 and 300 ms, each stretched or shrunk by up to a quarter so that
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
            setTimeout(() => attempt(n + 1), backoff(n)).unref();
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
          await new Promise((resolve) =>
            setTimeout(resolve, backoff(n)).unref()
          );
        }
      }
    })();
  } as Pool["connect"];

  return pool;
}
