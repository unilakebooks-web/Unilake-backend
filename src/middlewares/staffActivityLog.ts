import type { Request, Response, NextFunction } from "express";
import { prisma } from "../lib/prisma.js";
import { logger } from "../lib/logger.js";
import {
  LOGGED_METHODS,
  LOGGED_READ_ROUTES,
  MAX_IP_LENGTH,
  MAX_TARGETS,
  MAX_TARGET_VALUE_LENGTH,
} from "../config/staffActivityLog.js";

// Records what staff do in the admin area. Mounted in app.ts right after requireStaff, so the staff member
// is known. The row is written after the response has been sent, and a failed write is only logged: the
// admin action never waits for the log and never fails because of it.
//
// What is stored: the staff id and role, the method, the route as written in the router (not the address
// called), the ids from the path parameters, the status code and the visitor address. What is never stored:
// the request body, the query string or anything else about a customer: bodies and queries hold names,
// addresses and phone numbers.

/** The path parameters worth keeping: record ids, never free text. Capped in number and length. */
export function pickTargets(
  params: Record<string, unknown> | undefined
): Record<string, string> | null {
  if (!params) return null;
  const targets: Record<string, string> = {};
  for (const [key, value] of Object.entries(params)) {
    if (Object.keys(targets).length >= MAX_TARGETS) break;
    if (typeof value !== "string" || value === "") continue;
    targets[key] = value.slice(0, MAX_TARGET_VALUE_LENGTH);
  }
  return Object.keys(targets).length ? targets : null;
}

/** True when a request with this method and router path is written to the log. */
export function isLoggedRequest(method: string, route: string): boolean {
  const upper = method.toUpperCase();
  return (
    LOGGED_METHODS.includes(upper) ||
    LOGGED_READ_ROUTES.includes(`${upper} ${route}`)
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

  res.on("finish", () => {
    try {
      const user = req.user as { id?: string; role?: string } | undefined;
      // A request that matched no route has no pattern; it is not recorded (nothing was done).
      const route: unknown = req.route?.path;
      if (!user?.id || typeof route !== "string") return;
      if (!isLoggedRequest(req.method, route)) return;

      void prisma.staffActionLog
        .create({
          data: {
            userId: user.id,
            role: user.role ?? "",
            method: req.method.toUpperCase(),
            route,
            targets: targets ?? undefined,
            status: res.statusCode,
            ip: req.ip ? req.ip.slice(0, MAX_IP_LENGTH) : null,
          },
        })
        .catch((err) => {
          logger.warn({ err }, "[Staff log] could not record an admin action");
        });
    } catch (err) {
      logger.warn({ err }, "[Staff log] could not record an admin action");
    }
  });
  next();
};
