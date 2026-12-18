import type { Response } from "express";
import {
  PUBLIC_CACHE_LOAD_TIMEOUT_MS,
  PUBLIC_CACHE_MAX_ENTRIES,
  PUBLIC_CACHE_TTL_MS,
  PUBLIC_LIST_CACHE_CONTROL,
} from "../config/publicCache.js";
import { createTtlCache } from "./ttlCache.js";

/** Shared by the public read handlers. Never put anything about one visitor or one order in here. */
export const publicCache = createTtlCache(
  PUBLIC_CACHE_TTL_MS,
  PUBLIC_CACHE_MAX_ENTRIES,
  PUBLIC_CACHE_LOAD_TIMEOUT_MS
);

/** Call only once the answer is in hand, so that an error is never kept by a browser. */
export function allowShortBrowserCache(res: Response) {
  res.setHeader("Cache-Control", PUBLIC_LIST_CACHE_CONTROL);
}
