// The public lists (books, reviews, FAQs, settings and the like) are read on every visit and change rarely,
// so each answer is kept in memory for a short time. Any change made in the admin empties it at once on the
// instance that handled the change, and other instances follow within about a second (see the version check
// below); the time below bounds how old an answer can be on another instance when Redis cannot be reached.
// Set the time to 0 to switch the cache off.
export const PUBLIC_CACHE_TTL_MS = 30_000;

// How long visitors asking for the same thing share one database read. After this a read that has not come
// back is given up on for sharing, so that the next visitor starts a new one.
export const PUBLIC_CACHE_LOAD_TIMEOUT_MS = 5_000;

// After an answer has expired it is still handed out for this much longer while one read in the background
// refreshes it, so visitors never wait for the database just because a kept answer ran out. An admin change
// removes these too. Set to 0 to wait for the fresh answer as before.
export const PUBLIC_CACHE_STALE_MS = 300_000;

// Pages that can be pulled (a blog post, a legal page) and the paid preview offer are kept stale for less
// or not at all, so a withdrawn page or a changed fee is not shown long past its time. 0 means no stale answer.
export const PUBLIC_CACHE_SHORT_STALE_MS = 60_000;
export const PUBLIC_CACHE_NO_STALE_MS = 0;

// Search words and book addresses come from the visitor, so the number of kept answers is capped.
export const PUBLIC_CACHE_MAX_ENTRIES = 200;

// Lets a visitor's own browser reuse a list while moving between pages. Kept very short, because an admin
// change cannot empty a browser's copy.
export const PUBLIC_LIST_CACHE_CONTROL = "public, max-age=15";

// With more than one server instance, an admin change must reach the other instances too. The admin change
// raises this number in Redis, and each instance looks at it (at most once per check time) and empties its own
// kept answers when it moved. When Redis is slow or down the check is skipped and each instance falls back to
// the time to live above.
export const PUBLIC_CACHE_VERSION_KEY = "public-cache:version";
export const PUBLIC_CACHE_VERSION_CHECK_MS = 1_000;
export const PUBLIC_CACHE_VERSION_WAIT_MS = 150;
export const PUBLIC_CACHE_VERSION_BACKOFF_MS = 5_000;
