import { Router } from "express";
import { askSupport } from "../controllers/support.controller.js";
import { requireAuth } from "../middlewares/auth.middleware.js";

const router = Router();

router.use(requireAuth);
router.post("/ask", askSupport);

export { router as supportRouter };
