// Geo math — lifted verbatim from public/spot.html so the storm threat
// calculation can run server-side. Distances in km, bearings in degrees.

export function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Distance in km from a place to the nearest point of the segment a-b, with
 * a and b as [lng, lat]. The nearest point is picked on a flat local map
 * around the place, which is accurate enough to choose it, and its distance
 * is then measured properly.
 */
export function segmentKm(lat0, lng0, a, b) {
  const kx = 111.32 * Math.cos((lat0 * Math.PI) / 180);
  const ky = 110.57;
  const ax = (a[0] - lng0) * kx; const ay = (a[1] - lat0) * ky;
  const bx = (b[0] - lng0) * kx; const by = (b[1] - lat0) * ky;
  const dx = bx - ax; const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2));
  return haversine(lat0, lng0, a[1] + (b[1] - a[1]) * t, a[0] + (b[0] - a[0]) * t);
}

export function bearingTo(lat1, lon1, lat2, lon2) {
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const y = Math.sin(dLon) * Math.cos(lat2 * Math.PI / 180);
  const x = Math.cos(lat1 * Math.PI / 180) * Math.sin(lat2 * Math.PI / 180) -
            Math.sin(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.cos(dLon);
  return ((Math.atan2(y, x) * 180 / Math.PI) + 360) % 360;
}
