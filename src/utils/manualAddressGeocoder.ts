/**
 * Manual Address Forward Geocoder (Gate 2.2.8 — Task 2)
 *
 * Resolves a manually entered Khánh Hòa address (street, ward/commune, current admin unit, district)
 * into verified map coordinates WITHOUT fabricating coordinates or switching map providers:
 *   1. Local Admin-verified road segment anchors (instant, grounded, zero network calls)
 *   2. Active dataset records that already carry verified coordinates in Khánh Hòa
 *   3. Existing free OpenStreetMap Nominatim provider (`searchNominatimKhanhHoaCandidatesDetailed`)
 *      scoped strictly to Khánh Hòa bounds and validated via `validateCoordinateForKhanhHoa`.
 *
 * When coordinates cannot be determined reliably:
 *   - Returns `status: 'not_found'` (or `'error'`) with `latitude: null, longitude: null`.
 *   - NEVER fabricates fallback coordinates or places a marker at a wrong location.
 */

import {
  resolveCurrentUnitToLegacyBridge,
} from '../constants/khanhHoaAdminUnitsCurrent';
import {
  isValidCoordinatePair,
  normalizeVietnameseText,
} from './formatters';
import {
  stripAdminPrefix,
  validateCoordinateForKhanhHoa,
} from './geoLookup';
import {
  searchNominatimKhanhHoaCandidatesDetailed,
  type NominatimSearchResult,
} from './osmRoadGeometry';
import type { VerifiedSegmentAnchor } from './roadSegmentMatcher';

export type ManualAddressGeocodeStatus =
  | 'idle'
  | 'loading'
  | 'resolved'
  | 'not_found'
  | 'error';

export type ManualAddressGeocodeProvider =
  | 'verified_anchor'
  | 'dataset_record'
  | 'nominatim_osm'
  | 'none';

export interface ManualAddressGeocodeInput {
  currentAdminUnit?: string;
  districtCity?: string;
  wardCommune?: string;
  streetName?: string;
  roadSegment?: string;
}

export interface ManualAddressGeocodeResult {
  status: Exclude<ManualAddressGeocodeStatus, 'idle' | 'loading'>;
  latitude: number | null;
  longitude: number | null;
  displayName: string;
  queryUsed: string;
  provider: ManualAddressGeocodeProvider;
  message: string;
}

export interface SpatialDatasetHintRecord {
  districtCity: string;
  wardCommune: string;
  streetName: string;
  roadSegment?: string;
  latitude?: number | null;
  longitude?: number | null;
}

export interface ManualAddressGeocodeOptions {
  signal?: AbortSignal;
  verifiedAnchors?: readonly VerifiedSegmentAnchor[];
  datasetRecords?: readonly SpatialDatasetHintRecord[];
  nominatimSearchFn?: (
    queryText: string,
    opts?: { signal?: AbortSignal }
  ) => Promise<NominatimSearchResult>;
}

function cleanAddressPart(raw?: string | null): string {
  if (!raw) return '';
  const trimmed = raw
    .replace(/\(cũ\)/gi, '')
    .replace(/\(toàn tuyến\)/gi, '')
    .replace(/^địa bàn\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!trimmed || trimmed === '-' || trimmed === '—') return '';
  return trimmed;
}

function looseMatchLocation(a?: string | null, b?: string | null): boolean {
  const na = stripAdminPrefix(a || '');
  const nb = stripAdminPrefix(b || '');
  if (!na || !nb) return false;
  if (na === nb) return true;
  return na.length >= 3 && nb.length >= 3 && (na.includes(nb) || nb.includes(na));
}

function isKhanhHoaCoordinate(lat: number | null | undefined, lng: number | null | undefined): boolean {
  if (!isValidCoordinatePair(lat ?? null, lng ?? null)) return false;
  const check = validateCoordinateForKhanhHoa(lat!, lng!);
  return check.inKhanhHoa === true;
}

/**
 * Deterministic key representing the normalized manual address for caching & staleness checks.
 */
export function buildManualAddressKey(input: ManualAddressGeocodeInput): string {
  return [
    cleanAddressPart(input.currentAdminUnit),
    cleanAddressPart(input.districtCity),
    cleanAddressPart(input.wardCommune),
    cleanAddressPart(input.streetName),
    cleanAddressPart(input.roadSegment),
  ]
    .map((p) => normalizeVietnameseText(p))
    .join('|');
}

