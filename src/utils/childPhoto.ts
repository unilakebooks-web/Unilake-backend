import sharp from "sharp";
import { MAX_PHOTO_PIXELS } from "../config/photoUpload.js";

/**
 * Starts decoding the child photo with a cap on the pixel count, so a small file that claims a huge picture
 * is refused instead of exhausting memory.
 */
export function decodeChildPhoto(buffer: Buffer) {
  return sharp(buffer, { limitInputPixels: MAX_PHOTO_PIXELS });
}
