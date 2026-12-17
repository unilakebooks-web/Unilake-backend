// Which website addresses may change data, through the real application: a data-changing request from a page on
// another address is refused, while server-to-server calls (no Origin header) and our own addresses go through.
import "../setup/env.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";

vi.mock("../../src/jobs/queues.js", () => ({
  sdGenerationQueue: { addBulk: vi.fn(), getJob: vi.fn() },
  shiprocketQueue: { add: vi.fn() },
  pdfCompilationQueue: { add: vi.fn() },
}));
vi.mock("../../src/lib/auth.js", () => ({
  auth: {
    handler: vi.fn(async () => new Response(null, { status: 404 })),
    api: { getSession: vi.fn(async () => null) },
  },
}));

import app from "../../src/app.js";

let server: http.Server;
let base: string;

beforeAll(async () => {
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const send = (method: string, path: string, origin?: string) =>
  fetch(base + path, { method, headers: origin ? { Origin: origin } : {} });

describe("data-changing requests from other addresses", () => {
  it("refuses a post from an address that is not ours, in the usual error shape", async () => {
    const res = await send(
      "POST",
      "/api/public/nothing",
      "https://evil.example"
    );
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe("ORIGIN_NOT_ALLOWED");
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("refuses look-alike preview addresses and the null origin", async () => {
    for (const origin of [
      "https://unilake-frontend-abc123.vercel.app",
      "null",
    ]) {
      expect((await send("POST", "/api/public/nothing", origin)).status).toBe(
        403
      );
    }
  });

  it("refuses other verbs too, also on the login and callback routes", async () => {
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      expect(
        (await send(method, "/api/public/nothing", "https://evil.example"))
          .status
      ).toBe(403);
    }
    expect(
      (await send("POST", "/api/auth/sign-out", "https://evil.example")).status
    ).toBe(403);
    expect(
      (await send("POST", "/api/webhooks/razorpay", "https://evil.example"))
        .status
    ).toBe(403);
  });

  it("lets our own address through to the route", async () => {
    const res = await send(
      "POST",
      "/api/public/nothing",
      "http://localhost:3000"
    );
    expect(res.status).not.toBe(403);
  });

  it("does not stop a call without an Origin header, such as a payment callback", async () => {
    const res = await send("POST", "/api/webhooks/razorpay");
    expect(res.status).not.toBe(403);
  });
});

describe("reads from other addresses", () => {
  it("are answered without cross-site headers, so the browser keeps the reply from the page", async () => {
    const res = await send("GET", "/health", "https://evil.example");
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("get the cross-site headers when the address is ours", async () => {
    const res = await send("GET", "/health", "http://localhost:3000");
    expect(res.headers.get("access-control-allow-origin")).toBe(
      "http://localhost:3000"
    );
    expect(res.headers.get("access-control-allow-credentials")).toBe("true");
  });
});
