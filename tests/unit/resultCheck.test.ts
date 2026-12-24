// A face-swapped page that came back black, blank in the head area, or at the wrong size must never be
// stored. The images are built here with sharp, nothing is mocked but the logger.
import { beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";

const warn = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/logger.js", () => ({
  logger: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { assertUsableResult } from "../../src/jobs/workers/sd/resultCheck.js";

const W = 1536;
const H = 2048;
// The head: a rectangle where the mask is white.
const HEAD = { left: 500, top: 300, width: 400, height: 400 };

const solid = (width: number, height: number, rgb: [number, number, number]) =>
  sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: rgb[0], g: rgb[1], b: rgb[2] },
    },
  });

/** A page that looks like artwork: sky gradient, ground, a light speech bubble, noise from the stripes. */
async function page(
  brightness = 1,
  headRgb: [number, number, number] = [220, 170, 140]
) {
  const stripes = Buffer.alloc(W * H * 3);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 3;
      const v =
        (60 + Math.floor((y / H) * 120) + ((x >> 4) % 2) * 25) * brightness;
      stripes[i] = v;
      stripes[i + 1] = v * 0.9;
      stripes[i + 2] = v * 1.1;
    }
  return sharp(stripes, { raw: { width: W, height: H, channels: 3 } })
    .composite([
      {
        input: await solid(300, 200, [250, 250, 250]).png().toBuffer(),
        left: 100,
        top: 100,
      },
      {
        input: await solid(HEAD.width, HEAD.height, headRgb).png().toBuffer(),
        left: HEAD.left,
        top: HEAD.top,
      },
    ])
    .png()
    .toBuffer();
}

async function input(art: Buffer) {
  return {
    pageVersionId: "pv-1",
    artwork: await sharp(art).jpeg({ quality: 88 }).toBuffer(),
    mask: await solid(W, H, [0, 0, 0])
      .composite([
        {
          input: await solid(HEAD.width, HEAD.height, [255, 255, 255])
            .png()
            .toBuffer(),
          left: HEAD.left,
          top: HEAD.top,
        },
      ])
      .jpeg()
      .toBuffer(),
  };
}

const rejects = (promise: Promise<void>) =>
  expect(promise).rejects.toMatchObject({
    code: "RUNPOD_BAD_OUTPUT",
    statusCode: 502,
  });

beforeEach(() => warn.mockClear());

describe("assertUsableResult", () => {
  it("accepts a normal page of the size that was sent", async () => {
    const art = await page();
    await expect(
      assertUsableResult(art, await input(art))
    ).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it("accepts a dark night scene (page and head both dark)", async () => {
    const sent = await page(0.12, [30, 22, 18]);
    const result = await page(0.12, [26, 20, 16]);
    await expect(
      assertUsableResult(result, await input(sent))
    ).resolves.toBeUndefined();
  });

  it("accepts a page with a dark head area when the page sent was dark there too", async () => {
    const sent = await page(1, [20, 15, 12]);
    const result = await page(1, [8, 6, 5]);
    await expect(
      assertUsableResult(result, await input(sent))
    ).resolves.toBeUndefined();
  });

  it("rejects a solid black picture the size of the page", async () => {
    const art = await page();
    const black = await solid(W, H, [0, 0, 0]).png().toBuffer();
    await rejects(assertUsableResult(black, await input(art)));
  });

  it("rejects the known failure: a black 512x512 picture for a larger page", async () => {
    const art = await page();
    const black = await solid(512, 512, [0, 0, 0]).png().toBuffer();
    await rejects(assertUsableResult(black, await input(art)));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatchObject({
      pageVersionId: "pv-1",
      width: 512,
      height: 512,
      sentWidth: W,
      sentHeight: H,
    });
  });

  it("rejects a normal looking picture of the wrong size", async () => {
    const art = await page();
    const small = await sharp(art)
      .resize(512, 512, { fit: "fill" })
      .png()
      .toBuffer();
    await rejects(assertUsableResult(small, await input(art)));
  });

  it("rejects a page whose head area came back black while the page sent was lit there", async () => {
    const sent = await page();
    const result = await page(1, [0, 0, 0]);
    await rejects(assertUsableResult(result, await input(sent)));
    expect(warn.mock.calls[0]![0]).toMatchObject({
      pageVersionId: "pv-1",
      reason: "the head area is blank",
    });
  });

  it("rejects bytes that are not an image", async () => {
    const art = await page();
    await rejects(
      assertUsableResult(Buffer.from("not an image"), await input(art))
    );
  });

  it("never puts image bytes in the warning", async () => {
    const art = await page();
    const black = await solid(512, 512, [0, 0, 0]).png().toBuffer();
    await assertUsableResult(black, await input(art)).catch(() => {});
    for (const value of Object.values(
      warn.mock.calls[0]![0] as Record<string, unknown>
    ))
      expect(Buffer.isBuffer(value)).toBe(false);
  });
});
