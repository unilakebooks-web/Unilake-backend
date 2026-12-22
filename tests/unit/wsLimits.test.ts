// The live progress connection limits, with the real ws server and client on a random localhost port. The session
// lookup is stubbed: no database, no Redis.
import "../setup/env.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";
import WebSocket from "ws";

const lookup = vi.fn();
vi.mock("../../src/services/session.service.js", () => ({
  getOrderSessionId: (...args: unknown[]) => lookup(...args),
}));
vi.mock("../../src/config/websocket.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/config/websocket.js")>()),
  WS_MAX_TOTAL: 30,
  // Kept below the total cap, so only the per address limit is what refuses here.
  WS_MAX_ATTEMPTS_PER_ADDRESS: 10,
  WS_PING_INTERVAL_MS: 40,
  WS_PONG_DEADLINE_MS: 120,
}));
const flags = vi.hoisted(() => ({ ip: false }));
// The shared (Redis) count: null means Redis is unavailable, so the in-memory count applies.
const shared = vi.hoisted(() => ({ count: vi.fn() }));
vi.mock("../../src/utils/sharedThrottle.js", () => ({
  countShared: (...args: unknown[]) => shared.count(...args),
}));
vi.mock("../../src/config/env.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../src/config/env.js")>();
  return {
    ...mod,
    config: new Proxy(mod.config, {
      get: (target, key) =>
        key === "wsLimitIpEnabled" ? flags.ip : (target as any)[key],
    }),
  };
});

import {
  setupWebSocket,
  resetWebSocketLimits,
} from "../../src/websocket/wsServer.js";
import { getRoom, getTotalConnections } from "../../src/websocket/rooms.js";

let server: http.Server;
let wss: ReturnType<typeof setupWebSocket>;
let port: number;
const open: WebSocket[] = [];

