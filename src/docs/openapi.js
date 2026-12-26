const errorResponse = (description) => ({
  description,
  content: {
    "application/json": {
      schema: { $ref: "#/components/schemas/ErrorResponse" },
    },
  },
});

const uuidParam = (name, description) => ({
  name,
  in: "path",
  required: true,
  description,
  schema: { type: "string", format: "uuid" },
});

const orderActionOperation = (summary, description, roles, includeReason = false) => ({
  tags: ["Orders"],
  summary,
  description: `${description} Allowed roles: ${roles.join(", ")}. Role check (403) runs before state/version checks (409).`,
  security: [{ BearerAuth: [] }],
  parameters: [uuidParam("id", "Order UUID")],
  requestBody: {
    required: false,
    content: {
      "application/json": {
        schema: {
          $ref: includeReason
            ? "#/components/schemas/CancelOrderBody"
            : "#/components/schemas/TransitionBody",
        },
      },
    },
  },
  responses: {
    200: {
      description: "Order transitioned",
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/OrderEnvelope" },
        },
      },
    },
    400: { $ref: "#/components/responses/BadRequest" },
    401: { $ref: "#/components/responses/Unauthorized" },
    403: { $ref: "#/components/responses/Forbidden" },
    404: { $ref: "#/components/responses/NotFound" },
    409: { $ref: "#/components/responses/Conflict" },
  },
});

