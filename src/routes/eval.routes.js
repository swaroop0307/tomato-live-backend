import { Router } from "express";
import { upsertActors } from "../controllers/eval.controller.js";

const router = Router();

router.post("/actors", upsertActors);

export { router as evalRouter };
