import { describe, it, expect } from "vitest";
import {
  detectPhotoKind,
  photoKindFromKey,
} from "../../src/utils/imageSignature.js";

const webp = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.from([1, 2, 3, 4]),
  Buffer.from("WEBPVP8 "),
]);
const png = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13,
]);
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46]);

describe("detectPhotoKind", () => {
  it("accepts real JPEG, PNG and WebP starts", () => {
    expect(detectPhotoKind(jpeg)).toBe("jpeg");
    expect(detectPhotoKind(png)).toBe("png");
    expect(detectPhotoKind(webp)).toBe("webp");
  });

  it("refuses SVG, HTML, GIF, HEIC, noise and short input", () => {
    expect(
      detectPhotoKind(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"))
    ).toBeNull();
    expect(detectPhotoKind(Buffer.from("<!DOCTYPE html><html>"))).toBeNull();
    expect(detectPhotoKind(Buffer.from("GIF89a......."))).toBeNull();
    expect(
      detectPhotoKind(
        Buffer.from([
          0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63,
        ])
      )
    ).toBeNull();
    expect(
      detectPhotoKind(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]))
    ).toBeNull();
    expect(detectPhotoKind(jpeg.subarray(0, 2))).toBeNull();
    expect(detectPhotoKind(webp.subarray(0, 11))).toBeNull();
    expect(detectPhotoKind(Buffer.alloc(0))).toBeNull();
  });

  it("refuses a RIFF file that is not WebP", () => {
    const wav = Buffer.concat([
      Buffer.from("RIFF"),
      Buffer.from([1, 2, 3, 4]),
      Buffer.from("WAVEfmt "),
    ]);
    expect(detectPhotoKind(wav)).toBeNull();
  });
});

describe("photoKindFromKey", () => {
  it("maps the extensions we sign for", () => {
    expect(photoKindFromKey("sessions/a/photo-1.jpg")).toBe("jpeg");
    expect(photoKindFromKey("sessions/a/photo-1.JPEG")).toBe("jpeg");
    expect(photoKindFromKey("sessions/a/photo-1.png")).toBe("png");
    expect(photoKindFromKey("sessions/a/photo-1.webp")).toBe("webp");
  });

  it("returns null for anything else", () => {
    expect(photoKindFromKey("sessions/a/photo-1.svg")).toBeNull();
    expect(photoKindFromKey("sessions/a/photo-1")).toBeNull();
  });
});
