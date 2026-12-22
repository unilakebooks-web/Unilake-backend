// The browser may only read response headers the server lists as exposed. The site reads Retry-After on 429 and 503
// answers, so it must be listed on answers to our own site's address, through the real application.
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

describe("CORS exposed headers", () => {
  it("lets the website read Retry-After", async () => {
    const res = await fetch(base + "/api/public/nothing", {
      headers: { Origin: "https://www.unilakekids.com" },
    });
    expect(res.headers.get("access-control-expose-headers")).toBe(
      "Retry-After"
    );
  });

  it("shares nothing with an address that is not ours", async () => {
    const res = await fetch(base + "/api/public/nothing", {
      headers: { Origin: "https://evil.example" },
    });
    expect(res.headers.get("access-control-expose-headers")).toBeNull();
  });
});