/**
 * Gate 2.2.9 — Task 3:
 * Normalizes manual address fields into an ordered list of concise, Khánh Hòa-scoped
 * forward geocoding queries prioritizing the current post-01/07/2025 administrative unit.
 * - Uses `currentAdminUnit` directly with `"Tỉnh Khánh Hòa"` / `"Khánh Hòa"`.
 * - NEVER converts `currentAdminUnit` into legacy district or legacy ward for geocoding.
 * - Only includes `districtCity` or `wardCommune` if explicitly entered by the user.
 * - Keeps street specificity in every street query so an unknown street never falls back to a locality center.
 */
export function buildManualAddressGeocodeQueries(
  input: ManualAddressGeocodeInput
): string[] {
  const street = cleanAddressPart(input.streetName);
  const ward = cleanAddressPart(input.wardCommune);
  const district = cleanAddressPart(input.districtCity);
  const currentUnit = cleanAddressPart(input.currentAdminUnit);

  const queries: string[] = [];
  const addQuery = (parts: Array<string | null | undefined>) => {
    const cleaned: string[] = [];
    const seenNorm = new Set<string>();
    for (const part of parts) {
      const p = cleanAddressPart(part);
      if (!p) continue;
      const key = normalizeVietnameseText(p);
      if (!key || seenNorm.has(key)) continue;
      seenNorm.add(key);
      cleaned.push(p);
    }
    if (cleaned.length <= 1) return; // Must contain more than just province
    const joined = cleaned.join(', ');
    if (!queries.some((q) => q.toLowerCase() === joined.toLowerCase())) {
      queries.push(joined);
    }
  };

  if (street) {
    // 1. Absolute priority: Current post-01/07/2025 administrative unit + street name
    if (currentUnit) {
      addQuery([street, currentUnit, 'Tỉnh Khánh Hòa']);
      addQuery([street, currentUnit, 'Khánh Hòa']);
    }
    // 2. Only if the user explicitly entered legacy ward/district, include those queries
    if (ward && district) {
      addQuery([street, ward, district, 'Khánh Hòa']);
    } else if (ward) {
      addQuery([street, ward, 'Khánh Hòa']);
    } else if (district) {
      addQuery([street, district, 'Khánh Hòa']);
    }
    // 3. Only if neither currentUnit nor legacy ward/district was specified
    if (!currentUnit && !ward && !district) {
      addQuery([street, 'Tỉnh Khánh Hòa']);
    }
  } else if (currentUnit) {
    addQuery([currentUnit, 'Tỉnh Khánh Hòa']);
    addQuery([currentUnit, 'Khánh Hòa']);
  } else if (ward) {
    if (district) {
      addQuery([ward, district, 'Khánh Hòa']);
    } else {
      addQuery([ward, 'Khánh Hòa']);
    }
  } else if (district) {
    addQuery([district, 'Khánh Hòa']);
  }

  return queries;
}

/**
 * Checks whether a local Admin-verified road segment anchor or spatial dataset record
 * belongs strictly to the requested administrative scope (Current post-01/07/2025 unit
 * and/or user-entered legacy district/ward).
 * NEVER matches a record by street name alone without administrative scope verification.
 */
function doesRecordMatchRequestedAdminScope(params: {
  currentUnit: string;
  userDistrict: string;
  userWard: string;
  recDistrict: string;
  recWard: string;
}): boolean {
  const { currentUnit, userDistrict, userWard, recDistrict, recWard } = params;

  // Must have at least one administrative area specified to resolve locally without coordinates
  if (!currentUnit && !userDistrict && !userWard) {
    return false;
  }

  if (userDistrict) {
    if (!recDistrict || !looseMatchLocation(recDistrict, userDistrict)) {
      return false;
    }
  }

  if (userWard) {
    if (!recWard || !looseMatchLocation(recWard, userWard)) {
      return false;
    }
  }

  if (currentUnit) {
    // Direct match against current unit name if the record uses post-01/07/2025 labels
    const directWardMatch = Boolean(recWard && looseMatchLocation(recWard, currentUnit));
    if (directWardMatch) {
      return true;
    }

    const bridge = resolveCurrentUnitToLegacyBridge(currentUnit);
    if (!bridge || !bridge.hasKhanhHoaLegacyMapping || !bridge.legacyDistrict) {
      return false;
    }

    if (recDistrict && !looseMatchLocation(recDistrict, bridge.legacyDistrict)) {
      return false;
    }

    if (!recWard) {
      return false;
    }

    const matchesBridgeWard = bridge.legacyWards.some((w) => looseMatchLocation(recWard, w));
    if (!matchesBridgeWard) {
      return false;
    }
  }

  return true;
}

