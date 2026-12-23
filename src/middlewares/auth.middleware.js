import { ALLOWED_ROLES } from "../constants.js";
import { ApiError } from "../utils/ApiError.js";
import { isTokenExpiredError, verifyToken } from "../utils/jwt.js";

const VALID_ROLES = new Set(ALLOWED_ROLES);

function isAuthUserPayload(payload) {
  if (typeof payload !== "object" || payload === null) {
    return false;
  }
  return (
    typeof payload.id === "string" &&
    typeof payload.email === "string" &&
    typeof payload.name === "string" &&
    typeof payload.role === "string" &&
    VALID_ROLES.has(payload.role)
  );
}

export function allowQueryToken(req, _res, next) {
  if (!req.headers.authorization && typeof req.query.token === "string") {
    req.headers.authorization = `Bearer ${req.query.token}`;
  }
  next();
}

export function requireAuth(req, _res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    next(
      new ApiError(
        401,
        "UNAUTHORIZED",
        "Missing or invalid Authorization header"
      )
    );
    return;
  }

  const token = authHeader.slice("Bearer ".length).trim();
  if (!token) {
    next(new ApiError(401, "UNAUTHORIZED", "Missing bearer token"));
    return;
  }

  try {
    const decoded = verifyToken(token);
    if (!isAuthUserPayload(decoded)) {
      next(new ApiError(401, "UNAUTHORIZED", "Invalid token payload"));
      return;
    }

    req.user = {
      id: decoded.id,
      email: decoded.email,
      name: decoded.name,
      role: decoded.role,
    };
    next();
  } catch (err) {
    if (isTokenExpiredError(err)) {
      next(new ApiError(401, "UNAUTHORIZED", "Token has expired"));
      return;
    }
    next(new ApiError(401, "UNAUTHORIZED", "Invalid token"));
  }
}

export function requireRole(...allowedRoles) {
  return (req, _res, next) => {
    if (!req.user) {
      next(new ApiError(401, "UNAUTHORIZED", "Authentication required"));
      return;
    }

    if (!allowedRoles.includes(req.user.role)) {
      next(new ApiError(403, "FORBIDDEN", "Insufficient permissions"));
      return;
    }

    next();
  };
}