export const openapiSpec = {
  openapi: "3.0.3",
  info: {
    title: "Tomato Live API",
    version: "1.0.0",
    description:
      "Real-time food delivery backend (Express 4, Prisma 6, Neon Postgres, Redis, BullMQ).",
  },
  servers: [{ url: "/" }],
  components: {
    securitySchemes: {
      BearerAuth: {
        type: "http",
        scheme: "bearer",
        bearerFormat: "JWT",
      },
    },
    responses: {
      BadRequest: errorResponse("Validation or malformed request error"),
      Unauthorized: errorResponse("Missing, invalid, or expired credentials"),
      Forbidden: errorResponse("Insufficient role or resource ownership"),
      NotFound: errorResponse("Resource not found"),
      Conflict: errorResponse(
        "State, version, capacity, or idempotency conflict"
      ),
    },
    schemas: {
      ErrorResponse: {
        type: "object",
        required: ["error"],
        properties: {
          error: {
            type: "object",
            required: ["code", "message"],
            properties: {
              code: { type: "string" },
              message: { type: "string" },
              details: {},
            },
          },
        },
      },
      Role: {
        type: "string",
        enum: ["CUSTOMER", "RESTAURANT", "RIDER", "ADMIN"],
      },
      OrderStatus: {
        type: "string",
        enum: [
          "PLACED",
          "ACCEPTED",
          "READY",
          "PICKED_UP",
          "DELIVERED",
          "CANCELLED",
        ],
      },
      User: {
        type: "object",
        properties: {
          id: { type: "string", format: "uuid" },
          email: { type: "string", format: "email" },
          name: { type: "string" },
          role: { $ref: "#/components/schemas/Role" },
          createdAt: { type: "string", format: "date-time" },
          restaurant: { type: "object", nullable: true },
          rider: { type: "object", nullable: true },
        },
      },
      AuthResponse: {
        type: "object",
        properties: {
          user: { $ref: "#/components/schemas/User" },
          token: { type: "string" },
        },
      },
      OrderItem: {
        type: "object",
        required: ["name", "quantity", "unitPrice"],
        properties: {
          name: { type: "string", minLength: 1 },
          quantity: { type: "integer", minimum: 1, maximum: 99 },
          unitPrice: { type: "number", exclusiveMinimum: 0 },
        },
      },
      Order: {
        type: "object",
        properties: {
          id: { type: "string", format: "uuid" },
          customerId: { type: "string", format: "uuid" },
          restaurantId: { type: "string", format: "uuid" },
          riderId: { type: "string", format: "uuid", nullable: true },
          status: { $ref: "#/components/schemas/OrderStatus" },
          paymentStatus: { type: "string", enum: ["PENDING", "PAID", "FAILED"] },
          dispatchStatus: {
            type: "string",
            enum: ["UNASSIGNED", "OFFERING", "ASSIGNED", "EXHAUSTED"],
          },
          items: {
            type: "array",
            items: { $ref: "#/components/schemas/OrderItem" },
          },
          total: { type: "string", example: "300.00" },
          version: { type: "integer" },
          placedAt: { type: "string", format: "date-time" },
        },
      },
      OrderEnvelope: {
        type: "object",
        description:
          "Includes top-level id, status, total alongside full order object.",
        properties: {
          id: { type: "string", format: "uuid" },
          status: { $ref: "#/components/schemas/OrderStatus" },
          total: { type: "string", example: "300.00" },
          order: { $ref: "#/components/schemas/Order" },
        },
      },
      TransitionBody: {
        type: "object",
        properties: {
          version: { type: "integer", minimum: 1 },
        },
      },
      CancelOrderBody: {
        type: "object",
        properties: {
          version: { type: "integer", minimum: 1 },
          reason: { type: "string", maxLength: 500 },
        },
      },
      OrderEvent: {
        type: "object",
        properties: {
          id: { type: "string", format: "uuid" },
          orderId: { type: "string", format: "uuid" },
          eventType: { type: "string" },
          fromStatus: {
            allOf: [{ $ref: "#/components/schemas/OrderStatus" }],
            nullable: true,
          },
          toStatus: {
            allOf: [{ $ref: "#/components/schemas/OrderStatus" }],
            nullable: true,
          },
          actorId: { type: "string", nullable: true },
          metadata: { type: "object", nullable: true },
          createdAt: { type: "string", format: "date-time" },
        },
      },
      TrackingFrame: {
        type: "object",
        properties: {
          type: {
            type: "string",
            enum: ["snapshot", "status_update", "location_update"],
          },
          order_id: { type: "string", format: "uuid" },
          status: { $ref: "#/components/schemas/OrderStatus" },
          rider_id: { type: "string", format: "uuid", nullable: true },
          rider_location: {
            type: "object",
            nullable: true,
            properties: {
              lat: { type: "number" },
              lng: { type: "number" },
            },
          },
          distance_km: { type: "number" },
          eta_seconds: { type: "integer" },
          eta_minutes: { type: "integer" },
          eta_at: { type: "string", format: "date-time", nullable: true },
          updated_at: { type: "string", format: "date-time" },
        },
      },
    },
  },
  paths: {
    "/health": {
      get: {
        tags: ["Health"],
        summary: "Health check",
        description: "Checks PostgreSQL (`SELECT 1`) and Redis (`PING`).",
        responses: {
          200: {
            description: "All dependencies healthy",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    status: { type: "string", example: "ok" },
                    checks: {
                      type: "object",
                      properties: {
                        postgres: { type: "boolean" },
                        redis: { type: "boolean" },
                      },
                    },
                  },
                },
              },
            },
          },
          503: { description: "One or more dependencies degraded" },
        },
      },
    },
    "/api/auth/register": {
      post: {
        tags: ["Auth"],
        summary: "Register user",
        description:
          "Self-registration for CUSTOMER, RESTAURANT (requires lat/lng), or RIDER. ADMIN registration returns 403.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["email", "password", "name", "role"],
                properties: {
                  email: { type: "string", format: "email" },
                  password: { type: "string", minLength: 6 },
                  name: { type: "string", minLength: 1 },
                  role: { $ref: "#/components/schemas/Role" },
                  lat: { type: "number", minimum: -90, maximum: 90 },
                  lng: { type: "number", minimum: -180, maximum: 180 },
                  capacity: { type: "integer", minimum: 1, maximum: 20 },
                },
              },
            },
          },
        },
        responses: {
          201: {
            description: "User registered",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/AuthResponse" },
              },
            },
          },
          400: { $ref: "#/components/responses/BadRequest" },
          403: { $ref: "#/components/responses/Forbidden" },
          409: { $ref: "#/components/responses/Conflict" },
        },
      },
    },
    "/api/auth/login": {
      post: {
        tags: ["Auth"],
        summary: "Login",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["email", "password"],
                properties: {
                  email: { type: "string", format: "email" },
                  password: { type: "string", minLength: 1 },
                },
              },
            },
          },
        },
        responses: {
          200: {
            description: "Authenticated",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/AuthResponse" },
              },
            },
          },
          400: { $ref: "#/components/responses/BadRequest" },
          401: { $ref: "#/components/responses/Unauthorized" },
        },
      },
    },
    "/api/auth/me": {
      get: {
        tags: ["Auth"],
        summary: "Get current user",
        security: [{ BearerAuth: [] }],
        responses: {
          200: {
            description: "Current user profile",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    user: { $ref: "#/components/schemas/User" },
                  },
                },
              },
            },
          },
          401: { $ref: "#/components/responses/Unauthorized" },
          404: { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/api/orders": {
      post: {
        tags: ["Orders"],
        summary: "Create order",
        description:
          "CUSTOMER only. Requires `Idempotency-Key` header (1-128 chars; missing -> 400 `MISSING_IDEMPOTENCY_KEY`). Replays return stored response with `Idempotency-Replayed: true`; mismatched user/payload returns 409 `IDEMPOTENCY_KEY_CONFLICT`. Returns `{ id, status, total, order }`.",
        security: [{ BearerAuth: [] }],
        parameters: [
          {
            name: "Idempotency-Key",
            in: "header",
            required: true,
            schema: { type: "string", minLength: 1, maxLength: 128 },
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["restaurantId", "items", "dropoffLat", "dropoffLng"],
                properties: {
                  restaurantId: { type: "string", format: "uuid" },
                  items: {
                    type: "array",
                    minItems: 1,
                    items: { $ref: "#/components/schemas/OrderItem" },
                  },
                  dropoffLat: { type: "number", minimum: -90, maximum: 90 },
                  dropoffLng: { type: "number", minimum: -180, maximum: 180 },
                },
              },
            },
          },
        },
        responses: {
          201: {
            description: "Order created (or 201 replayed with Idempotency-Replayed: true)",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/OrderEnvelope" },
              },
            },
          },
          400: { $ref: "#/components/responses/BadRequest" },
          401: { $ref: "#/components/responses/Unauthorized" },
          403: { $ref: "#/components/responses/Forbidden" },
          404: { $ref: "#/components/responses/NotFound" },
          409: { $ref: "#/components/responses/Conflict" },
        },
      },
      get: {
        tags: ["Orders"],
        summary: "List orders",
        description:
          "Scoped by caller role (CUSTOMER, RESTAURANT, RIDER, or all for ADMIN).",
        security: [{ BearerAuth: [] }],
        parameters: [
          {
            name: "status",
            in: "query",
            schema: { $ref: "#/components/schemas/OrderStatus" },
          },
          {
            name: "limit",
            in: "query",
            schema: { type: "integer", minimum: 1, maximum: 100, default: 20 },
          },
          {
            name: "offset",
            in: "query",
            schema: { type: "integer", minimum: 0, default: 0 },
          },
        ],
        responses: {
          200: {
            description: "Paginated orders",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    orders: {
                      type: "array",
                      items: { $ref: "#/components/schemas/Order" },
                    },
                    pagination: {
                      type: "object",
                      properties: {
                        total: { type: "integer" },
                        limit: { type: "integer" },
                        offset: { type: "integer" },
                      },
                    },
                  },
                },
              },
            },
          },
          400: { $ref: "#/components/responses/BadRequest" },
          401: { $ref: "#/components/responses/Unauthorized" },
        },
      },
    },
    "/api/orders/{id}": {
      get: {
        tags: ["Orders"],
        summary: "Get order by ID",
        description:
          "Allowed for owning CUSTOMER, RESTAURANT, assigned RIDER, or ADMIN. Returns `{ id, status, total, order }`.",
        security: [{ BearerAuth: [] }],
        parameters: [uuidParam("id", "Order UUID")],
        responses: {
          200: {
            description: "Order details with events",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/OrderEnvelope" },
              },
            },
          },
          400: { $ref: "#/components/responses/BadRequest" },
          401: { $ref: "#/components/responses/Unauthorized" },
          403: { $ref: "#/components/responses/Forbidden" },
          404: { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/api/orders/{id}/events": {
      get: {
        tags: ["Orders"],
        summary: "Get order audit events",
        security: [{ BearerAuth: [] }],
        parameters: [uuidParam("id", "Order UUID")],
        responses: {
          200: {
            description: "Chronological order events",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    events: {
                      type: "array",
                      items: { $ref: "#/components/schemas/OrderEvent" },
                    },
                  },
                },
              },
            },
          },
          400: { $ref: "#/components/responses/BadRequest" },
          401: { $ref: "#/components/responses/Unauthorized" },
          403: { $ref: "#/components/responses/Forbidden" },
          404: { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/api/orders/{id}/status": {
      post: {
        tags: ["Orders"],
        summary: "Transition order status",
        description:
          "Unified status transition endpoint (`ACCEPTED`, `READY`, `PICKED_UP`, `DELIVERED`, `CANCELLED`). Returns `{ id, status, total, order }`. Role check (403) runs before state/version checks (409: `INVALID_STATE_TRANSITION`, `VERSION_CONFLICT`, `ORDER_NOT_PAID`).",
        security: [{ BearerAuth: [] }],
        parameters: [uuidParam("id", "Order UUID")],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["status"],
                properties: {
                  status: {
                    type: "string",
                    enum: [
                      "ACCEPTED",
                      "READY",
                      "PICKED_UP",
                      "DELIVERED",
                      "CANCELLED",
                    ],
                  },
                  version: { type: "integer", minimum: 1 },
                  reason: { type: "string", maxLength: 500 },
                },
              },
            },
          },
        },
        responses: {
          200: {
            description: "Order updated",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/OrderEnvelope" },
              },
            },
          },
          400: { $ref: "#/components/responses/BadRequest" },
          401: { $ref: "#/components/responses/Unauthorized" },
          403: { $ref: "#/components/responses/Forbidden" },
          404: { $ref: "#/components/responses/NotFound" },
          409: { $ref: "#/components/responses/Conflict" },
        },
      },
    },
    "/api/orders/{id}/accept": {
      post: orderActionOperation(
        "Accept order",
        "Transitions PLACED -> ACCEPTED (requires paymentStatus=PAID, else 409 ORDER_NOT_PAID; 409 INVALID_STATE_TRANSITION / VERSION_CONFLICT). Returns `{ id, status, total, order }`.",
        ["RESTAURANT", "ADMIN"]
      ),
    },
    "/api/orders/{id}/ready": {
      post: orderActionOperation(
        "Mark order ready",
        "Transitions ACCEPTED -> READY and enqueues async rider dispatch. Returns `{ id, status, total, order }`.",
        ["RESTAURANT", "ADMIN"]
      ),
    },
    "/api/orders/{id}/pickup": {
      post: orderActionOperation(
        "Pick up order",
        "Transitions READY -> PICKED_UP by assigned rider. Returns `{ id, status, total, order }`.",
        ["RIDER", "ADMIN"]
      ),
    },
    "/api/orders/{id}/deliver": {
      post: orderActionOperation(
        "Deliver order",
        "Transitions PICKED_UP -> DELIVERED by assigned rider and decrements activeOrdersCount. Returns `{ id, status, total, order }`.",
        ["RIDER", "ADMIN"]
      ),
    },
    "/api/orders/{id}/cancel": {
      post: orderActionOperation(
        "Cancel order",
        "Cancels order (CUSTOMER from PLACED only; RESTAURANT/ADMIN from PLACED/ACCEPTED/READY). Returns `{ id, status, total, order }`.",
        ["CUSTOMER", "RESTAURANT", "ADMIN"],
        true
      ),
    },
    "/api/orders/{id}/track": {
      get: {
        tags: ["Tracking"],
        summary: "Live order tracking stream (SSE)",
        description:
          "Server-Sent Events (`text/event-stream`). Authenticate via `Authorization: Bearer <jwt>` OR `?token=<jwt>` query parameter (for browser `EventSource`). Sends plain `data: <json>` frames (`snapshot`, `status_update`, `location_update`), `: heartbeat\\n\\n` every 15s, and closes after `DELIVERED` or `CANCELLED`.",
        security: [{ BearerAuth: [] }],
        parameters: [
          uuidParam("id", "Order UUID"),
          {
            name: "token",
            in: "query",
            required: false,
            description: "JWT token fallback for browser EventSource",
            schema: { type: "string" },
          },
        ],
        responses: {
          200: {
            description: "SSE stream of TrackingFrame JSON payloads",
            content: {
              "text/event-stream": {
                schema: { $ref: "#/components/schemas/TrackingFrame" },
              },
            },
          },
          401: { $ref: "#/components/responses/Unauthorized" },
          403: { $ref: "#/components/responses/Forbidden" },
          404: { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/api/riders/{id}/location": {
      post: {
        tags: ["Riders"],
        summary: "Update rider GPS location",
        description: "Allowed for RIDER (self) or ADMIN.",
        security: [{ BearerAuth: [] }],
        parameters: [uuidParam("id", "Rider UUID")],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["lat", "lng"],
                properties: {
                  lat: { type: "number", minimum: -90, maximum: 90 },
                  lng: { type: "number", minimum: -180, maximum: 180 },
                },
              },
            },
          },
        },
        responses: {
          200: { description: "Location recorded in Redis" },
          400: { $ref: "#/components/responses/BadRequest" },
          401: { $ref: "#/components/responses/Unauthorized" },
          403: { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
    "/api/riders/{id}/offers": {
      get: {
        tags: ["Riders"],
        summary: "List active dispatch offers for rider",
        description: "Allowed for RIDER (self) or ADMIN.",
        security: [{ BearerAuth: [] }],
        parameters: [uuidParam("id", "Rider UUID")],
        responses: {
          200: {
            description: "Active pending offers",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    offers: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          offer_id: { type: "string", format: "uuid" },
                          order_id: { type: "string", format: "uuid" },
                          expires_at: { type: "string", format: "date-time" },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          401: { $ref: "#/components/responses/Unauthorized" },
          403: { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
    "/api/riders/{id}/offers/{offerId}/accept": {
      post: {
        tags: ["Riders"],
        summary: "Accept dispatch offer",
        description:
          "Allowed for RIDER (self) or ADMIN. 409 codes: `OFFER_EXPIRED`, `OFFER_NOT_ACTIVE`, `RIDER_AT_CAPACITY`, `ORDER_ALREADY_ASSIGNED`.",
        security: [{ BearerAuth: [] }],
        parameters: [
          uuidParam("id", "Rider UUID"),
          uuidParam("offerId", "Dispatch offer UUID"),
        ],
        responses: {
          200: { description: "Offer accepted and order assigned" },
          401: { $ref: "#/components/responses/Unauthorized" },
          403: { $ref: "#/components/responses/Forbidden" },
          404: { $ref: "#/components/responses/NotFound" },
          409: { $ref: "#/components/responses/Conflict" },
        },
      },
    },
    "/api/riders/{id}/offers/{offerId}/reject": {
      post: {
        tags: ["Riders"],
        summary: "Reject dispatch offer",
        description:
          "Allowed for RIDER (self) or ADMIN. Marks offer REJECTED and re-enqueues dispatch.",
        security: [{ BearerAuth: [] }],
        parameters: [
          uuidParam("id", "Rider UUID"),
          uuidParam("offerId", "Dispatch offer UUID"),
        ],
        responses: {
          200: { description: "Offer rejected" },
          401: { $ref: "#/components/responses/Unauthorized" },
          403: { $ref: "#/components/responses/Forbidden" },
          404: { $ref: "#/components/responses/NotFound" },
          409: { $ref: "#/components/responses/Conflict" },
        },
      },
    },
    "/api/payments/webhook": {
      post: {
        tags: ["Payments"],
        summary: "Payment webhook",
        description:
          'No JWT. Verified via `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Duplicate `id` returns 200.',
        parameters: [
          {
            name: "X-Signature",
            in: "header",
            required: true,
            schema: { type: "string" },
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["id", "type", "data"],
                properties: {
                  id: { type: "string", minLength: 1, maxLength: 128 },
                  type: {
                    type: "string",
                    enum: ["payment.succeeded", "payment.failed"],
                  },
                  data: {
                    type: "object",
                    required: ["order_id", "amount"],
                    properties: {
                      order_id: { type: "string", format: "uuid" },
                      amount: {
                        oneOf: [{ type: "number" }, { type: "string" }],
                      },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          200: { description: "Webhook processed or deduplicated" },
          400: { $ref: "#/components/responses/BadRequest" },
          401: {
            description: "INVALID_WEBHOOK_SIGNATURE",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
          404: { $ref: "#/components/responses/NotFound" },
          409: { $ref: "#/components/responses/Conflict" },
        },
      },
    },
    "/api/payments/orders/{orderId}": {
      get: {
        tags: ["Payments"],
        summary: "Get order payment status",
        description: "Allowed for owning CUSTOMER, RESTAURANT, or ADMIN.",
        security: [{ BearerAuth: [] }],
        parameters: [uuidParam("orderId", "Order UUID")],
        responses: {
          200: { description: "Order payment status and events" },
          401: { $ref: "#/components/responses/Unauthorized" },
          403: { $ref: "#/components/responses/Forbidden" },
          404: { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/api/eval/actors": {
      post: {
        tags: ["Eval"],
        summary: "Seed evaluation actors",
        description:
          "Mounted ONLY when `ENABLE_EVAL_HOOKS=true`. Creates riders, restaurants, and customers with JWT tokens.",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: {
                  riders: { type: "integer", minimum: 0, default: 0 },
                  restaurants: { type: "integer", minimum: 0, default: 0 },
                  customers: { type: "integer", minimum: 0, default: 0 },
                  near: {
                    type: "object",
                    properties: {
                      lat: { type: "number" },
                      lng: { type: "number" },
                    },
                  },
                  rider_capacity: { type: "integer", minimum: 1, default: 2 },
                },
              },
            },
          },
        },
        responses: {
          201: {
            description: "Actors created",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    riders: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          id: { type: "string", format: "uuid" },
                          token: { type: "string" },
                          capacity: { type: "integer" },
                        },
                      },
                    },
                    restaurants: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          id: { type: "string", format: "uuid" },
                          token: { type: "string" },
                        },
                      },
                    },
                    customers: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          id: { type: "string", format: "uuid" },
                          token: { type: "string" },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          400: { $ref: "#/components/responses/BadRequest" },
        },
      },
    },
    "/api/support/ask": {
      post: {
        tags: ["Support"],
        summary: "Ask AI order support",
        description:
          "Grounded AI support with strict server-side RBAC and order-bound zero-arg tools. Falls back deterministically if GEMINI_API_KEY is unset or grounding fails.",
        security: [{ BearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["question"],
                properties: {
                  question: { type: "string", minLength: 1, maxLength: 1000 },
                  order_id: { type: "string", format: "uuid" },
                  orderId: { type: "string", format: "uuid" },
                },
              },
            },
          },
        },
        responses: {
          200: {
            description: "Grounded support response",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    answer: { type: "string" },
                    order_id: { type: "string", format: "uuid" },
                    status: { $ref: "#/components/schemas/OrderStatus" },
                    eta_minutes: { type: "integer", nullable: true },
                    delay_classification: {
                      type: "object",
                      properties: {
                        is_delayed: { type: "boolean" },
                        delay_reason: { type: "string" },
                        severity: {
                          type: "string",
                          enum: ["NONE", "LOW", "MEDIUM", "HIGH"],
                        },
                        evidence: { type: "string" },
                      },
                    },
                    tool_calls: {
                      type: "array",
                      items: { type: "string" },
                    },
                    mode: {
                      type: "string",
                      enum: ["llm_tool_call", "grounded_fallback"],
                    },
                  },
                },
              },
            },
          },
          400: { $ref: "#/components/responses/BadRequest" },
          401: { $ref: "#/components/responses/Unauthorized" },
          403: { $ref: "#/components/responses/Forbidden" },
          404: { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/api/dispatch/surge": {
      get: {
        tags: ["Dispatch"],
        summary: "Get live surge pricing & dispatch scaling snapshot",
        description:
          "Computes demand-to-supply ratio from online riders (Redis) and unassigned READY orders (Postgres), cached in Redis for 5s. Returns dynamic surgeMultiplier, searchRadiusKm, and batching corridor thresholds. Pass `?fresh=true` to bypass cache.",
        parameters: [
          {
            name: "fresh",
            in: "query",
            required: false,
            schema: { type: "boolean", default: false },
          },
        ],
        responses: {
          200: {
            description: "Current surge snapshot",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    surgeLevel: {
                      type: "string",
                      enum: ["LOW", "NORMAL", "HIGH", "SURGE"],
                    },
                    surgeMultiplier: { type: "number", example: 1.5 },
                    searchRadiusKm: { type: "number", example: 8 },
                    maxPickupKm: { type: "number", example: 3.5 },
                    maxDetourKm: { type: "number", example: 4.0 },
                    demandRatio: { type: "number", example: 1.25 },
                    pendingReadyOrders: { type: "integer" },
                    onlineRiders: { type: "integer" },
                    computedAt: { type: "string", format: "date-time" },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
};
