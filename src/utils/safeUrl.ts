// Makes a request address safe to write to the logs. Pino redaction only
// works on object keys, not inside a string, so the address is cleaned here.
// Share links, unsubscribe links and book review links carry their only credential in the path,
// session ids are UUIDs, and query values can hold tokens, so all of these
// are replaced and only the shape of the address is kept.
import { LOG_CENSOR as CENSOR } from "../lib/logCensor.js";
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const TOKEN_PATH = /\/(shares|unsubscribe|confirm|click|review-link)\/[^/?#]+/gi;

export function safeUrl(url: string | undefined | null): string {
  if (!url) return "";
  const queryAt = url.indexOf("?");
  const path = queryAt === -1 ? url : url.slice(0, queryAt);
  const query = queryAt === -1 ? "" : url.slice(queryAt + 1);

  const cleanPath = path
    .replace(TOKEN_PATH, (_m, kind: string) => `/${kind}/${CENSOR}`)
    .replace(UUID, CENSOR);

  if (!query) return cleanPath;
  const keys = query
    .split("&")
    .filter(Boolean)
    .map((pair) => `${pair.split("=")[0]}=${CENSOR}`);
  return keys.length ? `${cleanPath}?${keys.join("&")}` : cleanPath;
}
