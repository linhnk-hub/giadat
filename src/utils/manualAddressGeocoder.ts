/**
 * Manual Address Forward Geocoder
 *
 * Resolves a manually entered Khánh Hòa address into verified map coordinates
 * strictly from the user-entered text via OpenStreetMap Nominatim:
 * - If the user enters the current post-01/07/2025 address (`currentAdminUnit` and/or `streetName`),
 *   queries use ONLY the user-entered street and current ward/commune/special zone (+ Khánh Hòa),
 *   NEVER injecting legacy district/ward values and NEVER inferring coordinates from local anchors
 *   or dataset records.
 * - If the user enters a legacy pre-01/07/2025 address (`districtCity` and/or `wardCommune` and/or
 *   `streetName`) without `currentAdminUnit`, queries use ONLY the user-entered street, legacy ward,
 *   and legacy district (+ Khánh Hòa), NEVER inferring unentered localities or bridging to other records.
 * - Validates returned coordinates are inside Khánh Hòa via `validateCoordinateForKhanhHoa`.
 * - NEVER fabricates fallback coordinates or places a marker at an inferred location.
 */

import {
  isValidCoordinatePair,
  normalizeVietnameseText,
} from './formatters';
import {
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
  /** @deprecated Ignored to ensure strict user-entered address geocoding without inference. */
  verifiedAnchors?: readonly VerifiedSegmentAnchor[];
  /** @deprecated Ignored to ensure strict user-entered address geocoding without inference. */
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

function isKhanhHoaCoordinate(lat: number | null | undefined, lng: number | null | undefined): boolean {
  if (!isValidCoordinatePair(lat ?? null, lng ?? null)) return false;
  const check = validateCoordinateForKhanhHoa(lat!, lng!);
  return check.inKhanhHoa === true;
}

/**
 * Deterministic key representing strictly the normalized user-entered manual address fields
 * for caching & staleness checks.
 */
export function buildManualAddressKey(input: ManualAddressGeocodeInput): string {
  return [
    cleanAddressPart(input.currentAdminUnit),
    cleanAddressPart(input.districtCity),
    cleanAddressPart(input.wardCommune),
    cleanAddressPart(input.streetName),
  ]
    .map((p) => normalizeVietnameseText(p))
    .join('|');
}

/**
 * Builds strict, Khánh Hòa-scoped forward geocoding queries using ONLY the address fields
 * explicitly entered by the user:
 * - Current address mode (`currentAdminUnit` is entered):
 *   Uses ONLY `streetName` (if entered) + `currentAdminUnit` + `"Tỉnh Khánh Hòa"` / `"Khánh Hòa"`.
 *   NEVER includes legacy `wardCommune` or `districtCity`.
 * - Legacy address mode (`currentAdminUnit` is empty, and `wardCommune` and/or `districtCity` is entered):
 *   Uses ONLY `streetName` (if entered) + `wardCommune` (if entered) + `districtCity` (if entered)
 *   + `"Tỉnh Khánh Hòa"` / `"Khánh Hòa"`. NEVER infers missing district/ward or current unit.
 * - Street-only mode (only `streetName` is entered):
 *   Uses ONLY `streetName` + `"Tỉnh Khánh Hòa"` / `"Khánh Hòa"`.
 * - Never drops `streetName` into a broader locality fallback query.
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

  // Mode 1: User entered current post-01/07/2025 unit — NEVER include legacy ward/district
  if (currentUnit) {
    if (street) {
      addQuery([street, currentUnit, 'Tỉnh Khánh Hòa']);
      addQuery([street, currentUnit, 'Khánh Hòa']);
    } else {
      addQuery([currentUnit, 'Tỉnh Khánh Hòa']);
      addQuery([currentUnit, 'Khánh Hòa']);
    }
    return queries;
  }

  // Mode 2: User entered legacy pre-01/07/2025 address (ward and/or district) — ONLY user-entered parts
  if (ward || district) {
    if (street) {
      addQuery([street, ward, district, 'Tỉnh Khánh Hòa']);
      addQuery([street, ward, district, 'Khánh Hòa']);
    } else {
      addQuery([ward, district, 'Tỉnh Khánh Hòa']);
      addQuery([ward, district, 'Khánh Hòa']);
    }
    return queries;
  }

  // Mode 3: User entered only street name
  if (street) {
    addQuery([street, 'Tỉnh Khánh Hòa']);
    addQuery([street, 'Khánh Hòa']);
  }

  return queries;
}

/**
 * Forward-geocodes a manually entered Khánh Hòa address into coordinates for map display.
 * - Queries OpenStreetMap Nominatim strictly using the exact address text entered by the user.
 * - Does NOT infer coordinates from local anchors, dataset records, or current↔legacy mappings.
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
