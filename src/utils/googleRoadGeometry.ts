/**
 * Google Maps Platform Road Geometry & Spatial Projection Engine
 *
 * - Uses strictly Google Maps Platform APIs (Roads API `nearestRoads`, Geocoding API via
 *   server proxy, and client-side Places API (New) `Place.searchNearby` / `Place.searchByText`
 *   loaded via `google.maps.importLibrary('places')`).
 * - Pure deterministic WGS84/equirectangular polyline projection, stitching, and intersection math.
 * - Zero OpenStreetMap / Overpass / Nominatim calls.
 *
 * Docs:
 * - https://developers.google.com/maps/documentation/roads/nearest?utm_campaign=gmp_mcp_codeassist_v1_aistudio
 * - https://developers.google.com/maps/documentation/geocoding/requests-geocoding?utm_campaign=gmp_mcp_codeassist_v1_aistudio
 * - https://developers.google.com/maps/documentation/javascript/place-search?utm_campaign=gmp_mcp_codeassist_v1_aistudio
 */

import { buildApiUrl } from './apiClient';
import { stripAdminPrefix } from './geoLookup';

export const GOOGLE_MAPS_ATTRIBUTION = 'Dữ liệu bản đồ © Google Maps Platform';

export interface LatLngPoint {
  lat: number;
  lng: number;
}

export interface RoadGeometryWay {
  id: number;
  name: string;
  highway: string;
  geometry: LatLngPoint[];
}

export type RoadProximityClass = 'on_road' | 'near_road' | 'outside_road';

export interface PolylineProjectionResult {
  projectedPoint: LatLngPoint;
  perpendicularDistanceMeters: number;
  distanceAlongPolylineMeters: number;
  totalPolylineLengthMeters: number;
  /** Value in [0, 1] along the polyline from start to end */
  relativeRatio: number;
  nearestSegmentIndex: number;
}

export interface NearestRoadMatch {
  way: RoadGeometryWay;
  roadName: string;
  highwayType: string;
  projection: PolylineProjectionResult;
  proximityClass: RoadProximityClass;
  proximityLabel: string;
}

export interface GoogleRoadsAroundResult {
  available: boolean;
  ways: RoadGeometryWay[];
  nearestRoad: NearestRoadMatch | null;
  nearestNamedRoad: NearestRoadMatch | null;
  endpointUsed: string | null;
  fromCache: boolean;
  attribution: string;
  note: string | null;
}

export interface GoogleLandmarkCandidate {
  id: string;
  label: string;
  lat: number;
  lng: number;
  source: 'google_geocode' | 'google_places' | 'road_intersection' | 'road_endpoint';
  confidence: 'high' | 'medium' | 'low';
  detail: string;
}

const EARTH_RADIUS_M = 6_371_000;
const DEG_TO_RAD = Math.PI / 180;
const ROAD_CACHE_TTL_MS = 1000 * 60 * 15; // 15 minutes in-session memory cache

interface CachedRoadEntry {
  fetchedAt: number;
  ways: RoadGeometryWay[];
  endpointUsed: string | null;
}

const roadMemoryCache: Record<string, CachedRoadEntry> = {};
const landmarkSearchCache: Record<string, GoogleLandmarkCandidate[]> = {};

/**
 * Reads the public Google Maps Platform API key from Vite environment variables.
 * Never hardcodes an API key in source code.
 */
export function getGoogleMapsClientApiKey(): string {
  try {
    const env = (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env;
    return typeof env?.VITE_GOOGLE_MAPS_API_KEY === 'string'
      ? env.VITE_GOOGLE_MAPS_API_KEY.trim()
      : '';
  } catch {
    return '';
  }
}

/**
 * Great-circle Haversine distance in meters between two WGS84 points.
 */
export function haversineDistanceMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const dLat = (lat2 - lat1) * DEG_TO_RAD;
  const dLng = (lng2 - lng1) * DEG_TO_RAD;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * DEG_TO_RAD) *
      Math.cos(lat2 * DEG_TO_RAD) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_M * c;
}

/**
 * Computes total length (meters) of a polyline.
 */
