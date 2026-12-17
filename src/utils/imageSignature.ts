export type PhotoKind = "jpeg" | "png" | "webp";

const PNG_START = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const startsWith = (
  bytes: Uint8Array,
  expected: number[],
  offset = 0
): boolean =>
  bytes.length >= offset + expected.length &&
  expected.every((value, index) => bytes[offset + index] === value);

/** Recognises JPEG, PNG and WebP from the first bytes of a file. Anything else (SVG, HTML, GIF, HEIC, noise) is null. */
export const detectPhotoKind = (bytes: Uint8Array): PhotoKind | null => {
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "jpeg";
  if (startsWith(bytes, PNG_START)) return "png";
  // "RIFF", four size bytes, then "WEBP".
  if (
    startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)
  ) {
    return "webp";
  }
  return null;
};

/** The file type a key's extension promises, or null when the extension is not one we sign for. */
export const photoKindFromKey = (key: string): PhotoKind | null => {
  const extension = key.split(".").pop()?.toLowerCase();
  if (extension === "jpg" || extension === "jpeg") return "jpeg";
  if (extension === "png") return "png";
  if (extension === "webp") return "webp";
  return null;
};
