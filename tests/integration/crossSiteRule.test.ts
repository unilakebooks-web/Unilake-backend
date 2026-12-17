// Requests that a browser marks as sent from another website, through the real application. They are refused when
// they change data, and when they read under the admin routes. Our own site (same-site), typed addresses and callers
// that send no such header are untouched.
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

const send = (
  method: string,
  path: string,
  headers: Record<string, string> = {}
) => fetch(base + path, { method, headers });

describe("cross-site data-changing requests", () => {
  it("refuses a post marked cross-site, even with no Origin header, in the usual error shape", async () => {
    const res = await send("POST", "/api/admin/orders/x/retry-shiprocket", {
      "Sec-Fetch-Site": "cross-site",
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe("CROSS_SITE_REQUEST");
  });

  it("refuses every changing verb, on admin, user and public routes", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      for (const path of ["/api/admin/x", "/api/user/x", "/api/public/x"]) {
        expect(
          (await send(method, path, { "Sec-Fetch-Site": "cross-site" })).status
        ).toBe(403);
      }
    }
  });

  it("lets through same-site, same-origin, typed addresses and no header", async () => {
    for (const value of ["same-site", "same-origin", "none"]) {
      const res = await send("POST", "/api/public/nothing", {
        "Sec-Fetch-Site": value,
      });
      expect(res.status).not.toBe(403);
    }
    expect((await send("POST", "/api/public/nothing")).status).not.toBe(403);
    expect((await send("POST", "/api/webhooks/razorpay")).status).not.toBe(403);
  });

  it("lets our own address through even when marked same-site", async () => {
    const res = await send("POST", "/api/public/nothing", {
      Origin: "http://localhost:3000",
      "Sec-Fetch-Site": "same-site",
    });
    expect(res.status).not.toBe(403);
  });
});

describe("cross-site reads", () => {
  it("are refused under the admin routes only", async () => {
    const label = await send("GET", "/api/admin/orders/x/label", {
      "Sec-Fetch-Site": "cross-site",
    });
    expect(label.status).toBe(403);
    expect((await label.json()).error.code).toBe("CROSS_SITE_REQUEST");
  });

  it("are refused whatever the letter case of the admin path", async () => {
    for (const path of ["/API/ADMIN/orders/x", "/Api/admin"]) {
      const res = await send("GET", path, { "Sec-Fetch-Site": "cross-site" });
      expect(res.status).toBe(403);
    }
  });

  it("are not refused elsewhere", async () => {
    const res = await send("GET", "/health", {
      "Sec-Fetch-Site": "cross-site",
    });
    expect(res.status).toBe(200);
  });

  it("from our own site still reach the admin routes", async () => {
    const res = await send("GET", "/api/admin/orders/x/label", {
      "Sec-Fetch-Site": "same-site",
    });
    expect(res.status).not.toBe(403);
  });
});
