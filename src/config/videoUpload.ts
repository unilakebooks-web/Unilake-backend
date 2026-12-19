// The largest video an admin screen may save. The screens check it too, but the upload goes
// straight to storage with an address that cannot fix a size, so the real check happens at save.
export const MAX_VIDEO_BYTES = 150 * 1024 * 1024;
