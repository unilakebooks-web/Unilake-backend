import { describe, it, expect, vi, beforeEach } from "vitest";
import { errorHandler } from "../../src/middlewares/errorHandler.js";
import { logger } from "../../src/lib/logger.js";
import { NotFoundError } from "../../src/utils/errors.js";

vi.mock("../../src/lib/logger.js", () => ({
  logger: { warn: vi.fn(), error: vi.fn() },
}));
const loggerMock = logger as unknown as { warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
beforeEach(() => {
  loggerMock.warn.mockClear();
  loggerMock.error.mockClear();
});

function run(err: Error & { type?: string }) {
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  errorHandler(
    err,
    { method: "POST", originalUrl: "/x" } as never,
    { status } as never,
    vi.fn()
  );
  return { status, json };
}

describe("errorHandler for a bad request body", () => {
  it("answers 400 for invalid JSON", () => {
    const { status, json } = run(
      Object.assign(new SyntaxError("Unexpected token"), {
        type: "entity.parse.failed",
      })
    );
    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({
      success: false,
      error: {
        code: "INVALID_JSON",
        message: "The request body is not valid JSON.",
      },
    });
  });

  it("answers 413 for a body that is too large", () => {
    const { status, json } = run(
      Object.assign(new Error("request entity too large"), {
        type: "entity.too.large",
      })
    );
    expect(status).toHaveBeenCalledWith(413);
    expect(json.mock.calls[0]![0].error.code).toBe("PAYLOAD_TOO_LARGE");
  });

  it("still answers 500 for any other error", () => {
    const { status } = run(new Error("boom"));
    expect(status).toHaveBeenCalledWith(500);
  });
});

describe("errorHandler for other caller mistakes", () => {
  it("answers 400 for a malformed address", () => {
    const { status, json } = run(
      Object.assign(new URIError("Failed to decode param '%E0%A4%A'"), { status: 400 })
    );
    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({
      success: false,
      error: { code: "BAD_REQUEST", message: "The request could not be processed." },
    });
  });

  it("does not echo the library message back", () => {
    const { json } = run(Object.assign(new Error("secret detail"), { status: 400 }));
    expect(JSON.stringify(json.mock.calls[0]![0])).not.toContain("secret detail");
  });

  it("answers 415 for an unsupported charset or encoding", () => {
    for (const type of ["charset.unsupported", "encoding.unsupported"]) {
      const { status, json } = run(Object.assign(new Error("x"), { status: 415, statusCode: 415, type }));
      expect(status).toHaveBeenCalledWith(415);
      expect(json.mock.calls[0]![0].error.code).toBe("UNSUPPORTED_MEDIA_TYPE");
    }
  });

  it("answers 400 for an aborted request", () => {
    const { status } = run(Object.assign(new Error("request aborted"), { status: 400, type: "request.aborted" }));
    expect(status).toHaveBeenCalledWith(400);
  });

  it("does not turn a 5xx status on a library error into a refusal", () => {
    const { status, json } = run(Object.assign(new Error("db down"), { status: 503 }));
    expect(status).toHaveBeenCalledWith(500);
    expect(json.mock.calls[0]![0].error.message).toBe("An unexpected error occurred on the server.");
  });

  it("does not treat a plain object with a status as a caller mistake", () => {
    const { status, json } = run({ statusCode: 401, error: { description: "bad key" } } as never);
    expect(status).toHaveBeenCalledWith(500);
    expect(json.mock.calls[0]![0].error.code).toBe("INTERNAL_SERVER_ERROR");
    expect(loggerMock.error).toHaveBeenCalledTimes(1);
    expect(loggerMock.warn).not.toHaveBeenCalled();
  });

  it("treats a real Error with a 4xx status as a caller mistake and logs a warning", () => {
    const { status } = run(Object.assign(new Error("bad"), { status: 400 }));
    expect(status).toHaveBeenCalledWith(400);
    expect(loggerMock.warn).toHaveBeenCalledTimes(1);
    expect(loggerMock.error).not.toHaveBeenCalled();
  });

  it("keeps the status and code of an application error", () => {
    const { status, json } = run(new NotFoundError("Order not found"));
    expect(status).toHaveBeenCalledWith(404);
    expect(json.mock.calls[0]![0].error.message).toBe("Order not found");
  });
});
