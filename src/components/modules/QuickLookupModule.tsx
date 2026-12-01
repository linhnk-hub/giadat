import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import exifr from 'exifr';
import {
  AlertCircle,
  AlertTriangle,
  Building2,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Info,
  Landmark,
  Loader2,
  MapPin,
  RefreshCw,
  RotateCcw,
  ScanText,
  Search,
  Store,
  Upload,
} from 'lucide-react';
import { useAppData } from '../../context/AppDataContext';
import type {
  EcovisRecord,
  MarketListingRecord,
  ReverseGeocodeResult,
  StateLandPriceRecord,
} from '../../types/valuation';
import {
  buildGoogleMapsUrl,
  formatCurrencyVnd,
  formatDateTimeVi,
  isValidCoordinatePair,
  sanitizeExternalUrl,
} from '../../utils/formatters';
import {
  detectExifOcrConflict,
  formatDistanceVi,
  runUnifiedLandPriceLookup,
  stripAdminPrefix,
  validateCoordinateForKhanhHoa,
  type MatchedLookupItem,
} from '../../utils/geoLookup';
import { reverseGeocodeInBrowser } from '../../utils/reverseGeocodeClient';
import {
  runBrowserImageOcr,
  type BrowserOcrProgress,
} from '../../utils/browserImageOcr';
import {
  isHighConfidenceOcrCoordinateProposal,
  reconcileLocationForLookup,
  shouldAutoApplyOcrCoordinates,
  type ParsedImageOcrResult,
} from '../../utils/imageOcrParser';
import {
  fetchMarketSurveySourceUrls,
  MARKET_SOURCES_UPDATED_EVENT,
  queryTargetedRecordsFromFirestore,
  readCachedMarketSurveySourceUrls,
} from '../../services/firestoreDatasetStore';
import { SearchableSelect } from '../ui/SearchableSelect';
import {
  doesRecordMatchKhanhHoaDistrictPre2025,
  findKhanhHoaDistrictPre2025,
  getKhanhHoaWardsForDistrictPre2025,
  isWardInKhanhHoaDistrictPre2025,
  KHANH_HOA_DISTRICT_OPTIONS_PRE_2025,
  resolveCanonicalWardPre2025,
} from '../../constants/khanhHoaAdminUnitsPre2025';
import {
  findCurrentKhanhHoaUnit,
  KHANH_HOA_CURRENT_PROVINCE_NAME,
  KHANH_HOA_CURRENT_UNIT_GROUPS,
  KHANH_HOA_CURRENT_UNIT_OPTIONS,
  KHANH_HOA_CURRENT_UNIT_SEARCH_KEYWORDS,
  mapLegacyKhanhHoaToCurrentUnits,
  resolveCurrentUnitToLegacyBridge,
  resolveLegacyAutoFillFromCurrentUnit,
} from '../../constants/khanhHoaAdminUnitsCurrent';
import { buildGroupedLandTypeOptions } from '../../constants/vietnamLandTypes';
import {
  fetchOsmRoadsAroundPoint,
  type OsmRoadsAroundResult,
} from '../../utils/osmRoadGeometry';
import {
  buildManualAddressKey,
  geocodeManualAddressInKhanhHoa,
  type ManualAddressGeocodeProvider,
  type ManualAddressGeocodeStatus,
} from '../../utils/manualAddressGeocoder';
import {
  matchCoordinateToPriceSegments,
  type PriceTableSegmentSummary,
  type VerifiedSegmentAnchor,
} from '../../utils/roadSegmentMatcher';
import { fetchVerifiedSegmentAnchorsWithStatus } from '../../services/segmentAnchorStore';
import {
  EMPTY_MARKET_SURVEY_MESSAGE,
  searchMarketSurveyListings,
  type MarketSurveyComparableItem,
} from '../../utils/marketSurveySearch';
import {
  ParcelMapAndSegmentCard,
  type LandPositionOption,
} from './ParcelMapAndSegmentCard';

interface PhotoExifSummary {
  fileName: string;
  previewUrl: string;
  latitude: number | null;
  longitude: number | null;
  capturedAt: string | null;
  cameraModel: string | null;
}

const RADIUS_OPTIONS = [
  { value: 300, label: '300 m' },
  { value: 500, label: '500 m' },
  { value: 1000, label: '1 km' },
  { value: 2000, label: '2 km' },
  { value: 5000, label: '5 km' },
];

export type DetailedCoordSource = 'exif' | 'ocr' | 'edited_exif' | 'edited_ocr' | 'manual' | null;

export function formatCoordSourceLabel(source: DetailedCoordSource): string | null {
  switch (source) {
    case 'exif':
      return 'EXIF gốc từ ảnh';
    case 'ocr':
      return 'OCR đọc từ chữ trên ảnh';
    case 'edited_exif':
      return 'Người dùng chỉnh sửa từ tọa độ EXIF';
    case 'edited_ocr':
      return 'Người dùng chỉnh sửa từ tọa độ OCR';
    case 'manual':
      return 'Người dùng nhập thủ công';
    default:
      return null;
  }
}

const STRICT_COORD_INPUT_REGEX = /^[+-]?\d+(?:[.,]\d+)?$/;

/**
 * Strictly parse a coordinate input string in Quick Lookup.
 * - Empty or whitespace-only returns null (NEVER 0).
 * - Rejects mixed decimal separators ("12,34.56"), multi-dots ("12.34.56"),
 *   bare leading/trailing dots (".5", "12."), and non-numeric strings ("abc").
 */
export function parseNumericCoord(val: string): number | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed) return null;
  if (trimmed.includes('.') && trimmed.includes(',')) return null;
  if (!STRICT_COORD_INPUT_REGEX.test(trimmed)) return null;
  const normalized = trimmed.replace(',', '.');
  const num = Number(normalized);
  return Number.isFinite(num) ? num : null;
}

/**
 * Computes the next coordinate provenance when a user manually edits LAT or LON.
 */
export function resolveNextCoordSourceAfterEdit(
  prevSource: DetailedCoordSource,
  nextLatStr: string,
  nextLngStr: string
): DetailedCoordSource {
  if (!nextLatStr.trim() && !nextLngStr.trim()) {
    return null;
  }
  if (prevSource === 'exif' || prevSource === 'edited_exif') return 'edited_exif';
  if (prevSource === 'ocr' || prevSource === 'edited_ocr') return 'edited_ocr';
  return 'manual';
}

/**
 * Pure state resolver enforcing Gate 2.2.2 OCR coordinate application policy:
 * - Never auto-applies OCR coordinates without explicit `userConfirmedOcr === true`.
 * - Preserves EXIF GPS as priority when present and user has not explicitly switched to OCR.
 * - Applies OCR coordinates only when user actively confirms ("Xác nhận sử dụng tọa độ OCR").
 */
export function resolveOcrCoordinateState(params: {
  parsed: ParsedImageOcrResult | null | undefined;
  exifLat: number | null;
  exifLng: number | null;
  userConfirmedOcr: boolean;
}): {
  appliedLat: number | null;
  appliedLng: number | null;
  coordSource: DetailedCoordSource;
  ocrConfirmed: boolean;
} {
  const hasExif = isValidCoordinatePair(params.exifLat, params.exifLng);
  const hasOcrCoords = Boolean(
    params.parsed?.hasCoordinates &&
      isValidCoordinatePair(params.parsed.latitude, params.parsed.longitude)
  );

  if (params.userConfirmedOcr && hasOcrCoords && params.parsed) {
    return {
      appliedLat: params.parsed.latitude,
      appliedLng: params.parsed.longitude,
      coordSource: 'ocr',
      ocrConfirmed: true,
    };
  }

  if (hasExif) {
    return {
      appliedLat: params.exifLat,
      appliedLng: params.exifLng,
      coordSource: 'exif',
      ocrConfirmed: false,
    };
  }

  // Gate 2.2.2 safety guard: even if shouldAutoApplyOcrCoordinates is checked, never auto-apply
  if (shouldAutoApplyOcrCoordinates(params.parsed, hasExif) && hasOcrCoords && params.parsed) {
    return {
      appliedLat: params.parsed.latitude,
      appliedLng: params.parsed.longitude,
      coordSource: 'ocr',
      ocrConfirmed: true,
    };
  }

  return {
    appliedLat: null,
    appliedLng: null,
    coordSource: null,
    ocrConfirmed: false,
  };
}

export type ManualAddressPanelEvent =
  | 'initial_load'
  | 'photo_uploaded'
  | 'lookup_results_ready'
  | 'ocr_confirmed'
  | 'user_open_manual'
  | 'user_close_manual'
  | 'user_toggle_manual';

export interface ManualAddressSnapshot {
  latInput: string;
  lngInput: string;
  currentAdminUnit: string;
  districtCity: string;
  wardCommune: string;
  streetName: string;
  landType: string;
}

/**
 * Pure state resolver enforcing Gate 2.2.3 Task 2 (Do Not Auto-Open Manual Address Input):
 * - Initial page load, photo upload, OCR confirmation, and lookup results return NEVER auto-open the manual form.
 * - Only explicit user actions (`user_open_manual` / `user_toggle_manual`) open the manual form.
 * - Closing the manual form (`user_close_manual` / `user_toggle_manual`) returns to results view without losing any address or coordinate data.
 */
export function resolveManualAddressPanelState(params: {
  prevOpen: boolean;
  event: ManualAddressPanelEvent;
  snapshot: ManualAddressSnapshot;
}): {
  isOpen: boolean;
  snapshot: ManualAddressSnapshot;
} {
  const { prevOpen, event, snapshot } = params;
  switch (event) {
    case 'initial_load':
      return { isOpen: false, snapshot: { ...snapshot } };
    case 'photo_uploaded':
    case 'lookup_results_ready':
    case 'ocr_confirmed':
      // Never auto-open the manual address form when a photo is uploaded or results are returned
      return { isOpen: prevOpen, snapshot: { ...snapshot } };
    case 'user_open_manual':
      return { isOpen: true, snapshot: { ...snapshot } };
    case 'user_close_manual':
      return { isOpen: false, snapshot: { ...snapshot } };
    case 'user_toggle_manual':
      return { isOpen: !prevOpen, snapshot: { ...snapshot } };
    default:
      return { isOpen: prevOpen, snapshot: { ...snapshot } };
  }
}

function formatPriceRange(min: number | null, max: number | null): string {
  if (min === null || max === null) return 'Chưa có số liệu';
  if (min === max) return formatCurrencyVnd(min);
  return `${formatCurrencyVnd(min)} – ${formatCurrencyVnd(max)}`;
}

function matchesLocationLabel(query: string, candidate: string): boolean {
  const q = stripAdminPrefix(query);
  const c = stripAdminPrefix(candidate);
  if (!q || !c) return false;
  if (q === c) return true;
  return q.length >= 3 && (c.includes(q) || q.includes(c));
}

export const NO_GPS_INFO_MESSAGE =
  'Ảnh chưa có thông tin GPS. Vui lòng xác nhận vị trí hoặc nhập địa chỉ đất.';

export const PHOTO_SELECT_BUTTON_LABEL = 'Chọn ảnh chụp vị trí đất';

/**
 * Explicit saved-image extension & MIME accept list without `capture` and without wildcard `image/*`
 * so browsers select existing saved photos (JPG/PNG/HEIC/HEIF/WEBP) and never force direct camera capture.
 * Note: On iOS Safari, Apple's OS file sheet still controls native menu choices when Photo Library access is allowed.
 */
export const PHOTO_FILE_INPUT_ACCEPT =
  '.jpg,.jpeg,.png,.heic,.heif,.webp,image/jpeg,image/png,image/heic,image/heif,image/webp';

const SUPPORTED_PHOTO_EXTENSIONS = /\.(jpe?g|png|heic|heif|webp|tiff?|bmp)$/i;

