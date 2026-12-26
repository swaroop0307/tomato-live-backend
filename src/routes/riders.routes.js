import { Router } from "express";
import {
  acceptOffer,
  getRiderOffers,
  rejectOffer,
  updateRiderLocation,
} from "../controllers/riders.controller.js";
import { requireAuth, requireRole } from "../middlewares/auth.middleware.js";
import {
  riderLocationRateLimiter,
  riderOffersRateLimiter,
} from "../middlewares/rateLimit.middleware.js";

const router = Router();

router.use(requireAuth);

router.post(
  "/:id/location",
  requireRole("RIDER", "ADMIN"),
  riderLocationRateLimiter,
  updateRiderLocation
);
router.get(
  "/:id/offers",
  requireRole("RIDER", "ADMIN"),
  riderOffersRateLimiter,
  getRiderOffers
);
router.post(
  "/:id/offers/:offerId/accept",
  requireRole("RIDER", "ADMIN"),
  acceptOffer
);
router.post(
  "/:id/offers/:offerId/reject",
  requireRole("RIDER", "ADMIN"),
  rejectOffer
);

export { router as ridersRouter };
