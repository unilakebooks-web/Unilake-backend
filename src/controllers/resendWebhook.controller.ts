import type { Request, Response } from "express";
import { asyncHandler } from "../utils/asyncHandler.js";
import { logger } from "../lib/logger.js";
import { config } from "../config/env.js";
import {
  handleResendWebhook,
  ResendWebhookError,
} from "../services/resendEvent.service.js";

export const resendWebhookHandler = asyncHandler(
  async (req: Request, res: Response) => {
    // Not configured: the endpoint does not exist (same as the sweep endpoint without its secret).
    if (!config.resendWebhookSecret) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    // express.raw() puts a Buffer here, same as the other webhooks.
    const rawBody = req.body as Buffer;
    try {
      await handleResendWebhook(rawBody, {
        id: req.header("svix-id"),
        timestamp: req.header("svix-timestamp"),
        signature: req.header("svix-signature"),
      });
      res.status(200).json({ received: true });
    } catch (error) {
      if (error instanceof ResendWebhookError) {
        logger.warn(
          { message: error.message },
          "Resend webhook verification failed"
        );
        res.status(400).json({ error: error.message });
        return;
      }
      throw error;
    }
  }
);
