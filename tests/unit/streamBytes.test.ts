import { describe, expect, it } from "vitest";
import { Writable } from "node:stream";
import {
  STREAM_SLICE_BYTES,
  streamBytes,
} from "../../src/utils/streamBytes.js";
import { MAX_SAMPLE_PDF_BYTES } from "../../src/config/sample.js";

function sink() {
  const chunks: Buffer[] = [];
  const out = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
  });
  return { out, chunks };
}

describe("streamBytes", () => {
  it("sends every byte, in slices no larger than the slice size", async () => {
    const bytes = new Uint8Array(STREAM_SLICE_BYTES * 2 + 123).map(
      (_, i) => i % 251
    );
    const { out, chunks } = sink();
    await streamBytes(out, bytes);
    expect(chunks.length).toBe(3);
    expect(Math.max(...chunks.map((c) => c.length))).toBeLessThanOrEqual(
      STREAM_SLICE_BYTES
    );
    expect(Buffer.concat(chunks).equals(Buffer.from(bytes))).toBe(true);
  });

  it("sends nothing for an empty input and still finishes", async () => {
    const { out, chunks } = sink();
    await streamBytes(out, new Uint8Array(0));
    expect(chunks.length).toBe(0);
    expect(out.writableEnded).toBe(true);
  });

  it("sends a PDF just over the old 25 MB limit and one of exactly the new cap", async () => {
    for (const size of [26 * 1024 * 1024, MAX_SAMPLE_PDF_BYTES]) {
      const { out, chunks } = sink();
      await streamBytes(out, new Uint8Array(size));
      expect(chunks.reduce((n, c) => n + c.length, 0)).toBe(size);
    }
  });

  it("ends quietly when the client closes the connection mid-download", async () => {
    const out = new Writable({
      write(_chunk, _enc, cb) {
        out.destroy();
        cb();
      },
    });
    await expect(
      streamBytes(out, new Uint8Array(STREAM_SLICE_BYTES * 3))
    ).resolves.toBeUndefined();
  });

  it("raises other write errors", async () => {
    const out = new Writable({
      write(_chunk, _enc, cb) {
        cb(new Error("disk full"));
      },
    });
    await expect(streamBytes(out, new Uint8Array(10))).rejects.toThrow(
      "disk full"
    );
  });
});

describe("sample PDF cap", () => {
  it("is above the old 25 MB and at or above 64 MiB", () => {
    expect(MAX_SAMPLE_PDF_BYTES).toBeGreaterThanOrEqual(64 * 1024 * 1024);
  });
});
