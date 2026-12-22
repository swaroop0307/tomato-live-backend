import { prisma } from "../db/index.js";
import {
  findOrderById,
  findOrderByIdWithSummaryOrThrow,
  updateOrderPaymentStatus,
} from "../models/order.model.js";
import { createOrderEvent } from "../models/orderEvent.model.js";
import {
  createPaymentEvent,
  findPaymentEventById,
  listPaymentEventsByOrderId,
} from "../models/paymentEvent.model.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { serializeOrder } from "../utils/orderHelpers.js";
import {
  paymentOrderIdParamSchema,
  paymentWebhookSchema,
} from "../utils/schemas.js";
import { validateBody, validateParams } from "../utils/validate.js";

export const handlePaymentWebhook = asyncHandler(async (req, res) => {
  const payload = validateBody(paymentWebhookSchema, req.body);
  const eventId = payload.id;
  const orderId = payload.data.order_id;
  const amount = payload.data.amount;
  const eventType =
    payload.type === "payment.succeeded"
      ? "PAYMENT_SUCCEEDED"
      : "PAYMENT_FAILED";
  const amountCents = Math.round(amount * 100);
  const amountString = (amountCents / 100).toFixed(2);
  const targetStatus = eventType === "PAYMENT_SUCCEEDED" ? "PAID" : "FAILED";

  try {
    const responseBody = await prisma.$transaction(async (tx) => {
      const existingEvent = await findPaymentEventById(eventId, tx);
      if (existingEvent) {
        return {
          received: true,
          duplicate: true,
          ignored: false,
          orderId: existingEvent.orderId,
        };
      }

      const order = await findOrderById(orderId, tx);
      if (!order) {
        throw new ApiError(404, "ORDER_NOT_FOUND", "Order not found");
      }

      const orderTotalCents = Math.round(Number(order.total) * 100);
      if (amountCents !== orderTotalCents) {
        throw new ApiError(
          409,
          "PAYMENT_AMOUNT_MISMATCH",
          "Payment amount does not match order total"
        );
      }

      // Never regress a PAID order to FAILED or double-apply PAID.
      if (order.paymentStatus === "PAID") {
        await createPaymentEvent(
          {
            eventId,
            orderId,
            eventType,
            amount: amountString,
            rawPayload: req.body,
          },
          tx
        );
        return {
          received: true,
          duplicate: false,
          ignored: true,
          reason: "ORDER_ALREADY_PAID",
          order: serializeOrder(order),
        };
      }

      // Record late webhooks on cancelled orders without mutating payment status.
      if (order.status === "CANCELLED") {
        await createPaymentEvent(
          {
            eventId,
            orderId,
            eventType,
            amount: amountString,
            rawPayload: req.body,
          },
          tx
        );
        await createOrderEvent(
          {
            orderId,
            eventType: "PAYMENT_IGNORED_CANCELLED",
            fromStatus: order.status,
            toStatus: order.status,
            actorId: "payment_webhook",
            metadata: {
              eventId,
              amount: amountString,
              incomingEventType: eventType,
            },
          },
          tx
        );
        return {
          received: true,
          duplicate: false,
          ignored: true,
          reason: "ORDER_CANCELLED",
          order: serializeOrder(order),
        };
      }

      if (order.paymentStatus === targetStatus) {
        await createPaymentEvent(
          {
            eventId,
            orderId,
            eventType,
            amount: amountString,
            rawPayload: req.body,
          },
          tx
        );
        return {
          received: true,
          duplicate: false,
          ignored: true,
          reason: "ALREADY_IN_TARGET_STATE",
          order: serializeOrder(order),
        };
      }

      await createPaymentEvent(
        {
          eventId,
          orderId,
          eventType,
          amount: amountString,
          rawPayload: req.body,
        },
        tx
      );

      const updated = await updateOrderPaymentStatus(
        {
          id: order.id,
          expectedVersion: order.version,
          paymentStatus: targetStatus,
          paidAt: targetStatus === "PAID" ? new Date() : order.paidAt,
        },
        tx
      );

      if (updated.count === 0) {
        throw new ApiError(
          409,
          "VERSION_CONFLICT",
          "Order was modified concurrently"
        );
      }

      await createOrderEvent(
        {
          orderId: order.id,
          eventType,
          fromStatus: order.status,
          toStatus: order.status,
          actorId: "payment_webhook",
          metadata: {
            eventId,
            amount: amountString,
            previousPaymentStatus: order.paymentStatus,
            newPaymentStatus: targetStatus,
          },
        },
        tx
      );

      const updatedOrder = await findOrderByIdWithSummaryOrThrow(order.id, tx);

      return {
        received: true,
        duplicate: false,
        ignored: false,
        order: serializeOrder(updatedOrder),
      };
    });

    res.status(200).json(responseBody);
  } catch (err) {
    if (err?.code === "P2002") {
      res.status(200).json({
        received: true,
        duplicate: true,
        ignored: false,
        orderId,
      });
      return;
    }
    throw err;
  }
});

export const getOrderPaymentStatus = asyncHandler(async (req, res) => {
  if (!req.user) {
    throw new ApiError(401, "UNAUTHORIZED", "Authentication required");
  }

  const { orderId } = validateParams(
    paymentOrderIdParamSchema,
    req.params,
    "Invalid order ID"
  );

  const order = await findOrderById(orderId);
  if (!order) {
    throw new ApiError(404, "ORDER_NOT_FOUND", "Order not found");
  }

  const isAllowed =
    req.user.role === "ADMIN" ||
    order.customerId === req.user.id ||
    order.restaurantId === req.user.id;

  if (!isAllowed) {
    throw new ApiError(
      403,
      "FORBIDDEN",
      "You do not have access to this order's payment status"
    );
  }

  const events = await listPaymentEventsByOrderId(order.id);

  res.status(200).json({
    orderId: order.id,
    paymentStatus: order.paymentStatus,
    paidAt: order.paidAt,
    total: serializeOrder(order).total,
    version: order.version,
    events,
  });
});
