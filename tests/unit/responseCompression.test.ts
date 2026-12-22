// The real application's compression step (src/app.ts): large text answers are compressed for callers that ask
// for it, small ones, already compressed types and callers that did not ask are not, and the ETag and the 304
// still work. The routers are replaced, so only the wiring in app.ts is under test.
import "../setup/env.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import http from "node:http";
import zlib from "node:zlib";
import type { AddressInfo } from "node:net";

vi.mock("../../src/lib/auth.js", () => ({
  auth: { handler: vi.fn(), api: { getSession: vi.fn() } },
}));
const empty = vi.hoisted(() => () => ({
  default: (_req: unknown, _res: unknown, next: () => void) => next(),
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
vi.mock("../../src/routes/admin.js", empty);
vi.mock("../../src/routes/user.js", empty);
vi.mock("../../src/routes/webhooks.js", empty);
vi.mock("../../src/routes/internal.js", empty);
vi.mock("../../src/routes/public.js", async () => {
  const { Router } = await import("express");
  const router = Router();
  const rows = Array.from({ length: 200 }, (_, i) => ({ id: i, title: `Comic number ${i}` }));
  router.get("/big", (_req, res) => {
    res.json({ success: true, data: rows });
  });
  router.get("/small", (_req, res) => {
    res.json({ success: true, data: [1] });
  });
  router.get("/image", (_req, res) => {
    res.type("image/png").send(Buffer.alloc(5000, 7));
  });
  return { default: router };
});

import app from "../../src/app.js";

let server: http.Server;
let port = 0;

beforeAll(async () => {
  server = express().use(app).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(() => {
  server.close();
});

// Raw http on purpose: fetch would unzip the body and hide the header.
function get(path: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, path: `/api/public${path}`, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
      })
      .on("error", reject);
  });
}

describe("response compression on the real app", () => {
  it("compresses a large JSON answer for a caller that accepts gzip", async () => {
    const plain = await get("/big");
    const zipped = await get("/big", { "accept-encoding": "gzip" });
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(zipped.headers["content-encoding"]).toBe("gzip");
    expect(zipped.body.length).toBeLessThan(plain.body.length / 3);
    expect(zlib.gunzipSync(zipped.body).equals(plain.body)).toBe(true);
  });

  it("marks the answer as varying by Accept-Encoding", async () => {
    expect((await get("/big", { "accept-encoding": "gzip" })).headers.vary).toMatch(/Accept-Encoding/i);
  });

  it("leaves a small answer alone", async () => {
    const res = await get("/small", { "accept-encoding": "gzip" });
    expect(res.headers["content-encoding"]).toBeUndefined();
  });

  it("leaves an image alone", async () => {
    const res = await get("/image", { "accept-encoding": "gzip" });
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.body.length).toBe(5000);
  });

  it("keeps the ETag and still answers a repeat visit with 304", async () => {
    const first = await get("/big", { "accept-encoding": "gzip" });
    const etag = first.headers.etag as string;
    expect(etag).toBeTruthy();
    const again = await get("/big", { "accept-encoding": "gzip", "if-none-match": etag });
    expect(again.status).toBe(304);
    expect(again.body.length).toBe(0);
  });
});
