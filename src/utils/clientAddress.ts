import type { IncomingMessage } from "node:http";

/**
 * How the server learns which address a visitor comes from.
 *
 * The live server is reached through one Google front end, which appends the
 * address it received the connection from to the END of X-Forwarded-For.
 * Anything before that was written by the caller and can be made up. So exactly
 * one hop is trusted: the last entry is the visitor, everything else is ignored.
 * If another proxy is ever put in front (for example Cloudflare's), this number
 * has to change, or every visitor will look like that proxy.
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

/**
 * The visitor address of a raw request (the live progress connection does not
 * go through Express), read the same way Express reads req.ip.
 */
export function visitorAddress(req: IncomingMessage): string | null {
  const chain = [
    ...forwardedEntries(req.headers["x-forwarded-for"]),
    req.socket.remoteAddress,
  ];
  return normaliseAddress(
    chain[Math.max(chain.length - 1 - TRUSTED_PROXY_HOPS, 0)]
  );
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
