import { prisma } from "../db/index.js";
import {
  atomicAcceptOffer,
  atomicRejectOffer,
  expireOtherActiveOffersForOrder,
  findDispatchOfferById,
  listActiveOffersForRider,
} from "../models/dispatchOffer.model.js";
import { createOrderEvent } from "../models/orderEvent.model.js";
import { atomicIncrementRiderActiveOrders } from "../models/rider.model.js";
import { enqueueOrderDispatch } from "../queues/dispatch.queue.js";
import { recordRiderLocation } from "../services/location.service.js";
import {
  publishOrderUpdate,
  publishRiderLocation,
} from "../services/tracking.service.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { serializeOrder } from "../utils/orderHelpers.js";
import {
  riderIdParamSchema,
  riderLocationSchema,
  riderOfferParamsSchema,
} from "../utils/schemas.js";
import { validateBody, validateParams } from "../utils/validate.js";

function assertRiderSelfOrAdmin(user, riderId) {
  if (!user) {
    throw new ApiError(401, "UNAUTHORIZED", "Authentication required");
  }
  if (user.role === "ADMIN") {
    return;
  }
  if (user.role === "RIDER" && user.id === riderId) {
    return;
  }
  throw new ApiError(403, "FORBIDDEN", "Insufficient permissions");
}

export const updateRiderLocation = asyncHandler(async (req, res) => {
  const { id } = validateParams(
    riderIdParamSchema,
    req.params,
    "Invalid rider ID"
  );
  assertRiderSelfOrAdmin(req.user, id);

  const { lat, lng } = validateBody(riderLocationSchema, req.body);
  const result = await recordRiderLocation({ riderId: id, lat, lng });

  void publishRiderLocation(id, { lat, lng });

  res.status(200).json(result);
});

export const getRiderOffers = asyncHandler(async (req, res) => {
  const { id } = validateParams(
    riderIdParamSchema,
    req.params,
    "Invalid rider ID"
  );
  assertRiderSelfOrAdmin(req.user, id);

  const offers = await listActiveOffersForRider(id, new Date());

  res.status(200).json({
    offers: offers.map((offer) => ({
      offer_id: offer.id,
      order_id: offer.orderId,
      expires_at: offer.expiresAt.toISOString(),
    })),
  });
});

export const acceptOffer = asyncHandler(async (req, res) => {
  const { id, offerId } = validateParams(
    riderOfferParamsSchema,
    req.params,
    "Invalid rider or offer ID"
  );
  assertRiderSelfOrAdmin(req.user, id);

  const result = await prisma.$transaction(async (tx) => {
    const now = new Date();
    const offer = await findDispatchOfferById(offerId, tx);

    if (!offer) {
      throw new ApiError(404, "OFFER_NOT_FOUND", "Dispatch offer not found");
    }
    if (offer.riderId !== id) {
      throw new ApiError(
        403,
        "FORBIDDEN",
        "This offer belongs to another rider"
      );
    }

    // (a) Atomically claim the active offer.
    const claimed = await atomicAcceptOffer(
      { id: offerId, riderId: id, now },
      tx
    );
    if (claimed.count === 0) {
      if (offer.status === "EXPIRED" || offer.expiresAt <= now) {
        throw new ApiError(409, "OFFER_EXPIRED", "Dispatch offer has expired");
      }
      throw new ApiError(
        409,
        "OFFER_NOT_ACTIVE",
        "Dispatch offer is no longer active"
      );
    }

    // (b) Atomically reserve a capacity slot on the rider row.
    const incremented = await atomicIncrementRiderActiveOrders(id, tx);
    if (incremented === 0) {
      throw new ApiError(
        409,
        "RIDER_AT_CAPACITY",
        "Rider has reached maximum active order capacity"
      );
    }

    // (c) Atomically assign the order if still READY and unassigned.
    const assigned = await tx.order.updateMany({
      where: {
        id: offer.orderId,
        status: "READY",
        riderId: null,
      },
      data: {
        riderId: id,
        dispatchStatus: "ASSIGNED",
        assignedAt: now,
        version: { increment: 1 },
      },
    });

    if (assigned.count === 0) {
      throw new ApiError(
        409,
        "ORDER_ALREADY_ASSIGNED",
        "Order is already assigned or no longer READY"
      );
    }

    // (d) Expire any competing active offers and append audit event.
    await expireOtherActiveOffersForOrder(
      { orderId: offer.orderId, excludeOfferId: offerId, now },
      tx
    );

    await createOrderEvent(
      {
        orderId: offer.orderId,
        eventType: "RIDER_ASSIGNED",
        fromStatus: "READY",
        toStatus: "READY",
        actorId: req.user.id,
        metadata: { offerId, riderId: id },
      },
      tx
    );

    const updatedOrder = await tx.order.findUniqueOrThrow({
      where: { id: offer.orderId },
      select: { id: true, status: true, total: true },
    });
    const serialized = serializeOrder(updatedOrder);

    return {
      id: serialized.id,
      status: serialized.status,
      total: serialized.total,
      offer_id: offerId,
      order_id: serialized.id,
      rider_id: id,
    };
  });

  void publishOrderUpdate(result.order_id);

  res.status(200).json(result);
});

export const rejectOffer = asyncHandler(async (req, res) => {
  const { id, offerId } = validateParams(
    riderOfferParamsSchema,
    req.params,
    "Invalid rider or offer ID"
  );
  assertRiderSelfOrAdmin(req.user, id);

  const orderId = await prisma.$transaction(async (tx) => {
    const now = new Date();
    const offer = await findDispatchOfferById(offerId, tx);

    if (!offer) {
      throw new ApiError(404, "OFFER_NOT_FOUND", "Dispatch offer not found");
    }
    if (offer.riderId !== id) {
      throw new ApiError(
        403,
        "FORBIDDEN",
        "This offer belongs to another rider"
      );
    }

    const rejected = await atomicRejectOffer(
      { id: offerId, riderId: id, now },
      tx
    );
    if (rejected.count === 0) {
      if (offer.status === "EXPIRED" || offer.expiresAt <= now) {
        throw new ApiError(409, "OFFER_EXPIRED", "Dispatch offer has expired");
      }
      throw new ApiError(
        409,
        "OFFER_NOT_ACTIVE",
        "Dispatch offer is no longer active"
      );
    }

    await createOrderEvent(
      {
        orderId: offer.orderId,
        eventType: "OFFER_REJECTED",
        actorId: req.user.id,
        metadata: { offerId, riderId: id },
      },
      tx
    );

    return offer.orderId;
  });

  await enqueueOrderDispatch(orderId, 0, 0);

  res.status(200).json({
    offer_id: offerId,
    order_id: orderId,
    status: "REJECTED",
  });
});
