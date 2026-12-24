import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { prisma } from "./prisma.js";
import { config } from "../config/env.js";
import { createAuthRateLimitStorage } from "../utils/authRateLimitStorage.js";

const isProd = process.env.NODE_ENV === "production";

export const auth = betterAuth({
  baseURL: config.betterAuthUrl,
  database: prismaAdapter(prisma, {
    provider: "postgresql",
  }),
  emailAndPassword: {
    enabled: true,
    // Customers sign in with Google or Facebook. New password accounts would need no proof of
    // owning the address, so none can be made. Existing ones can still sign in.
    disableSignUp: true,
  },
  socialProviders: {
    google: {
      clientId: config.googleId,
      clientSecret: config.googleSecret,
    },
    facebook: {
      clientId: config.facebookId,
      clientSecret: config.facebookSecret,
      mapProfileToUser: (profile) => {
        // The library hands over two profile shapes: the web one (id, nested picture) and the
        // limited login one (sub, picture as text). Both give the same Facebook user id.
        const facebookId = "sub" in profile ? profile.sub : profile.id;
        return {
          email: profile.email || `${facebookId}@facebook.local`,
          name: profile.name,
          image:
            typeof profile.picture === "string"
              ? profile.picture
              : profile.picture?.data?.url,
        };
      },
    },
  },
  user: {
    additionalFields: {
      role: {
        type: ["ADMIN", "SUB_ADMIN", "USER"],
        required: false,
        defaultValue: "USER",
        input: false,
      },
    },
  },
  advanced: {
    defaultCookieAttributes: {
      sameSite: isProd ? "none" : "lax",
      secure: isProd,
      httpOnly: true,
    },
    // since we have the real domain now we have uncommentted this block
    crossSubDomainCookies: isProd
      ? { enabled: true, domain: ".unilakekids.com" }
      : { enabled: false },
  },
  // The sign-in attempt limit is counted in Redis so every server instance shares it (in memory when Redis is down).
  rateLimit: { customStorage: createAuthRateLimitStorage() },
  trustedOrigins: [
    ...(isProd ? [] : ["http://localhost:3000"]),
    "https://www.unilakekids.com",
    "https://unilakekids.com",
  ],
});
