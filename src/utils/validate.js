import { z } from "zod";
import { ApiError } from "./ApiError.js";

function parseSchema(schema, data, message) {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new ApiError(
      400,
      "VALIDATION_ERROR",
      message,
      z.flattenError(result.error)
    );
  }
  return result.data;
}

export function validateBody(schema, body) {
  return parseSchema(schema, body, "Invalid request body");
}

export function validateQuery(schema, query) {
  return parseSchema(schema, query, "Invalid query parameters");
}

export function validateParams(
  schema,
  params,
  message = "Invalid route parameters"
) {
  return parseSchema(schema, params, message);
}
