import { Router } from "express";
import {
  getOrderPaymentStatus,
  handlePaymentWebhook,
} from "../controllers/payments.controller.js";
import { requireAuth, requireRole } from "../middlewares/auth.middleware.js";
import { verifyPaymentWebhook } from "../middlewares/webhook.middleware.js";

const router = Router();

router.post("/webhook", verifyPaymentWebhook, handlePaymentWebhook);
router.get(
  "/orders/:orderId",
  requireAuth,
  requireRole("CUSTOMER", "RESTAURANT", "ADMIN"),
  getOrderPaymentStatus
);

export { router as paymentsRouter };
