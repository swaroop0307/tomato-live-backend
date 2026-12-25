import { prisma } from "../db/index.js";
import { answerSupportQuestion } from "../services/support.service.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { supportAskSchema } from "../utils/schemas.js";
import { validateBody } from "../utils/validate.js";

function assertSupportOrderAccess(user, order) {
  if (user.role === "ADMIN") {
    return;
  }
  if (user.role === "CUSTOMER" && order.customerId === user.id) {
    return;
  }
  if (user.role === "RESTAURANT" && order.restaurantId === user.id) {
    return;
  }
  if (user.role === "RIDER" && order.riderId === user.id) {
    return;
  }
  throw new ApiError(403, "FORBIDDEN", "You do not have access to this order");
}

export const askSupport = asyncHandler(async (req, res) => {
  if (!req.user) {
    throw new ApiError(401, "UNAUTHORIZED", "Authentication required");
  }

  const { question, order_id, orderId } = validateBody(
    supportAskSchema,
    req.body
  );
  let targetOrderId = order_id ?? orderId;

  if (!targetOrderId) {
    if (req.user.role !== "CUSTOMER") {
      throw new ApiError(
        400,
        "VALIDATION_ERROR",
        "order_id is required for non-customer roles"
      );
    }

    const latestOrder = await prisma.order.findFirst({
      where: { customerId: req.user.id },
      orderBy: { placedAt: "desc" },
      select: { id: true },
    });

    if (!latestOrder) {
      throw new ApiError(
        404,
        "NOT_FOUND",
        "No orders found for this customer"
      );
    }
    targetOrderId = latestOrder.id;
  }

  const order = await prisma.order.findUnique({
    where: { id: targetOrderId },
    select: {
      id: true,
      customerId: true,
      restaurantId: true,
      riderId: true,
    },
  });

  if (!order) {
    throw new ApiError(404, "NOT_FOUND", "Order not found");
  }

  assertSupportOrderAccess(req.user, order);

  const result = await answerSupportQuestion({
    orderId: order.id,
    question,
  });

  res.status(200).json(result);
});