export function isSupportedPhotoFile(file: { name?: string; type?: string }): boolean {
  const mime = (file.type || '').trim().toLowerCase();
  const name = (file.name || '').trim();
  if (mime.startsWith('image/')) return true;
  if (SUPPORTED_PHOTO_EXTENSIONS.test(name)) return true;
  return false;
}

function parseExifCoordinateValue(rawCoord: unknown): number | null {
  if (typeof rawCoord === 'number' && Number.isFinite(rawCoord)) {
    return rawCoord;
  }
  if (typeof rawCoord === 'string') {
    const trimmed = rawCoord.trim().replace(',', '.');
    if (!trimmed) return null;
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  if (Array.isArray(rawCoord) && rawCoord.length >= 2) {
    const deg = Number(rawCoord[0]);
    const min = Number(rawCoord[1]);
    const sec = rawCoord.length >= 3 ? Number(rawCoord[2]) : 0;
    if (
      Number.isFinite(deg) &&
      Number.isFinite(min) &&
      Number.isFinite(sec) &&
      min >= 0 &&
      min < 60 &&
      sec >= 0 &&
      sec < 60
    ) {
      const sign = deg < 0 ? -1 : 1;
      return sign * (Math.abs(deg) + min / 60 + sec / 3600);
    }
  }
  return null;
}

/**
 * Pure EXIF GPS extractor & validator supporting both `exifr.gps(file)` output
 * and fallback raw EXIF GPS tags (`GPSLatitude`, `GPSLongitude`, `GPSLatitudeRef`, `GPSLongitudeRef`).
 * - Applies N/S/E/W hemisphere signs accurately.
 * - Rejects incompatible hemisphere tags (E/W on Latitude or N/S on Longitude).
 * - Rejects (0, 0), NaN, null, and coordinates outside WGS84 bounds [-90, 90] / [-180, 180].
 */
export function extractValidatedExifGps(
  rawGps: { latitude?: unknown; longitude?: unknown } | null | undefined,
  rawMeta?: Record<string, unknown> | null
): {
  latitude: number | null;
  longitude: number | null;
  hasValidExifGps: boolean;
} {
  if (
    rawGps &&
    typeof rawGps.latitude === 'number' &&
    typeof rawGps.longitude === 'number' &&
    isValidCoordinatePair(rawGps.latitude, rawGps.longitude)
  ) {
    return {
      latitude: Number(rawGps.latitude.toFixed(6)),
      longitude: Number(rawGps.longitude.toFixed(6)),
      hasValidExifGps: true,
    };
  }

  if (rawMeta && typeof rawMeta === 'object') {
    const rawLat = parseExifCoordinateValue(rawMeta.GPSLatitude ?? rawMeta.latitude);
    const rawLon = parseExifCoordinateValue(rawMeta.GPSLongitude ?? rawMeta.longitude);

    if (rawLat !== null && rawLon !== null) {
      const latRef =
        typeof rawMeta.GPSLatitudeRef === 'string'
          ? rawMeta.GPSLatitudeRef.trim().toUpperCase()
          : '';
      const lonRef =
        typeof rawMeta.GPSLongitudeRef === 'string'
          ? rawMeta.GPSLongitudeRef.trim().toUpperCase()
          : '';

      if (latRef.startsWith('E') || latRef.startsWith('W')) {
        return { latitude: null, longitude: null, hasValidExifGps: false };
      }
      if (lonRef.startsWith('N') || lonRef.startsWith('S')) {
        return { latitude: null, longitude: null, hasValidExifGps: false };
      }

      const signedLat = latRef.startsWith('S')
        ? -Math.abs(rawLat)
        : latRef.startsWith('N')
        ? Math.abs(rawLat)
        : rawLat;
      const signedLon = lonRef.startsWith('W')
        ? -Math.abs(rawLon)
        : lonRef.startsWith('E')
        ? Math.abs(rawLon)
        : rawLon;

      if (isValidCoordinatePair(signedLat, signedLon)) {
        return {
          latitude: Number(signedLat.toFixed(6)),
          longitude: Number(signedLon.toFixed(6)),
          hasValidExifGps: true,
        };
      }
    }
  }

  return {
    latitude: null,
    longitude: null,
    hasValidExifGps: false,
  };
}

export const QuickLookupModule: React.FC = () => {
  const {
    activeStateRecords,
    activeEcovisRecords,
    activeMarketListings,
    activeStateMeta,
    activeEcovisMeta,
    activeVersionPointers,
    hasLargeDatasetRequiringTargetedQuery,
    serverDatasetStatus,
    firestoreError,
    refreshServerDatasets,
  } = useAppData();

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const previewUrlRef = useRef<string | null>(null);
  const locationSectionRef = useRef<HTMLDivElement | null>(null);
  const photoRunIdRef = useRef(0);
  const latestOcrRef = useRef<ParsedImageOcrResult | null>(null);
  const latestReverseGeoRef = useRef<ReverseGeocodeResult | null>(null);
  const manualGeocodeReqIdRef = useRef(0);
  const manualGeocodeAbortRef = useRef<AbortController | null>(null);
  const userConfirmedLegacyDistrictRef = useRef(false);
  const userConfirmedLegacyWardRef = useRef(false);

  // Photo, EXIF & Browser OCR state (100% client-side, zero image upload)
  const [photo, setPhoto] = useState<PhotoExifSummary | null>(null);
  const [readingPhoto, setReadingPhoto] = useState(false);
  const [photoNotice, setPhotoNotice] = useState<string | null>(null);
  const [ocrRunning, setOcrRunning] = useState(false);
  const [ocrProgress, setOcrProgress] = useState<BrowserOcrProgress | null>(null);
  const [ocrResult, setOcrResult] = useState<ParsedImageOcrResult | null>(null);
  const [ocrErrorMessage, setOcrErrorMessage] = useState<string | null>(null);
  const [activeCoordSource, setActiveCoordSource] = useState<DetailedCoordSource>(null);
  const [ocrConfirmed, setOcrConfirmed] = useState(false);

  // Reverse geocoding state (browser-only Nominatim) + exact coordinates it was synced to
  const [geocoding, setGeocoding] = useState(false);
  const [reverseGeo, setReverseGeo] = useState<ReverseGeocodeResult | null>(null);
  const [reverseGeoCoords, setReverseGeoCoords] = useState<{ lat: number; lng: number } | null>(null);

  // Forward geocoding state for manual address input (Gate 2.2.8 — Task 2)
  const [manualGeocodeState, setManualGeocodeState] = useState<{
    status: ManualAddressGeocodeStatus;
    latitude: number | null;
    longitude: number | null;
    displayName: string;
    provider: ManualAddressGeocodeProvider;
    message: string;
    addressKey: string;
  }>({
    status: 'idle',
    latitude: null,
    longitude: null,
    displayName: '',
    provider: 'none',
    message: '',
    addressKey: '',
  });

  // Optional Admin-configured Market Survey source website URLs
  const [marketSurveySourceUrls, setMarketSurveySourceUrls] = useState<string[]>(() =>
    readCachedMarketSurveySourceUrls()
  );
  const [loadingMarketSources, setLoadingMarketSources] = useState<boolean>(true);

  // Admin-verified road segment anchors (loaded from Cloud Firestore without mutating 423 price rows)
  const [verifiedSegmentAnchors, setVerifiedSegmentAnchors] = useState<VerifiedSegmentAnchor[]>([]);

  // Free OpenStreetMap road geometry around active GPS point
  const [loadingOsmRoads, setLoadingOsmRoads] = useState(false);
  const [osmRoadsResult, setOsmRoadsResult] = useState<OsmRoadsAroundResult | null>(null);

  // Query inputs (auto-populated from EXIF + reverse geocoding, editable by user)
  const [latInput, setLatInput] = useState('');
  const [lngInput, setLngInput] = useState('');
  const [currentAdminUnit, setCurrentAdminUnit] = useState('');
  const [districtCity, setDistrictCity] = useState('');
  const [wardCommune, setWardCommune] = useState('');
  const [streetName, setStreetName] = useState('');
  const [landType, setLandType] = useState('');
  const [radiusMeters, setRadiusMeters] = useState(1000);
  const [showAdvancedFilters, setShowAdvancedFilters] = useState(false);
  const [selectedRoadSegment, setSelectedRoadSegment] =
    useState<PriceTableSegmentSummary | null>(null);
  const [selectedLandPosition, setSelectedLandPosition] =
    useState<LandPositionOption | null>(null);

  // Targeted Firestore query results for datasets > 500 rows
  const [targetedRecords, setTargetedRecords] = useState<{
    statePriceRecords: StateLandPriceRecord[];
    ecovisRecords: EcovisRecord[];
    marketListings: MarketListingRecord[];
  } | null>(null);
  const [runningTargetedQuery, setRunningTargetedQuery] = useState(false);
  const [targetedQueryError, setTargetedQueryError] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
      }
    };
  }, []);

  useEffect(() => {
    let active = true;
    const refreshConfiguredMarketSources = () => {
      setLoadingMarketSources(true);
      void fetchMarketSurveySourceUrls()
        .then((urls) => {
          if (active) setMarketSurveySourceUrls(urls);
        })
        .finally(() => {
          if (active) setLoadingMarketSources(false);
        });
    };
    const handleMarketSourcesEvent = (event: Event) => {
      const customEvent = event as CustomEvent<string[]>;
      if (Array.isArray(customEvent.detail)) {
        if (active) {
          setMarketSurveySourceUrls(customEvent.detail);
          setLoadingMarketSources(false);
        }
      } else {
        refreshConfiguredMarketSources();
      }
    };

    refreshConfiguredMarketSources();
    void fetchVerifiedSegmentAnchorsWithStatus().then((res) => {
      if (active) setVerifiedSegmentAnchors(res.anchors);
    });

    if (typeof window !== 'undefined') {
      window.addEventListener(MARKET_SOURCES_UPDATED_EVENT, handleMarketSourcesEvent);
      window.addEventListener('focus', refreshConfiguredMarketSources);
      window.addEventListener('popstate', refreshConfiguredMarketSources);
    }

    return () => {
      active = false;
      if (typeof window !== 'undefined') {
        window.removeEventListener(MARKET_SOURCES_UPDATED_EVENT, handleMarketSourcesEvent);
        window.removeEventListener('focus', refreshConfiguredMarketSources);
        window.removeEventListener('popstate', refreshConfiguredMarketSources);
      }
    };
  }, [serverDatasetStatus]);

  // Real dataset records used strictly for street & land-type suggestions (never fabricating prices/streets)
  const allLocationRecords = useMemo(
    () => [
      ...activeStateRecords.map((r) => ({
        districtCity: r.districtCity || '',
        wardCommune: r.wardCommune || '',
        streetName: r.streetName || '',
        landType: r.landType || '',
      })),
      ...activeEcovisRecords.map((r) => ({
        districtCity: r.districtCity || '',
        wardCommune: r.wardCommune || '',
        streetName: r.streetName || '',
        landType: r.landType || '',
      })),
    ],
    [activeStateRecords, activeEcovisRecords]
  );

  // Cầu nối ánh xạ đơn vị hành chính hiện hành (65 đơn vị Tỉnh Khánh Hòa) -> địa bàn trước 01/07/2025
  const currentUnitBridge = useMemo(
    () => (currentAdminUnit.trim() ? resolveCurrentUnitToLegacyBridge(currentAdminUnit) : null),
    [currentAdminUnit]
  );

  const effectiveLegacyWardCandidates = useMemo(() => {
    if (wardCommune.trim()) return undefined;
    if (currentUnitBridge?.hasKhanhHoaLegacyMapping && currentUnitBridge.legacyWards.length > 0) {
      return currentUnitBridge.legacyWards;
    }
    return undefined;
  }, [wardCommune, currentUnitBridge]);

  const currentUnitOptionGroups = useMemo(
    () =>
      KHANH_HOA_CURRENT_UNIT_GROUPS.map((g) => ({
        label: g.label,
        options: [...g.options],
      })),
    []
  );

  // Full official Khánh Hòa pre-01/07/2025 district list (9 units), completely independent of price datasets
  const districtOptions = useMemo(
    () => [...KHANH_HOA_DISTRICT_OPTIONS_PRE_2025],
    []
  );

  // Full official Khánh Hòa pre-01/07/2025 ward/commune/township list filtered by selected current unit or district
  const wardOptions = useMemo(() => {
    if (
      currentUnitBridge?.hasKhanhHoaLegacyMapping &&
      currentUnitBridge.legacyWards.length > 0 &&
      (!districtCity.trim() ||
        findKhanhHoaDistrictPre2025(districtCity)?.name === currentUnitBridge.legacyDistrict)
    ) {
      return [...currentUnitBridge.legacyWards];
    }
    return getKhanhHoaWardsForDistrictPre2025(districtCity);
  }, [districtCity, currentUnitBridge]);

  const recordsForDistrict = useMemo(() => {
    const selectedDist = districtCity.trim();
    if (!selectedDist) return allLocationRecords;
    return allLocationRecords.filter((r) =>
      doesRecordMatchKhanhHoaDistrictPre2025(r, selectedDist)
    );
  }, [allLocationRecords, districtCity]);

  const recordsForWard = useMemo(() => {
    const selectedWard = wardCommune.trim();
    if (selectedWard) {
      return recordsForDistrict.filter((r) => matchesLocationLabel(selectedWard, r.wardCommune));
    }
    if (effectiveLegacyWardCandidates && effectiveLegacyWardCandidates.length > 0) {
      return recordsForDistrict.filter((r) =>
        effectiveLegacyWardCandidates.some((w) => matchesLocationLabel(w, r.wardCommune))
      );
    }
    return recordsForDistrict;
  }, [recordsForDistrict, wardCommune, effectiveLegacyWardCandidates]);

  const streetOptions = useMemo(() => {
    const streets = new Set<string>();
    for (const r of recordsForWard) {
      const s = r.streetName.trim();
      if (s && s !== '-') {
        streets.add(s);
      }
    }
    return Array.from(streets).sort((a, b) => a.localeCompare(b, 'vi'));
  }, [recordsForWard]);

  const allLocationRecordsRef = useRef(allLocationRecords);
  allLocationRecordsRef.current = allLocationRecords;

  // Full statutory Vietnamese land classification catalog (Article 9, Land Law 2024)
  // plus any extra unique land-type labels present in the currently active dataset.
  const groupedLandTypeSelect = useMemo(() => {
    const datasetTypes: string[] = [];
    for (const r of allLocationRecords) {
      const t = r.landType.trim();
      if (t) datasetTypes.push(t);
    }
    return buildGroupedLandTypeOptions(datasetTypes);
  }, [allLocationRecords]);

  const handleCurrentUnitChange = (nextUnit: string) => {
    setCurrentAdminUnit(nextUnit);
    const trimmed = nextUnit.trim();
    if (!trimmed) {
      return;
    }

    const autoFill = resolveLegacyAutoFillFromCurrentUnit({
      currentAdminUnit: trimmed,
      existingLegacyDistrict: districtCity,
      existingLegacyWard: wardCommune,
      userConfirmedLegacyDistrict: userConfirmedLegacyDistrictRef.current,
      userConfirmedLegacyWard: userConfirmedLegacyWardRef.current,
      streetName,
      hintLegacyWard:
        latestReverseGeoRef.current?.wardCommune ||
        latestOcrRef.current?.address.wardCommune ||
        undefined,
      datasetRecords: allLocationRecords,
    });

    setDistrictCity(autoFill.nextDistrictCity);
    setWardCommune(autoFill.nextWardCommune);

    const bridge = resolveCurrentUnitToLegacyBridge(trimmed);
    if (!bridge || !bridge.hasKhanhHoaLegacyMapping || !bridge.legacyDistrict) {
      if (!autoFill.preservedUserDistrict && !autoFill.preservedUserWard) {
        setStreetName('');
      }
      return;
    }

    if (streetName.trim()) {
      const scopedRecs = allLocationRecords.filter(
        (r) =>
          doesRecordMatchKhanhHoaDistrictPre2025(r, bridge.legacyDistrict!) &&
          bridge.legacyWards.some((w) => matchesLocationLabel(w, r.wardCommune))
      );
      if (!scopedRecs.some((r) => matchesLocationLabel(streetName, r.streetName))) {
        setStreetName('');
      }
    }
  };

  const handleDistrictChange = (nextDistrict: string) => {
    const trimmedNext = nextDistrict.trim();
    userConfirmedLegacyDistrictRef.current = Boolean(trimmedNext);
    setDistrictCity(nextDistrict);
    if (trimmedNext && nextDistrict !== districtCity) {
      const canonicalDistrict = findKhanhHoaDistrictPre2025(trimmedNext);
      if (canonicalDistrict) {
        if (currentAdminUnit.trim()) {
          const curBridge = resolveCurrentUnitToLegacyBridge(currentAdminUnit);
          if (curBridge && curBridge.legacyDistrict !== canonicalDistrict.name) {
            setCurrentAdminUnit('');
          }
        }
        if (
          wardCommune.trim() &&
          !isWardInKhanhHoaDistrictPre2025(wardCommune, canonicalDistrict.name)
        ) {
          userConfirmedLegacyWardRef.current = false;
          setWardCommune('');
          setStreetName('');
        } else if (streetName.trim()) {
          const districtRecs = allLocationRecords.filter((r) =>
            doesRecordMatchKhanhHoaDistrictPre2025(r, canonicalDistrict.name)
          );
          if (!districtRecs.some((r) => matchesLocationLabel(streetName, r.streetName))) {
            setStreetName('');
          }
        }
      }
    }
  };

  const handleWardChange = (nextWard: string) => {
    const trimmedWard = nextWard.trim();
    userConfirmedLegacyWardRef.current = Boolean(trimmedWard);
    setWardCommune(nextWard);
    if (!trimmedWard) return;

    const resolved = resolveCanonicalWardPre2025(trimmedWard, districtCity);
    let effectiveDistrict = districtCity;
    if (resolved && !districtCity.trim()) {
      setDistrictCity(resolved.district);
      effectiveDistrict = resolved.district;
    }

    // Tự động đồng bộ sang đơn vị hành chính mới nếu ánh xạ 1-1 rõ ràng
    const mappedCurrentUnits = mapLegacyKhanhHoaToCurrentUnits(
      resolved?.district || effectiveDistrict,
      resolved?.ward || trimmedWard
    );
    if (mappedCurrentUnits.length === 1) {
      setCurrentAdminUnit(mappedCurrentUnits[0].name);
    } else if (
      mappedCurrentUnits.length > 1 &&
      !mappedCurrentUnits.some((u) => u.name === currentAdminUnit)
    ) {
      setCurrentAdminUnit('');
    }

    if (nextWard !== wardCommune && streetName.trim()) {
      const districtPool = effectiveDistrict.trim()
        ? allLocationRecords.filter((r) =>
            doesRecordMatchKhanhHoaDistrictPre2025(r, effectiveDistrict)
          )
        : allLocationRecords;
      const scoped = districtPool.filter((r) =>
        matchesLocationLabel(trimmedWard, r.wardCommune)
      );
      if (!scoped.some((r) => matchesLocationLabel(streetName, r.streetName))) {
        setStreetName('');
      }
    }
  };

  const handleStreetChange = (nextStreet: string) => {
    setStreetName(nextStreet);
    if (
      selectedRoadSegment &&
      selectedRoadSegment.streetName !== nextStreet
    ) {
      setSelectedRoadSegment(null);
    }

    // If current admin unit is selected and legacy ward is not yet user-confirmed,
    // check whether the chosen street uniquely disambiguates a single legacy ward.
    if (currentAdminUnit.trim() && nextStreet.trim() && !userConfirmedLegacyWardRef.current) {
      const autoFill = resolveLegacyAutoFillFromCurrentUnit({
        currentAdminUnit,
        existingLegacyDistrict: districtCity,
        existingLegacyWard: wardCommune,
        userConfirmedLegacyDistrict: userConfirmedLegacyDistrictRef.current,
        userConfirmedLegacyWard: userConfirmedLegacyWardRef.current,
        streetName: nextStreet,
        datasetRecords: allLocationRecords,
      });
      if (autoFill.autoFilledDistrict && autoFill.nextDistrictCity) {
        setDistrictCity(autoFill.nextDistrictCity);
      }
      if (autoFill.autoFilledWard && autoFill.nextWardCommune) {
        setWardCommune(autoFill.nextWardCommune);
      }
    }
  };

  const parsedLat = parseNumericCoord(latInput);
  const parsedLng = parseNumericCoord(lngInput);
  const coordValidation = useMemo(
    () => validateCoordinateForKhanhHoa(parsedLat, parsedLng),
    [parsedLat, parsedLng]
  );

  const needsTargetedFirestoreQuery =
    hasLargeDatasetRequiringTargetedQuery.state_price ||
    hasLargeDatasetRequiringTargetedQuery.ecovis ||
    hasLargeDatasetRequiringTargetedQuery.market_survey;

  const applyReconciledLocationToForm = useCallback(
    (
      ocrParsed: ParsedImageOcrResult | null,
      geo: ReverseGeocodeResult | null,
      overwriteExisting: boolean
    ) => {
      const reconciled = reconcileLocationForLookup({
        ocrAddress: ocrParsed?.hasAddress ? ocrParsed.address : null,
        reverseGeo: geo,
        datasetRecords: allLocationRecordsRef.current,
      });

      // Tự động nhận diện đơn vị hành chính mới từ địa chỉ cũ hoặc trực tiếp từ chuỗi OCR/OSM
      const directCurrentUnit =
        findCurrentKhanhHoaUnit(ocrParsed?.address.wardCommune || '') ||
        findCurrentKhanhHoaUnit(geo?.wardCommune || '');
      const mappedFromLegacy =
        reconciled.wardCommune || reconciled.districtCity
          ? mapLegacyKhanhHoaToCurrentUnits(reconciled.districtCity, reconciled.wardCommune)
          : [];
      const resolvedCurrentUnitName =
        directCurrentUnit?.name ||
        (mappedFromLegacy.length === 1 ? mappedFromLegacy[0].name : '');

      // Also bridge from resolvedCurrentUnitName -> legacy district/ward when grounded
      const bridgedFromCurrent = resolvedCurrentUnitName
        ? resolveLegacyAutoFillFromCurrentUnit({
            currentAdminUnit: resolvedCurrentUnitName,
            existingLegacyDistrict: reconciled.districtCity || '',
            existingLegacyWard: reconciled.wardCommune || '',
            userConfirmedLegacyDistrict: false,
            userConfirmedLegacyWard: false,
            streetName: reconciled.streetName || '',
            hintLegacyWard:
              reconciled.wardCommune ||
              geo?.wardCommune ||
              ocrParsed?.address.wardCommune ||
              undefined,
            datasetRecords: allLocationRecordsRef.current,
          })
        : null;

      const finalLegacyDistrict =
        reconciled.districtCity || bridgedFromCurrent?.nextDistrictCity || '';
      const finalLegacyWard =
        reconciled.wardCommune || bridgedFromCurrent?.nextWardCommune || '';

      if (overwriteExisting) {
        userConfirmedLegacyDistrictRef.current = false;
        userConfirmedLegacyWardRef.current = false;
        setCurrentAdminUnit(resolvedCurrentUnitName || '');
        setDistrictCity(finalLegacyDistrict);
        setWardCommune(finalLegacyWard);
        setStreetName(reconciled.streetName || '');
      } else {
        if (resolvedCurrentUnitName) {
          setCurrentAdminUnit((prev) => prev || resolvedCurrentUnitName);
        }
        if (finalLegacyDistrict && !userConfirmedLegacyDistrictRef.current) {
          setDistrictCity((prev) => prev || finalLegacyDistrict);
        }
        if (finalLegacyWard && !userConfirmedLegacyWardRef.current) {
          setWardCommune((prev) => prev || finalLegacyWard);
        }
        if (reconciled.streetName) {
          // Upgrade unaccented OCR street to canonical accented dataset/OSM street when applicable
          setStreetName((prev) => {
            if (!prev.trim()) return reconciled.streetName;
            if (
              stripAdminPrefix(prev) === stripAdminPrefix(reconciled.streetName) &&
              reconciled.streetName !== prev
            ) {
              return reconciled.streetName;
            }
            return prev;
          });
        }
      }

      if (ocrParsed?.detectedLandType) {
        setLandType((prev) => prev || ocrParsed.detectedLandType);
      }
    },
    []
  );

  const runReverseGeocode = useCallback(
    async (
      lat: number,
      lng: number,
      options?: { runId?: number; overwriteAddress?: boolean }
    ) => {
      setGeocoding(true);
      try {
        const geo = await reverseGeocodeInBrowser(lat, lng);
        if (options?.runId !== undefined && photoRunIdRef.current !== options.runId) {
          return;
        }
        latestReverseGeoRef.current = geo;
        setReverseGeo(geo);
        setReverseGeoCoords({ lat, lng });
        if (geo.available) {
          const forceOverwrite = Boolean(options?.overwriteAddress);
          applyReconciledLocationToForm(
            forceOverwrite ? null : latestOcrRef.current,
            geo,
            forceOverwrite
          );
        }
      } finally {
        if (options?.runId === undefined || photoRunIdRef.current === options.runId) {
          setGeocoding(false);
        }
      }
    },
    [applyReconciledLocationToForm]
  );

  const handleConfirmOcrResult = useCallback(() => {
    if (!ocrResult) return;

    if (ocrResult.hasCoordinates && ocrResult.latitude !== null && ocrResult.longitude !== null) {
      setLatInput(String(ocrResult.latitude));
      setLngInput(String(ocrResult.longitude));
      setActiveCoordSource('ocr');
      setSelectedRoadSegment(null);
      void runReverseGeocode(ocrResult.latitude, ocrResult.longitude, {
        overwriteAddress: !ocrResult.hasAddress,
      });
    }

    if (ocrResult.hasAddress) {
      applyReconciledLocationToForm(ocrResult, latestReverseGeoRef.current, true);
    }

    setOcrConfirmed(true);
  }, [ocrResult, applyReconciledLocationToForm, runReverseGeocode]);

  const handleUseExifCoords = useCallback(() => {
    if (!photo || photo.latitude === null || photo.longitude === null) return;
    setLatInput(String(photo.latitude));
    setLngInput(String(photo.longitude));
    setActiveCoordSource('exif');
    setOcrConfirmed(false);
    void runReverseGeocode(photo.latitude, photo.longitude, { overwriteAddress: true });
  }, [photo, runReverseGeocode]);

  const exifOcrComparison = useMemo(() => {
    if (!photo) return null;
    const hasExif = isValidCoordinatePair(photo.latitude, photo.longitude);
    const hasOcr = Boolean(ocrResult?.hasCoordinates);
    if (!hasExif && !hasOcr) return null;
    return detectExifOcrConflict({
      exifLatitude: photo.latitude,
      exifLongitude: photo.longitude,
      ocrLatitude: ocrResult?.latitude ?? null,
      ocrLongitude: ocrResult?.longitude ?? null,
      ocrHasGps: hasOcr,
    });
  }, [photo, ocrResult]);

  const handlePhotoSelected = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;

    if (!isSupportedPhotoFile(file)) {
      setPhotoNotice(
        'Tệp đã chọn không phải tệp ảnh hợp lệ (JPG, PNG, HEIC, WEBP). Vui lòng chọn ảnh có sẵn đã lưu trên thiết bị.'
      );
      return;
    }

    const runId = ++photoRunIdRef.current;
    latestOcrRef.current = null;
    latestReverseGeoRef.current = null;
    userConfirmedLegacyDistrictRef.current = false;
    userConfirmedLegacyWardRef.current = false;
    manualGeocodeAbortRef.current?.abort();
    manualGeocodeReqIdRef.current += 1;
    setManualGeocodeState({
      status: 'idle',
      latitude: null,
      longitude: null,
      displayName: '',
      provider: 'none',
      message: '',
      addressKey: '',
    });

    setReadingPhoto(true);
    setPhotoNotice(null);
    setReverseGeo(null);
    setReverseGeoCoords(null);
    setOcrResult(null);
    setOcrErrorMessage(null);
    setOcrConfirmed(false);
    setActiveCoordSource(null);
    setOcrRunning(true);
    setOcrProgress({ stage: 'Đang chuẩn bị nhận diện chữ trên ảnh...', progress: 5 });

    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }

    const previewUrl = URL.createObjectURL(file);
    previewUrlRef.current = previewUrl;

    // Launch browser-side OCR concurrently with EXIF parsing (runs in Web Worker, non-blocking)
    const ocrPromise = runBrowserImageOcr(file, (prog) => {
      if (photoRunIdRef.current === runId) {
        setOcrProgress(prog);
      }
    });

    let exifLat: number | null = null;
    let exifLng: number | null = null;

    try {
      let capturedAt: string | null = null;
      let cameraModel: string | null = null;

      try {
        const [gps, meta] = await Promise.all([
          exifr.gps(file).catch(() => null),
          exifr
            .parse(file, [
              'GPSLatitude',
              'GPSLongitude',
              'GPSLatitudeRef',
              'GPSLongitudeRef',
              'Orientation',
              'DateTimeOriginal',
              'CreateDate',
              'ModifyDate',
              'Make',
              'Model',
            ])
            .catch(() => null),
        ]);
        const extractedGps = extractValidatedExifGps(
          gps,
          meta && typeof meta === 'object' ? (meta as Record<string, unknown>) : null
        );
        if (extractedGps.hasValidExifGps) {
          exifLat = extractedGps.latitude;
          exifLng = extractedGps.longitude;
        }
        if (meta) {
          const dt = meta.DateTimeOriginal || meta.CreateDate || meta.ModifyDate;
          if (dt instanceof Date && !Number.isNaN(dt.getTime())) {
            capturedAt = dt.toISOString();
          } else if (typeof dt === 'string' && dt.trim()) {
            capturedAt = dt.trim();
          }
          const camParts = [meta.Make, meta.Model]
            .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
            .map((v) => v.trim());
          if (camParts.length > 0) {
            cameraModel = Array.from(new Set(camParts)).join(' ');
          }
        }
      } catch {
        // Non-EXIF image format (e.g., PNG or compressed chat photo)
      }

      if (photoRunIdRef.current !== runId) return;

      setPhoto({
        fileName: file.name,
        previewUrl,
        latitude: exifLat,
        longitude: exifLng,
        capturedAt,
        cameraModel,
      });

      if (exifLat !== null && exifLng !== null) {
        setLatInput(String(exifLat));
        setLngInput(String(exifLng));
        setActiveCoordSource('exif');
        setSelectedRoadSegment(null);
        // Clear previous address fields so new GPS reverse geocode populates fresh location
        setCurrentAdminUnit('');
        setDistrictCity('');
        setWardCommune('');
        setStreetName('');
        void runReverseGeocode(exifLat, exifLng, { runId });
      } else {
        setLatInput('');
        setLngInput('');
        setSelectedRoadSegment(null);
        setCurrentAdminUnit('');
        setDistrictCity('');
        setWardCommune('');
        setStreetName('');
      }
    } finally {
      if (photoRunIdRef.current === runId) {
        setReadingPhoto(false);
      }
    }

    // Await browser OCR result asynchronously without blocking manual lookup controls
    const ocrOutcome = await ocrPromise;
    if (photoRunIdRef.current !== runId) return;

    setOcrRunning(false);
    setOcrProgress(null);

    if (!ocrOutcome.ok) {
      setOcrErrorMessage(
        ocrOutcome.errorMessage ||
          'Không thể đọc chữ tự động trên ảnh. Bạn vẫn có thể chọn địa bàn hoặc nhập thủ công bên dưới.'
      );
      return;
    }

    const parsed = ocrOutcome.parsed;
    latestOcrRef.current = parsed;
    setOcrResult(parsed);

    const canAutoApplyOcrCoords = shouldAutoApplyOcrCoordinates(parsed, exifLat !== null);

    // Gate 2.2.2 Safety Policy (HIGH-01):
    // shouldAutoApplyOcrCoordinates is strictly false — OCR coordinates are proposed and
    // displayed for user review, and only applied when the user explicitly clicks
    // "Xác nhận sử dụng tọa độ OCR".
    if (canAutoApplyOcrCoords && parsed.latitude !== null && parsed.longitude !== null) {
      setLatInput(String(parsed.latitude));
      setLngInput(String(parsed.longitude));
      setActiveCoordSource('ocr');
      setOcrConfirmed(true);
      void runReverseGeocode(parsed.latitude, parsed.longitude, { runId });
    }

    // Auto-reconcile & fill validated Khánh Hòa pre-01/07/2025 address fields immediately
    if (parsed.hasAddress || parsed.detectedLandType) {
      applyReconciledLocationToForm(parsed, latestReverseGeoRef.current, false);
      if (!parsed.hasCoordinates && exifLat === null) {
        setOcrConfirmed(true);
      }
    }
  };

  // Trigger targeted Firestore query automatically when any active dataset exceeds 500 rows
  useEffect(() => {
    if (!needsTargetedFirestoreQuery) {
      setTargetedRecords(null);
      setTargetedQueryError(null);
      return;
    }

    const hasInput =
      isValidCoordinatePair(parsedLat, parsedLng) ||
      Boolean(districtCity.trim() || wardCommune.trim() || streetName.trim());

    if (!hasInput) {
      setTargetedRecords(null);
      return;
    }

    let cancelled = false;
    const timer = setTimeout(async () => {
      setRunningTargetedQuery(true);
      setTargetedQueryError(null);
      try {
        const res = await queryTargetedRecordsFromFirestore({
          latitude: parsedLat,
          longitude: parsedLng,
          districtCity,
          wardCommune,
          streetName,
          activePointers: activeVersionPointers,
        });
        if (!cancelled) {
          setTargetedRecords(res);
        }
      } catch (err) {
        if (!cancelled) {
          setTargetedQueryError(
            err instanceof Error ? err.message : 'Lỗi truy vấn Cloud Firestore theo khu vực.'
          );
        }
      } finally {
        if (!cancelled) setRunningTargetedQuery(false);
      }
    }, 280);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    needsTargetedFirestoreQuery,
    parsedLat,
    parsedLng,
    districtCity,
    wardCommune,
    streetName,
    activeVersionPointers,
  ]);

  const effectiveStateRecords = targetedRecords?.statePriceRecords ?? activeStateRecords;
  const effectiveEcovisRecords = targetedRecords?.ecovisRecords ?? activeEcovisRecords;
  const effectiveMarketListings = targetedRecords?.marketListings ?? activeMarketListings;

  const hasExplicitCoords = isValidCoordinatePair(parsedLat, parsedLng);
  const hasManualAddressInput = Boolean(
    currentAdminUnit.trim() ||
      districtCity.trim() ||
      wardCommune.trim() ||
      streetName.trim()
  );

  const currentManualAddressKey = useMemo(
    () =>
      buildManualAddressKey({
        currentAdminUnit,
        districtCity,
        wardCommune,
        streetName,
        roadSegment: selectedRoadSegment?.roadSegment || '',
      }),
    [currentAdminUnit, districtCity, wardCommune, streetName, selectedRoadSegment]
  );

  const runManualAddressGeocode = useCallback(
    async (options?: { clearExplicitCoords?: boolean }) => {
      if (options?.clearExplicitCoords) {
        setLatInput('');
        setLngInput('');
        setActiveCoordSource(null);
      }

      const addrInput = {
        currentAdminUnit,
        districtCity,
        wardCommune,
        streetName,
        roadSegment: selectedRoadSegment?.roadSegment || '',
      };
      const key = buildManualAddressKey(addrInput);

      manualGeocodeAbortRef.current?.abort();
      const controller = new AbortController();
      manualGeocodeAbortRef.current = controller;
      const reqId = ++manualGeocodeReqIdRef.current;

      if (
        !currentAdminUnit.trim() &&
        !districtCity.trim() &&
        !wardCommune.trim() &&
        !streetName.trim()
      ) {
        setManualGeocodeState({
          status: 'idle',
          latitude: null,
          longitude: null,
          displayName: '',
          provider: 'none',
          message: '',
          addressKey: '',
        });
        return;
      }

      setManualGeocodeState((prev) => ({
        ...prev,
        status: 'loading',
        message: 'Đang định vị địa chỉ trên bản đồ OpenStreetMap...',
        addressKey: key,
      }));

      const spatialHints = [
        ...effectiveStateRecords.map((r) => ({
          districtCity: r.districtCity || '',
          wardCommune: r.wardCommune || '',
          streetName: r.streetName || '',
          roadSegment: r.roadSegment || '',
          latitude: r.latitude,
          longitude: r.longitude,
        })),
        ...effectiveEcovisRecords.map((r) => ({
          districtCity: r.districtCity || '',
          wardCommune: r.wardCommune || '',
          streetName: r.streetName || '',
          roadSegment: r.roadSegment || '',
          latitude: r.latitude,
          longitude: r.longitude,
        })),
      ];

      const res = await geocodeManualAddressInKhanhHoa(addrInput, {
        signal: controller.signal,
        verifiedAnchors: verifiedSegmentAnchors,
        datasetRecords: spatialHints,
      });

      if (manualGeocodeReqIdRef.current !== reqId || controller.signal.aborted) {
        return;
      }

      setManualGeocodeState({
        status: res.status,
        latitude: res.latitude,
        longitude: res.longitude,
        displayName: res.displayName,
        provider: res.provider,
        message: res.message,
        addressKey: key,
      });
    },
    [
      currentAdminUnit,
      districtCity,
      wardCommune,
      streetName,
      selectedRoadSegment,
      verifiedSegmentAnchors,
      effectiveStateRecords,
      effectiveEcovisRecords,
    ]
  );

  // Automatic debounced forward geocoding when user enters a manual address without GPS coordinates
  useEffect(() => {
    if (hasExplicitCoords) {
      manualGeocodeAbortRef.current?.abort();
      manualGeocodeReqIdRef.current += 1;
      setManualGeocodeState({
        status: 'idle',
        latitude: null,
        longitude: null,
        displayName: '',
        provider: 'none',
        message: '',
        addressKey: '',
      });
      return;
    }

    if (!hasManualAddressInput) {
      manualGeocodeAbortRef.current?.abort();
      manualGeocodeReqIdRef.current += 1;
      setManualGeocodeState({
        status: 'idle',
        latitude: null,
        longitude: null,
        displayName: '',
        provider: 'none',
        message: '',
        addressKey: '',
      });
      return;
    }

    const timer = window.setTimeout(() => {
      void runManualAddressGeocode();
    }, 550);

    return () => {
      window.clearTimeout(timer);
    };
  }, [hasExplicitCoords, hasManualAddressInput, currentManualAddressKey, runManualAddressGeocode]);

  useEffect(() => {
    return () => {
      manualGeocodeAbortRef.current?.abort();
    };
  }, []);

  const resolvedManualCoordsValid =
    !hasExplicitCoords &&
    manualGeocodeState.status === 'resolved' &&
    manualGeocodeState.addressKey === currentManualAddressKey &&
    isValidCoordinatePair(manualGeocodeState.latitude, manualGeocodeState.longitude);

  const effectiveMapLat = hasExplicitCoords
    ? parsedLat
    : resolvedManualCoordsValid
    ? manualGeocodeState.latitude
    : null;
  const effectiveMapLng = hasExplicitCoords
    ? parsedLng
    : resolvedManualCoordsValid
    ? manualGeocodeState.longitude
    : null;

  const hasAnyActiveInput =
    hasExplicitCoords || hasManualAddressInput;

  // Fetch free OpenStreetMap road geometry whenever a valid GPS or geocoded manual-address point is active
  useEffect(() => {
    if (!isValidCoordinatePair(effectiveMapLat, effectiveMapLng)) {
      setOsmRoadsResult(null);
      setLoadingOsmRoads(false);
      return;
    }

    const controller = new AbortController();
    let active = true;
    const timer = window.setTimeout(async () => {
      setLoadingOsmRoads(true);
      try {
        const res = await fetchOsmRoadsAroundPoint(effectiveMapLat!, effectiveMapLng!, 850, {
          signal: controller.signal,
        });
        if (active && !controller.signal.aborted) {
          setOsmRoadsResult(res);
        }
      } finally {
        if (active && !controller.signal.aborted) {
          setLoadingOsmRoads(false);
        }
      }
    }, 320);

    return () => {
      active = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [effectiveMapLat, effectiveMapLng]);

  // Verified road-segment spatial matcher (only auto-concludes on Admin-verified segments)
  const coordinateSegmentMatch = useMemo(() => {
    if (!isValidCoordinatePair(effectiveMapLat, effectiveMapLng)) return null;
    return matchCoordinateToPriceSegments({
      latitude: effectiveMapLat!,
      longitude: effectiveMapLng!,
      osmWays: osmRoadsResult?.ways ?? [],
      stateRecords: effectiveStateRecords,
      ecovisRecords: effectiveEcovisRecords,
      verifiedAnchors: verifiedSegmentAnchors,
      selectedDistrict: districtCity,
      selectedWard: wardCommune,
      selectedLegacyWardCandidates: effectiveLegacyWardCandidates,
      selectedStreetName: streetName,
      selectedLandType: landType,
    });
  }, [
    effectiveMapLat,
    effectiveMapLng,
    osmRoadsResult,
    effectiveStateRecords,
    effectiveEcovisRecords,
    verifiedSegmentAnchors,
    districtCity,
    wardCommune,
    effectiveLegacyWardCandidates,
    streetName,
    landType,
  ]);

  const isReverseGeoStale = useMemo(() => {
    if (!reverseGeo) return false;
    if (!reverseGeoCoords) return false;
    if (parsedLat === null || parsedLng === null) return true;
    return (
      Math.abs(parsedLat - reverseGeoCoords.lat) > 1e-6 ||
      Math.abs(parsedLng - reverseGeoCoords.lng) > 1e-6
    );
  }, [reverseGeo, reverseGeoCoords, parsedLat, parsedLng]);

  const syncedReverseGeo = isReverseGeoStale ? null : reverseGeo;

  const effectiveCoordSource: 'exif' | 'ocr' | 'manual' | 'manual_address' = hasExplicitCoords
    ? activeCoordSource === 'exif'
      ? 'exif'
      : activeCoordSource === 'ocr'
      ? 'ocr'
      : 'manual'
    : resolvedManualCoordsValid
    ? 'manual_address'
    : 'manual';

  const activeCoordSourceLabel = formatCoordSourceLabel(activeCoordSource);

  const handleManualCoordEdit = useCallback(
    (axis: 'lat' | 'lng', nextValue: string) => {
      const nextLatStr = axis === 'lat' ? nextValue : latInput;
      const nextLngStr = axis === 'lng' ? nextValue : lngInput;
      if (axis === 'lat') setLatInput(nextValue);
      else setLngInput(nextValue);

      setActiveCoordSource((prev) =>
        resolveNextCoordSourceAfterEdit(prev, nextLatStr, nextLngStr)
      );
    },
    [latInput, lngInput]
  );

  const handleSelectRoadSegment = useCallback(
    (segment: PriceTableSegmentSummary) => {
      setSelectedRoadSegment(segment);
      if (segment.streetName && segment.streetName !== '-') {
        setStreetName(segment.streetName);
      }
      if (!districtCity.trim() && (segment.canonicalDistrict || segment.districtCity)) {
        setDistrictCity(segment.canonicalDistrict || segment.districtCity);
      }
      if (!wardCommune.trim() && (segment.canonicalWard || segment.wardCommune)) {
        setWardCommune(segment.canonicalWard || segment.wardCommune);
      }
    },
    [districtCity, wardCommune]
  );

  const lookupResult = useMemo(
    () =>
      runUnifiedLandPriceLookup({
        query: {
          latitude: effectiveMapLat,
          longitude: effectiveMapLng,
          districtCity,
          wardCommune,
          legacyWardCandidates: effectiveLegacyWardCandidates,
          streetName,
          roadSegment: selectedRoadSegment?.roadSegment || undefined,
          landType,
          radiusMeters,
        },
        stateRecords: effectiveStateRecords,
        ecovisRecords: effectiveEcovisRecords,
        marketListings: effectiveMarketListings,
      }),
    [
      effectiveMapLat,
      effectiveMapLng,
      districtCity,
      wardCommune,
      effectiveLegacyWardCandidates,
      streetName,
      selectedRoadSegment,
      landType,
      radiusMeters,
      effectiveStateRecords,
      effectiveEcovisRecords,
      effectiveMarketListings,
    ]
  );

  // Location-aware Market Survey search (verifiable URL + real location + deduplication + median/range)
  const marketSearchResult = useMemo(
    () =>
      searchMarketSurveyListings(effectiveMarketListings, {
        latitude: effectiveMapLat,
        longitude: effectiveMapLng,
        radiusMeters,
        currentUnitName: currentAdminUnit,
        legacyDistrict: districtCity,
        legacyWard: wardCommune,
        legacyWardCandidates: effectiveLegacyWardCandidates,
        streetName,
        roadSegment: selectedRoadSegment?.roadSegment || '',
        landType,
        addressText:
          ocrResult?.address.rawAddress ||
          syncedReverseGeo?.displayName ||
          (resolvedManualCoordsValid ? manualGeocodeState.displayName : '') ||
          '',
        configuredSourceUrls: marketSurveySourceUrls,
      }),
    [
      effectiveMarketListings,
      effectiveMapLat,
      effectiveMapLng,
      radiusMeters,
      currentAdminUnit,
      districtCity,
      wardCommune,
      effectiveLegacyWardCandidates,
      streetName,
      selectedRoadSegment,
      landType,
      ocrResult,
      syncedReverseGeo,
      resolvedManualCoordsValid,
      manualGeocodeState.displayName,
      marketSurveySourceUrls,
    ]
  );

  const handleEditManualAddressFromMap = useCallback(() => {
    setShowAdvancedFilters((prev) =>
      resolveManualAddressPanelState({
        prevOpen: prev,
        event: 'user_open_manual',
        snapshot: {
          latInput: '',
          lngInput: '',
          currentAdminUnit: '',
          districtCity: '',
          wardCommune: '',
          streetName: '',
          landType: '',
        },
      }).isOpen
    );
    window.setTimeout(() => {
      locationSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 60);
  }, []);

  const handleResetLookup = () => {
    photoRunIdRef.current += 1;
    latestOcrRef.current = null;
    latestReverseGeoRef.current = null;
    manualGeocodeAbortRef.current?.abort();
    manualGeocodeReqIdRef.current += 1;
    userConfirmedLegacyDistrictRef.current = false;
    userConfirmedLegacyWardRef.current = false;
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    setPhoto(null);
    setPhotoNotice(null);
    setOcrRunning(false);
    setOcrProgress(null);
    setOcrResult(null);
    setOcrErrorMessage(null);
    setActiveCoordSource(null);
    setOcrConfirmed(false);
    setReverseGeo(null);
    setReverseGeoCoords(null);
    setManualGeocodeState({
      status: 'idle',
      latitude: null,
      longitude: null,
      displayName: '',
      provider: 'none',
      message: '',
      addressKey: '',
    });
    setOsmRoadsResult(null);
    setLoadingOsmRoads(false);
    setLatInput('');
    setLngInput('');
    setCurrentAdminUnit('');
    setDistrictCity('');
    setWardCommune('');
    setStreetName('');
    setLandType('');
    setSelectedRoadSegment(null);
    setSelectedLandPosition(null);
    setShowAdvancedFilters(false);
    setTargetedRecords(null);
    setTargetedQueryError(null);
  };

  const totalDatasetsEmpty =
    serverDatasetStatus === 'synced' &&
    activeStateRecords.length === 0 &&
    activeEcovisRecords.length === 0 &&
    activeMarketListings.length === 0;

  return (
    <div className="space-y-4 sm:space-y-5">
      {/* Firestore Connection Loading / Error / Empty Banner */}
      {serverDatasetStatus === 'loading' && (
        <div className="banking-card px-4 py-3 flex items-center gap-2.5 text-sm text-[#4B5563]">
          <Loader2 className="h-4 w-4 animate-spin text-[#09a463] shrink-0" />
          <span>Đang chuẩn bị dữ liệu</span>
        </div>
      )}

      {serverDatasetStatus === 'offline' && (
        <div
          role="alert"
          className="rounded-md border border-[#A7F3D0] bg-[#ECFDF5] px-4 py-3.5 text-sm text-[#05633B] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3"
        >
          <div className="flex items-start gap-2.5">
            <AlertCircle className="h-4 w-4 text-[#09a463] shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <div className="font-semibold">Không thể tải dữ liệu từ Cloud Firestore</div>
              <div className="text-[13px] leading-relaxed">
                {firestoreError ||
                  'Vui lòng kiểm tra kết nối mạng hoặc thử tải lại dữ liệu.'}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void refreshServerDatasets()}
            className="banking-btn-secondary shrink-0 !min-h-[38px] !px-3 !text-[13px]"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Thử lại
          </button>
        </div>
      )}

      {totalDatasetsEmpty && (
        <div className="rounded-md border border-[#E5D3A8] bg-[#FFFBEB] px-4 py-3 text-[13px] text-[#784A0A] flex items-start gap-2.5">
          <Info className="h-4 w-4 shrink-0 mt-0.5 text-[#B45309]" />
          <div>
            Kho dữ liệu Cloud Firestore hiện chưa có phiên bản giá đất nào được kích hoạt.
          </div>
        </div>
      )}

      {/* STEP 1: Data Initialization & Photo Upload */}
      <section className="banking-card overflow-visible">
        <div className="px-4 py-3.5 sm:px-5 sm:py-4 border-b border-[#E2E5E9] flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-[15px] font-semibold text-[#1F2429]">
              NHẬP DỮ LIỆU
            </h2>
          </div>

          {(photo || hasAnyActiveInput) && (
            <button
              type="button"
              onClick={handleResetLookup}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-[#4B5563] hover:text-[#09a463] px-2.5 py-2 rounded-md border border-[#E2E5E9] bg-white cursor-pointer shrink-0"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Làm mới
            </button>
          )}
        </div>

        <div className="p-4 sm:p-5 space-y-4">
          <input
            ref={fileInputRef}
            type="file"
            accept={PHOTO_FILE_INPUT_ACCEPT}
            onChange={(e) => void handlePhotoSelected(e)}
            className="hidden"
          />

          <div className="space-y-2">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <button
                type="button"
                disabled={readingPhoto}
                onClick={() => fileInputRef.current?.click()}
                className="banking-btn-primary w-full !min-h-[48px]"
              >
                {readingPhoto ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Upload className="h-4 w-4" />
                )}
                <span>{PHOTO_SELECT_BUTTON_LABEL}</span>
              </button>

              <button
                type="button"
                onClick={() => setShowAdvancedFilters((prev) => !prev)}
                className="banking-btn-secondary w-full !min-h-[48px]"
              >
                <Search className="h-4 w-4" />
                <span>{showAdvancedFilters ? 'Đóng nhập thủ công' : 'Nhập thủ công'}</span>
              </button>
            </div>

            <p className="text-xs text-[#4B5563] leading-relaxed">
              {PHOTO_DEVICE_CAMERA_INSTRUCTION}
            </p>
          </div>

          {/* Photo Preview + EXIF GPS + Browser OCR Readout */}
          {photo && (
            <div className="rounded-md border border-[#E2E5E9] bg-[#F8F9FA] p-3.5 flex flex-col sm:flex-row gap-3.5">
              <img
                src={photo.previewUrl}
                alt={photo.fileName}
                className="h-36 w-full sm:h-28 sm:w-36 object-cover rounded-md border border-[#E2E5E9] shrink-0 bg-white"
              />
              <div className="flex-1 min-w-0 space-y-2 text-[13px]">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-medium text-[#1F2429] truncate">{photo.fileName}</div>
                  {(photo.capturedAt || photo.cameraModel) && (
                    <div className="text-[11px] text-[#6B7280] flex flex-wrap gap-x-2.5 gap-y-0.5">
                      {photo.capturedAt && <span>Chụp lúc: {formatDateTimeVi(photo.capturedAt)}</span>}
                      {photo.cameraModel && <span>Thiết bị: {photo.cameraModel}</span>}
                    </div>
                  )}
                </div>

                {/* EXIF GPS summary */}
                {photo.latitude !== null && photo.longitude !== null && (
                  <div className="rounded border border-[#D4E4DC] bg-white px-3 py-2 space-y-1">
                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs">
                      <span className="font-semibold text-[#0B5D3F] inline-flex items-center gap-1">
                        <MapPin className="h-3.5 w-3.5 shrink-0" />
                        Nguồn: EXIF{activeCoordSource === 'exif' ? ' (đang dùng)' : ''}
                      </span>
                      {buildGoogleMapsUrl(photo.latitude, photo.longitude) && (
                        <a
                          href={buildGoogleMapsUrl(photo.latitude, photo.longitude)!}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 font-medium text-[#09a463] hover:underline"
                        >
                          Mở Google Maps
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      )}
                    </div>
                    <div className="text-xs text-[#1F2429] font-mono flex flex-wrap gap-x-4 gap-y-0.5">
                      <span>LAT: {photo.latitude.toFixed(6)}</span>
                      <span>LON: {photo.longitude.toFixed(6)}</span>
                    </div>
                  </div>
                )}

                {/* Non-blocking OCR progress indicator */}
                {ocrRunning && (
                  <div className="rounded border border-[#E2E5E9] bg-white px-3 py-2 space-y-1.5">
                    <div className="flex items-center gap-2 text-xs text-[#374151]">
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-[#09a463] shrink-0" />
                      <span>
                        {ocrProgress?.stage || 'Đang nhận diện chữ trên ảnh...'}
                        {ocrProgress && ocrProgress.progress > 0 ? ` (${ocrProgress.progress}%)` : ''}
                      </span>
                    </div>
                    <div className="h-1.5 w-full rounded bg-[#E5E7EB] overflow-hidden">
                      <div
                        className="h-full bg-[#09a463] transition-all duration-200"
                        style={{ width: `${Math.max(8, ocrProgress?.progress || 10)}%` }}
                      />
                    </div>
                  </div>
                )}

                {/* OCR recognized address and/or coordinates */}
                {!ocrRunning && ocrResult && (ocrResult.hasCoordinates || ocrResult.hasAddress) && (
                  <div className="rounded border border-[#D4E4DC] bg-white px-3 py-2.5 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-semibold text-[#1F2429] inline-flex items-center gap-1.5">
                        <ScanText className="h-3.5 w-3.5 text-[#0B5D3F] shrink-0" />
                        Nguồn: OCR trên ảnh
                        {ocrConfirmed ? (
                          <span className="inline-flex items-center gap-0.5 text-[#0B5D3F] font-medium">
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            {ocrResult.hasCoordinates
                              ? activeCoordSource === 'edited_ocr'
                                ? 'Đã xác nhận & chỉnh sửa từ tọa độ OCR'
                                : 'Đã xác nhận sử dụng tọa độ OCR'
                              : 'Đã áp dụng địa chỉ OCR'}
                          </span>
                        ) : (
                          ocrResult.hasCoordinates && (
                            <span className="inline-flex items-center gap-1 rounded bg-[#FEF3C7] px-1.5 py-0.5 text-[11px] font-medium text-[#92400E]">
                              Chờ xác nhận sử dụng tọa độ OCR
                            </span>
                          )
                        )}
                      </span>
                      {ocrResult.hasCoordinates &&
                        ocrResult.latitude !== null &&
                        ocrResult.longitude !== null &&
                        buildGoogleMapsUrl(ocrResult.latitude, ocrResult.longitude) && (
                          <a
                            href={buildGoogleMapsUrl(ocrResult.latitude, ocrResult.longitude)!}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 font-medium text-[#09a463] hover:underline"
                          >
                            Mở Google Maps
                            <ExternalLink className="h-3 w-3" />
                          </a>
                        )}
                    </div>

                    <div className="space-y-1.5 text-xs text-[#1F2429]">
                      {ocrResult.hasAddress && (
                        <div>
                          <span className="text-[#6B7280]">Địa chỉ nhận diện: </span>
                          <span className="font-medium">
                            {ocrResult.address.rawAddress ||
                              [
                                ocrResult.address.streetName,
                                ocrResult.address.wardCommune,
                                ocrResult.address.districtCity,
                              ]
                                .filter(Boolean)
                                .join(', ')}
                          </span>
                        </div>
                      )}
                      {ocrResult.hasCoordinates &&
                        ocrResult.latitude !== null &&
                        ocrResult.longitude !== null && (
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 font-mono">
                            <div className="rounded bg-[#F8F9FA] border border-[#E2E5E9] px-2.5 py-1">
                              <span className="text-[#6B7280]">LAT đề xuất: </span>
                              <span className="font-semibold text-[#1F2429]">
                                {ocrResult.latitude.toFixed(6)}
                              </span>
                            </div>
                            <div className="rounded bg-[#F8F9FA] border border-[#E2E5E9] px-2.5 py-1">
                              <span className="text-[#6B7280]">LON đề xuất: </span>
                              <span className="font-semibold text-[#1F2429]">
                                {ocrResult.longitude.toFixed(6)}
                              </span>
                            </div>
                          </div>
                        )}
                      {ocrResult.hasCoordinates &&
                        isHighConfidenceOcrCoordinateProposal(ocrResult) &&
                        !ocrConfirmed && (
                          <div className="rounded border border-[#D4E4DC] bg-[#F2F8F5] px-2.5 py-2 text-[11px] text-[#174632] flex items-start gap-1.5">
                            <Info className="h-3.5 w-3.5 shrink-0 mt-0.5 text-[#0B5D3F]" />
                            <span>
                              Tọa độ OCR đạt đồng thuận đa lượt quét ({ocrResult.coordinatePassCount ?? 2} lượt khớp). Để đảm bảo an toàn dữ liệu khi đọc từ chữ trên ảnh, vui lòng kiểm tra LAT/LON đề xuất và bấm <strong>“Xác nhận sử dụng tọa độ OCR”</strong> bên dưới để áp dụng.
                            </span>
                          </div>
                        )}
                      {ocrResult.hasCoordinates &&
                        !isHighConfidenceOcrCoordinateProposal(ocrResult) && (
                          <div className="rounded border border-[#E5D3A8] bg-[#FFFBEB] px-2.5 py-2 text-[11px] text-[#784A0A] space-y-1.5">
                            <div className="flex items-start gap-1.5">
                              <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5 text-[#B45309]" />
                              <div>
                                <div className="font-semibold">
                                  {ocrResult.coordinateConsensus === 'conflicting_passes'
                                    ? 'Các lượt quét OCR đọc ra tọa độ xung đột nhau — hệ thống không tự động áp dụng.'
                                    : ocrResult.coordinateConsensus === 'single_pass_only'
                                    ? 'Tọa độ OCR chỉ mới khớp trên 1 lượt quét — cần kiểm tra và xác nhận thủ công.'
                                    : 'Tọa độ OCR có dấu hiệu cần kiểm tra lại — vui lòng đối chiếu với ảnh trước khi xác nhận.'}
                                </div>
                                {ocrResult.coordinateReviewReasons &&
                                  ocrResult.coordinateReviewReasons.length > 0 && (
                                    <ul className="mt-1 list-disc pl-4 space-y-0.5">
                                      {ocrResult.coordinateReviewReasons.map((reason, idx) => (
                                        <li key={idx}>{reason}</li>
                                      ))}
                                    </ul>
                                  )}
                              </div>
                            </div>

                            {ocrResult.coordinateConsensus === 'conflicting_passes' &&
                              ocrResult.coordinatePassCandidates &&
                              ocrResult.coordinatePassCandidates.length > 1 && (
                                <div className="pl-5 space-y-1">
                                  <div className="font-medium text-[#1F2429]">
                                    Các cặp tọa độ khác nhau phát hiện được (chọn cặp đúng hoặc tự sửa bên dưới):
                                  </div>
                                  <div className="flex flex-wrap gap-1.5">
                                    {ocrResult.coordinatePassCandidates.map((cand, idx) => (
                                      <button
                                        key={`${cand.passName}_${idx}`}
                                        type="button"
                                        onClick={() => {
                                          setLatInput(String(cand.latitude));
                                          setLngInput(String(cand.longitude));
                                          setActiveCoordSource('ocr');
                                          setOcrConfirmed(true);
                                          setSelectedRoadSegment(null);
                                          void runReverseGeocode(cand.latitude, cand.longitude, {
                                            overwriteAddress: !ocrResult.hasAddress,
                                          });
                                        }}
                                        className="rounded border border-[#D97706] bg-white px-2 py-1 font-mono text-[11px] text-[#1F2429] hover:bg-[#FEF3C7] cursor-pointer"
                                      >
                                        Lượt {idx + 1}: {cand.latitude.toFixed(6)}, {cand.longitude.toFixed(6)}
                                      </button>
                                    ))}
                                  </div>
                                </div>
                              )}
                          </div>
                        )}
                      {ocrResult.hasAddress && !ocrResult.address.matchedCatalog && (
                        <div className="rounded border border-[#E5D3A8] bg-[#FFFBEB] px-2.5 py-1.5 text-[11px] text-[#784A0A] flex items-start gap-1.5">
                          <Info className="h-3.5 w-3.5 shrink-0 mt-0.5 text-[#B45309]" />
                          <span>
                            Địa chỉ OCR chưa khớp tự động với danh mục hành chính Khánh Hòa nên hệ thống không tự chọn sai địa bàn. Bạn có thể chọn hoặc nhập thủ công tại mục Địa chỉ bên dưới.
                          </span>
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 pt-0.5">
                      <button
                        type="button"
                        onClick={handleConfirmOcrResult}
                        className="inline-flex items-center gap-1.5 rounded border border-[#0B5D3F] bg-[#0B5D3F] px-2.5 py-1.5 text-xs font-medium text-white hover:bg-[#094C33] cursor-pointer"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" />
                        {ocrResult.hasCoordinates
                          ? ocrConfirmed && activeCoordSource === 'ocr'
                            ? 'Áp dụng lại tọa độ OCR'
                            : 'Xác nhận sử dụng tọa độ OCR'
                          : 'Áp dụng lại địa chỉ OCR'}
                      </button>

                      {photo.latitude !== null &&
                        photo.longitude !== null &&
                        (activeCoordSource === 'ocr' || activeCoordSource === 'edited_ocr') && (
                          <button
                            type="button"
                            onClick={handleUseExifCoords}
                            className="inline-flex items-center gap-1 rounded border border-[#CBD2D9] bg-white px-2.5 py-1.5 text-xs font-medium text-[#374151] hover:bg-[#F3F4F6] cursor-pointer"
                          >
                            Dùng tọa độ EXIF
                          </button>
                        )}
                    </div>
                  </div>
                )}

                {/* Unified Post-Upload Recognition Summary (auto-filled into editable controls below) */}
                {!ocrRunning &&
                  (photo.latitude !== null ||
                    ocrResult?.hasCoordinates ||
                    ocrResult?.hasAddress ||
                    reverseGeo?.available ||
                    currentAdminUnit.trim() ||
                    districtCity.trim() ||
                    wardCommune.trim() ||
                    streetName.trim()) && (
                    <div className="rounded border border-[#E2E5E9] bg-white px-3 py-2.5 space-y-1.5 text-xs">
                      <div className="font-semibold text-[#1F2429]">
                        Địa chỉ đã nhận diện &amp; điền tự động (có thể chỉnh sửa bên dưới):
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 text-[#1F2429]">
                        <div className="sm:col-span-2">
                          <span className="text-[#6B7280]">Địa chỉ nhận diện: </span>
                          <span className="font-medium">
                            {ocrResult?.address.rawAddress ||
                              syncedReverseGeo?.displayName ||
                              ([streetName, currentAdminUnit || wardCommune, districtCity]
                                .filter(Boolean)
                                .join(', ') || 'Chưa nhận diện được')}
                          </span>
                        </div>
                        <div className="font-mono">
                          <span className="font-sans text-[#6B7280]">LAT: </span>
                          <span className="font-medium">
                            {parsedLat !== null ? parsedLat.toFixed(6) : 'Chưa có'}
                          </span>
                        </div>
                        <div className="font-mono">
                          <span className="font-sans text-[#6B7280]">LON: </span>
                          <span className="font-medium">
                            {parsedLng !== null ? parsedLng.toFixed(6) : 'Chưa có'}
                          </span>
                        </div>
                        {activeCoordSourceLabel && (
                          <div className="sm:col-span-2">
                            <span className="text-[#6B7280]">Nguồn tọa độ đang dùng: </span>
                            <span className="font-medium text-[#0B5D3F]">
                              {activeCoordSourceLabel}
                            </span>
                          </div>
                        )}
                        <div className="sm:col-span-2">
                          <span className="text-[#6B7280]">Xã / Phường / Đặc khu (hiện hành): </span>
                          <span className="font-medium">
                            {currentAdminUnit.trim()
                              ? `${currentAdminUnit.trim()}, ${KHANH_HOA_CURRENT_PROVINCE_NAME}`
                              : 'Chưa xác định (chọn bên dưới)'}
                          </span>
                        </div>
                        <div>
                          <span className="text-[#6B7280]">Địa bàn cũ (trước 01/07/2025): </span>
                          <span className="font-medium">
                            {[wardCommune.trim(), districtCity.trim()].filter(Boolean).join(', ') ||
                              'Chưa xác định'}
                          </span>
                        </div>
                        <div>
                          <span className="text-[#6B7280]">Đường / Tuyến đường: </span>
                          <span className="font-medium">
                            {streetName.trim() || 'Chưa xác định (nhập bên dưới)'}
                          </span>
                        </div>
                        <div>
                          <span className="text-[#6B7280]">Loại đất: </span>
                          <span className="font-medium">
                            {landType.trim() || 'Tất cả loại đất (tùy chọn)'}
                          </span>
                        </div>
                      </div>
                    </div>
                  )}

                {/* EXIF vs OCR cross-check status when both sources have GPS */}
                {!ocrRunning &&
                  exifOcrComparison &&
                  exifOcrComparison.hasExif &&
                  exifOcrComparison.hasOcr && (
                    <div
                      className={`rounded border px-3 py-2 text-xs flex flex-col gap-1.5 ${
                        exifOcrComparison.status === 'conflict'
                          ? 'border-[#A7F3D0] bg-[#ECFDF5] text-[#05633B]'
                          : exifOcrComparison.status === 'minor_drift'
                          ? 'border-[#E5D3A8] bg-[#FFFBEB] text-[#784A0A]'
                          : 'border-[#D4E4DC] bg-[#F2F8F5] text-[#174632]'
                      }`}
                    >
                      <div className="flex items-start gap-2">
                        {exifOcrComparison.status === 'consistent' ? (
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 mt-0.5 text-[#0B5D3F]" />
                        ) : (
                          <AlertTriangle
                            className={`h-3.5 w-3.5 shrink-0 mt-0.5 ${
                              exifOcrComparison.status === 'conflict'
                                ? 'text-[#09a463]'
                                : 'text-[#B45309]'
                            }`}
                          />
                        )}
                        <span>{exifOcrComparison.message}</span>
                      </div>
                      {exifOcrComparison.status !== 'consistent' && (
                        <div className="flex flex-wrap items-center gap-2 pl-5">
                          <button
                            type="button"
                            onClick={handleUseExifCoords}
                            className={`rounded border px-2 py-1 text-[11px] font-medium cursor-pointer ${
                              activeCoordSource === 'exif'
                                ? 'border-[#0B5D3F] bg-[#0B5D3F] text-white'
                                : 'border-[#CBD2D9] bg-white text-[#1F2429] hover:bg-[#F3F4F6]'
                            }`}
                          >
                            Dùng EXIF ({photo.latitude!.toFixed(5)}, {photo.longitude!.toFixed(5)})
                          </button>
                          <button
                            type="button"
                            onClick={handleConfirmOcrResult}
                            className={`rounded border px-2 py-1 text-[11px] font-medium cursor-pointer ${
                              activeCoordSource === 'ocr'
                                ? 'border-[#0B5D3F] bg-[#0B5D3F] text-white'
                                : 'border-[#CBD2D9] bg-white text-[#1F2429] hover:bg-[#F3F4F6]'
                            }`}
                          >
                            Dùng OCR ({ocrResult!.latitude!.toFixed(5)}, {ocrResult!.longitude!.toFixed(5)})
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                {/* Friendly fallback notices when OCR couldn't read or detected invalid coordinate */}
                {!ocrRunning && ocrErrorMessage && (
                  <div className="text-xs text-[#4B5563] leading-relaxed flex items-start gap-1.5">
                    <Info className="h-3.5 w-3.5 shrink-0 mt-0.5 text-[#6B7280]" />
                    <span>{ocrErrorMessage}</span>
                  </div>
                )}

                {!ocrRunning &&
                  !ocrErrorMessage &&
                  ocrResult?.invalidCoordinateDetected && (
                    <div className="text-xs text-[#784A0A] bg-[#FFFBEB] border border-[#E5D3A8] rounded px-2.5 py-1.5 flex items-start gap-1.5">
                      <Info className="h-3.5 w-3.5 shrink-0 mt-0.5 text-[#B45309]" />
                      <span>
                        OCR gặp chuỗi số giống tọa độ nhưng ngoài phạm vi hợp lệ LAT/LON nên đã bỏ qua. Bạn có thể tự kiểm tra và nhập địa bàn hoặc tọa độ bên dưới.
                      </span>
                    </div>
                  )}

                {photo.latitude === null && !ocrConfirmed && (
                  <div className="text-xs font-medium text-[#4B5563] leading-relaxed">
                    {NO_GPS_INFO_MESSAGE}
                  </div>
                )}

                {photo.latitude !== null && photo.longitude !== null && (
                  <div className="text-[11px] text-[#4B5563]">
                    Lưu ý: Tọa độ ảnh chỉ hỗ trợ gợi ý khu vực, không phải bằng chứng pháp lý về ranh giới thửa đất. Bạn có thể điều chỉnh địa bàn bên dưới trước khi tra cứu.
                  </div>
                )}

                {geocoding && (
                  <div className="inline-flex items-center gap-1.5 text-xs text-[#4B5563]">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[#0B5D3F]" />
                    Đang xác định tuyến đường và địa bàn hành chính từ GPS...
                  </div>
                )}

                {!geocoding && syncedReverseGeo?.available && (
                  <div className="text-xs text-[#1F2429] bg-white border border-[#E2E5E9] rounded px-2.5 py-2">
                    <span className="font-semibold text-[#0B5D3F]">Vị trí gợi ý từ GPS: </span>
                    <span>{syncedReverseGeo.displayName}</span>
                  </div>
                )}

                {!geocoding && isReverseGeoStale && (
                  <div className="text-xs text-[#784A0A] bg-[#FFFBEB] border border-[#E5D3A8] rounded px-2.5 py-2 flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-start gap-1.5">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5 text-[#B45309]" />
                      <span>
                        Tọa độ LAT/LON đã được chỉnh sửa — địa chỉ định danh GPS trước đó không còn đồng bộ với tọa độ mới.
                      </span>
                    </span>
                    {isValidCoordinatePair(parsedLat, parsedLng) && (
                      <button
                        type="button"
                        onClick={() => void runReverseGeocode(parsedLat!, parsedLng!, { overwriteAddress: true })}
                        className="rounded border border-[#0B5D3F] bg-white px-2 py-1 text-[11px] font-medium text-[#0B5D3F] hover:bg-[#F2F8F5] cursor-pointer"
                      >
                        Định danh lại từ GPS
                      </button>
                    )}
                  </div>
                )}

                {!geocoding && syncedReverseGeo && !syncedReverseGeo.available && (
                  <div className="text-xs text-[#784A0A]">{syncedReverseGeo.note}</div>
                )}
              </div>
            </div>
          )}

          {photoNotice && !photo && (
            <div className="rounded-md border border-[#D4E4DC] bg-[#F2F8F5] px-3.5 py-2.5 text-[13px] text-[#174632] flex items-start gap-2">
              <Info className="h-4 w-4 shrink-0 mt-0.5 text-[#0B5D3F]" />
              <span>{photoNotice}</span>
            </div>
          )}

          {coordValidation.status === 'outside_khanh_hoa' && (
            <div className="rounded-md border border-[#A7F3D0] bg-[#ECFDF5] px-3.5 py-2.5 text-[13px] text-[#05633B] flex items-start gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-[#09a463]" />
              <span>{coordValidation.message}</span>
            </div>
          )}

          {/* Address Section (Manual input opened explicitly by user action only) */}
          {showAdvancedFilters && (
            <div
              ref={locationSectionRef}
              className="pt-3 border-t border-[#E2E5E9] space-y-3 scroll-mt-20"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-[14px] font-semibold text-[#1F2429]">
                  Địa chỉ (Nhập thủ công)
                </h3>
                <div className="flex flex-wrap items-center gap-3">
                  {hasManualAddressInput && (
                    <button
                      type="button"
                      disabled={manualGeocodeState.status === 'loading'}
                      onClick={() =>
                        void runManualAddressGeocode({ clearExplicitCoords: hasExplicitCoords })
                      }
                      className="inline-flex items-center gap-1 text-xs font-medium text-[#09a463] hover:underline disabled:opacity-50 cursor-pointer"
                    >
                      {manualGeocodeState.status === 'loading' ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <MapPin className="h-3.5 w-3.5" />
                      )}
                      <span>
                        {manualGeocodeState.status === 'loading'
                          ? 'Đang định vị bản đồ...'
                          : 'Định vị địa chỉ trên bản đồ'}
                      </span>
                    </button>
                  )}
                  {isValidCoordinatePair(parsedLat, parsedLng) && !geocoding && (
                    <button
                      type="button"
                      onClick={() => void runReverseGeocode(parsedLat!, parsedLng!, { overwriteAddress: true })}
                      className="text-xs font-medium text-[#0B5D3F] hover:underline cursor-pointer"
                    >
                      Định danh lại từ GPS
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setShowAdvancedFilters(false)}
                    className="text-xs font-medium text-[#4B5563] hover:text-[#1F2429] hover:underline cursor-pointer"
                  >
                    Đóng nhập thủ công
                  </button>
                </div>
              </div>

              {/* Hàng 1: Địa chỉ hiện hành (65 đơn vị Tỉnh Khánh Hòa) + Tuyến đường + Loại đất */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                <SearchableSelect
                  id="lookup-current-unit"
                  label="Xã / Phường / Đặc khu (hiện hành)"
                  value={currentAdminUnit}
                  options={[...KHANH_HOA_CURRENT_UNIT_OPTIONS]}
                  optionGroups={currentUnitOptionGroups}
                  optionSearchKeywords={KHANH_HOA_CURRENT_UNIT_SEARCH_KEYWORDS}
                  placeholder="Chọn hoặc tìm 65 Xã / Phường / Đặc khu..."
                  clearOptionLabel="Bỏ chọn đơn vị hành chính hiện hành"
                  onChange={handleCurrentUnitChange}
                />

                <SearchableSelect
                  id="lookup-street"
                  label="Tên đường / Tuyến đường"
                  value={streetName}
                  options={streetOptions}
                  placeholder="Chọn hoặc tìm tên đường..."
                  emptyOptionsHint="Không có tuyến đường tương ứng trong danh sách — bạn có thể nhập thủ công."
                  onChange={handleStreetChange}
                />

                <SearchableSelect
                  id="lookup-landtype"
                  label="Loại đất (tùy chọn)"
                  value={landType}
                  options={groupedLandTypeSelect.flatOptions}
                  optionGroups={groupedLandTypeSelect.groups}
                  optionSearchKeywords={groupedLandTypeSelect.searchKeywords}
                  placeholder="Tìm theo tên hoặc mã (ODT, ONT, CLN, TMD)..."
                  clearOptionLabel="Tất cả loại đất (bỏ lọc)"
                  onChange={setLandType}
                />
              </div>

              {/* Thông báo ánh xạ địa chỉ mới -> địa bàn cũ trong bảng giá gốc */}
              {currentUnitBridge && (
                currentUnitBridge.needsUserConfirmation && currentUnitBridge.notice ? (
                  <div className="rounded-md border border-[#E5D3A8] bg-[#FFFBEB] px-3 py-2 text-xs text-[#784A0A] flex items-start gap-2">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5 text-[#B45309]" />
                    <span>{currentUnitBridge.notice}</span>
                  </div>
                ) : (
                  <div className="rounded-md border border-[#E2E5E9] bg-[#F8F9FA] px-3 py-1.5 text-[11px] text-[#4B5563] flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="font-semibold text-[#1F2429]">
                      {currentUnitBridge.unit.name}, {KHANH_HOA_CURRENT_PROVINCE_NAME}
                    </span>
                    <span className="text-[#CBD2D9]" aria-hidden="true">·</span>
                    <span>
                      Đối chiếu bảng giá theo địa giới cũ:{' '}
                      <strong className="text-[#1F2429]">{currentUnitBridge.legacyDistrict}</strong>
                      {' '}({currentUnitBridge.legacyWards.join(', ')})
                    </span>
                  </div>
                )
              )}

              {/* Hàng 2: Địa chỉ cũ trước 01/07/2025 (hỗ trợ nhập địa chỉ cũ hoặc thu hẹp chi tiết) */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <SearchableSelect
                  id="lookup-district"
                  label="Huyện / Thị xã / TP (địa chỉ cũ trước 01/07/2025)"
                  value={districtCity}
                  options={districtOptions}
                  placeholder="Chọn hoặc tìm Huyện / TX / TP cũ..."
                  onChange={handleDistrictChange}
                />

                <SearchableSelect
                  id="lookup-ward"
                  label="Xã / Phường / Thị trấn (địa chỉ cũ trước 01/07/2025)"
                  value={wardCommune}
                  options={wardOptions}
                  placeholder="Chọn hoặc tìm Xã / Phường / TT cũ..."
                  emptyOptionsHint={
                    districtCity.trim()
                      ? 'Không có danh sách Xã/Phường cho địa bàn này — bạn có thể nhập thủ công.'
                      : 'Chưa có danh sách Xã/Phường — bạn có thể nhập thủ công.'
                  }
                  onChange={handleWardChange}
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label htmlFor="lookup-lat" className="banking-label">
                    Vĩ độ (Latitude · tùy chọn)
                  </label>
                  <input
                    id="lookup-lat"
                    inputMode="decimal"
                    value={latInput}
                    onChange={(e) => handleManualCoordEdit('lat', e.target.value)}
                    placeholder="12.025000"
                    className="banking-input font-mono"
                  />
                </div>

                <div>
                  <label htmlFor="lookup-lng" className="banking-label">
                    Kinh độ (Longitude · tùy chọn)
                  </label>
                  <input
                    id="lookup-lng"
                    inputMode="decimal"
                    value={lngInput}
                    onChange={(e) => handleManualCoordEdit('lng', e.target.value)}
                    placeholder="108.918000"
                    className="banking-input font-mono"
                  />
                </div>

                <div>
                  <label htmlFor="lookup-radius" className="banking-label">
                    Bán kính lân cận (GPS)
                  </label>
                  <select
                    id="lookup-radius"
                    value={radiusMeters}
                    onChange={(e) => setRadiusMeters(Number(e.target.value))}
                    className="banking-input"
                  >
                    {RADIUS_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {(activeCoordSourceLabel || isReverseGeoStale) && (
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  {activeCoordSourceLabel && (
                    <span className="text-[#4B5563]">
                      Nguồn tọa độ hiện tại:{' '}
                      <strong className="text-[#0B5D3F]">{activeCoordSourceLabel}</strong>
                    </span>
                  )}
                  {isReverseGeoStale && isValidCoordinatePair(parsedLat, parsedLng) && !geocoding && (
                    <button
                      type="button"
                      onClick={() => void runReverseGeocode(parsedLat!, parsedLng!, { overwriteAddress: true })}
                      className="inline-flex items-center gap-1 rounded border border-[#D97706] bg-[#FFFBEB] px-2.5 py-1 text-[11px] font-medium text-[#92400E] hover:bg-[#FEF3C7] cursor-pointer"
                    >
                      <AlertTriangle className="h-3 w-3" />
                      Địa chỉ GPS chưa đồng bộ tọa độ mới · Định danh lại từ GPS
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </section>

      {/* Targeted Firestore Query Feedback (for datasets > 500 rows) */}
      {runningTargetedQuery && (
        <div className="banking-card px-4 py-3 flex items-center gap-2 text-sm text-[#4B5563]">
          <Loader2 className="h-4 w-4 animate-spin text-[#0B5D3F]" />
          <span>Đang truy vấn vị trí trên Cloud Firestore...</span>
        </div>
      )}

      {targetedQueryError && (
        <div className="rounded-md border border-[#A7F3D0] bg-[#ECFDF5] px-4 py-3 text-[13px] text-[#05633B]">
          {targetedQueryError}
        </div>
      )}

      {/* STEP 2: Unified Land Price Results (Road Segment, Land Position, State Price, ECOVIS & Market Reference) */}
      {hasAnyActiveInput && (
        <div className="space-y-4">
          <ParcelMapAndSegmentCard
            latitude={isValidCoordinatePair(effectiveMapLat, effectiveMapLng) ? effectiveMapLat : null}
            longitude={isValidCoordinatePair(effectiveMapLat, effectiveMapLng) ? effectiveMapLng : null}
            coordSource={effectiveCoordSource}
            currentUnitName={currentAdminUnit}
            districtCity={districtCity}
            wardCommune={wardCommune}
            streetName={streetName}
            ocrStreetName={ocrResult?.address.streetName ?? null}
            selectedLandType={landType}
            loadingOsm={loadingOsmRoads}
            osmResult={osmRoadsResult}
            segmentMatch={coordinateSegmentMatch}
            selectedSegmentKey={selectedRoadSegment?.segmentKey ?? null}
            onSelectSegment={handleSelectRoadSegment}
            fallbackStateRecords={lookupResult.statePrice.exactMatches.map((m) => m.record)}
            fallbackEcovisRecords={lookupResult.ecovis.exactMatches.map((m) => m.record)}
            marketSearchResult={marketSearchResult}
            loadingMarketSources={loadingMarketSources}
            selectedLandPosition={selectedLandPosition}
            onSelectLandPosition={setSelectedLandPosition}
            manualGeocodeStatus={!hasExplicitCoords ? manualGeocodeState.status : 'idle'}
            manualGeocodeMessage={!hasExplicitCoords ? manualGeocodeState.message : null}
            manualGeocodeDisplayName={
              resolvedManualCoordsValid ? manualGeocodeState.displayName : null
            }
            onRetryManualGeocode={() => void runManualAddressGeocode()}
            onEditManualAddress={handleEditManualAddressFromMap}
          />
        </div>
      )}
    </div>
  );
};

