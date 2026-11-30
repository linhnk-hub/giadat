/**
 * OpenStreetMap Free Road Geometry & Spatial Projection Engine
 *
 * Uses strictly free, open-data endpoints (NO paid Google Maps API, NO API keys, NO billing):
 * - Overpass API (with automatic mirror fallback + session cache + polite throttling)
 * - Nominatim OpenStreetMap search (scoped to Khánh Hòa viewbox, rate-limited)
 * - Pure deterministic WGS84/equirectangular polyline projection, stitching, and intersection detection
 *
 * Attribution: Dữ liệu bản đồ © OpenStreetMap contributors (ODbL).
 */

import { stripAdminPrefix } from './geoLookup';

export const OSM_ODBL_ATTRIBUTION = 'Dữ liệu bản đồ © OpenStreetMap contributors (ODbL)';

export interface LatLngPoint {
  lat: number;
  lng: number;
}

export interface OsmRoadWay {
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
  way: OsmRoadWay;
  roadName: string;
  highwayType: string;
  projection: PolylineProjectionResult;
  proximityClass: RoadProximityClass;
  proximityLabel: string;
}

export type OsmOverpassStatus =
  | 'ok'
  | 'empty'
  | 'all_mirrors_failed'
  | 'invalid_coordinates';

export interface OsmRoadsAroundResult {
  available: boolean;
  status: OsmOverpassStatus;
  ways: OsmRoadWay[];
  nearestRoad: NearestRoadMatch | null;
  nearestNamedRoad: NearestRoadMatch | null;
  endpointUsed: string | null;
  fromCache: boolean;
  attribution: string;
  note: string | null;
  mirrorErrors?: string[];
}

export interface OsmLandmarkCandidate {
  id: string;
  label: string;
  lat: number;
  lng: number;
  source: 'osm_intersection' | 'nominatim_poi' | 'osm_road_endpoint';
  confidence: 'high' | 'medium' | 'low';
  detail: string;
}

export type NominatimErrorType =
  | 'timeout'
  | 'rate_limited'
  | 'http_error'
  | 'network_error';

export interface NominatimSearchResult {
  ok: boolean;
  candidates: OsmLandmarkCandidate[];
  fromCache: boolean;
  httpStatus?: number;
  errorType?: NominatimErrorType;
  errorMessage: string | null;
}

export interface OsmLandmarkDiscoveryResult {
  candidates: OsmLandmarkCandidate[];
  nominatimErrors: string[];
  hadRateLimit: boolean;
  hadTimeout: boolean;
}

const EARTH_RADIUS_M = 6_371_000;
const DEG_TO_RAD = Math.PI / 180;

// Khánh Hòa province geographic bounds (for Nominatim viewbox scoping)
const KHANH_HOA_VIEWBOX = '108.60,12.95,109.55,11.72';

// Free public Overpass endpoints ordered by observed reliability & latency
const OVERPASS_ENDPOINTS = [
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];

const OVERPASS_CACHE_TTL_MS = 1000 * 60 * 30; // 30 minutes
const OVERPASS_MIN_INTERVAL_MS = 1000;
export const NOMINATIM_MIN_INTERVAL_MS = 1150;
export const NOMINATIM_DEFAULT_TIMEOUT_MS = 10_000;

interface CachedOverpassEntry {
  fetchedAt: number;
  ways: OsmRoadWay[];
  endpointUsed: string | null;
}

const overpassMemoryCache = new Map<string, CachedOverpassEntry>();
const nominatimSearchCache = new Map<string, OsmLandmarkCandidate[]>();
let lastOverpassRequestAt = 0;
let lastNominatimSearchAt = 0;
let nominatimQueueTail: Promise<void> = Promise.resolve();

/**
 * Strictly serializes ALL Nominatim requests (both forward search and reverse geocode)
 * across concurrent callers to obey public OSM Nominatim usage policy (<= 1 request/second)
 * and avoid HTTP 429 bursts.
 */