beforeEach(async () => {
  flags.ip = false;
  shared.count.mockReset();
  shared.count.mockResolvedValue(null);
  resetWebSocketLimits();
  lookup.mockReset();
  lookup.mockResolvedValue({ wsRoomToken: "tok", isExpired: false });
  server = http.createServer();
  wss = setupWebSocket(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  for (const ws of open.splice(0)) ws.terminate();
  wss.close();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

type Outcome = { ws?: WebSocket; status?: number };

function connect(
  session = "s1",
  token = "tok",
  options: WebSocket.ClientOptions = {}
): Promise<Outcome> {
  return new Promise((resolve) => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/?sessionId=${session}&token=${token}`,
      options
    );
    open.push(ws);
    ws.on("open", () => resolve({ ws }));
    ws.on("unexpected-response", (_req, res) =>
      resolve({ status: res.statusCode })
    );
    ws.on("error", () => {});
  });
}

const closed = (ws: WebSocket) =>
  new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("message limits", () => {
  it("closes a message over 1 KiB with 1009", async () => {
    const { ws } = await connect();
    const code = closed(ws!);
    ws!.send("x".repeat(2048));
    expect(await code).toBe(1009);
  });

  it("ignores a few messages and closes with 1008 on the sixth", async () => {
    const { ws } = await connect();
    const code = closed(ws!);
    for (let i = 0; i < 5; i++) ws!.send("hi");
    await wait(100);
    expect(ws!.readyState).toBe(WebSocket.OPEN);
    ws!.send("hi");
    expect(await code).toBe(1008);
  });

  it("keeps a client that sends nothing", async () => {
    const { ws } = await connect();
    await wait(100);
    expect(ws!.readyState).toBe(WebSocket.OPEN);
  });
});

describe("connection caps", () => {
  it("refuses a fourth socket for one session with 429 and keeps the first three", async () => {
    const first = [await connect(), await connect(), await connect()];
    expect((await connect()).status).toBe(429);
    first.forEach((o) => expect(o.ws!.readyState).toBe(WebSocket.OPEN));
    expect(getRoom("s1")!.size).toBe(3);
  });

  it("frees a slot when a socket closes", async () => {
    const [a, b, c] = [await connect(), await connect(), await connect()];
    expect(b!.ws).toBeDefined();
    expect(c!.ws).toBeDefined();
    const gone = closed(a!.ws!);
    a!.ws!.close();
    await gone;
    await wait(20);
    expect((await connect()).ws).toBeDefined();
  });

  it("refuses everyone once the total cap is reached", async () => {
    for (let i = 0; i < 10; i++) {
      for (let k = 0; k < 3; k++) await connect(`t${i}`);
    }
    expect(getTotalConnections()).toBe(30);
    expect((await connect("t-new")).status).toBe(429);
  });
});

describe("who may connect", () => {
  it("answers 401 for a wrong token and 410 for an expired session", async () => {
    expect((await connect("s1", "wrong")).status).toBe(401);
    lookup.mockResolvedValue({ wsRoomToken: "tok", isExpired: true });
    expect((await connect()).status).toBe(410);
  });

  it("refuses an address that is not ours and allows ours and a missing Origin", async () => {
    expect(
      (await connect("s1", "tok", { origin: "https://evil.example" })).status
    ).toBe(403);
    expect(
      (await connect("s2", "tok", { origin: "https://www.unilakekids.com" })).ws
    ).toBeDefined();
    expect((await connect("s3")).ws).toBeDefined();
  });
});

describe("per address limit", () => {
  it("does nothing while the switch is off", async () => {
    for (let i = 0; i < 12; i++) {
      // 12 attempts, spread over sessions so the per session cap is not what is tested
      await connect(`x${i}`).then((o) => expect(o.status).toBeUndefined());
    }
  });

  it("refuses the 11th attempt in a minute without asking the database", async () => {
    flags.ip = true;
    for (let i = 0; i < 10; i++) {
      expect((await connect(`y${i}`)).ws).toBeDefined();
    }
    lookup.mockClear();
    expect((await connect("y11")).status).toBe(429);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("uses the count shared by all instances when Redis answers", async () => {
    flags.ip = true;
    shared.count.mockResolvedValueOnce(10).mockResolvedValueOnce(11);
    expect((await connect("r1")).ws).toBeDefined();
    lookup.mockClear();
    expect((await connect("r2")).status).toBe(429);
    expect(lookup).not.toHaveBeenCalled();
    expect(shared.count).toHaveBeenCalledWith("ws-attempts:127.0.0.1", 60);
  });

  it("counts addresses from the proxy header separately", async () => {
    flags.ip = true;
    for (let i = 0; i < 10; i++) {
      await connect(`z${i}`, "tok", {
        headers: { "x-forwarded-for": "9.9.9.9" },
      });
    }
    expect(
      (
        await connect("z11", "tok", {
          headers: { "x-forwarded-for": "9.9.9.9" },
        })
      ).status
    ).toBe(429);
    expect(
      (
        await connect("z12", "tok", {
          headers: { "x-forwarded-for": "8.8.8.8" },
        })
      ).ws
    ).toBeDefined();
  });
});

describe("dead connections", () => {
  it("terminates a client that never answers ping and cleans the room", async () => {
    const { ws } = await connect("h1", "tok", { autoPong: false } as any);
    const code = closed(ws!);
    await code;
    await wait(20);
    expect(getRoom("h1")).toBeUndefined();
  });

  it("keeps a client that answers ping", async () => {
    const { ws } = await connect("h2");
    await wait(400);
    expect(ws!.readyState).toBe(WebSocket.OPEN);
  });
});

// Sends the upgrade request by hand, so any request target can be tried.
function rawUpgrade(target: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(
        `GET ${target} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
      );
    });
    let text = "";
    socket.on("data", (chunk) => (text += chunk));
    socket.on("close", () => resolve(text));
    socket.on("error", () => resolve(text));
  });
}

describe("odd request targets", () => {
  const targets = [
    "//",
    "//x",
    "///",
    "/\\\\",
    "http://",
    "*",
    "http://localhost/?sessionId=s1&token=tok",
    "/other?sessionId=s1&token=tok",
    "/" + "a".repeat(5000),
    "/%zz",
  ];

  it.each(targets)("answers 400 and keeps the server running for %s", async (target) => {
    expect(await rawUpgrade(target)).toContain("400 Bad Request");
    expect((await connect()).ws).toBeDefined();
  });

  it("tolerates invalid percent encoding in the query", async () => {
    const text = await rawUpgrade("/?sessionId=%zz&token=%");
    expect(text).not.toContain("101");
  });
});
