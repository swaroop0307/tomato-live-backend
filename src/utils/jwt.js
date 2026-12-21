import jwt from "jsonwebtoken";
import { env, JWT_EXPIRY } from "../constants.js";

export function signToken(payload) {
  return jwt.sign(
    {
      id: payload.id,
      email: payload.email,
      name: payload.name,
      role: payload.role,
    },
    env.JWT_SECRET,
    { expiresIn: JWT_EXPIRY }
  );
}

export function verifyToken(token) {
  return jwt.verify(token, env.JWT_SECRET);
}

export function isTokenExpiredError(err) {
  return err instanceof jwt.TokenExpiredError;
}
