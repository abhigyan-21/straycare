/**
 * Coordinate normalization, validation, and resilient routing helpers
 * shared across LiveTracking, RescuerNavigation, and VetTracking.
 */

export const CARTO_VOYAGER_BASE_URL =
  'https://basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png';
export const CARTO_ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; <a href="https://carto.com/attributions">CARTO</a>';

export const OSM_TILE_URL = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';
export const OSM_ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

/**
 * Builds the authenticated CARTO Voyager raster tile URL when an API key is
 * configured. Returns null when no key is provided so callers can use OSM
 * directly instead of requesting watermarked placeholder tiles.
 *
 * @param {string | undefined | null} apiKey
 * @returns {string | null}
 */
export function getCartoTileUrl(apiKey) {
  const trimmed = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!trimmed) return null;
  return `${CARTO_VOYAGER_BASE_URL}?key=${encodeURIComponent(trimmed)}`;
}

export const CARTO_API_KEY =
  typeof import.meta !== 'undefined' && import.meta.env?.VITE_CARTO_API_KEY
    ? String(import.meta.env.VITE_CARTO_API_KEY).trim()
    : '';

export const CARTO_VOYAGER_URL = getCartoTileUrl(CARTO_API_KEY);

/**
 * Validates that lat and lng are finite numbers within geographic ranges.
 * Correctly accepts 0 (equator / prime meridian).
 *
 * @param {unknown} lat
 * @param {unknown} lng
 * @returns {[number, number] | null}
 */
export function normalizeCoords(lat, lng) {
  if (lat === null || lat === undefined || lng === null || lng === undefined) return null;
  if (typeof lat === 'boolean' || typeof lng === 'boolean') return null;
  if (typeof lat === 'string' && lat.trim() === '') return null;
  if (typeof lng === 'string' && lng.trim() === '') return null;

  const numLat = Number(lat);
  const numLng = Number(lng);

  if (!Number.isFinite(numLat) || !Number.isFinite(numLng)) return null;
  if (numLat < -90 || numLat > 90) return null;
  if (numLng < -180 || numLng > 180) return null;

  return [numLat, numLng];
}

/**
 * Extracts and validates coordinates from either a [lat, lng] tuple
 * or an object containing { lat, lng } / { locationLat, locationLng }.
 *
 * @param {unknown} source
 * @returns {[number, number] | null}
 */
export function extractCoords(source) {
  if (!source) return null;
  if (Array.isArray(source) && source.length >= 2) {
    return normalizeCoords(source[0], source[1]);
  }
  if (typeof source === 'object') {
    if ('location' in source && Array.isArray(source.location)) {
      const tuple = normalizeCoords(source.location[0], source.location[1]);
      if (tuple) return tuple;
    }
    if ('locationLat' in source || 'locationLng' in source) {
      const fromReport = normalizeCoords(source.locationLat, source.locationLng);
      if (fromReport) return fromReport;
    }
    if ('rescuerLat' in source || 'rescuerLng' in source) {
      const fromRescuer = normalizeCoords(source.rescuerLat, source.rescuerLng);
      if (fromRescuer) return fromRescuer;
    }
    if ('lat' in source || 'lng' in source) {
      return normalizeCoords(source.lat, source.lng);
    }
  }
  return null;
}

/**
 * Haversine distance in kilometers. Returns null if either coordinate is invalid.
 */
export function getDistanceKm(from, to) {
  const a = extractCoords(from);
  const b = extractCoords(to);
  if (!a || !b) return null;

  const R = 6371;
  const dLat = ((b[0] - a[0]) * Math.PI) / 180;
  const dLon = ((b[1] - a[1]) * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((a[0] * Math.PI) / 180) *
      Math.cos((b[0] * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  return R * c;
}

/**
 * Fetches driving route geometry and ETA from the public OSRM server with
 * an explicit timeout and AbortController support.
 *
 * @returns {Promise<{ coords: Array<[number, number]>, durationMins: number } | null>}
 */
export async function fetchOsrmRoute(start, end, { timeoutMs = 8000, signal } = {}) {
  const validStart = extractCoords(start);
  const validEnd = extractCoords(end);
  if (!validStart || !validEnd) return null;

  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      return null;
    }
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    const url = `https://router.project-osrm.org/route/v1/driving/${validStart[1]},${validStart[0]};${validEnd[1]},${validEnd[0]}?overview=full&geometries=geojson`;
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;

    const data = await res.json();
    const firstRoute = data?.routes?.[0];
    const rawCoords = firstRoute?.geometry?.coordinates;
    if (!Array.isArray(rawCoords) || rawCoords.length === 0) return null;

    const coords = rawCoords
      .map((pair) => normalizeCoords(pair?.[1], pair?.[0]))
      .filter(Boolean);

    if (coords.length === 0) return null;

    const durationMins = Number.isFinite(firstRoute.duration)
      ? Math.max(1, Math.ceil(firstRoute.duration / 60))
      : null;

    return { coords, durationMins };
  } catch (err) {
    if (err?.name === 'AbortError' && !timedOut) {
      return null;
    }
    return null;
  } finally {
    clearTimeout(timer);
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * Checks whether two coordinate pairs are close enough to skip re-routing /
 * re-geocoding requests (default ~100 meters).
 */
export function hasMovedSignificantly(prev, next, thresholdKm = 0.1) {
  const dist = getDistanceKm(prev, next);
  if (dist === null) return true;
  return dist >= thresholdKm;
}
