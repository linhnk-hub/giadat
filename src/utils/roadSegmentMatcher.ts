/**
 * Road Segment Parser, Registry, and Verified Spatial Price Matcher
 *
 * Strictly enforces:
 * - Zero mutation of the 423 active Firestore price rows (`state_price` + `ecovis`)
 * - Unifies matching segments across `state_price` (explicit `startPoint`/`endPoint`)
 *   and `ecovis` (`roadSegment` containing "Start – End" with internal hyphens preserved)
 * - NEVER fabricates or silently assumes coordinates for unverified segments
 * - ONLY uses Admin-verified segment anchors for automatic price conclusion
 * - When `"Tất cả loại đất"` (empty landType) is selected, returns ALL matching land types
 * - When multiple candidate segments match, lists all candidates with distances & requires
 *   user confirmation (never auto-picks highest or lowest price)
 * - When basis is insufficient, explicitly returns `"Chưa xác định được đoạn đường trong bảng giá"`
 */

import {
  resolveCurrentUnitToLegacyBridge,
} from '../constants/khanhHoaAdminUnitsCurrent';
import type { EcovisRecord, StateLandPriceRecord } from '../types/valuation';
import {
  doesRecordMatchKhanhHoaDistrictPre2025,
  findKhanhHoaDistrictPre2025,
  resolveCanonicalWardPre2025,
} from '../constants/khanhHoaAdminUnitsPre2025';

import { normalizeVietnameseText } from './formatters';
import { stripAdminPrefix } from './geoLookup';
import {
  classifyRoadProximity,
  computePolylineLengthMeters,
  doesOsmWayMatchStreetName,
  evaluateNearestRoadsFromWays,
  haversineDistanceMeters,
  projectPointOntoPolyline,
  slicePolylineBetweenAnchors,
  stitchOsmWaysIntoPolylines,
  type LatLngPoint,
  type NearestRoadMatch,
  type OsmRoadWay,
  type RoadProximityClass,
} from './osmRoadGeometry';

export const UNMATCHED_SEGMENT_MESSAGE = 'Chưa xác định được đoạn đường trong bảng giá';

export interface VerifiedSegmentAnchor {
  segmentKey: string;
  /** Compact 8-char deterministic hash used for Firestore chunk storage */
  anchorHash: string;
  startLat: number;
  startLng: number;
  endLat: number;
  endLng: number;
  verifiedAt: string;
  verifiedBy: string;
  note?: string;
}

export type SegmentVerificationStatus =
  | 'verified'
  | 'candidate_unverified'
  | 'needs_data';

export interface ParsedRoadEndpoints {
  startPoint: string;
  endPoint: string;
  rawRoadSegment: string;
  hasClearEndpoints: boolean;
  needsDataReason: string | null;
}

export interface PriceTableSegmentSummary {
  segmentKey: string;
  anchorHash: string;
  streetName: string;
  roadSegment: string;
  startPoint: string;
  endPoint: string;
  wardCommune: string;
  districtCity: string;
  canonicalDistrict: string;
  canonicalWard: string;
  landTypes: string[];
  positions: string[];
  stateRecords: StateLandPriceRecord[];
  ecovisRecords: EcovisRecord[];
  status: SegmentVerificationStatus;
  needsDataReason: string | null;
  verifiedAnchor: VerifiedSegmentAnchor | null;
}

export interface MatchedSegmentCandidate {
  segment: PriceTableSegmentSummary;
  anchor: VerifiedSegmentAnchor;
  geometrySource: 'osm_polyline' | 'verified_anchor_line';
  segmentPolyline: LatLngPoint[];
  projectedPoint: LatLngPoint;
  perpendicularDistanceMeters: number;
  distanceFromStartMeters: number;
  segmentLengthMeters: number;
  /** 0..100 percentage along segment from startPoint to endPoint */
  relativePercent: number;
  proximityClass: RoadProximityClass;
  proximityLabel: string;
  matchedStateRecords: StateLandPriceRecord[];
  matchedEcovisRecords: EcovisRecord[];
  matchedLandTypes: string[];
  matchedPositions: string[];
  matchReason: string;
}

export type SegmentMatchStatus =
  | 'matched_verified'
  | 'ambiguous_multiple_segments'
  | 'unverified_only'
  | 'outside_segment'
  | 'insufficient_data';

export interface CoordinateSegmentMatchResult {
  status: SegmentMatchStatus;
  conclusionLabel: string;
  reasonDetail: string;
  nearestOsmRoad: NearestRoadMatch | null;
  nearestNamedOsmRoad: NearestRoadMatch | null;
  roadProximityClass: RoadProximityClass;
  roadProximityLabel: string;
  /** Non-null ONLY when `status === 'matched_verified'` (single unambiguous verified segment) */
  concludedSegment: MatchedSegmentCandidate | null;
  /** Populated for `matched_verified` (length 1) or `ambiguous_multiple_segments` (length >= 2) */
  verifiedCandidates: MatchedSegmentCandidate[];
  /** Transparent reference list of unverified segments on the same street (NEVER auto-concluded) */
  unverifiedStreetSegments: PriceTableSegmentSummary[];
  /** True when user left land type as "Tất cả loại đất" */
  showingAllLandTypes: boolean;
  /** True only when a verified anchor + matching geometry + matching admin area exist */
  isVerifiedConclusion: boolean;
}