/**
 * Checks whether a local Admin-verified road segment anchor or spatial dataset record
 * already grounds the requested manual address to verified Khánh Hòa coordinates.
 * Requires strict administrative scope consistency so a same-named street in another
 * locality is NEVER returned.
 */
function tryResolveFromLocalGroundedData(
  input: ManualAddressGeocodeInput,
  verifiedAnchors: readonly VerifiedSegmentAnchor[],
  datasetRecords: readonly SpatialDatasetHintRecord[]
): ManualAddressGeocodeResult | null {
  const street = cleanAddressPart(input.streetName);
  const currentUnit = cleanAddressPart(input.currentAdminUnit);
  const ward = cleanAddressPart(input.wardCommune);
  const district = cleanAddressPart(input.districtCity);
  const segment = cleanAddressPart(input.roadSegment);

  if (!street) return null;
  if (!currentUnit && !ward && !district) return null;

  // 1. Admin-verified road segment anchors (`segmentKey = "${d}|${w}|${s}|${segPart}"`)
  if (verifiedAnchors.length > 0) {
    const matchedAnchors = verifiedAnchors.filter((anchor) => {
      const [keyDistrict = '', keyWard = '', keyStreet = '', keySegment = ''] = (
        anchor.segmentKey || ''
      ).split('|');
      if (!looseMatchLocation(keyStreet, street)) return false;
      if (
        !doesRecordMatchRequestedAdminScope({
          currentUnit,
          userDistrict: district,
          userWard: ward,
          recDistrict: keyDistrict,
          recWard: keyWard,
        })
      ) {
        return false;
      }
      if (segment && keySegment && !looseMatchLocation(keySegment.replace(/__/g, ' '), segment)) {
        return false;
      }
      return (
        isKhanhHoaCoordinate(anchor.startLat, anchor.startLng) &&
        isKhanhHoaCoordinate(anchor.endLat, anchor.endLng)
      );
    });

    if (matchedAnchors.length > 0) {
      const picked = matchedAnchors[0];
      const midLat = Number(((picked.startLat + picked.endLat) / 2).toFixed(6));
      const midLng = Number(((picked.startLng + picked.endLng) / 2).toFixed(6));
      if (isKhanhHoaCoordinate(midLat, midLng)) {
        const displayName = [street, segment, currentUnit || ward, district, 'Tỉnh Khánh Hòa']
          .filter(Boolean)
          .join(', ');
        return {
          status: 'resolved',
          latitude: midLat,
          longitude: midLng,
          displayName,
          queryUsed: displayName,
          provider: 'verified_anchor',
          message: `Đã định vị theo đoạn đường đã xác minh (${street}).`,
        };
      }
    }
  }

  // 2. Active dataset records that already carry verified coordinates
  if (datasetRecords.length > 0) {
    const matchedSpatial = datasetRecords.filter((rec) => {
      if (!isKhanhHoaCoordinate(rec.latitude, rec.longitude)) return false;
      if (!looseMatchLocation(rec.streetName, street)) return false;
      if (
        !doesRecordMatchRequestedAdminScope({
          currentUnit,
          userDistrict: district,
          userWard: ward,
          recDistrict: rec.districtCity,
          recWard: rec.wardCommune,
        })
      ) {
        return false;
      }
      if (segment && rec.roadSegment && !looseMatchLocation(rec.roadSegment, segment)) {
        return false;
      }
      return true;
    });

    if (matchedSpatial.length > 0) {
      const rec = matchedSpatial[0];
      const lat = Number(rec.latitude!.toFixed(6));
      const lng = Number(rec.longitude!.toFixed(6));
      const displayName = [rec.streetName, currentUnit || rec.wardCommune, 'Tỉnh Khánh Hòa']
        .filter(Boolean)
        .join(', ');
      return {
        status: 'resolved',
        latitude: lat,
        longitude: lng,
        displayName,
        queryUsed: displayName,
        provider: 'dataset_record',
        message: `Đã định vị theo tọa độ bản ghi dữ liệu (${rec.streetName}).`,
      };
    }
  }

  return null;
}


