// The website addresses that may call this API with the signed-in cookie.
// Only our own addresses: no pattern, so a look-alike address on a free
// hosting domain can never act as a signed-in customer or admin.
const productionOrigins = [
  "https://www.unilakekids.com", // canonical production frontend
  "https://unilakekids.com", // apex, redirects to www, but be safe
];

// The local development address is allowed only outside production, so a
// program listening on port 3000 of a staff computer cannot use the cookie.
const developmentOrigins = ["http://localhost:3000"];

export function isAllowedOrigin(origin: string, nodeEnv: string): boolean {
  if (productionOrigins.includes(origin)) return true;
  return nodeEnv !== "production" && developmentOrigins.includes(origin);
}
