import { Router } from "express";
import {
  acceptOrder,
  cancelOrder,
  createOrder,
  deliverOrder,
  getOrderById,
  getOrderEvents,
  listOrders,
  pickupOrder,
  readyOrder,
  updateOrderStatus,
} from "../controllers/orders.controller.js";
import { trackOrder } from "../controllers/tracking.controller.js";
import {
  allowQueryToken,
  requireAuth,
  requireRole,
} from "../middlewares/auth.middleware.js";
import { createOrderRateLimiter } from "../middlewares/rateLimit.middleware.js";

const router = Router();

router.get("/:id/track", allowQueryToken, requireAuth, trackOrder);

router.use(requireAuth);

router.post("/", requireRole("CUSTOMER"), createOrderRateLimiter, createOrder);
router.get("/", listOrders);
router.get("/:id", getOrderById);
router.get("/:id/events", getOrderEvents);
router.post("/:id/status", updateOrderStatus);
router.post("/:id/accept", requireRole("RESTAURANT", "ADMIN"), acceptOrder);
router.post("/:id/ready", requireRole("RESTAURANT", "ADMIN"), readyOrder);
router.post("/:id/pickup", requireRole("RIDER", "ADMIN"), pickupOrder);
router.post("/:id/deliver", requireRole("RIDER", "ADMIN"), deliverOrder);
router.post(
  "/:id/cancel",
  requireRole("CUSTOMER", "RESTAURANT", "ADMIN"),
  cancelOrder
);

export { router as ordersRouter };
