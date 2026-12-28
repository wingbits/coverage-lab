// Distance and bearing from the receiver to an aircraft, on a sphere.
// Used while counting only: the receiver position is never stored by this code.

const EARTH_RADIUS_KM = 6371.0088;
const RAD = Math.PI / 180;

export interface LatLon {
  lat: number;
  lon: number;
}

/** Great-circle distance (km) and initial bearing (degrees clockwise from true north, 0 <= b < 360). */
export function distanceBearing(from: LatLon, to: LatLon): { km: number; bearing: number } {
  const p1 = from.lat * RAD;
  const p2 = to.lat * RAD;
  const dl = (to.lon - from.lon) * RAD;
  const h = Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  const km = 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  const bearing = ((Math.atan2(y, x) / RAD) % 360 + 360) % 360;
  return { km, bearing };
}

/** A usable receiver position: finite, in range, and not the "unset" 0,0. */
export function validLatLon(lat: unknown, lon: unknown): LatLon | null {
  if (typeof lat !== "number" || typeof lon !== "number") return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  if (lat === 0 && lon === 0) return null;
  return { lat, lon };
}
