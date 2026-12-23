const ROAD_FACTOR = 1.3;
const SPEED_KMH = 20;
const EARTH_RADIUS_KM = 6371;

function toRadians(degrees) {
  return (degrees * Math.PI) / 180;
}

/**
 * Great-circle distance in km between two WGS84 coordinates.
 */
export function haversineKm(lat1, lng1, lat2, lng2) {
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLng / 2) ** 2;
  return EARTH_RADIUS_KM * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

/**
 * Computes dynamic road distance & ETA for an order based on its status and rider location.
 */
export function calculateOrderEta({
  status,
  pickupLat,
  pickupLng,
  dropoffLat,
  dropoffLng,
  riderLocation,
}) {
  if (status === "DELIVERED" || status === "CANCELLED") {
    return {
      distance_km: 0,
      eta_seconds: 0,
      eta_minutes: 0,
      eta_at: null,
    };
  }

  const pickupToDropoffKm =
    haversineKm(pickupLat, pickupLng, dropoffLat, dropoffLng) * ROAD_FACTOR;

  let roadKm = pickupToDropoffKm;
  let extraSeconds = 0;
  let minSeconds = 0;

  if (status === "PICKED_UP") {
    if (riderLocation) {
      roadKm =
        haversineKm(
          riderLocation.lat,
          riderLocation.lng,
          dropoffLat,
          dropoffLng
        ) * ROAD_FACTOR;
    }
    if (roadKm > 0) {
      minSeconds = 60;
    }
  } else if (status === "READY") {
    if (riderLocation) {
      const riderToPickupKm =
        haversineKm(
          riderLocation.lat,
          riderLocation.lng,
          pickupLat,
          pickupLng
        ) * ROAD_FACTOR;
      roadKm = riderToPickupKm + pickupToDropoffKm;
      extraSeconds = 120;
    } else {
      extraSeconds = 300;
    }
  } else if (status === "ACCEPTED") {
    extraSeconds = 600;
  } else {
    // PLACED (or any other pre-accept state)
    extraSeconds = 900;
  }

  const travelSeconds = (roadKm / SPEED_KMH) * 3600;
  const rawSeconds = Math.round(travelSeconds + extraSeconds);
  const etaSeconds = Math.max(minSeconds, rawSeconds);

  return {
    distance_km: round2(roadKm),
    eta_seconds: etaSeconds,
    eta_minutes: Math.ceil(etaSeconds / 60),
    eta_at: new Date(Date.now() + etaSeconds * 1000).toISOString(),
  };
}
