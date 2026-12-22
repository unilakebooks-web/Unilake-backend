import type { Request, Response, NextFunction } from "express";
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import { resolveClientAddress } from "../utils/clientAddress.js";
import {
  LOGGED_EXTRA_TARGET_KEYS,
  LOGGED_METHODS,
  LOGGED_READ_ROUTES,
  UNLOGGED_ROUTES,
  MAX_IP_LENGTH,
  MAX_TARGETS,
  MAX_TARGET_VALUE_LENGTH,
  NO_PREVIOUS_EMAIL,
  STATUS_CLIENT_CLOSED,
} from "../config/staffActivityLog.js";

// Records what staff do in the admin area. Mounted in app.ts right after requireStaff, so the staff member
// is known. The row is written after the response has been sent, and a failed write is only logged: the
// admin action never waits for the log and never fails because of it.
//
// What is stored: the staff id and role, the method, the route as written in the router (not the address
// called), the ids from the path parameters, the status code and the visitor address. What is never stored:
// the request body, the query string or anything else about a customer: bodies and queries hold names,
// addresses and phone numbers.

/** A stored value with control characters (including NUL) and lone surrogates removed, cut by whole characters. */
function cleanTarget(value: string): string {
  const kept: string[] = [];
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    const control = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    const loneSurrogate = code >= 0xd800 && code <= 0xdfff;
    if (control || loneSurrogate) continue;
    kept.push(char);
    if (kept.length >= MAX_TARGET_VALUE_LENGTH) break;
  }
  return kept.join("");
}

/** The path parameters worth keeping: record ids, never free text. Capped in number and length. */
export function pickTargets(
  params: Record<string, unknown> | undefined
): Record<string, string> | null {
  if (!params) return null;
  const targets: Record<string, string> = {};
  for (const [key, value] of Object.entries(params)) {
    if (Object.keys(targets).length >= MAX_TARGETS) break;
    if (typeof value !== "string") continue;
    const clean = cleanTarget(value);
    if (clean === "") continue;
    targets[key] = clean;
  }
  return Object.keys(targets).length ? targets : null;
}

/** An address with only its first character and its domain left: a***@gmail.com. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 1) return "***";
  return `${Array.from(email)[0]}***${email.slice(at)}`;
}

/** The allowlisted extra values a controller left in res.locals, capped; anything else is dropped. */
export function pickExtraTargets(
  extra: unknown
): Record<string, string> | null {
  if (!extra || typeof extra !== "object") return null;
  const picked: Record<string, string> = {};
  for (const key of LOGGED_EXTRA_TARGET_KEYS) {
    const value = (extra as Record<string, unknown>)[key];
    if (typeof value !== "string") continue;
    // No previous address is stored as a placeholder, so both sides of the change are in the row.
    const clean =
      key === "oldEmailMasked" && value === ""
        ? NO_PREVIOUS_EMAIL
        : cleanTarget(value);
    if (clean !== "") picked[key] = clean;
  }
  return Object.keys(picked).length ? picked : null;
}

/** True when a request with this method and router path is written to the log. */
export function isLoggedRequest(method: string, route: string): boolean {
  const upper = method.toUpperCase();
  const readMethod = upper === "HEAD" ? "GET" : upper;
  if (UNLOGGED_ROUTES.includes(`${upper} ${route}`)) return false;
  return (
    LOGGED_METHODS.includes(upper) ||
    LOGGED_READ_ROUTES.includes(`${readMethod} ${route}`)
  );
}

export const staffActivityLog = (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  // Express empties req.params again when a request fails after its route matched (the error path), so
  // the ids are read the moment the router sets them and kept here until the response is done.
  let targets = pickTargets(req.params);
  let currentParams: Request["params"] = req.params;
  Object.defineProperty(req, "params", {
    configurable: true,
    enumerable: true,
    get: () => currentParams,
    set: (value: Request["params"]) => {
      currentParams = value;
      targets = pickTargets(value) ?? targets;
    },
  });

  // "finish" is the normal end; "close" without it means the connection dropped first. Both write the row,
  // and only once (a finished response emits "close" as well). A connection that dropped before the
  // response got going is stored as 499, so a request that never got its answer cannot look like a success;
  // once the headers were sent the real status is kept.
  let recorded = false;
  const record = (dropped: boolean) => {
    if (recorded) return;
    recorded = true;
    try {
      const extra = pickExtraTargets(res.locals?.staffLogTargets);
      const user = req.user as { id?: string; role?: string } | undefined;
      // A request that matched no route has no pattern; it is not recorded (nothing was done).
      const route: unknown = req.route?.path;
      if (!user?.id || typeof route !== "string") return;
      if (!isLoggedRequest(req.method, route)) return;

      const clientIp = resolveClientAddress(req);
      void prisma.staffActionLog
        .create({
          data: {
            userId: user.id,
            role: user.role ?? "",
            method: req.method.toUpperCase(),
            route,
            targets:
              targets || extra
                ? { ...(targets ?? {}), ...(extra ?? {}) }
                : undefined,
            status:
              dropped && !res.headersSent
                ? STATUS_CLIENT_CLOSED
                : res.statusCode,
            ip: clientIp ? clientIp.slice(0, MAX_IP_LENGTH) : null,
          },
        })
        .catch((err) => {
          logger.warn({ err }, "[Staff log] could not record an admin action");
        });
    } catch (err) {
      logger.warn({ err }, "[Staff log] could not record an admin action");
    }
  };
  res.on("finish", () => record(false));
  res.on("close", () => record(true));
  next();
};
