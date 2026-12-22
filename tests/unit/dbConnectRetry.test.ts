import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "@neondatabase/serverless";
import {
  isConnectFailure,
  retryPoolConnect,
} from "../../src/lib/dbConnectRetry.js";

const handshake = () =>
  new Error("Received network error or non-101 status code.");

// A pool whose connect fails with `failures` in order, then hands out a client.
function fakePool(failures: Error[]) {
  const calls = { count: 0 };
  const client = { id: "client" };
  const pool = {
    connect(cb?: (err?: Error, c?: unknown, done?: () => void) => void) {
      const failure = failures[calls.count++];
      if (cb) {
        if (failure) cb(failure);
        else cb(undefined, client, () => {});
        return undefined;
      }
      return failure ? Promise.reject(failure) : Promise.resolve(client);
    },
  };
  return { pool: pool as unknown as Pool, calls, client };
}

describe("connect failure detection", () => {
  it("recognises failed handshakes and resets", () => {
    expect(isConnectFailure(handshake())).toBe(true);
    expect(isConnectFailure(new Error("read ECONNRESET"))).toBe(true);
    expect(
      isConnectFailure(Object.assign(new Error("x"), { code: "ETIMEDOUT" }))
    ).toBe(true);
    expect(
      isConnectFailure(
        Object.assign(new Error("the database system is starting up"), {
          code: "57P03",
        })
      )
    ).toBe(true);
    expect(isConnectFailure(new Error("Control plane request failed"))).toBe(
      true
    );
  });

  it("does not retry other errors", () => {
    expect(
      isConnectFailure(new Error("connect ECONNREFUSED 1.2.3.4:443"))
    ).toBe(false);
    expect(isConnectFailure(new Error("getaddrinfo EAI_AGAIN host"))).toBe(
      false
    );
    expect(
      isConnectFailure(
        new Error("Connection terminated due to connection timeout")
      )
    ).toBe(false);
    expect(isConnectFailure(new Error("password authentication failed"))).toBe(
      false
    );
    expect(
      isConnectFailure(new Error("timeout exceeded when trying to connect"))
    ).toBe(false);
    expect(isConnectFailure(new Error("duplicate key value"))).toBe(false);
  });
});

describe("retrying to open a connection", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("retries the promise form and then succeeds", async () => {
    const { pool, calls, client } = fakePool([handshake(), handshake()]);
    retryPoolConnect(pool);
    const result = pool.connect();
    await vi.runAllTimersAsync();
    expect(await result).toBe(client);
    expect(calls.count).toBe(3);
  });

  it("retries the callback form and then succeeds", async () => {
    const { pool, calls, client } = fakePool([handshake()]);
    retryPoolConnect(pool);
    const cb = vi.fn();
    pool.connect(cb);
    await vi.runAllTimersAsync();
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb.mock.calls[0]![1]).toBe(client);
    expect(calls.count).toBe(2);
  });

  it("gives the original error after the last try (3 attempts in all)", async () => {
    const errors = [1, 2, 3, 4, 5].map(() => handshake());
    const { pool, calls } = fakePool(errors);
    retryPoolConnect(pool);
    const result = pool.connect().catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    expect(await result).toBe(errors[2]);
    expect(calls.count).toBe(3);

    const again = fakePool(errors.slice(0, 3));
    retryPoolConnect(again.pool);
    const cb = vi.fn();
    again.pool.connect(cb);
    await vi.runAllTimersAsync();
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb.mock.calls[0]![0]).toBe(errors[2]);
    expect(again.calls.count).toBe(3);
  });

  it("does not retry an error that is not a connection failure", async () => {
    const err = new Error("password authentication failed");
    const { pool, calls } = fakePool([err]);
    retryPoolConnect(pool);
    await expect(pool.connect()).rejects.toBe(err);
    expect(calls.count).toBe(1);
  });

  it("does not retry a connect that timed out", async () => {
    const hung = new Error("Connection terminated due to connection timeout");
    const { pool, calls } = fakePool([hung, handshake()]);
    retryPoolConnect(pool);
    await expect(pool.connect()).rejects.toBe(hung);
    expect(calls.count).toBe(1);
  });

  it("waits roughly 150 and 300 ms between tries", async () => {
    const { pool, calls } = fakePool([handshake(), handshake()]);
    retryPoolConnect(pool);
    const result = pool.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.count).toBe(1);
    await vi.advanceTimersByTimeAsync(100); // below 150 * 0.75
    expect(calls.count).toBe(1);
    await vi.advanceTimersByTimeAsync(100); // past 150 * 1.25
    expect(calls.count).toBe(2);
    await vi.advanceTimersByTimeAsync(380);
    expect(calls.count).toBe(3);
    await result;
  });
});
