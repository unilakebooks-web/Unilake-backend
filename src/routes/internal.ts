import { Router } from "express";
import { runSweepsHandler } from "../controllers/sweep.controller.js";
import { addressCheckHandler } from "../controllers/addressCheck.controller.js";

const router = Router();

// Called by Cloud Scheduler, not by browsers. Guarded by the x-sweep-secret header.
router.post("/sweeps", runSweepsHandler);
// Same secret. Answers with the caller's own address as the server reads it.
router.get("/address-check", addressCheckHandler);

export default router;
