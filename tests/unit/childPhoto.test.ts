import { describe, it, expect } from "vitest";
import sharp from "sharp";
import { decodeChildPhoto } from "../../src/utils/childPhoto.js";

const solidPng = (side: number) =>
  sharp({
    create: {
      width: side,
      height: side,
      channels: 3,
      background: { r: 0, g: 0, b: 0 },
    },
    // Lifted only to build the fixture; the helper under test keeps its own limit.
    limitInputPixels: false,
  })
    .png({ compressionLevel: 9 })
    .toBuffer();

describe("decodeChildPhoto", () => {
  it("refuses a small file that claims 20000 x 20000 pixels", async () => {
    const bomb = await solidPng(20000);
    expect(bomb.length).toBeLessThan(10 * 1024 * 1024);
    await expect(decodeChildPhoto(bomb).jpeg().toBuffer()).rejects.toThrow();
  });

  it("decodes a normal image", async () => {
    const ok = await solidPng(200);
    const out = await decodeChildPhoto(ok).jpeg().toBuffer();
    expect(out.length).toBeGreaterThan(0);
  });
});
