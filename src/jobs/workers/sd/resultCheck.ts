import sharp from "sharp";
import { logger } from "../../../lib/logger.js";
import { AppError } from "../../../utils/errors.js";

/**
 * What a face-swapped page is checked against: the image and the head mask that were sent to RunPod.
 *
 * The workflow stitches the swapped head crop back into the page it was cut from, so the answer must have exactly
 * the size of the image sent (InpaintStitchImproved returns the original canvas, read in the node's source). The
 * face-swap node returns a black 512x512 picture when its safety check flags the image or its detector model
 * cannot be fetched on a fresh worker; the stitch then pastes a black patch over the head, so the page looks
 * normal everywhere else and only the head area shows the failure.
 */
export type ResultCheckInput = {
  pageVersionId: string;
  /** The page as sent to RunPod. */
  artwork: Buffer;
  /** The head mask as sent to RunPod (white where the face is painted). */
  mask: Buffer;
};

// The checks run on a copy this wide, so they cost a few milliseconds.
const CHECK_WIDTH = 256;

// A whole page this dark is blank: its mean over all channels and its brightest pixel are both tiny. A night
// scene still has lit windows, speech bubbles and text, so it stays far above both limits.
const BLANK_MEAN_BELOW = 3;
const BLANK_MAX_BELOW = 16;

// The head area is blank when it is almost black while the same area of the page sent was clearly lit. A scene that
// is dark in the original (a face in a dark room) fails the second condition and passes.
const HEAD_MASK_THRESHOLD = 128;
const HEAD_MIN_PIXELS = 64;
const HEAD_BLANK_MEAN_BELOW = 12;
const HEAD_BLANK_MAX_BELOW = 40;
const HEAD_INPUT_MEAN_ABOVE = 40;
const HEAD_BLANK_SHARE_OF_INPUT = 0.25;

async function grey(source: Buffer, width: number, height: number) {
  const { data } = await sharp(source)
    .resize(width, height, { fit: "fill", kernel: "nearest" })
    .removeAlpha()
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return data;
}

function reject(
  pageVersionId: string,
  reason: string,
  details: Record<string, unknown>
): never {
  logger.warn(
    { pageVersionId, reason, ...details },
    "[SD Worker] RunPod result rejected, the page is not stored"
  );
  throw new AppError(
    `RunPod returned an unusable image: ${reason}`,
    502,
    "RUNPOD_BAD_OUTPUT"
  );
}

/**
 * Throws RUNPOD_BAD_OUTPUT when the image RunPod returned cannot be a finished page: it does not decode, it is not
 * the size of the page sent, it is blank, or the head area is blank while the page sent had a lit one. Only
 * measured numbers are logged, never the image.
 */
export async function assertUsableResult(
  image: Buffer,
  input: ResultCheckInput
): Promise<void> {
  const { pageVersionId } = input;

  let width: number;
  let height: number;
  let mean: number;
  let max: number;
  try {
    const meta = await sharp(image).metadata();
    width = meta.width ?? 0;
    height = meta.height ?? 0;
    const small = await sharp(image)
      .resize(CHECK_WIDTH, undefined, {
        fit: "inside",
        withoutEnlargement: true,
      })
      .removeAlpha()
      .stats();
    mean =
      small.channels.reduce((sum, c) => sum + c.mean, 0) /
      small.channels.length;
    max = Math.max(...small.channels.map((c) => c.max));
  } catch (err) {
    return reject(pageVersionId, "the image does not decode", {
      error: (err as Error).message,
    });
  }

  const sent = await sharp(input.artwork).metadata();
  const sentWidth = sent.width ?? 0;
  const sentHeight = sent.height ?? 0;
  const measured = {
    width,
    height,
    mean: Math.round(mean * 100) / 100,
    sentWidth,
    sentHeight,
  };

  if (!width || !height)
    return reject(pageVersionId, "the image has no size", measured);

  if (width !== sentWidth || height !== sentHeight) {
    return reject(
      pageVersionId,
      "the size differs from the page sent",
      measured
    );
  }

  if (mean < BLANK_MEAN_BELOW && max < BLANK_MAX_BELOW) {
    return reject(pageVersionId, "the image is blank", measured);
  }

  const w = Math.min(CHECK_WIDTH, width);
  const h = Math.max(1, Math.round((height * w) / width));
  const [out, orig, mask] = await Promise.all([
    grey(image, w, h),
    grey(input.artwork, w, h),
    grey(input.mask, w, h),
  ]);
  let pixels = 0;
  let outSum = 0;
  let inSum = 0;
  let outMax = 0;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i]! < HEAD_MASK_THRESHOLD) continue;
    pixels++;
    outSum += out[i]!;
    inSum += orig[i]!;
    if (out[i]! > outMax) outMax = out[i]!;
  }
  if (pixels < HEAD_MIN_PIXELS) return;
  const headMean = outSum / pixels;
  const sentHeadMean = inSum / pixels;
  if (
    headMean < HEAD_BLANK_MEAN_BELOW &&
    outMax < HEAD_BLANK_MAX_BELOW &&
    sentHeadMean > HEAD_INPUT_MEAN_ABOVE &&
    headMean < sentHeadMean * HEAD_BLANK_SHARE_OF_INPUT
  ) {
    return reject(pageVersionId, "the head area is blank", {
      ...measured,
      headMean: Math.round(headMean * 100) / 100,
      sentHeadMean: Math.round(sentHeadMean * 100) / 100,
    });
  }
}
