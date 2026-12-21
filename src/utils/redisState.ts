/**
 * True while the Redis connection is known to be down and being retried. A caller that can do without Redis (a
 * limiter, a counter) skips it at once instead of waiting for its time limit on every request. "connecting" is not
 * counted as down: the first connection of a new process may still be on its way.
 */
export function redisLooksDown(client: { status?: string }): boolean {
  return (
    client.status === "reconnecting" ||
    client.status === "close" ||
    client.status === "end"
  );
}
