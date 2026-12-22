// Which address the limits count, and that nothing a caller writes can change it.
import "../setup/env.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { toNodeHandler } from "better-auth/node";

const settings = vi.hoisted(() => ({
  authLimitIpEnabled: false,
  scheduledSweepSecret: "a-secret-for-tests-only",
}));
vi.mock("../../src/config/env.js", () => ({ config: settings }));

import {
  TRUSTED_PROXY_HOPS,
  visitorAddress,
} from "../../src/utils/clientAddress.js";
import { authClientAddress } from "../../src/middlewares/authClientAddress.js";
import { addressCheckHandler } from "../../src/controllers/addressCheck.controller.js";
import { errorHandler } from "../../src/middlewares/errorHandler.js";

const app = express();
app.set("trust proxy", TRUSTED_PROXY_HOPS);
app.get("/ip", (req, res) => {
  res.json({ express: req.ip, raw: visitorAddress(req) });
});
// Shows what the sign-in library is handed.
app.all(
  "/api/auth/*splat",
  authClientAddress,
  toNodeHandler({
    handler: async (request: Request) =>
      new Response(request.headers.get("x-forwarded-for") ?? ""),
  } as never)
);
app.get("/address-check", addressCheckHandler);
app.use(errorHandler);

let server: http.Server;
let base: string;
beforeAll(async () => {
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

const get = (path: string, headers: Record<string, string> = {}) =>
  fetch(base + path, { headers });

describe("the visitor address", () => {
  it.each([
    ["the entry the front end appended", "203.0.113.7", "203.0.113.7"],
    ["not a made up first entry", "6.6.6.6, 203.0.113.7", "203.0.113.7"],
    [
      "not a made up chain",
      "1.1.1.1,2.2.2.2, junk, 203.0.113.7",
      "203.0.113.7",
    ],
  ])("is %s", async (_name, header, expected) => {
    const body = await (await get("/ip", { "x-forwarded-for": header })).json();
    expect(body).toEqual({ express: expected, raw: expected });
  });

  it("is the connecting address when there is no header", async () => {
    const body = (await (await get("/ip")).json()) as { raw: string };
    expect(body.raw).toBe("127.0.0.1");
  });
});

describe("the address given to the sign-in limit", () => {
  const header = "6.6.6.6, 203.0.113.7";

  it("is untouched while the switch is off", async () => {
    settings.authLimitIpEnabled = false;
    const res = await get("/api/auth/x", { "x-forwarded-for": header });
    expect(await res.text()).toBe(header);
  });

  it("is only the trusted entry when the switch is on", async () => {
    settings.authLimitIpEnabled = true;
    const res = await get("/api/auth/x", { "x-forwarded-for": header });
    expect(await res.text()).toBe("203.0.113.7");
  });
});

describe("the address check", () => {
  it("refuses without the secret", async () => {
    expect((await get("/address-check")).status).toBe(401);
  });

  it("reports the caller's own address and how long the chain was", async () => {
    const res = await get("/address-check", {
      "x-sweep-secret": settings.scheduledSweepSecret,
      "x-forwarded-for": "6.6.6.6, 2001:db8:1:2::5",
    });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(((await res.json()) as { data: unknown }).data).toEqual({
      address: "2001:db8:1:2::5",
      countedAs: "2001:db8:1:2::/64",
      rule: "direct",
      forwardedEntries: 2,
      trustedProxyHops: 1,
    });
  });

  it("does not exist when no secret is configured", async () => {
    const secret = settings.scheduledSweepSecret;
    settings.scheduledSweepSecret = "";
    expect((await get("/address-check")).status).toBe(404);
    settings.scheduledSweepSecret = secret;
  });
});
