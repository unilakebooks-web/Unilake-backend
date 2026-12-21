// The HTTP part of the shutdown against a real server and a connected WebSocket visitor: it must finish
// fast (an open WebSocket would otherwise keep server.close waiting for ever) and the hard timer must not fire.
import http from "http";
import type { AddressInfo } from "net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";

vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  closeWebSocketClients,
  drainHttpServer,
  runGracefulShutdown,
} from "../../src/lib/gracefulShutdown.js";

async function start() {
  const server = http.createServer((_req, res) => res.end("ok"));
  const wss = new WebSocketServer({ server });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  return { server, wss, port };
}

let toStop: http.Server | undefined;
afterEach(() => toStop?.close());

describe("shutdown of the http server with a WebSocket visitor", () => {
  it("finishes quickly, tells the visitor 1001, and the hard timer does not fire", async () => {
    const { server, wss, port } = await start();
    toStop = server;
    const client = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise((resolve) => client.once("open", resolve));
    const closeCode = new Promise<number>((resolve) => client.once("close", (code) => resolve(code)));

    const exit = vi.fn();
    const started = Date.now();
    await runGracefulShutdown(
      "SIGTERM",
      [{ name: "http server", limitMs: 2500, run: () => drainHttpServer(server, () => closeWebSocketClients(wss)) }],
      8000,
      exit
    );

    expect(Date.now() - started).toBeLessThan(1500);
    expect(await closeCode).toBe(1001);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
    expect(server.listening).toBe(false);
  });

  it("cuts a visitor that does not answer the close", async () => {
    const { server, wss, port } = await start();
    toStop = server;
    const client = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise((resolve) => client.once("open", resolve));
    client.pause(); // never reads the close frame
    await drainHttpServer(server, () => closeWebSocketClients(wss, 50));
    expect(server.listening).toBe(false);
    client.terminate();
  });
});
