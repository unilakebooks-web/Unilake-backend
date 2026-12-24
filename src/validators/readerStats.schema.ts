import { z } from "zod";
import { READER_STATS_MAX_PAGE_NUMBER } from "../config/usageLimits.js";

// The body of the anonymous "this page was looked at" report. Two fields and nothing else: no visitor, session or
// count. The count is always one, decided by the server, so a caller cannot add more than a view at a time.
// An unknown key is dropped, not stored.
export const readerPageViewSchema = z.object({
  comicId: z.string().uuid("Invalid comic"),
  pageNumber: z
    .number()
    .int("Invalid page")
    .min(1, "Invalid page")
    .max(READER_STATS_MAX_PAGE_NUMBER, "Invalid page"),
});

export type ReaderPageViewInput = z.infer<typeof readerPageViewSchema>;