/**
 * Forward-geocodes a manually entered Khánh Hòa address into coordinates for map display.
 * - Checks local verified anchors and spatial dataset records first.
 * - Falls back to the existing OpenStreetMap Nominatim endpoint (`searchNominatimKhanhHoaCandidatesDetailed`).
 * - Validates returned coordinates are inside Khánh Hòa; NEVER fabricates coordinates on failure.
 */
export async function geocodeManualAddressInKhanhHoa(
  input: ManualAddressGeocodeInput,
  options?: ManualAddressGeocodeOptions
): Promise<ManualAddressGeocodeResult> {
  const queries = buildManualAddressGeocodeQueries(input);
  if (queries.length === 0) {
    return {
      status: 'not_found',
      latitude: null,
      longitude: null,
      displayName: '',
      queryUsed: '',
      provider: 'none',
      message:
        'Chưa đủ thông tin địa chỉ để định vị trên bản đồ. Vui lòng chọn Xã/Phường, Huyện/TP hoặc nhập tên đường.',
    };
  }

  // 1. Instant local grounded match (Admin-verified anchors / spatial dataset records)
  const localHit = tryResolveFromLocalGroundedData(
    input,
    options?.verifiedAnchors ?? [],
    options?.datasetRecords ?? []
  );
  if (localHit) {
    return localHit;
  }

  if (options?.signal?.aborted) {
    return {
      status: 'error',
      latitude: null,
      longitude: null,
      displayName: '',
      queryUsed: queries[0],
      provider: 'none',
      message: 'Yêu cầu định vị địa chỉ đã bị hủy do có thay đổi mới hơn.',
    };
  }

  // 2. Query existing free OpenStreetMap Nominatim provider (bounded to Khánh Hòa)
  const searchFn =
    options?.nominatimSearchFn ??
    ((q: string, opts?: { signal?: AbortSignal }) =>
      searchNominatimKhanhHoaCandidatesDetailed(q, { signal: opts?.signal }));

  let lastErrorMessage: string | null = null;
  let hadAnySuccessfulResponse = false;

  for (const queryText of queries) {
    if (options?.signal?.aborted) {
      return {
        status: 'error',
        latitude: null,
        longitude: null,
        displayName: '',
        queryUsed: queryText,
        provider: 'none',
        message: 'Yêu cầu định vị địa chỉ đã bị hủy do có thay đổi mới hơn.',
      };
    }

    const res = await searchFn(queryText, { signal: options?.signal });
    if (!res.ok) {
      lastErrorMessage = res.errorMessage;
      // Stop immediately on rate-limit or abort/timeout rather than hammering Nominatim
      if (res.errorType === 'rate_limited' || options?.signal?.aborted) {
        break;
      }
      continue;
    }

    hadAnySuccessfulResponse = true;
    const validCandidate = res.candidates.find((c) => isKhanhHoaCoordinate(c.lat, c.lng));
    if (validCandidate) {
      return {
        status: 'resolved',
        latitude: validCandidate.lat,
        longitude: validCandidate.lng,
        displayName: validCandidate.label || queryText,
        queryUsed: queryText,
        provider: 'nominatim_osm',
        message: `Đã xác định vị trí từ OpenStreetMap Nominatim cho "${queryText}".`,
      };
    }
  }

  if (!hadAnySuccessfulResponse && lastErrorMessage) {
    return {
      status: 'error',
      latitude: null,
      longitude: null,
      displayName: '',
      queryUsed: queries[0],
      provider: 'none',
      message: `${lastErrorMessage} Bạn có thể chỉnh sửa lại địa chỉ và bấm "Thử lại".`,
    };
  }

  return {
    status: 'not_found',
    latitude: null,
    longitude: null,
    displayName: '',
    queryUsed: queries[0],
    provider: 'none',
    message: `Chưa xác định được vị trí địa chỉ "${queries[0]}" trên bản đồ OpenStreetMap. Hệ thống không tự tạo tọa độ giả — vui lòng kiểm tra, chỉnh sửa lại tên đường/xã/phường và thử lại.`,
  };
}
