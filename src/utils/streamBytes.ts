import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Writable } from "node:stream";

/** Size of each piece written to the response. */
export const STREAM_SLICE_BYTES = 1024 * 1024;

/**
 * Writes bytes to a response in slices with no Content-Length, so the reply goes out chunked.
 * Cloud Run limits a reply to 32 MiB only when it is neither chunked nor streamed. The slices are
 * views of the same memory (no copy), and the pipe waits for the client to keep up.
 *
 * Call it only after everything that can fail has been done: once the first slice is written the
 * status and headers are sent. A client that closes the tab mid-download ends the pipe quietly.
 */
export async function streamBytes(
  res: Writable,
  bytes: Uint8Array
): Promise<void> {
  function* slices() {
    for (let at = 0; at < bytes.length; at += STREAM_SLICE_BYTES) {
      yield bytes.subarray(at, at + STREAM_SLICE_BYTES);
    }
  }
  try {
    await pipeline(Readable.from(slices(), { objectMode: false }), res);
  } catch (error) {
    // The client went away; there is nobody left to answer.
    if (
      (error as NodeJS.ErrnoException).code === "ERR_STREAM_PREMATURE_CLOSE"
    ) {
      return;
    }
    throw error;
  }
}