export function computePolylineLengthMeters(polyline: LatLngPoint[]): number {
  if (polyline.length < 2) return 0;
  let total = 0;
  for (let i = 0; i < polyline.length - 1; i++) {
    total += haversineDistanceMeters(
      polyline[i].lat,
      polyline[i].lng,
      polyline[i + 1].lat,
      polyline[i + 1].lng
    );
  }
  return total;
}

/**
 * Projects a WGS84 point onto a polyline using a local tangent plane (equirectangular
 * centered at the query point — sub-centimeter accuracy at city/district scales <= 20 km).
 */
export function projectPointOntoPolyline(
  point: LatLngPoint,
  polyline: LatLngPoint[]
): PolylineProjectionResult | null {
  if (polyline.length === 0) return null;
  if (polyline.length === 1) {
    const dist = haversineDistanceMeters(point.lat, point.lng, polyline[0].lat, polyline[0].lng);
    return {
      projectedPoint: { ...polyline[0] },
      perpendicularDistanceMeters: dist,
      distanceAlongPolylineMeters: 0,
      totalPolylineLengthMeters: 0,
      relativeRatio: 0,
      nearestSegmentIndex: 0,
    };
  }

  const cosLat = Math.cos(point.lat * DEG_TO_RAD);
  const metersPerDegLat = 111_132.92;
  const metersPerDegLng = 111_319.49 * cosLat;

  const toXY = (p: LatLngPoint) => ({
    x: (p.lng - point.lng) * metersPerDegLng,
    y: (p.lat - point.lat) * metersPerDegLat,
  });

  let cumulativeDist = 0;
  let bestDistSq = Infinity;
  let bestProjected: LatLngPoint = polyline[0];
  let bestDistAlong = 0;
  let bestSegIdx = 0;

  for (let i = 0; i < polyline.length - 1; i++) {
    const a = polyline[i];
    const b = polyline[i + 1];
    const aXY = toXY(a);
    const bXY = toXY(b);

    const abX = bXY.x - aXY.x;
    const abY = bXY.y - aXY.y;
    const abLenSq = abX * abX + abY * abY;
    const segLen = haversineDistanceMeters(a.lat, a.lng, b.lat, b.lng);

    let t = 0;
    if (abLenSq > 1e-12) {
      t = (-aXY.x * abX - aXY.y * abY) / abLenSq;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
    }

    const projX = aXY.x + t * abX;
    const projY = aXY.y + t * abY;
    const distSq = projX * projX + projY * projY;

    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      bestProjected = {
        lat: a.lat + t * (b.lat - a.lat),
        lng: a.lng + t * (b.lng - a.lng),
      };
      bestDistAlong = cumulativeDist + t * segLen;
      bestSegIdx = i;
    }

    cumulativeDist += segLen;
  }

  const exactPerpMeters = haversineDistanceMeters(
    point.lat,
    point.lng,
    bestProjected.lat,
    bestProjected.lng
  );
  const ratio = cumulativeDist > 0 ? Math.min(1, Math.max(0, bestDistAlong / cumulativeDist)) : 0;

  return {
    projectedPoint: bestProjected,
    perpendicularDistanceMeters: exactPerpMeters,
    distanceAlongPolylineMeters: bestDistAlong,
    totalPolylineLengthMeters: cumulativeDist,
    relativeRatio: ratio,
    nearestSegmentIndex: bestSegIdx,
  };
}

/**
 * Classifies proximity of a GPS point to the nearest road centerline.
 */
export function classifyRoadProximity(distanceMeters: number | null): {
  proximityClass: RoadProximityClass;
  proximityLabel: string;
} {
  if (distanceMeters === null || !Number.isFinite(distanceMeters)) {
    return {
      proximityClass: 'outside_road',
      proximityLabel: 'Nằm ngoài khu vực xác định',
    };
  }
  if (distanceMeters <= 25) {
    return {
      proximityClass: 'on_road',
      proximityLabel: 'Nằm trên tuyến đường',
    };
  }
  if (distanceMeters <= 100) {
    return {
      proximityClass: 'near_road',
      proximityLabel: 'Gần tuyến đường',
    };
  }
  return {
    proximityClass: 'outside_road',
    proximityLabel: 'Nằm ngoài khu vực xác định',
  };
}

