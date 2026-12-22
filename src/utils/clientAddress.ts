import type { IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";
import { logger } from "../lib/logger.js";
import {
  CLOUDFLARE_IPV4_RANGES,
  CLOUDFLARE_IPV6_RANGES,
} from "../config/cloudflareRanges.js";

/**
 * How the server learns which address a visitor comes from.
 *
 * The live server is reached through one Google front end, which appends the
 * address it received the connection from to the END of X-Forwarded-For.
 * Anything before that was written by the caller and can be made up. So exactly
 * one hop is trusted: the last entry is the visitor, everything else is ignored.
 * When Cloudflare is in front, that last entry is a Cloudflare address, and the
 * visitor is read from resolveClientAddress below instead.
 */
export const TRUSTED_PROXY_HOPS = 1;

// The entries of X-Forwarded-For, oldest first.
export function forwardedEntries(
  header: string | string[] | undefined
): string[] {
  return (Array.isArray(header) ? header.join(",") : (header ?? ""))
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

const cloudflareRanges = new BlockList();
for (const range of CLOUDFLARE_IPV4_RANGES) {
  const [net, bits] = range.split("/") as [string, string];
  cloudflareRanges.addSubnet(net, Number(bits), "ipv4");
}
for (const range of CLOUDFLARE_IPV6_RANGES) {
  const [net, bits] = range.split("/") as [string, string];
  cloudflareRanges.addSubnet(net, Number(bits), "ipv6");
}

function isCloudflareAddress(ip: string | undefined): boolean {
  if (!ip) return false;
  const value = ip.trim();
  // An IPv4-mapped IPv6 address is the IPv4 address it wraps.
  const plain = normaliseAddress(value);
  const candidate =
    plain && isIP(plain) === 4 ? plain : (value.split("%")[0] ?? value);
  const family = isIP(candidate);
  if (family === 0) return false;
  return cloudflareRanges.check(candidate, family === 4 ? "ipv4" : "ipv6");
}

const OUTDATED_RANGES_WARNING_MS = 10 * 60 * 1000;
let lastOutdatedRangesWarning = -Infinity;

// One warning per process every ten minutes, so a stale range list is noticed
// without filling the log. Only the Cloudflare address is logged, never a
// visitor's header.
export function warnCloudflareRangesMayBeOutdated(
  edge: string | undefined,
  now: number = Date.now()
): void {
  if (now - lastOutdatedRangesWarning < OUTDATED_RANGES_WARNING_MS) return;
  lastOutdatedRangesWarning = now;
  logger.warn(
    { edge: edge ?? null },
    "Cloudflare range list may be out of date: a request with a CF-Connecting-IP header came from an address that is not in the list, so visitors on it are counted together"
  );
}

// For tests: forget when the last warning was written.
export function resetCloudflareRangesWarning(): void {
  lastOutdatedRangesWarning = -Infinity;
}

export type ClientAddressRule = "direct" | "cloudflare";

/**
 * Works out the visitor address of a request, and which rule found it.
 *
 * "cloudflare": the last X-Forwarded-For entry (written by Google's front end,
 * so the caller cannot make it up) is a Cloudflare address. The visitor is then
 * the single, well formed CF-Connecting-IP value Cloudflare sets, or, when that
 * is missing or malformed, the entry before the last one.
 *
 * "direct": anything else, including a made up CF-Connecting-IP from a caller
 * that did not come through Cloudflare. Exactly the one-hop rule above.
 */
export function resolveClientAddressWithRule(req: IncomingMessage): {
  address: string | null;
  rule: ClientAddressRule;
} {
  const forwarded = forwardedEntries(req.headers?.["x-forwarded-for"]);
  const chain = [...forwarded, req.socket?.remoteAddress];
  const direct = chain[Math.max(chain.length - 1 - TRUSTED_PROXY_HOPS, 0)];

  if (forwarded.length > 0 && isCloudflareAddress(forwarded.at(-1))) {
    const header = req.headers?.["cf-connecting-ip"];
    const claimed = typeof header === "string" ? header.trim() : "";
    if (claimed && isIP(claimed) !== 0) {
      return { address: claimed, rule: "cloudflare" };
    }
    // forwarded.at(-2) is the entry Cloudflare appended to; with only the
    // Cloudflare entry there is nobody else to name.
    const before = forwarded.length > 1 ? forwarded.at(-2) : undefined;
    if (before === undefined)
      warnCloudflareRangesMayBeOutdated(forwarded.at(-1));
    return {
      address: before ?? forwarded.at(-1) ?? null,
      rule: "cloudflare",
    };
  }
  if (req.headers?.["cf-connecting-ip"] !== undefined) {
    warnCloudflareRangesMayBeOutdated(forwarded.at(-1));
  }
  return { address: direct ?? null, rule: "direct" };
}

/**
 * The visitor address of a request, for Express requests and for raw ones (the
 * live progress connection does not go through Express). Use this and not
 * req.ip, which is wrong behind Cloudflare.
 */
export function resolveClientAddress(req: IncomingMessage): string | null {
  return resolveClientAddressWithRule(req).address;
}

// The same, as the key the limits count (see normaliseAddress).
export function visitorAddress(req: IncomingMessage): string | null {
  return normaliseAddress(resolveClientAddress(req));
}

/**
 * The key for a visitor address. An IPv4-mapped IPv6 address (::ffff:1.2.3.4)
 * counts as the IPv4 address, and any other IPv6 address counts as its /64
 * network, because one visitor can use any address inside it. Returns null when
 * there is no usable address, in which case nobody is limited.
 */
export function normaliseAddress(ip: string | undefined | null): string | null {
  if (!ip) return null;
  let value = ip.trim().toLowerCase();
  const zone = value.indexOf("%");
  if (zone >= 0) value = value.slice(0, zone);
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) return value;
  if (!value.includes(":")) return null;

  // Turn a trailing dotted IPv4 part into two groups so the rest is plain hex.
  const dotted = value.match(
    /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
  );
  if (dotted) {
    const [, head, a, b, c, d] = dotted;
    const [o1, o2, o3, o4] = [a, b, c, d].map(Number) as [
      number,
      number,
      number,
      number,
    ];
    if ([o1, o2, o3, o4].some((o) => o > 255)) return null;
    const hex = (x: number, y: number) => ((x << 8) | y).toString(16);
    value = `${head}${hex(o1, o2)}:${hex(o3, o4)}`;
  }

  const halves = value.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 && head.length !== 8) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < (halves.length === 2 ? 1 : 0)) return null;
  const groups = [...head, ...Array(Math.max(missing, 0)).fill("0"), ...tail];
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) {
    return null;
  }
  const numbers = groups.map((g) => parseInt(g, 16)) as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];

  // ::ffff:a.b.c.d (also written ::ffff:aabb:ccdd)
  if (numbers.slice(0, 5).every((n) => n === 0) && numbers[5] === 0xffff) {
    return [
      numbers[6] >> 8,
      numbers[6] & 255,
      numbers[7] >> 8,
      numbers[7] & 255,
    ].join(".");
  }
  return `${numbers
    .slice(0, 4)
    .map((n) => n.toString(16))
    .join(":")}::/64`;
}
