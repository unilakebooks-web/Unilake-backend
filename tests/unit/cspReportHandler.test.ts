import { describe, it, expect, vi, beforeEach } from "vitest";

const log = vi.hoisted(() => ({ warn: vi.fn() }));
const limiter = vi.hoisted(() => ({ hitLimit: vi.fn() }));

vi.mock("../../src/lib/logger.js", () => ({ logger: log }));
vi.mock("../../src/utils/usageLimiter.js", () => ({ hitLimit: limiter.hitLimit }));

import { receiveCspReportHandler } from "../../src/controllers/cspReport.controller.js";

const body = {
  "csp-report": {
    "document-uri": "https://www.unilakekids.com/blog/post?x=1",
    "effective-directive": "img-src",
    "blocked-uri": "https://example.org/a.png?x=1",
    disposition: "report",
  },
};

async function send(payload: unknown, userAgent = "Mozilla/5.0 Firefox/130.0") {
  const res = { status: vi.fn().mockReturnThis(), end: vi.fn() };
  const next = vi.fn();
  receiveCspReportHandler({ body: payload, headers: { "user-agent": userAgent } } as never, res as never, next);
  await vi.waitFor(() => expect(res.end.mock.calls.length + next.mock.calls.length).toBeGreaterThan(0));
  return { res, next };
}

describe("receiveCspReportHandler", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    limiter.hitLimit.mockResolvedValue({ allowed: true, retryAfterSeconds: 0 });
  });

  it("logs one warning with only the safe fields and answers 204", async () => {
    const { res } = await send(body);
    expect(res.status).toHaveBeenCalledWith(204);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      { directive: "img-src", blockedHost: "example.org", documentPath: "/blog/post", disposition: "report", browser: "firefox" },
      "Content policy violation report"
    );
  });

  it("answers 204 and logs nothing for a report with nothing useful", async () => {
    const { res } = await send({ hello: "world" });
    expect(res.status).toHaveBeenCalledWith(204);
    expect(log.warn).not.toHaveBeenCalled();
    expect(limiter.hitLimit).not.toHaveBeenCalled();
  });

  it("counts the same violation and the day, with the configured limits", async () => {
    await send(body);
    expect(limiter.hitLimit.mock.calls.map((c) => [c[0], c[2], c[3]])).toEqual([
      ["cspReportSame", 5, 3600],
      ["cspReportDay", 2000, 86400],
    ]);
  });

  it("does not log a violation that was already logged too often this hour", async () => {
    limiter.hitLimit.mockResolvedValueOnce({ allowed: false, retryAfterSeconds: 100 });
    const { res } = await send(body);
    expect(res.status).toHaveBeenCalledWith(204);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("stops logging for the day once the daily cap is reached", async () => {
    limiter.hitLimit
      .mockResolvedValueOnce({ allowed: true, retryAfterSeconds: 0 })
      .mockResolvedValueOnce({ allowed: false, retryAfterSeconds: 100 });
    const { res } = await send(body);
    expect(res.status).toHaveBeenCalledWith(204);
    expect(log.warn).not.toHaveBeenCalled();
  });
});
