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
 * A BOOK REPORTED AS DIFFERS
 * The app serves the private object, so the public one is normally a leftover of an older build. After
 * opening the private file and checking it is the right book, remove the leftover with
 * --commit --delete-differing --only=<sessionId>. If the public object is the newer of the two the flag
 * refuses: delete the private object by hand in the R2 dashboard, then run the move again for that book.
 *
 * SAFETY
 * Dry-run by default: prints what it would do and writes nothing. Safe to run again.
 * Exits with a failure code if anything needs a look.
 *
 * USAGE
 *   npx tsx src/scripts/move-print-pdfs.ts                            # dry run
 *   npx tsx src/scripts/move-print-pdfs.ts --commit                   # copy, keep the public copies
 *   npx tsx src/scripts/move-print-pdfs.ts --commit --delete-public   # copy, then delete the public copies
 *   npx tsx src/scripts/move-print-pdfs.ts --commit --delete-differing --only=<sessionId>
 *   add --only=<sessionId> to any of the first three to handle one book
 *
 * Any other argument is refused, so a mistyped one cannot widen a run to every book.
 */

import {
  CopyObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
} from "@aws-sdk/client-s3";
import { config } from "../config/env.js";
import { r2Client } from "../lib/r2.js";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const PDF_KEY = new RegExp(`^pdfs/${UUID}\\.pdf$`);
const ONLY_ARG = new RegExp(`^--only=(${UUID})$`);
const FLAGS = ["--commit", "--delete-public", "--delete-differing"];

function refuse(reason: string): never {
  console.error(
    `${reason}\nNothing was done. See the usage notes at the top of this script.`
  );
  process.exit(1);
}

const args = process.argv.slice(2);
const unknown = args.filter((a) => !FLAGS.includes(a) && !ONLY_ARG.test(a));
if (unknown.length > 0)
  refuse(`Unknown argument: ${unknown.map((a) => `"${a}"`).join(" ")}`);
const onlyArgs = args.filter((a) => ONLY_ARG.test(a));
if (onlyArgs.length > 1) refuse("Give --only once");

const COMMIT = args.includes("--commit");
const DELETE_PUBLIC = args.includes("--delete-public");
const DELETE_DIFFERING = args.includes("--delete-differing");
const ONLY = onlyArgs[0]?.match(ONLY_ARG)?.[1];
if (DELETE_DIFFERING && !ONLY)
  refuse(
    "--delete-differing needs --only=<sessionId>: check one book at a time"
  );

const PUBLIC = config.r2.publicBucket;
const PRIVATE = config.r2.privateBucket;

async function head(bucket: string, key: string) {
  try {
    const object = await r2Client.send(
      new HeadObjectCommand({ Bucket: bucket, Key: key })
    );
    return {
      size: object.ContentLength,
      etag: object.ETag,
      modified: object.LastModified,
    };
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

/** Two different files under one key. The public one goes only on request, and only if it is not the newer. */
async function handleDiffering(
  key: string,
  source: Head,
  copy: Head
): Promise<void> {
  const publicIsNewer =
    !source.modified || !copy.modified || source.modified > copy.modified;
  if (!DELETE_DIFFERING || publicIsNewer) {
    counts.skipped++;
    console.log(
      `DIFFERS  ${key}: the private copy is not the same file, both kept` +
        (publicIsNewer ? " (the public one is newer)" : "")
    );
    return;
  }
  counts.deleted++;
  console.log(
    `delete   ${key} (public, differs from the private file that is served)`
  );
  if (COMMIT) {
    await r2Client.send(new DeleteObjectCommand({ Bucket: PUBLIC, Key: key }));
  }
}

async function moveOne(key: string): Promise<void> {
  const source = await head(PUBLIC, key);
  if (!source) return; // removed since the listing

  let copy = await head(PRIVATE, key);
  if (copy && !same(source, copy)) {
    await handleDiffering(key, source, copy);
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
