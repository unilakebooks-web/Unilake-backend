// The website addresses that may call this API with the signed-in cookie.
// Only our own addresses: no pattern, so a look-alike address on a free
// hosting domain can never act as a signed-in customer or admin.
const productionOrigins = [
  "https://www.unilakekids.com", // canonical production frontend
  "https://unilakekids.com", // apex, redirects to www, but be safe
];

// The local development address is allowed only when the server says it is in
// development or test. Any other value, including a mistyped one, refuses it,
// so a program listening on port 3000 of a staff computer cannot use the cookie.
const developmentOrigins = ["http://localhost:3000"];
const localEnvironments = ["development", "test"];

export function isAllowedOrigin(origin: string, nodeEnv: string): boolean {
  if (productionOrigins.includes(origin)) return true;
  return (
    localEnvironments.includes(nodeEnv) && developmentOrigins.includes(origin)
  );
}

// A request that only reads cannot change anything, so it may come from any address.
const readOnlyMethods = ["GET", "HEAD", "OPTIONS"];

// True for a request that could change data and was sent by a page on an address
// that is not ours. A cross-site form post carries the login cookie, and the
// browser sends it whatever the cross-site headers say, so it is refused here.
// Requests without an Origin header (payment and courier callbacks, server to
// server calls, curl) are not browser pages and are never refused by this rule.
export function isForeignWrite(
  origin: string | undefined,
  method: string,
  nodeEnv: string
): boolean {
  if (!origin) return false;
  if (readOnlyMethods.includes(method.toUpperCase())) return false;
  return !isAllowedOrigin(origin, nodeEnv);
}