export function normalizeStreetKeyForRoad(raw: string): string {
  return stripAdminPrefix(raw)
    .replace(/^(duong|pho|tuyen|quoc lo|tinh lo|dt|ql)\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function doesRoadWayMatchStreetName(roadWayName: string, targetStreetName: string): boolean {
  const a = normalizeStreetKeyForRoad(roadWayName);
  const b = normalizeStreetKeyForRoad(targetStreetName);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length >= 4 && b.length >= 4 && (a.includes(b) || b.includes(a))) {
    return true;
  }
  return false;
}

export function stitchWaysIntoPolylines(ways: RoadGeometryWay[]): LatLngPoint[][] {
  const valid = ways
    .map((w) => w.geometry)
    .filter((g) => Array.isArray(g) && g.length >= 2)
    .map((g) => g.map((p) => ({ lat: p.lat, lng: p.lng })));

  if (valid.length <= 1) return valid;

  const remaining = [...valid];
  const stitched: LatLngPoint[][] = [];
  const CONNECT_TOLERANCE_M = 18;

  while (remaining.length > 0) {
    let chain = remaining.shift()!;
    let merged = true;

    while (merged) {
      merged = false;
      const head = chain[0];
      const tail = chain[chain.length - 1];

      for (let i = 0; i < remaining.length; i++) {
        const cand = remaining[i];
        const cHead = cand[0];
        const cTail = cand[cand.length - 1];

        if (haversineDistanceMeters(tail.lat, tail.lng, cHead.lat, cHead.lng) <= CONNECT_TOLERANCE_M) {
          chain = [...chain, ...cand.slice(1)];
          remaining.splice(i, 1);
          merged = true;
          break;
        }
        if (haversineDistanceMeters(tail.lat, tail.lng, cTail.lat, cTail.lng) <= CONNECT_TOLERANCE_M) {
          chain = [...chain, ...cand.slice(0, -1).reverse()];
          remaining.splice(i, 1);
          merged = true;
          break;
        }
        if (haversineDistanceMeters(head.lat, head.lng, cTail.lat, cTail.lng) <= CONNECT_TOLERANCE_M) {
          chain = [...cand.slice(0, -1), ...chain];
          remaining.splice(i, 1);
          merged = true;
          break;
        }
        if (haversineDistanceMeters(head.lat, head.lng, cHead.lat, cHead.lng) <= CONNECT_TOLERANCE_M) {
          chain = [...cand.slice(1).reverse(), ...chain];
          remaining.splice(i, 1);
          merged = true;
          break;
        }
      }
    }

    stitched.push(chain);
  }

  return stitched;
}

function interpolatePointAtDistance(polyline: LatLngPoint[], targetDistanceM: number): LatLngPoint {
  if (polyline.length === 0) return { lat: 0, lng: 0 };
  if (polyline.length === 1 || targetDistanceM <= 0) return { ...polyline[0] };

  let acc = 0;
  for (let i = 0; i < polyline.length - 1; i++) {
    const a = polyline[i];
    const b = polyline[i + 1];
    const segLen = haversineDistanceMeters(a.lat, a.lng, b.lat, b.lng);
    if (acc + segLen >= targetDistanceM && segLen > 0) {
      const t = (targetDistanceM - acc) / segLen;
      return {
        lat: a.lat + t * (b.lat - a.lat),
        lng: a.lng + t * (b.lng - a.lng),
      };
    }
    acc += segLen;
  }
  return { ...polyline[polyline.length - 1] };
}

export function slicePolylineBetweenAnchors(
  polyline: LatLngPoint[],
  startAnchor: LatLngPoint,
  endAnchor: LatLngPoint
): {
  subPolyline: LatLngPoint[];
  segmentLengthMeters: number;
  startDistanceToRoadMeters: number;
  endDistanceToRoadMeters: number;
} | null {
  if (polyline.length < 2) return null;

  const startProj = projectPointOntoPolyline(startAnchor, polyline);
  const endProj = projectPointOntoPolyline(endAnchor, polyline);
  if (!startProj || !endProj) return null;

  const dStart = startProj.distanceAlongPolylineMeters;
  const dEnd = endProj.distanceAlongPolylineMeters;
  const minD = Math.min(dStart, dEnd);
  const maxD = Math.max(dStart, dEnd);

  if (maxD - minD < 2) {
    return null;
  }

  const pts: LatLngPoint[] = [interpolatePointAtDistance(polyline, minD)];
  let acc = 0;
  for (let i = 0; i < polyline.length - 1; i++) {
    const segLen = haversineDistanceMeters(
      polyline[i].lat,
      polyline[i].lng,
      polyline[i + 1].lat,
      polyline[i + 1].lng
    );
    acc += segLen;
    if (acc > minD + 0.5 && acc < maxD - 0.5) {
      pts.push({ ...polyline[i + 1] });
    }
  }
  pts.push(interpolatePointAtDistance(polyline, maxD));

  const oriented = dStart <= dEnd ? pts : pts.reverse();

  return {
    subPolyline: oriented,
    segmentLengthMeters: computePolylineLengthMeters(oriented),
    startDistanceToRoadMeters: startProj.perpendicularDistanceMeters,
    endDistanceToRoadMeters: endProj.perpendicularDistanceMeters,
  };
}

export function findRoadIntersectionFromWays(
  ways: RoadGeometryWay[],
  streetNameA: string,
  streetNameB: string
): { point: LatLngPoint; separationMeters: number; roadA: string; roadB: string } | null {
  const waysA = ways.filter((w) => w.name && doesRoadWayMatchStreetName(w.name, streetNameA));
  const waysB = ways.filter((w) => w.name && doesRoadWayMatchStreetName(w.name, streetNameB));
  if (waysA.length === 0 || waysB.length === 0) return null;

  let bestSep = Infinity;
  let bestPoint: LatLngPoint | null = null;
  let bestRoadA = waysA[0].name;
  let bestRoadB = waysB[0].name;

  for (const wa of waysA) {
    for (const wb of waysB) {
      if (wa.id === wb.id) continue;
      for (const pa of wa.geometry) {
        const proj = projectPointOntoPolyline(pa, wb.geometry);
        if (proj && proj.perpendicularDistanceMeters < bestSep) {
          bestSep = proj.perpendicularDistanceMeters;
          bestPoint = {
            lat: (pa.lat + proj.projectedPoint.lat) / 2,
            lng: (pa.lng + proj.projectedPoint.lng) / 2,
          };
          bestRoadA = wa.name;
          bestRoadB = wb.name;
        }
      }
    }
  }

  if (!bestPoint || bestSep > 35) return null;

  return {
    point: {
      lat: Number(bestPoint.lat.toFixed(6)),
      lng: Number(bestPoint.lng.toFixed(6)),
    },
    separationMeters: bestSep,
    roadA: bestRoadA,
    roadB: bestRoadB,
  };
}

export function evaluateNearestRoadsFromWays(
  point: LatLngPoint,
  ways: RoadGeometryWay[]
): { nearestRoad: NearestRoadMatch | null; nearestNamedRoad: NearestRoadMatch | null } {
  let nearestRoad: NearestRoadMatch | null = null;
  let nearestNamedRoad: NearestRoadMatch | null = null;

  for (const way of ways) {
    if (!way.geometry || way.geometry.length < 2) continue;
    const proj = projectPointOntoPolyline(point, way.geometry);
    if (!proj) continue;

    const { proximityClass, proximityLabel } = classifyRoadProximity(
      proj.perpendicularDistanceMeters
    );
    const match: NearestRoadMatch = {
      way,
      roadName: way.name || '',
      highwayType: way.highway || 'google_road',
      projection: proj,
      proximityClass,
      proximityLabel,
    };

    if (
      !nearestRoad ||
      proj.perpendicularDistanceMeters < nearestRoad.projection.perpendicularDistanceMeters
    ) {
      nearestRoad = match;
    }

    if (
      way.name &&
      (!nearestNamedRoad ||
        proj.perpendicularDistanceMeters < nearestNamedRoad.projection.perpendicularDistanceMeters)
    ) {
      nearestNamedRoad = match;
    }
  }

  return { nearestRoad, nearestNamedRoad };
}

export function extractIntersectionRoadNames(landmarkText: string): string[] {
  const cleaned = landmarkText
    .replace(
      /^(từ|đến|đoạn\s+từ|giáp|giao\s+với|giao\s+lộ|ngã\s+tư|ngã\s+ba|ngã\s+năm|vòng\s+xoay|nút\s+giao)\s+/i,
      ''
    )
    .replace(/^(đường|phố|tuyến)\s+/i, '')
    .trim();

  const parts = cleaned
    .split(/\s*(?:-|–|\/|\+|&|\bvà\b|\bgiao\b|\bvới\b)\s*/i)
    .map((p) => p.replace(/^(đường|phố|tuyến)\s+/i, '').trim())
    .filter((p) => p.length >= 2);

  return Array.from(new Set(parts));
}

/**
 * Helper: Attempts client-side Google Maps Places API (New) lookup via `google.maps.importLibrary('places')`.
 * Strictly avoids deprecated `PlacesService` and browser-CORS-blocked REST calls.
 */
async function lookupNearestStreetViaGooglePlacesSdk(
  lat: number,
  lng: number
): Promise<RoadGeometryWay[]> {
  if (typeof window === 'undefined' || !window.google?.maps?.importLibrary) {
    return [];
  }

  try {
    const placesLib = (await window.google.maps.importLibrary(
      'places'
    )) as google.maps.PlacesLibrary;
    if (!placesLib?.Place?.searchNearby) return [];

    const { places } = await placesLib.Place.searchNearby({
      fields: ['addressComponents', 'location'],
      locationRestriction: {
        center: { lat, lng },
        radius: 120,
      },
      maxResultCount: 5,
    });

    if (!Array.isArray(places) || places.length === 0) return [];

    for (const p of places) {
      const comps = p.addressComponents ?? [];
      const routeComp = comps.find((c) => Array.isArray(c.types) && c.types.includes('route'));
      const routeName = routeComp?.longText?.trim() || '';
      const loc = p.location;
      const pLat = typeof loc?.lat === 'function' ? loc.lat() : lat;
      const pLng = typeof loc?.lng === 'function' ? loc.lng() : lng;

      if (routeName) {
        return [
          {
            id: 1,
            name: routeName,
            highway: 'google_places_route',
            geometry: [
              { lat: Number((pLat - 0.00002).toFixed(6)), lng: Number(pLng.toFixed(6)) },
              { lat: Number((pLat + 0.00002).toFixed(6)), lng: Number(pLng.toFixed(6)) },
            ],
          },
        ];
      }
    }
  } catch {
    // Graceful degradation when Places API (New) is unavailable
  }

  return [];
}

/**
 * Queries nearest road centerline & name directly from Google Maps Platform:
 * 1. Backend proxy `/api/google-maps/nearest-road` (Google Maps Roads API `nearestRoads` + Geocoding API)
 * 2. Client-side Google Maps Places API (New) (`Place.searchNearby`) when Maps JS SDK is loaded
 */
export async function fetchGoogleRoadContextAroundPoint(
  lat: number,
  lng: number,
  options?: { signal?: AbortSignal; timeoutMs?: number }
): Promise<GoogleRoadsAroundResult> {
  const cacheKey = `${lat.toFixed(4)}_${lng.toFixed(4)}`;
  const cached = roadMemoryCache[cacheKey];
  if (cached && Date.now() - cached.fetchedAt < ROAD_CACHE_TTL_MS) {
    const { nearestRoad, nearestNamedRoad } = evaluateNearestRoadsFromWays(
      { lat, lng },
      cached.ways
    );
    return {
      available: cached.ways.length > 0,
      ways: cached.ways,
      nearestRoad,
      nearestNamedRoad,
      endpointUsed: cached.endpointUsed,
      fromCache: true,
      attribution: GOOGLE_MAPS_ATTRIBUTION,
      note: null,
    };
  }

  const controller = new AbortController();
  const timeoutMs = options?.timeoutMs ?? 8000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = () => controller.abort();
  options?.signal?.addEventListener('abort', onExternalAbort, { once: true });

  let serverNote: string | null = null;

  try {
    const resp = await fetch(buildApiUrl('/api/google-maps/nearest-road'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ latitude: lat, longitude: lng }),
      signal: controller.signal,
    }).catch(() => null);

    if (resp && resp.ok) {
      const contentType = resp.headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        const data = (await resp.json()) as {
          available?: boolean;
          ways?: RoadGeometryWay[];
          note?: string | null;
        };
        if (data.available && Array.isArray(data.ways) && data.ways.length > 0) {
          roadMemoryCache[cacheKey] = {
            fetchedAt: Date.now(),
            ways: data.ways,
            endpointUsed: 'google_maps_roads_api',
          };
          const { nearestRoad, nearestNamedRoad } = evaluateNearestRoadsFromWays(
            { lat, lng },
            data.ways
          );
          return {
            available: true,
            ways: data.ways,
            nearestRoad,
            nearestNamedRoad,
            endpointUsed: 'google_maps_roads_api',
            fromCache: false,
            attribution: GOOGLE_MAPS_ATTRIBUTION,
            note: null,
          };
        }
        serverNote = data.note ?? null;
      }
    }

    // Fallback: Client-side Google Maps Places API (New) when running statically with VITE_GOOGLE_MAPS_API_KEY
    const sdkWays = await lookupNearestStreetViaGooglePlacesSdk(lat, lng);
    if (sdkWays.length > 0) {
      roadMemoryCache[cacheKey] = {
        fetchedAt: Date.now(),
        ways: sdkWays,
        endpointUsed: 'google_maps_places_sdk',
      };
      const { nearestRoad, nearestNamedRoad } = evaluateNearestRoadsFromWays({ lat, lng }, sdkWays);
      return {
        available: true,
        ways: sdkWays,
        nearestRoad,
        nearestNamedRoad,
        endpointUsed: 'google_maps_places_sdk',
        fromCache: false,
        attribution: GOOGLE_MAPS_ATTRIBUTION,
        note: null,
      };
    }

    const hasClientKey = Boolean(getGoogleMapsClientApiKey());
    return {
      available: false,
      ways: [],
      nearestRoad: null,
      nearestNamedRoad: null,
      endpointUsed: null,
      fromCache: false,
      attribution: GOOGLE_MAPS_ATTRIBUTION,
      note:
        serverNote ||
        (hasClientKey
          ? 'Google Maps chưa trả về dữ liệu tuyến đường tại tọa độ này. Bạn vẫn có thể xem bản đồ và đối chiếu dữ liệu thủ công.'
          : 'Chưa cấu hình khóa Google Maps Platform (VITE_GOOGLE_MAPS_API_KEY / GOOGLE_MAPS_API_KEY) để đọc dữ liệu tuyến đường tự động.'),
    };
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * Searches Google Maps Platform (scoped to Khánh Hòa) for landmark candidates.
 * Uses server proxy `/api/google-maps/geocode-search` and/or client Places API (New) `Place.searchByText`.
 */
