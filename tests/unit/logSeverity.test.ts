import { describe, it, expect, vi } from "vitest";
import { Writable } from "node:stream";
import pino from "pino";

vi.mock("../../src/config/env.js", () => ({ config: { nodeEnv: "test" } }));

// Records the options the real logger hands to pino, so a test can prove the
// severity mapping is what the logger actually uses.
const pinoOptions = vi.hoisted(() => ({ seen: undefined as any }));
vi.mock("pino", async (importOriginal) => {
  const real = (await importOriginal()) as { default: any };
  const wrapped = ((opts: object, ...rest: unknown[]) => {
    pinoOptions.seen = opts;
    return real.default(opts, ...rest);
  }) as any;
  return { default: wrapped };
});

import {
  logRedaction,
  logger,
  severityFormatter,
} from "../../src/lib/logger.js";

function logAt(level: string): Record<string, unknown> {
  let out = "";
  const sink = new Writable({
    write(chunk, _enc, cb) {
      out += chunk.toString();
      cb();
    },
  });
  const log = pino(
    { level: "trace", redact: logRedaction, formatters: severityFormatter },
    sink
  ) as any;
  log[level]({ jobId: "j1" }, "a line");
  return JSON.parse(out);
}

describe("log severity for Google Cloud Logging", () => {
  it("is the setting the real logger is created with", () => {
    expect(logger).toBeDefined();
    expect(pinoOptions.seen.formatters).toBe(severityFormatter);
  });

  it.each([
    ["trace", "DEBUG"],
    ["debug", "DEBUG"],
    ["info", "INFO"],
    ["warn", "WARNING"],
    ["error", "ERROR"],
    ["fatal", "CRITICAL"],
  ])("writes %s lines as %s", (level, severity) => {
    expect(logAt(level).severity).toBe(severity);
  });

  it("keeps the text in msg, the numeric level and the other fields", () => {
    const line = logAt("error");
    expect(line.msg).toBe("a line");
    expect(line.level).toBe(50);
    expect(line.jobId).toBe("j1");
  });

  it("falls back to the default severity for an unknown level name", () => {
    expect(severityFormatter.level("custom", 35).severity).toBe("DEFAULT");
  });
});
