import { Router } from "express";
import { getDispatchSurge } from "../controllers/dispatch.controller.js";

const router = Router();

router.get("/surge", getDispatchSurge);

export { router as dispatchRouter };
