import { beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";

const r2 = vi.hoisted(() => ({
  deleteFile: vi.fn(),
  downloadFileToBuffer: vi.fn(),
  uploadFile: vi.fn(),
  getPublicUrl: (key: string) => `https://files.test/${key}`,
}));
vi.mock("../../src/lib/r2.js", () => r2);

const { optimiseNewUpload, saveOptimised } =
  await import("../../src/services/imageUpload.service.js");

const RAW = "blogs/0b6f7c1e-2a3d-4b5c-8d9e-0f1a2b3c4d5e-cover.png";

const picture = (width: number, height: number) =>
  sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 1, g: 2, b: 3, alpha: 0.5 },
    },
  })
    .png()
    .toBuffer();

describe("optimising an image that arrives at save time", () => {
  beforeEach(() => vi.clearAllMocks());

  it("leaves a key that is not a fresh upload, or the picture the row already shows", async () => {
    expect(await optimiseNewUpload(undefined, "blogs")).toBeNull();
    expect(await optimiseNewUpload(null, "blogs")).toBeNull();
    expect(await optimiseNewUpload("blogs/c1.webp", "blogs")).toBeNull();
    expect(
      await optimiseNewUpload(
        "blogs/0b6f7c1e-2a3d-4b5c-8d9e-0f1a2b3c4d5e.webp",
        "blogs"
      )
    ).toBeNull();
    expect(await optimiseNewUpload(RAW, "flags")).toBeNull();
    expect(
      await optimiseNewUpload(RAW, "blogs", `https://files.test/${RAW}`)
    ).toBeNull();
    expect(r2.downloadFileToBuffer).not.toHaveBeenCalled();
  });

  it("writes a WebP capped at the asked edge and keeps transparency", async () => {
    r2.downloadFileToBuffer.mockResolvedValue(await picture(2000, 1000));
    const image = await optimiseNewUpload(RAW, "blogs", null, 1600);

    expect(image?.originalKey).toBe(RAW);
    expect(image?.key).toMatch(/^blogs\/[0-9a-f-]{36}\.webp$/);
    const written = await sharp(
      r2.uploadFile.mock.calls[0]![2] as Buffer
    ).metadata();
    expect([
      written.format,
      written.width,
      written.height,
      written.hasAlpha,
    ]).toEqual(["webp", 1600, 800, true]);
  });

  it("deletes the raw upload after a save, and the new file after a failed one", async () => {
    const image = { key: "blogs/new.webp", originalKey: RAW };

    await expect(saveOptimised(image, Promise.resolve("row"))).resolves.toBe(
      "row"
    );
    expect(r2.deleteFile.mock.calls).toEqual([["public", RAW]]);

    r2.deleteFile.mockClear();
    await expect(
      saveOptimised(image, Promise.reject(new Error("no")))
    ).rejects.toThrow("no");
    expect(r2.deleteFile.mock.calls).toEqual([["public", "blogs/new.webp"]]);
  });
});
