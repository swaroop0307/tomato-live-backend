import { getSurgeSnapshot } from "../services/surge.service.js";
import { asyncHandler } from "../utils/asyncHandler.js";

export const getDispatchSurge = asyncHandler(async (req, res) => {
  const fresh = req.query.fresh === "true" || req.query.fresh === "1";
  const snapshot = await getSurgeSnapshot({ fresh });
  res.status(200).json(snapshot);
});
