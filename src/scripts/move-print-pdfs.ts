/**
 * One-off move: copy the print-ready PDFs from the public R2 bucket to the private one, then remove the public copies.
 *
 * WHY THIS EXISTS
 * Print PDFs used to be uploaded to the public bucket, where the address never expires. New ones go to
 * the private bucket; this moves the ones already there. The key stays the same, so no database row changes.
 *
 * WHAT IT DOES
 * For every pdfs/<uuid>.pdf in the public bucket: copies it (with its stored headers) to the private
 * bucket, checks the copy has the same size and ETag, and only with --delete-public removes the public
 * object. A private object that differs from the public one is left alone, both kept, and reported.
 *
 * SAFETY
 * Dry-run by default: prints what it would do and writes nothing. Safe to run again.
 * Exits with a failure code if anything needs a look.
 *
 * USAGE
 *   npx tsx src/scripts/move-print-pdfs.ts                            # dry run
 *   npx tsx src/scripts/move-print-pdfs.ts --commit                   # copy, keep the public copies
 *   npx tsx src/scripts/move-print-pdfs.ts --commit --delete-public   # copy, then delete the public copies
 *   add --only=<sessionId> to any of these to handle one book
 */

import {
  CopyObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
} from "@aws-sdk/client-s3";
import { config } from "../config/env.js";
import { r2Client } from "../lib/r2.js";

const COMMIT = process.argv.includes("--commit");
const DELETE_PUBLIC = process.argv.includes("--delete-public");
const ONLY = process.argv
  .find((a) => a.startsWith("--only="))
  ?.slice("--only=".length);

const PDF_KEY =
  /^pdfs\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.pdf$/;

const PUBLIC = config.r2.publicBucket;
const PRIVATE = config.r2.privateBucket;

async function head(bucket: string, key: string) {
  try {
    const object = await r2Client.send(
      new HeadObjectCommand({ Bucket: bucket, Key: key })
    );
    return { size: object.ContentLength, etag: object.ETag };
  } catch (error) {
    if (
      (error as { $metadata?: { httpStatusCode?: number } }).$metadata
        ?.httpStatusCode === 404
    )
      return null;
    throw error;
  }
}

type Head = NonNullable<Awaited<ReturnType<typeof head>>>;
const same = (a: Head, b: Head) => a.size === b.size && a.etag === b.etag;

const counts = {
  copied: 0,
  alreadyCopied: 0,
  deleted: 0,
  skipped: 0,
  failed: 0,
};

async function moveOne(key: string): Promise<void> {
  const source = await head(PUBLIC, key);
  if (!source) return; // removed since the listing

  let copy = await head(PRIVATE, key);
  if (copy && !same(source, copy)) {
    counts.skipped++;
    console.log(
      `DIFFERS  ${key}: the private copy is not the same file, both kept`
    );
    return;
  }
  if (copy) {
    counts.alreadyCopied++;
  } else {
    counts.copied++;
    console.log(`copy     ${key} (${source.size} bytes)`);
    if (COMMIT) {
      await r2Client.send(
        new CopyObjectCommand({
          Bucket: PRIVATE,
          Key: key,
          CopySource: `${PUBLIC}/${key}`,
        })
      );
      // Deleted while it was being copied (erasure or clean-up): the copy must not bring it back.
      if (!(await head(PUBLIC, key))) {
        await r2Client.send(
          new DeleteObjectCommand({ Bucket: PRIVATE, Key: key })
        );
        return;
      }
      copy = await head(PRIVATE, key);
      if (!copy || !same(source, copy))
        throw new Error("the copy does not match the original");
    }
  }

  if (DELETE_PUBLIC) {
    counts.deleted++;
    console.log(`delete   ${key} (public)`);
    if (COMMIT) {
      await r2Client.send(
        new DeleteObjectCommand({ Bucket: PUBLIC, Key: key })
      );
    }
  }
}

async function main() {
  console.log(
    COMMIT
      ? "MODE: COMMIT: changes WILL be made\n"
      : "MODE: DRY RUN: nothing will be changed (pass --commit to apply)\n"
  );
  console.log(`From public bucket ${PUBLIC} to private bucket ${PRIVATE}\n`);

  let token: string | undefined;
  do {
    const page = await r2Client.send(
      new ListObjectsV2Command({
        Bucket: PUBLIC,
        Prefix: ONLY ? `pdfs/${ONLY}.pdf` : "pdfs/",
        ContinuationToken: token,
      })
    );
    for (const { Key: key } of page.Contents ?? []) {
      if (!key) continue;
      if (!PDF_KEY.test(key)) {
        counts.skipped++;
        console.log(`UNKNOWN  ${key}: not an order PDF, left where it is`);
        continue;
      }
      try {
        await moveOne(key);
      } catch (error) {
        counts.failed++;
        console.error(`FAILED   ${key}:`, error);
      }
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);

  const would = COMMIT ? "" : "would be ";
  console.log(
    `\n${counts.copied} ${would}copied, ${counts.alreadyCopied} already copied, ` +
      `${counts.deleted} public ${would}deleted, ${counts.skipped} skipped, ${counts.failed} failed.`
  );
  if (counts.skipped > 0 || counts.failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error("Failed:", err);
  process.exit(1);
});
