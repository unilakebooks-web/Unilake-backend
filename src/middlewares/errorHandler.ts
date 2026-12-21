import type { Request, Response, NextFunction} from "express";
import { logger } from "../lib/logger.js";
import { config } from "../config/env.js";
import { AppError, TooManyRequestsError } from "../utils/errors.js";
import { safeUrl } from "../utils/safeUrl.js";
import { QueueTimeoutError } from "../utils/queueWait.js";


export const errorHandler = (
    err: Error | AppError,
    req: Request,
    res: Response,
    next: NextFunction
) => {
   // A mistake by the caller (bad address encoding, unsupported charset or encoding, aborted upload) carries its own
   // 4xx status from the library that found it. Our own errors are handled below and keep their status.
   // Only real Error objects count: a payment provider's SDK throws plain objects with a status, and an upstream
   // refusal there is our fault, not the caller's.
   const carriedStatus = (err as { status?: unknown }).status ?? (err as { statusCode?: unknown }).statusCode;
   const clientStatus =
       err instanceof Error && !(err instanceof AppError) && typeof carriedStatus === "number" && carriedStatus >= 400 && carriedStatus <= 499
           ? carriedStatus
           : undefined;

   // 1. log error using pino (a caller's mistake is a warning, not an error)
   // The request's own words (a body that failed to parse can carry an email address) never go to the log:
   // only the kind of mistake and its status.
   const bodyErrorKind = (err as { type?: string }).type;
   const bodyMistake = bodyErrorKind === "entity.parse.failed" || bodyErrorKind === "entity.too.large";
   if (clientStatus !== undefined || bodyMistake) {
       logger.warn({ errType: err.name, status: clientStatus ?? (bodyErrorKind === "entity.too.large" ? 413 : 400) }, `Request refused on ${req.method}, ${safeUrl(req.originalUrl)}`)
   } else if (err instanceof AppError && err.statusCode < 500) {
       logger.warn(err, `Request refused on ${req.method}, ${safeUrl(req.originalUrl)}`)
   } else {
       logger.error(err, `Error caught on ${req.method}, ${safeUrl(req.originalUrl)}`)
   }


   // A request body that is not valid JSON, or is too large, is the caller's mistake: answer 400 or 413, not 500.
   const bodyErrorType = (err as { type?: string }).type;
   if (bodyErrorType === "entity.parse.failed" || bodyErrorType === "entity.too.large") {
       const tooLarge = bodyErrorType === "entity.too.large";
       res.status(tooLarge ? 413 : 400).json({
           success: false,
           error: {
               code: tooLarge ? "PAYLOAD_TOO_LARGE" : "INVALID_JSON",
               message: tooLarge ? "The request body is too large." : "The request body is not valid JSON.",
           },
       });
       return;
   }

   if (clientStatus !== undefined) {
       const unsupported = clientStatus === 415;
       res.status(clientStatus).json({
           success: false,
           error: {
               code: unsupported ? "UNSUPPORTED_MEDIA_TYPE" : "BAD_REQUEST",
               message: unsupported ? "The request uses an unsupported content type or encoding." : "The request could not be processed.",
           },
       });
       return;
   }

   // The queue did not answer in time. Whatever was asked may still happen once it is back, and asking again is
   // safe (every job has a fixed id), so the caller is told to try again rather than given a 500.
   if (err instanceof QueueTimeoutError) {
       res.status(503).json({
           success: false,
           error: {
               code: "QUEUE_UNAVAILABLE",
               message: "We are busy right now. Please try again in a minute.",
           },
       });
       return;
   }

   // 2. Determine the status code or set the status coode to default 500 internal server error
   const statusCode = err instanceof AppError ? err.statusCode : 500;

   // 3. Determine string based error code
   const errorCode = err instanceof AppError ? err.code : "INTERNAL_SERVER_ERROR";
   
   // 4. sanitize the messageif its  500 based error hide the real message to prevent the leaking in the server details
   const isDev = config.nodeEnv === "development";
   const message = statusCode === 500 && !isDev
   ? "An unexpected error occurred on the server."
   : err.message

   // A refused request says when to try again.
   if (err instanceof TooManyRequestsError) {
       res.setHeader("Retry-After", String(Math.ceil(err.retryAfterSeconds)));
   }

   // 5. return the request
   res.status(statusCode).json({
    success : false,
    error: {
        code: errorCode,
        message: message,
    }
   })
}