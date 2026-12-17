// What a caller gets back, through the real application, when the request itself is malformed: a refusal
// with the right 4xx status and code, a warning in the log that carries no request content, and a plain 500
// (logged as an error) only for a real server fault.
import "../setup/env.js";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";

vi.mock("../../src/lib/logger.js", () => ({
  logger: {
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    child: vi.fn(),
  },
}));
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
import { errorHandler } from "../../src/middlewares/errorHandler.js";
import { logger } from "../../src/lib/logger.js";

const log = logger as unknown as {
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
};

const EMAIL = "someone.private@example.com";

// A small app with the real error handler and two routes that fail the way a real server fault does.
const faultApp = express();
faultApp.get("/boom", () => {
  throw new Error(`database said no for ${EMAIL}`);
});
faultApp.get("/upstream", () => {
  throw { statusCode: 401, message: "upstream refused" };
});
faultApp.use(errorHandler);

let server: http.Server;
let faultServer: http.Server;
let base: string;
let faultBase: string;

const listen = async (handler: http.RequestListener) => {
  const s = http.createServer(handler);
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  return { s, url: `http://127.0.0.1:${(s.address() as AddressInfo).port}` };
};

beforeAll(async () => {
  const main = await listen(app);
  server = main.s;
  base = main.url;
  const fault = await listen(faultApp);
  faultServer = fault.s;
  faultBase = fault.url;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise<void>((resolve) => faultServer.close(() => resolve()));
});

beforeEach(() => {
  log.warn.mockClear();
  log.error.mockClear();
});

const postJson = (body: string, headers: Record<string, string> = {}) =>
  fetch(base + "/api/public/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body,
  });

const expectNoEmailLogged = () => {
  const everything = JSON.stringify([
    ...log.warn.mock.calls,
    ...log.error.mock.calls,
  ]);
  expect(everything).not.toContain("example.com");
  expect(everything).not.toContain("someone.private");
};

describe("a caller's mistake", () => {
  it("answers 400 for a malformed percent-encoded path, logging only the kind and status", async () => {
    const res = await fetch(base + "/api/public/sessions/%E0%A4%A");
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error.code).toBe("BAD_REQUEST");
    expect(log.error).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]?.[0]).toEqual({
      errType: "URIError",
      status: 400,
    });
  });

  it("answers 400 for a body that is not valid JSON, without logging what was sent", async () => {
    const res = await postJson(`{"email": "${EMAIL}", oops`);
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("INVALID_JSON");
    expect(log.error).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(Object.keys(log.warn.mock.calls[0]?.[0]).sort()).toEqual([
      "errType",
      "status",
    ]);
    expectNoEmailLogged();
  });

  it("answers 413 for a body over the default limit", async () => {
    const res = await postJson(
      JSON.stringify({ email: EMAIL, filler: "x".repeat(150 * 1024) })
    );
    expect(res.status).toBe(413);
    expect((await res.json()).error.code).toBe("PAYLOAD_TOO_LARGE");
    expect(log.error).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expectNoEmailLogged();
  });

  it("answers 415 for an unsupported Content-Encoding", async () => {
    const res = await postJson(JSON.stringify({ email: EMAIL }), {
      "Content-Encoding": "weird",
    });
    expect(res.status).toBe(415);
    expect((await res.json()).error.code).toBe("UNSUPPORTED_MEDIA_TYPE");
    expect(log.error).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]?.[0]).toEqual({
      errType: "UnsupportedMediaTypeError",
      status: 415,
    });
    expectNoEmailLogged();
  });

  it("answers 415 for an unsupported charset", async () => {
    const res = await postJson(JSON.stringify({ email: EMAIL }), {
      "Content-Type": "application/json; charset=iso-8859-1",
    });
    expect(res.status).toBe(415);
    expect((await res.json()).error.code).toBe("UNSUPPORTED_MEDIA_TYPE");
    expect(log.error).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expectNoEmailLogged();
  });
});

describe("a real server fault", () => {
  it("answers 500 with a generic message and logs an error", async () => {
    const res = await fetch(faultBase + "/boom");
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error.code).toBe("INTERNAL_SERVER_ERROR");
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("still answers 500 for a plain object with a 401 status, as a payment provider's SDK throws", async () => {
    const res = await fetch(faultBase + "/upstream");
    expect(res.status).toBe(500);
    expect((await res.json()).error.code).toBe("INTERNAL_SERVER_ERROR");
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.warn).not.toHaveBeenCalled();
  });
});
