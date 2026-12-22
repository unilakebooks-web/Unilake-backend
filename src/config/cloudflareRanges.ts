/**
 * The address ranges Cloudflare's servers connect from. Published, and checked
 * on 2026-12-22, at https://www.cloudflare.com/ips-v4 and
 * https://www.cloudflare.com/ips-v6. Cloudflare changes this list rarely; if it
 * does, update it here. A range missing from this list only means that
 * visitors coming through it are counted as the Cloudflare address, never that
 * anyone is let in. The server logs a warning (at most every ten minutes) when
 * a request carries CF-Connecting-IP but comes from an address not listed here.
 *
 * To refresh:
 * 1. Open https://www.cloudflare.com/ips-v4 and https://www.cloudflare.com/ips-v6.
 * 2. Replace the two arrays below with exactly those lines and update the date above.
 * 3. Run the unit test: npx vitest run tests/unit/cloudflareClientAddress.test.ts
 */
export const CLOUDFLARE_IPV4_RANGES = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
];

export const CLOUDFLARE_IPV6_RANGES = [
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
];
