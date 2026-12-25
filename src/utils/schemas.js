import { z } from "zod";

export const roleSchema = z.enum(["CUSTOMER", "RESTAURANT", "RIDER", "ADMIN"]);

export const orderStatusSchema = z.enum([
  "PLACED",
  "ACCEPTED",
  "READY",
  "PICKED_UP",
  "DELIVERED",
  "CANCELLED",
]);

function validateRestaurantCoords(data, ctx) {
  if (data.role === "RESTAURANT") {
    if (data.lat === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["lat"],
        message: "lat is required when role is RESTAURANT",
      });
    }
    if (data.lng === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["lng"],
        message: "lng is required when role is RESTAURANT",
      });
    }
  }
}

// Auth schemas
export const registerSchema = z
  .object({
    email: z.string().trim().toLowerCase().email("Valid email is required"),
    password: z.string().min(6, "Password must be at least 6 characters"),
    name: z.string().trim().min(1, "Name is required"),
    role: roleSchema,
    lat: z.number().finite().min(-90).max(90).optional(),
    lng: z.number().finite().min(-180).max(180).optional(),
    capacity: z.number().int().min(1).max(20).optional(),
  })
  .superRefine(validateRestaurantCoords);

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email("Valid email is required"),
  password: z.string().min(1, "Password is required"),
});

// Eval schemas
export const actorSchema = z
  .object({
    email: z.string().trim().toLowerCase().email("Valid email is required"),
    password: z.string().min(1, "Password cannot be empty").optional(),
    name: z.string().trim().min(1, "Name cannot be empty").optional(),
    role: roleSchema,
    lat: z.number().finite().min(-90).max(90).optional(),
    lng: z.number().finite().min(-180).max(180).optional(),
    capacity: z.number().int().min(1).max(20).optional(),
  })
  .superRefine(validateRestaurantCoords);

export const createActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(500).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z
    .object({
      lat: z.number().finite().min(-90).max(90),
      lng: z.number().finite().min(-180).max(180),
    })
    .default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

// Order schemas
export const orderItemSchema = z.object({
  name: z.string().trim().min(1, "Item name is required"),
  quantity: z.number().int().min(1).max(99),
  unitPrice: z.number().finite().positive("unitPrice must be greater than 0"),
});

export const createOrderSchema = z.object({
  restaurantId: z.uuid("restaurantId must be a valid UUID"),
  items: z.array(orderItemSchema).min(1, "At least one item is required"),
  dropoffLat: z.number().finite().min(-90).max(90),
  dropoffLng: z.number().finite().min(-180).max(180),
});

export const transitionBodySchema = z
  .object({
    version: z.number().int().positive().optional(),
  })
  .optional()
  .default({});

export const cancelOrderSchema = z
  .object({
    version: z.number().int().positive().optional(),
    reason: z.string().trim().max(500).optional(),
  })
  .optional()
  .default({});

export const listOrdersQuerySchema = z.object({
  status: orderStatusSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

export const orderIdParamSchema = z.object({
  id: z.uuid("Order id must be a valid UUID"),
});

export const updateOrderStatusSchema = z.object({
  status: z.enum(["ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"]),
  version: z.number().int().positive().optional(),
  reason: z.string().trim().max(500).optional(),
});

// Payment schemas
export const paymentWebhookSchema = z.object({
  id: z.string().trim().min(1, "id is required").max(128),
  type: z.enum(["payment.succeeded", "payment.failed"]),
  data: z.object({
    order_id: z.uuid("data.order_id must be a valid UUID"),
    amount: z.union([
      z.number().finite().positive("amount must be greater than 0"),
      z
        .string()
        .trim()
        .regex(/^\d+(\.\d{1,2})?$/, "amount must be a valid positive decimal")
        .transform((value) => Number(value))
        .refine((value) => Number.isFinite(value) && value > 0, {
          message: "amount must be greater than 0",
        }),
    ]),
  }),
});

export const paymentOrderIdParamSchema = z.object({
  orderId: z.uuid("orderId must be a valid UUID"),
});

// Rider schemas
export const riderIdParamSchema = z.object({
  id: z.uuid("Rider id must be a valid UUID"),
});

export const riderOfferParamsSchema = z.object({
  id: z.uuid("Rider id must be a valid UUID"),
  offerId: z.uuid("Offer id must be a valid UUID"),
});

export const riderLocationSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
});

// Support schemas
export const supportAskSchema = z.object({
  question: z.string().trim().min(1, "question is required").max(1000),
  order_id: z.uuid("order_id must be a valid UUID").optional(),
  orderId: z.uuid("orderId must be a valid UUID").optional(),
});
