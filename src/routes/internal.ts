import { Router } from "express";
import { runSweepsHandler } from "../controllers/sweep.controller.js";
import { addressCheckHandler } from "../controllers/addressCheck.controller.js";
import { runGenerationDrainHandler } from "../controllers/generationDrain.controller.js";

const router = Router();

// Called by Cloud Scheduler, not by browsers. Guarded by the x-sweep-secret header.
router.post("/sweeps", runSweepsHandler);
// Same secret. Answers with the caller's own address as the server reads it.
router.get("/address-check", addressCheckHandler);
// Same secret. Sent by this server to itself after it queues pages; runs the page jobs inside the request.
router.post("/generation/drain", runGenerationDrainHandler);

export default router;
