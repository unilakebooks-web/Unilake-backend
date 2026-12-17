import { describe, it, expect, vi, beforeEach } from "vitest";
import sharp from "sharp";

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
import {
  MAX_PHOTO_BYTES,
  MAX_PHOTO_PIXELS,
} from "../../src/config/photoUpload.js";

beforeEach(() => vi.clearAllMocks());

describe("acquirePhoto size check", () => {
  it("refuses an over-size object without downloading it", async () => {
    r2Mock.getObjectInfo.mockResolvedValue({
      contentLength: MAX_PHOTO_BYTES + 1,
    });
    await expect(
      acquirePhoto("big", "sessions/big/photo.jpg")
    ).rejects.toThrow();
    expect(r2Mock.downloadFileToBuffer).not.toHaveBeenCalled();
  });

  it("refuses a missing object", async () => {
    r2Mock.getObjectInfo.mockResolvedValue(null);
    await expect(
      acquirePhoto("gone", "sessions/gone/photo.jpg")
    ).rejects.toThrow();
    expect(r2Mock.downloadFileToBuffer).not.toHaveBeenCalled();
  });

  it("downloads an object within the limit", async () => {
    r2Mock.getObjectInfo.mockResolvedValue({ contentLength: 1000 });
    r2Mock.downloadFileToBuffer.mockResolvedValue(Buffer.from("x"));
    await expect(
      acquirePhoto("ok", "sessions/ok/photo.jpg")
    ).resolves.toBeDefined();
    releasePhoto("ok");
  });
});

describe("pixel limit", () => {
  it("makes sharp refuse a small file that claims too many pixels", async () => {
    const side = Math.ceil(Math.sqrt(MAX_PHOTO_PIXELS)) + 10;
    const bomb = await sharp({
      create: {
        width: side,
        height: side,
        channels: 3,
        background: { r: 0, g: 0, b: 0 },
      },
    })
      .png({ compressionLevel: 9 })
      .toBuffer();
    expect(bomb.length).toBeLessThan(MAX_PHOTO_BYTES);
    await expect(
      sharp(bomb, { limitInputPixels: MAX_PHOTO_PIXELS }).jpeg().toBuffer()
    ).rejects.toThrow();
  });
});
