// Limits for the child photo a visitor uploads. The browser crops the photo before upload (normally 1 to 5 MB);
// a phone original can reach 12 MB, so the cap leaves room for it.

/** The largest photo accepted, in bytes. */
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

/** The smallest file that can be a real photo, in bytes. Anything smaller is an empty or cut upload. */
export const MIN_PHOTO_BYTES = 1024;

/**
 * The most pixels (width times height) the image library will decode. A small file can claim a huge picture.
 * This is not checked when the photo is confirmed: a photo over this size in pixels but under the byte limit
 * is accepted there and fails later in the generation worker. That is accepted.
 */
export const MAX_PHOTO_PIXELS = 50_000_000;

/** How many leading bytes are read to recognise the file type. */
export const PHOTO_SIGNATURE_BYTES = 32;
