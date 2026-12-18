// The real application's admin mount (src/app.ts): an admin change must empty the public cache. The guard,
// the activity log and the routers are replaced, so only the wiring in app.ts is under test.
import "../setup/env.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";

const admin = vi.hoisted(() => ({
  handle: (_req: unknown, res: { end: () => void }) => {
    res.end();
  },
}));

vi.mock("../../src/lib/auth.js", () => ({
  auth: { handler: vi.fn(), api: { getSession: vi.fn() } },
}));
vi.mock("../../src/middlewares/requireStaff.js", () => ({
  requireStaff: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../src/middlewares/staffActivityLog.js", () => ({
  staffActivityLog: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../src/middlewares/requireLoggedIn.js", () => ({
  requireLoggedIn: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../src/routes/admin.js", () => ({
  default: (req: unknown, res: { end: () => void }) => admin.handle(req, res),
}));
const empty = vi.hoisted(() => () => ({
  default: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../src/routes/public.js", empty);
vi.mock("../../src/routes/user.js", empty);
vi.mock("../../src/routes/webhooks.js", empty);
vi.mock("../../src/routes/internal.js", empty);

import app from "../../src/app.js";
import { publicCache } from "../../src/utils/publicCache.js";

let server: http.Server;
let url = "";

beforeAll(async () => {
  server = express().use(app).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin/x`;
});

afterAll(() => {
  server.close();
});

const keep = () => publicCache.get("k", async () => "kept");

describe("the public cache on the real admin mount", () => {
  it("is emptied before the change is handled and again after the answer", async () => {
    await keep();
    let sizeAtHandler = -1;
    admin.handle = (_req, res) => {
      sizeAtHandler = publicCache.size();
      // A visitor reading while the change is still being saved.
      void keep().then(() => res.end());
    };
    await fetch(url, { method: "PATCH" });
    expect(sizeAtHandler).toBe(0);
    await vi.waitFor(() => expect(publicCache.size()).toBe(0));
  });

  it("is emptied again when the admin's request is dropped", async () => {
    let reached = false;
    admin.handle = () => {
      void keep().then(() => (reached = true));
    };
    const request = http.request(url, { method: "DELETE" });
    request.on("error", () => {});
    request.end();
    await vi.waitFor(() => expect(reached).toBe(true));
    expect(publicCache.size()).toBe(1);
    request.destroy();
    await vi.waitFor(() => expect(publicCache.size()).toBe(0));
  });
});