/**
 * Deterministic 32-bit FNV-1a hash rendered as 8 lowercase hex characters.
 * Used to key Admin-verified segment anchors compactly inside Firestore chunk documents.
 */
export function computeAnchorHash(segmentKey: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < segmentKey.length; i++) {
    hash ^= segmentKey.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function cleanEndpointText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

function normalizeEndpointForKey(raw: string): string {
  return normalizeVietnameseText(raw)
    .replace(/^(tu|den|doan\s+tu)\s+/g, '')
    .replace(/\s*[-–—]\s*/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parses start and end points from a `state_price` or `ecovis` record WITHOUT mutating the record.
 *
 * Key real-data nuance discovered from the 423 Firestore rows:
 * - `state_price` has explicit `startPoint` and `endPoint` fields.
 * - `ecovis` does NOT have `startPoint`/`endPoint`; both are encoded in `roadSegment` separated by
 *   en-dash ` – ` (e.g. `"Từ Nghĩa trang Liệt sỹ – Ngã tư đường Lạc Long Quân-Âu Cơ"`), while
 *   single hyphen `-` without surrounding spaces is used INSIDE intersection names (`Lạc Long Quân-Âu Cơ`).
 */
export function parseRoadSegmentEndpoints(record: {
  streetName?: string;
  roadSegment?: string;
  startPoint?: string;
  endPoint?: string;
}): ParsedRoadEndpoints {
  const street = cleanEndpointText(record.streetName || '');
  const rawSeg = cleanEndpointText(record.roadSegment || '');
  const explicitStart = cleanEndpointText(record.startPoint || '');
  const explicitEnd = cleanEndpointText(record.endPoint || '');

  if (!street || street === '-' || street === '—') {
    return {
      startPoint: explicitStart,
      endPoint: explicitEnd,
      rawRoadSegment: rawSeg,
      hasClearEndpoints: false,
      needsDataReason:
        'Dòng dữ liệu không gắn tuyến đường cụ thể (ví dụ đất nông nghiệp toàn xã/huyện).',
    };
  }

  // Case 1: Explicit startPoint & endPoint exist (standard for state_price rows)
  if (explicitStart && explicitEnd && explicitStart !== '-' && explicitEnd !== '-') {
    const startNorm = normalizeVietnameseText(explicitStart);
    const endNorm = normalizeVietnameseText(explicitEnd);
    const vague =
      startNorm === 'toan tuyen' ||
      endNorm === 'toan tuyen' ||
      startNorm === 'con lai' ||
      endNorm === 'con lai';
    if (vague) {
      return {
        startPoint: explicitStart,
        endPoint: explicitEnd,
        rawRoadSegment: rawSeg || `${explicitStart} – ${explicitEnd}`,
        hasClearEndpoints: false,
        needsDataReason:
          'Mô tả đoạn đường chỉ ghi "Toàn tuyến" hoặc "Còn lại", chưa đủ mốc đầu – cuối rõ ràng.',
      };
    }
    return {
      startPoint: explicitStart,
      endPoint: explicitEnd,
      rawRoadSegment: rawSeg || `${explicitStart} – ${explicitEnd}`,
      hasClearEndpoints: true,
      needsDataReason: null,
    };
  }

  if (!rawSeg || rawSeg === '-' || rawSeg === '—') {
    return {
      startPoint: explicitStart,
      endPoint: explicitEnd,
      rawRoadSegment: rawSeg,
      hasClearEndpoints: false,
      needsDataReason: 'Dòng bảng giá chưa có mô tả đoạn đường (điểm đầu – điểm cuối).',
    };
  }

  const normSeg = normalizeVietnameseText(rawSeg);
  if (
    normSeg === 'toan tuyen' ||
    normSeg === 'toan duong' ||
    normSeg === 'cac doan con lai' ||
    normSeg === 'doan con lai' ||
    normSeg.startsWith('khu vuc ')
  ) {
    return {
      startPoint: rawSeg,
      endPoint: '',
      rawRoadSegment: rawSeg,
      hasClearEndpoints: false,
      needsDataReason:
        'Mô tả đoạn đường chung chung ("Toàn tuyến" / "Khu vực"), chưa có mốc điểm đầu – điểm cuối cụ thể.',
    };
  }

  // Case 2: Split `roadSegment` cleanly by priority delimiters while preserving internal hyphens
  // Priority 1: en-dash or em-dash (e.g. "Từ Nghĩa trang Liệt sỹ – Ngã tư đường Lạc Long Quân-Âu Cơ")
  const dashSplit = rawSeg.split(/\s*[–—]\s*/);
  if (dashSplit.length >= 2 && dashSplit[0].trim() && dashSplit[dashSplit.length - 1].trim()) {
    return {
      startPoint: cleanEndpointText(dashSplit[0].replace(/^từ\s+/i, '')),
      endPoint: cleanEndpointText(dashSplit[dashSplit.length - 1]),
      rawRoadSegment: rawSeg,
      hasClearEndpoints: true,
      needsDataReason: null,
    };
  }

  // Priority 2: arrow "->" or "→"
  const arrowSplit = rawSeg.split(/\s*(?:->|→)\s*/);
  if (arrowSplit.length >= 2 && arrowSplit[0].trim() && arrowSplit[arrowSplit.length - 1].trim()) {
    return {
      startPoint: cleanEndpointText(arrowSplit[0].replace(/^từ\s+/i, '')),
      endPoint: cleanEndpointText(arrowSplit[arrowSplit.length - 1]),
      rawRoadSegment: rawSeg,
      hasClearEndpoints: true,
      needsDataReason: null,
    };
  }

  // Priority 3: Vietnamese connector " đến " / " tới "
  const toSplit = rawSeg.split(/\s+(?:đến|tới)\s+/i);
  if (toSplit.length >= 2 && toSplit[0].trim() && toSplit[toSplit.length - 1].trim()) {
    return {
      startPoint: cleanEndpointText(toSplit[0].replace(/^từ\s+/i, '')),
      endPoint: cleanEndpointText(toSplit[toSplit.length - 1]),
      rawRoadSegment: rawSeg,
      hasClearEndpoints: true,
      needsDataReason: null,
    };
  }

  // Priority 4: Spaced ASCII hyphen " - "
  const spacedHyphen = rawSeg.split(/\s+-\s+/);
  if (spacedHyphen.length >= 2 && spacedHyphen[0].trim() && spacedHyphen[spacedHyphen.length - 1].trim()) {
    return {
      startPoint: cleanEndpointText(spacedHyphen[0].replace(/^từ\s+/i, '')),
      endPoint: cleanEndpointText(spacedHyphen[spacedHyphen.length - 1]),
      rawRoadSegment: rawSeg,
      hasClearEndpoints: true,
      needsDataReason: null,
    };
  }

  return {
    startPoint: explicitStart || rawSeg,
    endPoint: explicitEnd,
    rawRoadSegment: rawSeg,
    hasClearEndpoints: false,
    needsDataReason:
      'Mô tả đoạn đường chưa tách biệt rõ Điểm đầu và Điểm cuối.',
  };
}

/**
 * Resolves canonical pre-01/07/2025 Khánh Hòa district & ward labels for a price record.
 */
function resolveCanonicalAdminForRecord(record: {
  districtCity?: string;
  wardCommune?: string;
}): { canonicalDistrict: string; canonicalWard: string } {
  const rawDist = (record.districtCity || '').trim();
  const rawWard = (record.wardCommune || '').trim();

  const resolvedWard = rawWard ? resolveCanonicalWardPre2025(rawWard, rawDist) : null;
  if (resolvedWard) {
    return {
      canonicalDistrict: resolvedWard.district,
      canonicalWard: resolvedWard.ward,
    };
  }

  const resolvedDist = rawDist ? findKhanhHoaDistrictPre2025(rawDist) : null;
  // Strip trailing parenthetical new-ward annotations (e.g. "Xã Vĩnh Hiệp / Vĩnh Ngọc (Phường Nam Nha Trang)")
  // so multi-ward or special-area records still unify across State Price and ECOVIS sheets.
  const fallbackWard = rawWard.replace(/\s*\([^)]*\)\s*$/, '').trim() || rawWard;
  return {
    canonicalDistrict: resolvedDist?.name || rawDist,
    canonicalWard: fallbackWard,
  };
}

function canonicalizeLandTypeComparisonKey(label: string): string {
  const norm = normalizeVietnameseText(label)
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!norm) return '';
  if (norm === 'dat o do thi' || norm === 'dat o tai do thi' || norm === 'odt') {
    return 'dat_o_do_thi';
  }
  if (norm === 'dat o nong thon' || norm === 'dat o tai nong thon' || norm === 'ont') {
    return 'dat_o_nong_thon';
  }
  if (
    norm === 'dat o ven truc chinh' ||
    norm === 'dat o ven truc chinh giao thong' ||
    norm === 'dat o ven truc chinh giao thong nong thon'
  ) {
    return 'dat_o_ven_truc_chinh';
  }
  return norm;
}

function addUniqueLandTypeLabel(existingList: string[], candidateRaw: string): void {
  const candidate = candidateRaw.trim();
  if (!candidate) return;
  const candKey = canonicalizeLandTypeComparisonKey(candidate);
  if (!candKey) return;
  const alreadyExists = existingList.some(
    (item) => canonicalizeLandTypeComparisonKey(item) === candKey
  );
  if (!alreadyExists) {
    existingList.push(candidate);
  }
}

/**
 * Builds a canonical deterministic key shared by matching `state_price` and `ecovis` segments.
 */
export function buildSegmentKey(params: {
  canonicalDistrict: string;
  canonicalWard: string;
  streetName: string;
  startPoint: string;
  endPoint: string;
  rawRoadSegment: string;
}): string {
  const d = stripAdminPrefix(params.canonicalDistrict);
  const w = stripAdminPrefix(params.canonicalWard);
  const s = stripAdminPrefix(params.streetName);
  const sp = normalizeEndpointForKey(params.startPoint);
  const ep = normalizeEndpointForKey(params.endPoint);
  const segPart = sp && ep ? `${sp}__${ep}` : normalizeEndpointForKey(params.rawRoadSegment);
  return `${d}|${w}|${s}|${segPart}`;
}

/**
 * Groups all active `state_price` and `ecovis` rows into unique road segments
 * without mutating any original record.
 */
export function extractUniquePriceSegments(
  stateRecords: StateLandPriceRecord[],
  ecovisRecords: EcovisRecord[],
  verifiedAnchors: VerifiedSegmentAnchor[]
): PriceTableSegmentSummary[] {
  const anchorByKey = new Map<string, VerifiedSegmentAnchor>();
  const anchorByHash = new Map<string, VerifiedSegmentAnchor>();
  for (const anchor of verifiedAnchors) {
    if (anchor.segmentKey) anchorByKey.set(anchor.segmentKey, anchor);
    if (anchor.anchorHash) anchorByHash.set(anchor.anchorHash, anchor);
  }

  const map = new Map<string, PriceTableSegmentSummary>();

  const ensureGroup = (rec: {
    districtCity: string;
    wardCommune: string;
    streetName: string;
    roadSegment: string;
    startPoint?: string;
    endPoint?: string;
  }) => {
    const parsed = parseRoadSegmentEndpoints(rec);
    const { canonicalDistrict, canonicalWard } = resolveCanonicalAdminForRecord(rec);
    const key = buildSegmentKey({
      canonicalDistrict,
      canonicalWard,
      streetName: rec.streetName,
      startPoint: parsed.startPoint,
      endPoint: parsed.endPoint,
      rawRoadSegment: parsed.rawRoadSegment,
    });
    const anchorHash = computeAnchorHash(key);

    let group = map.get(key);
    if (!group) {
      const anchor = anchorByKey.get(key) ?? anchorByHash.get(anchorHash) ?? null;
      const hasValidAnchor =
        anchor !== null &&
        Number.isFinite(anchor.startLat) &&
        Number.isFinite(anchor.startLng) &&
        Number.isFinite(anchor.endLat) &&
        Number.isFinite(anchor.endLng) &&
        haversineDistanceMeters(anchor.startLat, anchor.startLng, anchor.endLat, anchor.endLng) >= 5;

      const status: SegmentVerificationStatus = hasValidAnchor
        ? 'verified'
        : parsed.hasClearEndpoints
        ? 'candidate_unverified'
        : 'needs_data';

      group = {
        segmentKey: key,
        anchorHash,
        streetName: rec.streetName.trim() || '-',
        roadSegment:
          parsed.rawRoadSegment ||
          (parsed.startPoint && parsed.endPoint
            ? `${parsed.startPoint} – ${parsed.endPoint}`
            : ''),
        startPoint: parsed.startPoint,
        endPoint: parsed.endPoint,
        wardCommune: rec.wardCommune.trim(),
        districtCity: rec.districtCity.trim(),
        canonicalDistrict,
        canonicalWard,
        landTypes: [],
        positions: [],
        stateRecords: [],
        ecovisRecords: [],
        status,
        needsDataReason: hasValidAnchor ? null : parsed.needsDataReason,
        verifiedAnchor: hasValidAnchor ? { ...anchor!, segmentKey: key, anchorHash } : null,
      };
      map.set(key, group);
    } else {
      // Enrich display labels if state_price provides explicit startPoint/endPoint
      if (!group.startPoint && parsed.startPoint) group.startPoint = parsed.startPoint;
      if (!group.endPoint && parsed.endPoint) group.endPoint = parsed.endPoint;
      if (!group.roadSegment && parsed.rawRoadSegment) group.roadSegment = parsed.rawRoadSegment;
    }

    return group;
  };

  for (const r of stateRecords) {
    const g = ensureGroup(r);
    g.stateRecords.push(r);
    addUniqueLandTypeLabel(g.landTypes, r.landType);
    if (r.position.trim() && !g.positions.includes(r.position.trim())) {
      g.positions.push(r.position.trim());
    }
  }

  for (const r of ecovisRecords) {
    const g = ensureGroup(r);
    g.ecovisRecords.push(r);
    addUniqueLandTypeLabel(g.landTypes, r.landType);
    if (r.position.trim() && !g.positions.includes(r.position.trim())) {
      g.positions.push(r.position.trim());
    }
  }

  return Array.from(map.values()).sort((a, b) => {
    const cmpDistrict = a.canonicalDistrict.localeCompare(b.canonicalDistrict, 'vi');
    if (cmpDistrict !== 0) return cmpDistrict;
    const cmpStreet = a.streetName.localeCompare(b.streetName, 'vi');
    if (cmpStreet !== 0) return cmpStreet;
    return a.roadSegment.localeCompare(b.roadSegment, 'vi');
  });
}

function matchesSelectedLandType(recordLandType: string, selectedLandType: string): boolean {
  const filter = selectedLandType.trim();
  if (!filter) return true;
  const normFilter = normalizeVietnameseText(filter);
  if (normFilter === 'tat ca' || normFilter === 'tat ca loai dat') return true;
  const normRec = normalizeVietnameseText(recordLandType);
  if (!normRec) return false;
  if (normRec === normFilter) return true;
  return normRec.includes(normFilter) || normFilter.includes(normRec);
}

function matchesAdminAreaFilter(
  segment: PriceTableSegmentSummary,
  selectedDistrict: string,
  selectedWard: string,
  selectedLegacyWardCandidates: string[] = [],
  selectedCurrentUnit = ''
): boolean {
  const currentUnit = selectedCurrentUnit.trim();
  const currentBridge = currentUnit
    ? resolveCurrentUnitToLegacyBridge(currentUnit)
    : null;

  const segWard = stripAdminPrefix(segment.canonicalWard || segment.wardCommune);
  if (currentUnit && segWard) {
    const normCurrent = stripAdminPrefix(currentUnit);
    if (
      normCurrent &&
      (normCurrent === segWard ||
        segWard.includes(normCurrent) ||
        normCurrent.includes(segWard))
    ) {
      return true;
    }
  }

  if (
    currentUnit &&
    currentBridge &&
    (!currentBridge.hasKhanhHoaLegacyMapping || !currentBridge.legacyDistrict)
  ) {
    return false;
  }

  const effectiveDistrict =
    selectedDistrict.trim() ||
    (currentBridge?.hasKhanhHoaLegacyMapping && currentBridge.legacyDistrict
      ? currentBridge.legacyDistrict
      : '');

  if (effectiveDistrict) {
    const ok = doesRecordMatchKhanhHoaDistrictPre2025(
      { districtCity: segment.districtCity, wardCommune: segment.wardCommune },
      effectiveDistrict
    );
    if (!ok) return false;
  }

  const bridgeWards =
    !selectedWard.trim() &&
    currentBridge?.hasKhanhHoaLegacyMapping &&
    currentBridge.legacyWards.length > 0
      ? currentBridge.legacyWards
      : [];

  const wardCandidates = Array.from(
    new Set(
      [selectedWard, ...selectedLegacyWardCandidates, ...bridgeWards]
        .map((v) => stripAdminPrefix(v || ''))
        .filter(Boolean)
    )
  );
  if (wardCandidates.length > 0) {
    if (segWard) {
      const anyMatch = wardCandidates.some(
        (selWard) =>
          selWard === segWard ||
          segWard.includes(selWard) ||
          selWard.includes(segWard)
      );
      if (!anyMatch) return false;
    }
  }
  return true;
}

/**
 * Builds the geometric polyline for a verified segment by slicing the matching OSM road
 * between `anchor.start` and `anchor.end`. Falls back to the direct Admin-verified line
 * `[anchor.start, anchor.end]` only if no OSM way for that street was returned.
 */
function buildGeometryForVerifiedSegment(
  segment: PriceTableSegmentSummary,
  anchor: VerifiedSegmentAnchor,
  osmWays: OsmRoadWay[]
): { polyline: LatLngPoint[]; geometrySource: 'osm_polyline' | 'verified_anchor_line' } {
  const startPt: LatLngPoint = { lat: anchor.startLat, lng: anchor.startLng };
  const endPt: LatLngPoint = { lat: anchor.endLat, lng: anchor.endLng };

  if (osmWays.length > 0 && segment.streetName && segment.streetName !== '-') {
    const matchingWays = osmWays.filter(
      (w) => w.name && doesOsmWayMatchStreetName(w.name, segment.streetName)
    );
    if (matchingWays.length > 0) {
      const stitched = stitchOsmWaysIntoPolylines(matchingWays);
      let bestSlice: {
        subPolyline: LatLngPoint[];
        endpointErr: number;
      } | null = null;

      for (const poly of stitched) {
        const sliced = slicePolylineBetweenAnchors(poly, startPt, endPt);
        if (!sliced) continue;
        const endpointErr =
          sliced.startDistanceToRoadMeters + sliced.endDistanceToRoadMeters;
        // Require both verified anchors to be within 65m of this stitched OSM street polyline
        if (
          sliced.startDistanceToRoadMeters <= 65 &&
          sliced.endDistanceToRoadMeters <= 65 &&
          (!bestSlice || endpointErr < bestSlice.endpointErr)
        ) {
          bestSlice = { subPolyline: sliced.subPolyline, endpointErr };
        }
      }

      if (bestSlice && bestSlice.subPolyline.length >= 2) {
        return {
          polyline: bestSlice.subPolyline,
          geometrySource: 'osm_polyline',
        };
      }
    }
  }

  return {
    polyline: [startPt, endPt],
    geometrySource: 'verified_anchor_line',
  };
}

/**
 * Projects a GPS coordinate onto Admin-verified road segments and matches price table rows
 * under strict safety rules (TASK 2, TASK 4, TASK 6):
 * - NEVER concludes from unverified segments or OCR street name alone.
 * - NEVER auto-picks min/max price when multiple candidate segments match.
 * - Preserves all land types when `selectedLandType` is empty ("Tất cả loại đất").
 */
export function matchCoordinateToPriceSegments(params: {
  latitude: number;
  longitude: number;
  osmWays: OsmRoadWay[];
  stateRecords: StateLandPriceRecord[];
  ecovisRecords: EcovisRecord[];
  verifiedAnchors: VerifiedSegmentAnchor[];
  selectedCurrentUnit?: string;
  selectedDistrict?: string;
  selectedWard?: string;
  selectedLegacyWardCandidates?: string[];
  selectedStreetName?: string;
  selectedLandType?: string;
  maxPerpendicularDistanceMeters?: number;
  boundaryAmbiguityToleranceMeters?: number;
}): CoordinateSegmentMatchResult {
  const {
    latitude,
    longitude,
    osmWays,
    stateRecords,
    ecovisRecords,
    verifiedAnchors,
    selectedCurrentUnit = '',
    selectedDistrict = '',
    selectedWard = '',
    selectedLegacyWardCandidates = [],
    selectedStreetName = '',
    selectedLandType = '',
    maxPerpendicularDistanceMeters = 80,
    boundaryAmbiguityToleranceMeters = 35,
  } = params;

  const queryPt: LatLngPoint = { lat: latitude, lng: longitude };
  const showingAllLandTypes = !selectedLandType.trim();

  // Step 1: Nearest OSM road analysis from actual OSM road geometry
  const { nearestRoad, nearestNamedRoad } = evaluateNearestRoadsFromWays(queryPt, osmWays);
  const nearestDist = nearestRoad?.projection.perpendicularDistanceMeters ?? null;
  const { proximityClass: roadProximityClass, proximityLabel: roadProximityLabel } =
    classifyRoadProximity(nearestDist);

  // Step 2: Group all active records into canonical segments
  const allSegments = extractUniquePriceSegments(stateRecords, ecovisRecords, verifiedAnchors);
  const verifiedSegments = allSegments.filter(
    (s) => s.status === 'verified' && s.verifiedAnchor !== null
  );

  const hasMatchingLandTypeRecords = (seg: PriceTableSegmentSummary): boolean => {
    if (!selectedLandType.trim()) return true;
    return (
      seg.stateRecords.some((r) => matchesSelectedLandType(r.landType, selectedLandType)) ||
      seg.ecovisRecords.some((r) => matchesSelectedLandType(r.landType, selectedLandType))
    );
  };

  // Find reference street name from OSM geometry first, then form selection (never as final conclusion)
  const primaryStreetHint =
    nearestNamedOsmRoadName(nearestNamedRoad, nearestRoad) || selectedStreetName.trim();

  // Gather candidate street names around the coordinate (primary street first, then nearby named OSM roads <= 250m)
  const candidateStreetHints: string[] = [];
  if (primaryStreetHint) {
    candidateStreetHints.push(primaryStreetHint);
  }
  if (selectedStreetName.trim() && !candidateStreetHints.includes(selectedStreetName.trim())) {
    candidateStreetHints.push(selectedStreetName.trim());
  }
  if (osmWays.length > 0) {
    const nearbyNamedWays: Array<{ name: string; dist: number }> = [];
    for (const way of osmWays) {
      const roadName = (way.name || '').trim();
      if (!roadName || way.geometry.length < 2) continue;
      const proj = projectPointOntoPolyline(queryPt, way.geometry);
      if (!proj || proj.perpendicularDistanceMeters > 250) continue;
      nearbyNamedWays.push({ name: roadName, dist: proj.perpendicularDistanceMeters });
    }
    nearbyNamedWays.sort((a, b) => a.dist - b.dist);
    for (const item of nearbyNamedWays) {
      if (!candidateStreetHints.some((h) => doesOsmWayMatchStreetName(h, item.name))) {
        candidateStreetHints.push(item.name);
      }
    }
  }

  let referenceStreetForHints = primaryStreetHint;
  let unverifiedStreetSegments: PriceTableSegmentSummary[] = [];

  for (const hintStreet of candidateStreetHints) {
    const matchedForHint = allSegments.filter(
      (s) =>
        s.status !== 'verified' &&
        s.streetName !== '-' &&
        doesOsmWayMatchStreetName(s.streetName, hintStreet) &&
        matchesAdminAreaFilter(
          s,
          selectedDistrict,
          selectedWard,
          selectedLegacyWardCandidates,
          selectedCurrentUnit
        ) &&
        hasMatchingLandTypeRecords(s)
    );
    if (matchedForHint.length > 0) {
      referenceStreetForHints = hintStreet;
      unverifiedStreetSegments = matchedForHint;
      break;
    }
  }

  // Fallback: if no specific street matched yet, but ward/district/currentUnit context is available,
  // suggest segments in that administrative scope so the user can choose the appropriate segment directly.
  if (
    unverifiedStreetSegments.length === 0 &&
    (selectedCurrentUnit.trim() ||
      selectedWard.trim() ||
      selectedLegacyWardCandidates.length > 0 ||
      selectedDistrict.trim())
  ) {
    unverifiedStreetSegments = allSegments
      .filter(
        (s) =>
          s.status !== 'verified' &&
          s.streetName !== '-' &&
          matchesAdminAreaFilter(
            s,
            selectedDistrict,
            selectedWard,
            selectedLegacyWardCandidates,
            selectedCurrentUnit
          ) &&
          hasMatchingLandTypeRecords(s)
      )
      .slice(0, 15);
  }

  // Step 3: Evaluate every verified segment geometrically
  const candidates: MatchedSegmentCandidate[] = [];

  for (const segment of verifiedSegments) {
    const anchor = segment.verifiedAnchor!;
    if (
      !matchesAdminAreaFilter(
        segment,
        selectedDistrict,
        selectedWard,
        selectedLegacyWardCandidates,
        selectedCurrentUnit
      )
    ) {
      continue;
    }


    const { polyline, geometrySource } = buildGeometryForVerifiedSegment(
      segment,
      anchor,
      osmWays
    );
    const proj = projectPointOntoPolyline(queryPt, polyline);
    if (!proj) continue;

    // Strict distance check: reject coordinates outside segment corridor
    if (proj.perpendicularDistanceMeters > maxPerpendicularDistanceMeters) {
      continue;
    }

    // Check longitudinal boundary: if projection clamped to an endpoint (ratio 0 or 1),
    // verify the point isn't far past the start/end boundary along the street axis.
    const segmentLengthMeters =
      proj.totalPolylineLengthMeters > 0
        ? proj.totalPolylineLengthMeters
        : computePolylineLengthMeters(polyline);

    const isAtStartBoundary = proj.distanceAlongPolylineMeters <= 0.5;
    const isAtEndBoundary =
      segmentLengthMeters > 0 &&
      segmentLengthMeters - proj.distanceAlongPolylineMeters <= 0.5;

    if (isAtStartBoundary || isAtEndBoundary) {
      const endpoint = isAtStartBoundary ? polyline[0] : polyline[polyline.length - 1];
      const distToEndpoint = haversineDistanceMeters(
        queryPt.lat,
        queryPt.lng,
        endpoint.lat,
        endpoint.lng
      );
      // Allow slight GPS drift (<= 20m) right at a segment boundary; reject points further past end
      if (distToEndpoint > 20) {
        continue;
      }
    }

    // Land type filtering: keep ALL land types when "Tất cả loại đất" is selected
    const matchedState = segment.stateRecords.filter((r) =>
      matchesSelectedLandType(r.landType, selectedLandType)
    );
    const matchedEcovis = segment.ecovisRecords.filter((r) =>
      matchesSelectedLandType(r.landType, selectedLandType)
    );

    if (matchedState.length === 0 && matchedEcovis.length === 0) {
      continue;
    }

    const matchedLandTypes = Array.from(
      new Set([
        ...matchedState.map((r) => r.landType.trim()).filter(Boolean),
        ...matchedEcovis.map((r) => r.landType.trim()).filter(Boolean),
      ])
    );
    const matchedPositions = Array.from(
      new Set([
        ...matchedState.map((r) => r.position.trim()).filter(Boolean),
        ...matchedEcovis.map((r) => r.position.trim()).filter(Boolean),
      ])
    );

    const { proximityClass, proximityLabel } = classifyRoadProximity(
      proj.perpendicularDistanceMeters
    );
    const relativePercent = Math.round(proj.relativeRatio * 100);

    candidates.push({
      segment,
      anchor,
      geometrySource,
      segmentPolyline: polyline,
      projectedPoint: proj.projectedPoint,
      perpendicularDistanceMeters: proj.perpendicularDistanceMeters,
      distanceFromStartMeters: proj.distanceAlongPolylineMeters,
      segmentLengthMeters,
      relativePercent,
      proximityClass,
      proximityLabel,
      matchedStateRecords: matchedState,
      matchedEcovisRecords: matchedEcovis,
      matchedLandTypes,
      matchedPositions,
      matchReason:
        geometrySource === 'osm_polyline'
          ? `Chiếu lên hình học OSM của đoạn đường (cách tim đoạn ${proj.perpendicularDistanceMeters.toFixed(1)} m, cách điểm đầu ${Math.round(proj.distanceAlongPolylineMeters)} m / ${Math.round(segmentLengthMeters)} m).`
          : `Chiếu lên trục đoạn đường (cách trục đoạn ${proj.perpendicularDistanceMeters.toFixed(1)} m, cách điểm đầu ${Math.round(proj.distanceAlongPolylineMeters)} m / ${Math.round(segmentLengthMeters)} m).`,
    });
  }

  candidates.sort((a, b) => a.perpendicularDistanceMeters - b.perpendicularDistanceMeters);

  // Case A: Multiple verified segments match -> check if truly ambiguous or one clearly dominates
  if (candidates.length >= 2) {
    const best = candidates[0];
    const second = candidates[1];
    const delta = second.perpendicularDistanceMeters - best.perpendicularDistanceMeters;

    // If second candidate is within ambiguity tolerance (e.g. near intersection boundary or parallel overlap),
    // NEVER auto-pick higher or lower price — require explicit user confirmation!
    if (
      delta <= boundaryAmbiguityToleranceMeters ||
      second.perpendicularDistanceMeters <= 30
    ) {
      return {
        status: 'ambiguous_multiple_segments',
        conclusionLabel: 'Có nhiều đoạn đường phù hợp — vui lòng chọn đoạn đường',
        reasonDetail: `Tọa độ nằm gần ranh giới giữa ${candidates.length} đoạn đường phù hợp (${candidates
          .map(
            (c) =>
              `${c.segment.streetName} [${c.segment.roadSegment}] cách ${c.perpendicularDistanceMeters.toFixed(1)} m`
          )
          .join('; ')}). Vui lòng chọn đoạn đường tương ứng với vị trí thực tế.`,
        nearestOsmRoad: nearestRoad,
        nearestNamedOsmRoad: nearestNamedRoad,
        roadProximityClass,
        roadProximityLabel,
        concludedSegment: null,
        verifiedCandidates: candidates,
        unverifiedStreetSegments,
        showingAllLandTypes,
        isVerifiedConclusion: false,
      };
    }

    // One verified segment clearly dominates by > 35m and second is > 30m away
    return {
      status: 'matched_verified',
      conclusionLabel: `Đã xác định đoạn đường phù hợp: ${best.segment.streetName} (${best.segment.roadSegment})`,
      reasonDetail: best.matchReason,
      nearestOsmRoad: nearestRoad,
      nearestNamedOsmRoad: nearestNamedRoad,
      roadProximityClass,
      roadProximityLabel,
      concludedSegment: best,
      verifiedCandidates: [best],
      unverifiedStreetSegments,
      showingAllLandTypes,
      isVerifiedConclusion: true,
    };
  }

  // Case B: Exactly one verified segment matched
  if (candidates.length === 1) {
    const only = candidates[0];
    return {
      status: 'matched_verified',
      conclusionLabel: `Đã xác định đoạn đường phù hợp: ${only.segment.streetName} (${only.segment.roadSegment})`,
      reasonDetail: only.matchReason,
      nearestOsmRoad: nearestRoad,
      nearestNamedOsmRoad: nearestNamedRoad,
      roadProximityClass,
      roadProximityLabel,
      concludedSegment: only,
      verifiedCandidates: [only],
      unverifiedStreetSegments,
      showingAllLandTypes,
      isVerifiedConclusion: true,
    };
  }

  // Case C: No single segment auto-concluded -> offer suggested road segments for user selection without Admin waiting text
  if (unverifiedStreetSegments.length > 0) {
    const hasNeedsDataOnly = unverifiedStreetSegments.every((s) => s.status === 'needs_data');
    return {
      status: hasNeedsDataOnly ? 'insufficient_data' : 'unverified_only',
      conclusionLabel: UNMATCHED_SEGMENT_MESSAGE,
      reasonDetail: referenceStreetForHints
        ? `Hệ thống tìm thấy ${unverifiedStreetSegments.length} đoạn đường gợi ý trên tuyến "${referenceStreetForHints}" phù hợp với vị trí hiện tại. Vui lòng chọn đoạn đường phù hợp bên dưới để xem chi tiết bảng giá.`
        : `Hệ thống tìm thấy ${unverifiedStreetSegments.length} đoạn đường gợi ý trong khu vực. Vui lòng chọn đoạn đường phù hợp bên dưới để tiếp tục tra cứu.`,
      nearestOsmRoad: nearestRoad,
      nearestNamedOsmRoad: nearestNamedRoad,
      roadProximityClass,
      roadProximityLabel,
      concludedSegment: null,
      verifiedCandidates: [],
      unverifiedStreetSegments,
      showingAllLandTypes,
      isVerifiedConclusion: false,
    };
  }

  if (verifiedSegments.length > 0) {
    return {
      status: 'outside_segment',
      conclusionLabel: UNMATCHED_SEGMENT_MESSAGE,
      reasonDetail:
        roadProximityClass === 'outside_road'
          ? `Tọa độ (${latitude.toFixed(6)}, ${longitude.toFixed(6)}) nằm ngoài hành lang (${maxPerpendicularDistanceMeters} m) của các đoạn đường có mốc tọa độ trong bảng giá.`
          : `Tọa độ (${latitude.toFixed(6)}, ${longitude.toFixed(6)}) nằm ngoài khoảng điểm đầu – điểm cuối của các đoạn đường có mốc tọa độ trên địa bàn này.`,
      nearestOsmRoad: nearestRoad,
      nearestNamedOsmRoad: nearestNamedRoad,
      roadProximityClass,
      roadProximityLabel,
      concludedSegment: null,
      verifiedCandidates: [],
      unverifiedStreetSegments,
      showingAllLandTypes,
      isVerifiedConclusion: false,
    };
  }

  return {
    status: 'insufficient_data',
    conclusionLabel: UNMATCHED_SEGMENT_MESSAGE,
    reasonDetail:
      'Chưa đủ căn cứ tự động xác định đoạn đường tại tọa độ này. Bạn có thể chọn đoạn đường gợi ý hoặc mở mục "Nhập thủ công" để chọn tuyến đường / địa bàn cần tra cứu.',
    nearestOsmRoad: nearestRoad,
    nearestNamedOsmRoad: nearestNamedRoad,
    roadProximityClass,
    roadProximityLabel,
    concludedSegment: null,
    verifiedCandidates: [],
    unverifiedStreetSegments,
    showingAllLandTypes,
    isVerifiedConclusion: false,
  };
}

function nearestNamedOsmRoadName(
  nearestNamed: NearestRoadMatch | null,
  nearestAny: NearestRoadMatch | null
): string {
  if (nearestNamed && nearestNamed.projection.perpendicularDistanceMeters <= 100) {
    return nearestNamed.roadName;
  }
  if (nearestAny && nearestAny.roadName && nearestAny.projection.perpendicularDistanceMeters <= 100) {
    return nearestAny.roadName;
  }
  return '';
}