export async function searchGoogleKhanhHoaCandidates(
  queryText: string
): Promise<GoogleLandmarkCandidate[]> {
  const cleanQuery = queryText.trim();
  if (!cleanQuery) return [];

  const cacheKey = cleanQuery.toLowerCase();
  if (landmarkSearchCache[cacheKey]) {
    return landmarkSearchCache[cacheKey];
  }

  // 1. Try server proxy (Google Maps Geocoding API)
  try {
    const resp = await fetch(buildApiUrl('/api/google-maps/geocode-search'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ query: cleanQuery }),
    });
    if (resp.ok) {
      const contentType = resp.headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        const data = (await resp.json()) as {
          available?: boolean;
          candidates?: GoogleLandmarkCandidate[];
        };
        if (data.available && Array.isArray(data.candidates) && data.candidates.length > 0) {
          landmarkSearchCache[cacheKey] = data.candidates;
          return data.candidates;
        }
      }
    }
  } catch {
    // Fall through to client SDK
  }

  // 2. Try client-side Places API (New) `Place.searchByText` if Google Maps JS SDK is loaded
  if (typeof window !== 'undefined' && window.google?.maps?.importLibrary) {
    try {
      const placesLib = (await window.google.maps.importLibrary(
        'places'
      )) as google.maps.PlacesLibrary;
      if (placesLib?.Place?.searchByText) {
        const { places } = await placesLib.Place.searchByText({
          textQuery: cleanQuery,
          fields: ['id', 'displayName', 'formattedAddress', 'location'],
          locationBias: {
            south: 11.72,
            west: 108.6,
            north: 12.95,
            east: 109.55,
          },
          language: 'vi',
          region: 'VN',
          maxResultCount: 5,
        });

        const sdkCandidates: GoogleLandmarkCandidate[] = [];
        for (const p of places ?? []) {
          const loc = p.location;
          if (!loc) continue;
          const lat = typeof loc.lat === 'function' ? loc.lat() : Number(loc.lat);
          const lng = typeof loc.lng === 'function' ? loc.lng() : Number(loc.lng);
          if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
          sdkCandidates.push({
            id: `gp_${p.id || `${lat}_${lng}`}`,
            label: [p.displayName, p.formattedAddress].filter(Boolean).join(' · ') || cleanQuery,
            lat: Number(lat.toFixed(6)),
            lng: Number(lng.toFixed(6)),
            source: 'google_places',
            confidence: 'medium',
            detail: 'Google Maps Places API (New) — cần Admin xác nhận',
          });
        }

        if (sdkCandidates.length > 0) {
          landmarkSearchCache[cacheKey] = sdkCandidates;
          return sdkCandidates;
        }
      }
    } catch {
      // Ignore client SDK errors
    }
  }

  return [];
}