export async function runSerializedNominatimTask<T>(
  task: () => Promise<T>,
  minIntervalMs = NOMINATIM_MIN_INTERVAL_MS
): Promise<T> {
  const prev = nominatimQueueTail;
  let release!: () => void;
  nominatimQueueTail = new Promise<void>((resolve) => {
    release = resolve;
  });

  await prev;
  try {
    await waitPoliteDelay(lastNominatimSearchAt, minIntervalMs);
    lastNominatimSearchAt = Date.now();
    return await task();
  } finally {
    release();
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
      // Query point is at (0, 0) in local XY plane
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
 * - <= 25 m: Nằm trên tuyến đường (accounts for typical smartphone GPS drift + road half-width)
 * - 25 m – 100 m: Gần tuyến đường (hẻm nông / lô kế cận / sai số GPS lớn)
 * - > 100 m: Nằm ngoài khu vực xác định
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

/**
 * Normalizes a Vietnamese street name for OSM way matching.
 */
export function normalizeStreetKeyForOsm(raw: string): string {
  return stripAdminPrefix(raw)
    .replace(/^(duong|pho|tuyen|quoc lo|tinh lo|dt|ql)\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function doesOsmWayMatchStreetName(osmWayName: string, targetStreetName: string): boolean {
  const a = normalizeStreetKeyForOsm(osmWayName);
  const b = normalizeStreetKeyForOsm(targetStreetName);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length >= 4 && b.length >= 4 && (a.includes(b) || b.includes(a))) {
    return true;
  }
  return false;
}

/**
 * Stitches contiguous OSM ways belonging to the same named street into ordered polylines.
 */
export function stitchOsmWaysIntoPolylines(ways: OsmRoadWay[]): LatLngPoint[][] {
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

/**
 * Extracts a point at an exact cumulative distance along a polyline.
 */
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

/**
 * Slices a road polyline between `startAnchor` and `endAnchor`, preserving direction
 * from startAnchor -> endAnchor (reversing the sub-polyline if endAnchor precedes startAnchor
 * along the OSM way).
 */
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

  // Orient sub-polyline strictly from startAnchor -> endAnchor
  const oriented = dStart <= dEnd ? pts : pts.reverse();

  return {
    subPolyline: oriented,
    segmentLengthMeters: computePolylineLengthMeters(oriented),
    startDistanceToRoadMeters: startProj.perpendicularDistanceMeters,
    endDistanceToRoadMeters: endProj.perpendicularDistanceMeters,
  };
}

/**
 * Finds the exact intersection point(s) between two named OSM road sets inside `ways`.
 * Ideal for landmarks like "Ngã tư đường Lạc Long Quân-Âu Cơ".
 */
export function findRoadIntersectionFromWays(
  ways: OsmRoadWay[],
  streetNameA: string,
  streetNameB: string
): { point: LatLngPoint; separationMeters: number; roadA: string; roadB: string } | null {
  const waysA = ways.filter((w) => w.name && doesOsmWayMatchStreetName(w.name, streetNameA));
  const waysB = ways.filter((w) => w.name && doesOsmWayMatchStreetName(w.name, streetNameB));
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

  // Only treat as a real road intersection if the two ways meet within <= 35m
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

/**
 * Evaluates nearest OSM road and nearest named OSM road from a loaded ways array.
 */
export function evaluateNearestRoadsFromWays(
  point: LatLngPoint,
  ways: OsmRoadWay[]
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
      highwayType: way.highway || 'road',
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

function readSessionCache(cacheKey: string): CachedOverpassEntry | null {
  const mem = overpassMemoryCache.get(cacheKey);
  if (mem && Date.now() - mem.fetchedAt < OVERPASS_CACHE_TTL_MS) {
    return mem;
  }
  if (typeof window === 'undefined' || !window.sessionStorage) return null;
  try {
    const raw = window.sessionStorage.getItem(`osm_roads_${cacheKey}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedOverpassEntry;
    if (
      parsed &&
      typeof parsed.fetchedAt === 'number' &&
      Array.isArray(parsed.ways) &&
      Date.now() - parsed.fetchedAt < OVERPASS_CACHE_TTL_MS
    ) {
      overpassMemoryCache.set(cacheKey, parsed);
      return parsed;
    }
  } catch {
    // Ignore storage error
  }
  return null;
}

function writeSessionCache(cacheKey: string, entry: CachedOverpassEntry): void {
  overpassMemoryCache.set(cacheKey, entry);
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    window.sessionStorage.setItem(`osm_roads_${cacheKey}`, JSON.stringify(entry));
  } catch {
    // Ignore quota exceeded
  }
}

async function waitPoliteDelay(lastTime: number, minIntervalMs: number): Promise<void> {
  const elapsed = Date.now() - lastTime;
  if (elapsed < minIntervalMs) {
    await new Promise((resolve) => setTimeout(resolve, minIntervalMs - elapsed));
  }
}

/**
 * Fetches real OpenStreetMap road geometries around `(lat, lng)` via free Overpass API
 * using a fast bounding-box query, automatic mirror fallback, caching, and ODbL attribution.
 */
export async function fetchOsmRoadsAroundPoint(
  lat: number,
  lng: number,
  radiusMeters = 800,
  options?: { signal?: AbortSignal; timeoutMs?: number }
): Promise<OsmRoadsAroundResult> {
  // Never call Overpass with invalid, out-of-range, or default (0,0) coordinates
  const validLat = Number.isFinite(lat) && lat >= -90 && lat <= 90;
  const validLng = Number.isFinite(lng) && lng >= -180 && lng <= 180;
  const isZeroCoord = Math.abs(lat) < 1e-6 && Math.abs(lng) < 1e-6;
  if (!validLat || !validLng || isZeroCoord) {
    return {
      available: false,
      status: 'invalid_coordinates',
      ways: [],
      nearestRoad: null,
      nearestNamedRoad: null,
      endpointUsed: null,
      fromCache: false,
      attribution: OSM_ODBL_ATTRIBUTION,
      note: 'Tọa độ không hợp lệ hoặc đang ở (0, 0) — không gửi truy vấn tới OpenStreetMap Overpass.',
    };
  }

  const safeRadius = Math.min(2500, Math.max(200, radiusMeters));
  const dLat = safeRadius / 111_132.92;
  const dLng = safeRadius / (111_319.49 * Math.max(0.2, Math.cos(lat * DEG_TO_RAD)));

  // Round bbox slightly so nearby points reuse the same Overpass cache tile
  const south = Number((lat - dLat).toFixed(4));
  const north = Number((lat + dLat).toFixed(4));
  const west = Number((lng - dLng).toFixed(4));
  const east = Number((lng + dLng).toFixed(4));
  const cacheKey = `${south}_${west}_${north}_${east}`;

  const cached = readSessionCache(cacheKey);
  if (cached) {
    const { nearestRoad, nearestNamedRoad } = evaluateNearestRoadsFromWays(
      { lat, lng },
      cached.ways
    );
    const isEmpty = cached.ways.length === 0;
    return {
      available: true,
      status: isEmpty ? 'empty' : 'ok',
      ways: cached.ways,
      nearestRoad,
      nearestNamedRoad,
      endpointUsed: cached.endpointUsed,
      fromCache: true,
      attribution: OSM_ODBL_ATTRIBUTION,
      note: isEmpty
        ? 'OpenStreetMap Overpass phản hồi thành công nhưng chưa có dữ liệu tuyến đường trong bán kính tìm kiếm.'
        : null,
    };
  }

  await waitPoliteDelay(lastOverpassRequestAt, OVERPASS_MIN_INTERVAL_MS);
  lastOverpassRequestAt = Date.now();

  const overpassQuery = `[out:json][timeout:10];(way["highway"](${south},${west},${north},${east}););out body geom;`;
  const timeoutMs = options?.timeoutMs ?? 12000;

  let lastError: string | null = null;
  const mirrorErrors: string[] = [];

  for (const endpoint of OVERPASS_ENDPOINTS) {
    if (options?.signal?.aborted) break;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onExternalAbort = () => controller.abort();
    options?.signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Accept: 'application/json',
        },
        body: `data=${encodeURIComponent(overpassQuery)}`,
        signal: controller.signal,
      });

      if (!resp.ok) {
        lastError = `HTTP ${resp.status}`;
        mirrorErrors.push(`${new URL(endpoint).hostname}: HTTP ${resp.status}`);
        continue;
      }

      const data = (await resp.json()) as {
        elements?: Array<{
          type?: string;
          id?: number;
          tags?: Record<string, string>;
          geometry?: Array<{ lat: number; lon: number }>;
        }>;
      };

      const ways: OsmRoadWay[] = [];
      for (const el of data.elements ?? []) {
        if (el.type !== 'way' || !Array.isArray(el.geometry) || el.geometry.length < 2) continue;
        const hw = el.tags?.highway || '';
        // Skip footway/steps/cycleway when building road network unless named
        if (
          !el.tags?.name &&
          ['footway', 'steps', 'path', 'cycleway', 'pedestrian', 'bridleway'].includes(hw)
        ) {
          continue;
        }
        ways.push({
          id: Number(el.id ?? 0),
          name: (el.tags?.name || el.tags?.ref || '').trim(),
          highway: hw,
          geometry: el.geometry.map((g) => ({ lat: g.lat, lng: g.lon })),
        });
      }

      writeSessionCache(cacheKey, {
        fetchedAt: Date.now(),
        ways,
        endpointUsed: endpoint,
      });

      const { nearestRoad, nearestNamedRoad } = evaluateNearestRoadsFromWays({ lat, lng }, ways);
      const isEmpty = ways.length === 0;
      return {
        available: true,
        status: isEmpty ? 'empty' : 'ok',
        ways,
        nearestRoad,
        nearestNamedRoad,
        endpointUsed: endpoint,
        fromCache: false,
        attribution: OSM_ODBL_ATTRIBUTION,
        note: isEmpty
          ? 'OpenStreetMap Overpass phản hồi thành công nhưng không có tuyến đường nào trong bán kính tìm kiếm quanh tọa độ này.'
          : null,
      };
    } catch (err) {
      const isAbort = err instanceof DOMException && err.name === 'AbortError';
      const detail = isAbort
        ? `quá thời gian chờ (${Math.round(timeoutMs / 1000)}s)`
        : err instanceof Error
        ? err.message
        : 'Lỗi kết nối Overpass';
      lastError = detail;
      mirrorErrors.push(`${new URL(endpoint).hostname}: ${detail}`);
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  return {
    available: false,
    status: 'all_mirrors_failed',
    ways: [],
    nearestRoad: null,
    nearestNamedRoad: null,
    endpointUsed: null,
    fromCache: false,
    attribution: OSM_ODBL_ATTRIBUTION,
    mirrorErrors,
    note: `Cả ${OVERPASS_ENDPOINTS.length} máy chủ OpenStreetMap Overpass đều không phản hồi (${lastError || 'mạng bận'}). Bạn vẫn có thể xem điểm trên bản đồ và đối chiếu thủ công.`,
  };
}

/**
 * Extracts potential intersecting road names from Vietnamese intersection landmark text,
 * e.g. "Ngã tư đường Lạc Long Quân-Âu Cơ" -> ["Lạc Long Quân", "Âu Cơ"].
 */
export function extractIntersectionRoadNames(landmarkText: string): string[] {
  const cleaned = landmarkText
    .replace(/^(từ|đến|đoạn\s+từ|giáp|giao\s+với|giao\s+lộ|ngã\s+tư|ngã\s+ba|ngã\s+năm|vòng\s+xoay|nút\s+giao)\s+/i, '')
    .replace(/^(đường|phố|tuyến)\s+/i, '')
    .trim();

  // Split by hyphen, slash, "và", "giao", "+"
  const parts = cleaned
    .split(/\s*(?:-|–|\/|\+|&|\bvà\b|\bgiao\b|\bvới\b)\s*/i)
    .map((p) => p.replace(/^(đường|phố|tuyến)\s+/i, '').trim())
    .filter((p) => p.length >= 2);

  return Array.from(new Set(parts));
}

/**
 * Searches free OpenStreetMap Nominatim (bounded to Khánh Hòa) with strict 10s timeout,
 * serialized request queue (public rate-limit compliance), and explicit error reporting
 * instead of silently returning an empty array on HTTP 429 / network / timeout failures.
 */
export async function searchNominatimKhanhHoaCandidatesDetailed(
  queryText: string,
  options?: {
    timeoutMs?: number;
    signal?: AbortSignal;
    minIntervalMs?: number;
    skipCache?: boolean;
    fetchImpl?: typeof fetch;
  }
): Promise<NominatimSearchResult> {
  const cleanQuery = queryText.trim();
  if (!cleanQuery) {
    return { ok: true, candidates: [], fromCache: false, errorMessage: null };
  }

  const cacheKey = cleanQuery.toLowerCase();
  if (!options?.skipCache) {
    const cached = nominatimSearchCache.get(cacheKey);
    if (cached) {
      return { ok: true, candidates: cached, fromCache: true, errorMessage: null };
    }
  }

  const timeoutMs = options?.timeoutMs ?? NOMINATIM_DEFAULT_TIMEOUT_MS;
  const fetchFn = options?.fetchImpl ?? fetch;

  return runSerializedNominatimTask(async () => {
    // Re-check cache after acquiring queue turn in case an identical query just completed
    if (!options?.skipCache) {
      const cachedAfterWait = nominatimSearchCache.get(cacheKey);
      if (cachedAfterWait) {
        return { ok: true, candidates: cachedAfterWait, fromCache: true, errorMessage: null };
      }
    }

    const url =
      `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=5&addressdetails=1` +
      `&countrycodes=vn&viewbox=${encodeURIComponent(KHANH_HOA_VIEWBOX)}&bounded=1` +
      `&accept-language=vi&q=${encodeURIComponent(cleanQuery)}`;

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onExternalAbort = () => controller.abort();
    options?.signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const resp = await fetchFn(url, {
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });

      if (resp.status === 429) {
        return {
          ok: false,
          candidates: [],
          fromCache: false,
          httpStatus: 429,
          errorType: 'rate_limited',
          errorMessage:
            'OpenStreetMap Nominatim đang giới hạn tần suất truy vấn (HTTP 429). Vui lòng đợi vài giây rồi thử lại hoặc chấm trực tiếp trên bản đồ.',
        };
      }

      if (!resp.ok) {
        return {
          ok: false,
          candidates: [],
          fromCache: false,
          httpStatus: resp.status,
          errorType: 'http_error',
          errorMessage: `OpenStreetMap Nominatim phản hồi lỗi HTTP ${resp.status}.`,
        };
      }

      const rows = (await resp.json()) as Array<{
        place_id?: number;
        lat?: string;
        lon?: string;
        display_name?: string;
        class?: string;
        type?: string;
      }>;

      const candidates: OsmLandmarkCandidate[] = [];
      for (const row of Array.isArray(rows) ? rows : []) {
        const lat = Number(row.lat);
        const lng = Number(row.lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
        if (Math.abs(lat) < 1e-6 && Math.abs(lng) < 1e-6) continue;
        candidates.push({
          id: `nom_${row.place_id ?? `${lat}_${lng}`}`,
          label: row.display_name || cleanQuery,
          lat: Number(lat.toFixed(6)),
          lng: Number(lng.toFixed(6)),
          source: 'nominatim_poi',
          confidence: 'medium',
          detail: `Nominatim OSM (${row.class || 'place'}/${row.type || 'poi'}) — chưa xác minh`,
        });
      }

      if (!options?.skipCache) {
        nominatimSearchCache.set(cacheKey, candidates);
      }
      return {
        ok: true,
        candidates,
        fromCache: false,
        httpStatus: resp.status,
        errorMessage: null,
      };
    } catch (err) {
      const isAbort =
        timedOut ||
        (err instanceof DOMException && err.name === 'AbortError') ||
        (err instanceof Error && err.name === 'AbortError');
      if (isAbort) {
        return {
          ok: false,
          candidates: [],
          fromCache: false,
          errorType: 'timeout',
          errorMessage: `Yêu cầu tìm kiếm OpenStreetMap Nominatim quá thời gian chờ (${Math.round(
            timeoutMs / 1000
          )} giây). Vui lòng thử lại hoặc chấm tọa độ trực tiếp trên bản đồ.`,
        };
      }
      return {
        ok: false,
        candidates: [],
        fromCache: false,
        errorType: 'network_error',
        errorMessage: `Lỗi kết nối tới OpenStreetMap Nominatim: ${
          err instanceof Error ? err.message : 'không thể kết nối mạng'
        }.`,
      };
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener('abort', onExternalAbort);
    }
  }, options?.minIntervalMs ?? NOMINATIM_MIN_INTERVAL_MS);
}

/**
 * Convenience wrapper returning candidate array while preserving backwards compatibility.
 */
export async function searchNominatimKhanhHoaCandidates(
  queryText: string
): Promise<OsmLandmarkCandidate[]> {
  const res = await searchNominatimKhanhHoaCandidatesDetailed(queryText);
  return res.candidates;
}

/**
 * Resolves UNVERIFIED OSM candidate coordinates for a segment landmark (startPoint or endPoint),
 * returning both candidates and structured Nominatim error diagnostics.
 */
export async function findOsmLandmarkCandidatesDetailed(params: {
  landmarkText: string;
  streetName: string;
  wardCommune: string;
  districtCity: string;
  localOsmWays?: OsmRoadWay[];
}): Promise<OsmLandmarkDiscoveryResult> {
  const { landmarkText, streetName, wardCommune, districtCity, localOsmWays = [] } = params;
  const trimmed = landmarkText.trim();
  if (!trimmed) {
    return { candidates: [], nominatimErrors: [], hadRateLimit: false, hadTimeout: false };
  }

  const candidates: OsmLandmarkCandidate[] = [];
  const nominatimErrors: string[] = [];
  let hadRateLimit = false;
  let hadTimeout = false;

  const seenKeys = new Set<string>();
  const addUnique = (c: OsmLandmarkCandidate) => {
    const key = `${c.lat.toFixed(5)}_${c.lng.toFixed(5)}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      candidates.push(c);
    }
  };

  // 1. Check OSM road-to-road intersections (e.g., "Ngã tư đường Lạc Long Quân-Âu Cơ")
  const normLandmark = stripAdminPrefix(trimmed);
  const looksLikeIntersection =
    /nga\s*(tu|ba|nam)|giao|giap|vong xoay|nut giao|-/.test(normLandmark);

  if (localOsmWays.length > 0 && looksLikeIntersection) {
    const roadNames = extractIntersectionRoadNames(trimmed);
    for (let i = 0; i < roadNames.length; i++) {
      for (let j = i + 1; j < roadNames.length; j++) {
        const hit = findRoadIntersectionFromWays(localOsmWays, roadNames[i], roadNames[j]);
        if (hit) {
          addUnique({
            id: `osm_int_${i}_${j}_${hit.point.lat}_${hit.point.lng}`,
            label: `Giao lộ OSM: ${hit.roadA} × ${hit.roadB}`,
            lat: hit.point.lat,
            lng: hit.point.lng,
            source: 'osm_intersection',
            confidence: hit.separationMeters <= 12 ? 'high' : 'medium',
            detail: `Nút giao hình học OSM (độ lệch nút ${hit.separationMeters.toFixed(1)} m) — cần Admin xác nhận`,
          });
        }
      }
    }

    if (streetName && streetName !== '-') {
      for (let i = 0; i < roadNames.length; i++) {
        if (doesOsmWayMatchStreetName(roadNames[i], streetName)) continue;
        const hit = findRoadIntersectionFromWays(localOsmWays, streetName, roadNames[i]);
        if (hit) {
          addUnique({
            id: `osm_main_int_${i}_${hit.point.lat}_${hit.point.lng}`,
            label: `Giao lộ OSM: ${hit.roadA} × ${hit.roadB}`,
            lat: hit.point.lat,
            lng: hit.point.lng,
            source: 'osm_intersection',
            confidence: hit.separationMeters <= 12 ? 'high' : 'medium',
            detail: `Giao giữa tuyến chính và ${hit.roadB} trên OSM (${hit.separationMeters.toFixed(1)} m) — cần Admin xác nhận`,
          });
        }
      }
    }
  }

  // 2. Query Nominatim sequentially with landmark + ward/district context
  const cleanLandmark = trimmed
    .replace(/^(từ|đến|đoạn\s+từ|giáp)\s+/i, '')
    .trim();

  const areaSuffix = [wardCommune, districtCity, 'Khánh Hòa']
    .map((s) => s.replace(/\(cũ\)/gi, '').replace(/^Địa bàn\s+/i, '').trim())
    .filter(Boolean)
    .join(', ');

  if (cleanLandmark) {
    const primaryRes = await searchNominatimKhanhHoaCandidatesDetailed(
      areaSuffix ? `${cleanLandmark}, ${areaSuffix}` : `${cleanLandmark}, Khánh Hòa`
    );
    if (!primaryRes.ok) {
      if (primaryRes.errorType === 'rate_limited') hadRateLimit = true;
      if (primaryRes.errorType === 'timeout') hadTimeout = true;
      if (primaryRes.errorMessage) nominatimErrors.push(primaryRes.errorMessage);
    } else {
      for (const h of primaryRes.candidates) addUnique(h);

      // Only issue fallback broad query when primary succeeded with 0 hits (never retry immediately on 429/timeout)
      if (primaryRes.candidates.length === 0 && districtCity) {
        const broadDistrict = districtCity
          .replace(/\(cũ\)/gi, '')
          .replace(/^Địa bàn\s+/i, '')
          .trim();
        const fallbackRes = await searchNominatimKhanhHoaCandidatesDetailed(
          `${cleanLandmark}, ${broadDistrict}, Khánh Hòa`
        );
        if (!fallbackRes.ok) {
          if (fallbackRes.errorType === 'rate_limited') hadRateLimit = true;
          if (fallbackRes.errorType === 'timeout') hadTimeout = true;
          if (fallbackRes.errorMessage) nominatimErrors.push(fallbackRes.errorMessage);
        } else {
          for (const h of fallbackRes.candidates) addUnique(h);
        }
      }
    }
  }

  // 3. Include OSM street endpoints as low-confidence reference hints if main street exists
  if (localOsmWays.length > 0 && streetName && streetName !== '-') {
    const mainWays = localOsmWays.filter(
      (w) => w.name && doesOsmWayMatchStreetName(w.name, streetName)
    );
    const stitched = stitchOsmWaysIntoPolylines(mainWays);
    if (stitched.length > 0) {
      const longest = stitched.sort(
        (a, b) => computePolylineLengthMeters(b) - computePolylineLengthMeters(a)
      )[0];
      if (longest.length >= 2) {
        const first = longest[0];
        const last = longest[longest.length - 1];
        addUnique({
          id: `osm_end_a_${first.lat}_${first.lng}`,
          label: `Đầu tuyến OSM (${mainWays[0].name}) — điểm tham khảo 1`,
          lat: Number(first.lat.toFixed(6)),
          lng: Number(first.lng.toFixed(6)),
          source: 'osm_road_endpoint',
          confidence: 'low',
          detail: 'Điểm đầu của hình học đường trên OSM — chỉ tham khảo, Admin cần kiểm tra trên bản đồ',
        });
        addUnique({
          id: `osm_end_b_${last.lat}_${last.lng}`,
          label: `Cuối tuyến OSM (${mainWays[0].name}) — điểm tham khảo 2`,
          lat: Number(last.lat.toFixed(6)),
          lng: Number(last.lng.toFixed(6)),
          source: 'osm_road_endpoint',
          confidence: 'low',
          detail: 'Điểm cuối của hình học đường trên OSM — chỉ tham khảo, Admin cần kiểm tra trên bản đồ',
        });
      }
    }
  }

  return {
    candidates,
    nominatimErrors: Array.from(new Set(nominatimErrors)),
    hadRateLimit,
    hadTimeout,
  };
}

/**
 * Convenience wrapper returning candidate array while preserving backwards compatibility.
 */
export async function findOsmLandmarkCandidates(params: {
  landmarkText: string;
  streetName: string;
  wardCommune: string;
  districtCity: string;
  localOsmWays?: OsmRoadWay[];
}): Promise<OsmLandmarkCandidate[]> {
  const res = await findOsmLandmarkCandidatesDetailed(params);
  return res.candidates;
}
