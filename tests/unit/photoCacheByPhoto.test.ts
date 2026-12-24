import { describe, it, expect, vi, beforeEach } from "vitest";

const r2Mock = vi.hoisted(() => ({
  getObjectInfo: vi.fn(),
  downloadFileToBuffer: vi.fn(),
}));
vi.mock("../../src/lib/r2.js", () => r2Mock);
vi.mock("../../src/lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  acquirePhoto,
  releasePhoto,
} from "../../src/jobs/workers/sd/photoCache.js";

const jpeg = (marker: number) =>
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, marker]);

beforeEach(() => {
  vi.clearAllMocks();
  r2Mock.getObjectInfo.mockResolvedValue({ contentLength: 1000 });
});

describe("photo cache after the customer changes the photo", () => {
  it("gives a job of the same book the NEW photo while an earlier job still holds the old one", async () => {
    r2Mock.downloadFileToBuffer.mockImplementation(
      async (_bucket: string, key: string) =>
        key.endsWith("old.jpg") ? jpeg(1) : jpeg(2)
    );

    const oldBytes = await acquirePhoto("book", "sessions/book/old.jpg");
    // The old job has not released yet: the entry is still there.
    const newBytes = await acquirePhoto("book", "sessions/book/new.jpg");

    expect(oldBytes[8]).toBe(1);
    expect(newBytes[8]).toBe(2);
    expect(r2Mock.downloadFileToBuffer).toHaveBeenCalledTimes(2);

    releasePhoto("book", "sessions/book/old.jpg");
    releasePhoto("book", "sessions/book/new.jpg");
  });

  it("still shares one download between jobs that use the same photo", async () => {
    r2Mock.downloadFileToBuffer.mockResolvedValue(jpeg(3));
    await acquirePhoto("same", "sessions/same/p.jpg");
    await acquirePhoto("same", "sessions/same/p.jpg");
    expect(r2Mock.downloadFileToBuffer).toHaveBeenCalledTimes(1);
    releasePhoto("same", "sessions/same/p.jpg");
    releasePhoto("same", "sessions/same/p.jpg");
  });

  it("releases only the entry of the photo it names", async () => {
    r2Mock.downloadFileToBuffer.mockResolvedValue(jpeg(4));
    await acquirePhoto("rel", "sessions/rel/a.jpg");
    await acquirePhoto("rel", "sessions/rel/b.jpg");
    releasePhoto("rel", "sessions/rel/a.jpg");

    // b is still cached (no second download); a is gone (downloaded again).
    await acquirePhoto("rel", "sessions/rel/b.jpg");
    expect(r2Mock.downloadFileToBuffer).toHaveBeenCalledTimes(2);
    await acquirePhoto("rel", "sessions/rel/a.jpg");
    expect(r2Mock.downloadFileToBuffer).toHaveBeenCalledTimes(3);

    releasePhoto("rel", "sessions/rel/a.jpg");
    releasePhoto("rel", "sessions/rel/b.jpg");
    releasePhoto("rel", "sessions/rel/b.jpg");
  });
});