/**
 * Resolves UNVERIFIED Google Maps candidate coordinates for a segment landmark (startPoint or endPoint).
 */
export async function findGoogleLandmarkCandidates(params: {
  landmarkText: string;
  streetName: string;
  wardCommune: string;
  districtCity: string;
  localRoadWays?: RoadGeometryWay[];
}): Promise<GoogleLandmarkCandidate[]> {
  const { landmarkText, streetName, wardCommune, districtCity, localRoadWays = [] } = params;
  const trimmed = landmarkText.trim();
  if (!trimmed) return [];

  const candidates: GoogleLandmarkCandidate[] = [];
  const seenKeys: Record<string, boolean> = {};
  const addUnique = (c: GoogleLandmarkCandidate) => {
    const key = `${c.lat.toFixed(5)}_${c.lng.toFixed(5)}`;
    if (!seenKeys[key]) {
      seenKeys[key] = true;
      candidates.push(c);
    }
  };

  // 1. Check local road intersections when multiple ways exist
  const normLandmark = stripAdminPrefix(trimmed);
  const looksLikeIntersection =
    /nga\s*(tu|ba|nam)|giao|giap|vong xoay|nut giao|-/.test(normLandmark);

  if (localRoadWays.length > 0 && looksLikeIntersection) {
    const roadNames = extractIntersectionRoadNames(trimmed);
    for (let i = 0; i < roadNames.length; i++) {
      for (let j = i + 1; j < roadNames.length; j++) {
        const hit = findRoadIntersectionFromWays(localRoadWays, roadNames[i], roadNames[j]);
        if (hit) {
          addUnique({
            id: `gm_int_${i}_${j}_${hit.point.lat}_${hit.point.lng}`,
            label: `Giao lộ: ${hit.roadA} × ${hit.roadB}`,
            lat: hit.point.lat,
            lng: hit.point.lng,
            source: 'road_intersection',
            confidence: hit.separationMeters <= 12 ? 'high' : 'medium',
            detail: `Nút giao tuyến đường (${hit.separationMeters.toFixed(1)} m) — cần Admin xác nhận`,
          });
        }
      }
    }
  }

  // 2. Query Google Maps Geocoding / Places (New) with landmark + ward/district context
  const cleanLandmark = trimmed
    .replace(/^(từ|đến|đoạn\s+từ|giáp)\s+/i, '')
    .trim();

  const areaSuffix = [wardCommune, districtCity, 'Khánh Hòa', 'Việt Nam']
    .map((s) => s.replace(/\(cũ\)/gi, '').replace(/^Địa bàn\s+/i, '').trim())
    .filter(Boolean)
    .join(', ');

  if (cleanLandmark) {
    const primaryHits = await searchGoogleKhanhHoaCandidates(
      areaSuffix ? `${cleanLandmark}, ${areaSuffix}` : `${cleanLandmark}, Khánh Hòa, Việt Nam`
    );
    for (const h of primaryHits) addUnique(h);

    if (primaryHits.length === 0 && streetName && streetName !== '-') {
      const streetHits = await searchGoogleKhanhHoaCandidates(
        `${cleanLandmark}, ${streetName}, ${districtCity || 'Khánh Hòa'}, Việt Nam`
      );
      for (const h of streetHits) addUnique(h);
    }
  }

  return candidates;
}
