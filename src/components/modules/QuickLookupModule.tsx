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
  queryTargetedRecordsFromFirestore,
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
} from '../../constants/khanhHoaAdminUnitsCurrent';
import { buildGroupedLandTypeOptions } from '../../constants/vietnamLandTypes';
import {
  fetchOsmRoadsAroundPoint,
  type OsmRoadsAroundResult,
} from '../../utils/osmRoadGeometry';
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
import { ParcelMapAndSegmentCard } from './ParcelMapAndSegmentCard';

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

const NO_GPS_INFO_MESSAGE =
  'Ảnh chưa có thông tin GPS. Bạn vẫn có thể tra cứu bằng cách chọn địa bàn hoặc nhập tên đường bên dưới.';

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

  // Optional Admin-configured Market Survey source website URLs
  const [marketSurveySourceUrls, setMarketSurveySourceUrls] = useState<string[]>([]);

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

  // Targeted Firestore query results for datasets > 500 rows
  const [targetedRecords, setTargetedRecords] = useState<{
    statePriceRecords: StateLandPriceRecord[];
    ecovisRecords: EcovisRecord[];
    marketListings: MarketListingRecord[];
  } | null>(null);
  const [runningTargetedQuery, setRunningTargetedQuery] = useState(false);
  const [targetedQueryError, setTargetedQueryError] = useState<string | null>(null);

  // Expandable nearby rows toggle per pillar
  const [expandStateNearby, setExpandStateNearby] = useState(false);
  const [expandEcovisNearby, setExpandEcovisNearby] = useState(false);

  useEffect(() => {
    return () => {
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
      }
    };
  }, []);

  useEffect(() => {
    let active = true;
    void fetchMarketSurveySourceUrls().then((urls) => {
      if (active) setMarketSurveySourceUrls(urls);
    });
    void fetchVerifiedSegmentAnchorsWithStatus().then((res) => {
      if (active) setVerifiedSegmentAnchors(res.anchors);
    });
    return () => {
      active = false;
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

  // Full official Khánh Hòa pre-01/07/2025 ward/commune/township list filtered by selected district
  const wardOptions = useMemo(
    () => getKhanhHoaWardsForDistrictPre2025(districtCity),
    [districtCity]
  );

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

    const bridge = resolveCurrentUnitToLegacyBridge(trimmed);
    if (!bridge) return;

    if (!bridge.hasKhanhHoaLegacyMapping || !bridge.legacyDistrict) {
      // Không suy đoán sang địa bàn Khánh Hòa cũ đối với đơn vị hình thành từ Ninh Thuận cũ
      setDistrictCity('');
      setWardCommune('');
      setStreetName('');
      return;
    }

    setDistrictCity(bridge.legacyDistrict);
    if (
      wardCommune.trim() &&
      !bridge.legacyWards.some((w) => matchesLocationLabel(w, wardCommune))
    ) {
      setWardCommune('');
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
    setDistrictCity(nextDistrict);
    const trimmedNext = nextDistrict.trim();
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
    setWardCommune(nextWard);
    const trimmedWard = nextWard.trim();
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

      if (overwriteExisting) {
        setCurrentAdminUnit(resolvedCurrentUnitName || '');
        setDistrictCity(reconciled.districtCity || '');
        setWardCommune(reconciled.wardCommune || '');
        setStreetName(reconciled.streetName || '');
      } else {
        if (resolvedCurrentUnitName) {
          setCurrentAdminUnit((prev) => prev || resolvedCurrentUnitName);
        }
        if (reconciled.districtCity) setDistrictCity((prev) => prev || reconciled.districtCity);
        if (reconciled.wardCommune) setWardCommune((prev) => prev || reconciled.wardCommune);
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

    const runId = ++photoRunIdRef.current;
    latestOcrRef.current = null;
    latestReverseGeoRef.current = null;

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
    setExpandStateNearby(false);
    setExpandEcovisNearby(false);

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
        const gps = await exifr.gps(file).catch(() => null);
        if (gps && isValidCoordinatePair(gps.latitude, gps.longitude)) {
          exifLat = Number(gps.latitude.toFixed(6));
          exifLng = Number(gps.longitude.toFixed(6));
        }
        const meta = await exifr
          .parse(file, ['DateTimeOriginal', 'CreateDate', 'ModifyDate', 'Make', 'Model'])
          .catch(() => null);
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

  const hasAnyActiveInput =
    isValidCoordinatePair(parsedLat, parsedLng) ||
    Boolean(
      currentAdminUnit.trim() ||
        districtCity.trim() ||
        wardCommune.trim() ||
        streetName.trim()
    );

  // Fetch free OpenStreetMap road geometry whenever a valid GPS point is active
  useEffect(() => {
    if (!isValidCoordinatePair(parsedLat, parsedLng)) {
      setOsmRoadsResult(null);
      setLoadingOsmRoads(false);
      return;
    }

    const controller = new AbortController();
    let active = true;
    const timer = window.setTimeout(async () => {
      setLoadingOsmRoads(true);
      try {
        const res = await fetchOsmRoadsAroundPoint(parsedLat!, parsedLng!, 850, {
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
  }, [parsedLat, parsedLng]);

  // Verified road-segment spatial matcher (only auto-concludes on Admin-verified segments)
  const coordinateSegmentMatch = useMemo(() => {
    if (!isValidCoordinatePair(parsedLat, parsedLng)) return null;
    return matchCoordinateToPriceSegments({
      latitude: parsedLat!,
      longitude: parsedLng!,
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
    parsedLat,
    parsedLng,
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

  const effectiveCoordSource: 'exif' | 'ocr' | 'manual' =
    activeCoordSource === 'exif'
      ? 'exif'
      : activeCoordSource === 'ocr'
      ? 'ocr'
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
          latitude: parsedLat,
          longitude: parsedLng,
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
      parsedLat,
      parsedLng,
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
        latitude: parsedLat,
        longitude: parsedLng,
        radiusMeters,
        currentUnitName: currentAdminUnit,
        legacyDistrict: districtCity,
        legacyWard: wardCommune,
        legacyWardCandidates: effectiveLegacyWardCandidates,
        streetName,
        addressText: ocrResult?.address.rawAddress || syncedReverseGeo?.displayName || '',
        configuredSourceUrls: marketSurveySourceUrls,
      }),
    [
      effectiveMarketListings,
      parsedLat,
      parsedLng,
      radiusMeters,
      currentAdminUnit,
      districtCity,
      wardCommune,
      effectiveLegacyWardCandidates,
      streetName,
      ocrResult,
      syncedReverseGeo,
      marketSurveySourceUrls,
    ]
  );

  const handleResetLookup = () => {
    photoRunIdRef.current += 1;
    latestOcrRef.current = null;
    latestReverseGeoRef.current = null;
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
    setShowAdvancedFilters(false);
    setTargetedRecords(null);
    setTargetedQueryError(null);
    setExpandStateNearby(false);
    setExpandEcovisNearby(false);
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
            accept="image/*"
            onChange={(e) => void handlePhotoSelected(e)}
            className="hidden"
          />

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
              <span>{photo ? 'Chọn ảnh chụp vị trí đất khác' : 'Tải lên ảnh chụp vị trí đất'}</span>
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
                                    ? 'Tọa độ OCR chỉ mới khớp trên 1 lượt quét (chưa có đồng thuận nhiều pass) — cần kiểm tra và xác nhận thủ công.'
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

                {!ocrRunning &&
                  !ocrErrorMessage &&
                  photo.latitude === null &&
                  (!ocrResult || (!ocrResult.hasCoordinates && !ocrResult.hasAddress)) && (
                    <div className="text-xs text-[#4B5563] leading-relaxed">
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
                  onChange={(nextStreet) => {
                    setStreetName(nextStreet);
                    if (
                      selectedRoadSegment &&
                      selectedRoadSegment.streetName !== nextStreet
                    ) {
                      setSelectedRoadSegment(null);
                    }
                  }}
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

      {/* STEP 2: Three Independent Land Price Pillars */}
      {hasAnyActiveInput && (
        <div className="space-y-4">
          {/* Interactive OpenStreetMap Parcel Location + User-Selectable Road-Segment Price Comparison */}
          {isValidCoordinatePair(parsedLat, parsedLng) && (
            <ParcelMapAndSegmentCard
              latitude={parsedLat!}
              longitude={parsedLng!}
              coordSource={effectiveCoordSource}
              currentUnitName={currentAdminUnit}
              districtCity={districtCity}
              wardCommune={wardCommune}
              ocrStreetName={ocrResult?.address.streetName ?? null}
              selectedLandType={landType}
              loadingOsm={loadingOsmRoads}
              osmResult={osmRoadsResult}
              segmentMatch={coordinateSegmentMatch}
              selectedSegmentKey={selectedRoadSegment?.segmentKey ?? null}
              onSelectSegment={handleSelectRoadSegment}
            />
          )}

          {/* Missing-GPS dataset honest explanation notice */}
          {lookupResult.hasQueryCoords &&
            effectiveStateRecords.length + effectiveEcovisRecords.length > 0 &&
            lookupResult.statePrice.datasetSpatialCount === 0 &&
            lookupResult.ecovis.datasetSpatialCount === 0 && (
              <div className="rounded-md border border-[#D4E4DC] bg-[#F2F8F5] px-4 py-3 text-[13px] text-[#174632] flex items-start gap-2.5">
                <Info className="h-4 w-4 shrink-0 mt-0.5 text-[#0B5D3F]" />
                <span>
                  Dữ liệu Nhà nước và ECOVIS hiện hành được lập theo tuyến đường &amp; địa bàn hành chính (chưa có tọa độ GPS cho từng tuyến). Hệ thống đang đối chiếu theo địa bàn đã xác định từ tọa độ GPS của ảnh.
                </span>
              </div>
            )}

          {/* 3-Pillar Top Summary Strip */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
            {/* Summary 1: State Price */}
            <div className="banking-card p-4">
              <div className="flex items-center justify-between gap-2 text-xs font-semibold text-[#09a463]">
                <span className="inline-flex items-center gap-1.5">
                  <Landmark className="h-3.5 w-3.5" />
                  1. GIÁ ĐẤT NHÀ NƯỚC
                </span>
                <span className="font-mono text-[#6B7280]">
                  {lookupResult.statePrice.exactMatches.length > 0
                    ? `${lookupResult.statePrice.exactMatches.length} đúng vị trí`
                    : `${lookupResult.statePrice.nearbyMatches.length} lân cận`}
                </span>
              </div>
              <div className="mt-2 banking-figure text-lg font-bold text-[#1F2429]">
                {lookupResult.statePrice.exactMatches.length > 0
                  ? formatPriceRange(
                      lookupResult.statePrice.exactStats.min,
                      lookupResult.statePrice.exactStats.max
                    )
                  : lookupResult.statePrice.nearbyMatches.length > 0
                  ? formatPriceRange(
                      lookupResult.statePrice.nearbyStats.min,
                      lookupResult.statePrice.nearbyStats.max
                    )
                  : 'Chưa có dữ liệu khớp'}
              </div>
              <div className="mt-1 text-xs text-[#6B7280] truncate">
                {activeStateMeta ? 'Bảng giá đất Nhà nước' : 'Chưa có dữ liệu Nhà nước'}
              </div>
            </div>

            {/* Summary 2: ECOVIS */}
            <div className="banking-card p-4">
              <div className="flex items-center justify-between gap-2 text-xs font-semibold text-[#0B5D3F]">
                <span className="inline-flex items-center gap-1.5">
                  <Building2 className="h-3.5 w-3.5" />
                  2. GIÁ ĐẤT ECOVIS
                </span>
                <span className="font-mono text-[#6B7280]">
                  {lookupResult.ecovis.exactMatches.length > 0
                    ? `${lookupResult.ecovis.exactMatches.length} đúng vị trí`
                    : `${lookupResult.ecovis.nearbyMatches.length} lân cận`}
                </span>
              </div>
              <div className="mt-2 banking-figure text-lg font-bold text-[#1F2429]">
                {lookupResult.ecovis.exactMatches.length > 0
                  ? formatPriceRange(
                      lookupResult.ecovis.exactStats.min,
                      lookupResult.ecovis.exactStats.max
                    )
                  : lookupResult.ecovis.nearbyMatches.length > 0
                  ? formatPriceRange(
                      lookupResult.ecovis.nearbyStats.min,
                      lookupResult.ecovis.nearbyStats.max
                    )
                  : 'Chưa có dữ liệu khớp'}
              </div>
              <div className="mt-1 text-xs text-[#6B7280] truncate">
                {activeEcovisMeta ? 'Dữ liệu khảo sát ECOVIS' : 'Chưa có dữ liệu ECOVIS'}
              </div>
            </div>

            {/* Summary 3: Market */}
            <div className="banking-card p-4">
              <div className="flex items-center justify-between gap-2 text-xs font-semibold text-[#374151]">
                <span className="inline-flex items-center gap-1.5">
                  <Store className="h-3.5 w-3.5" />
                  3. GIÁ THAM KHẢO THỊ TRƯỜNG
                </span>
                <span className="font-mono text-[#6B7280]">
                  {marketSearchResult.hasMatches && marketSearchResult.summary
                    ? `${marketSearchResult.summary.sampleCount} tin khớp`
                    : '0 tin'}
                </span>
              </div>
              <div className="mt-2 banking-figure text-lg font-bold text-[#1F2429]">
                {marketSearchResult.hasMatches && marketSearchResult.summary
                  ? marketSearchResult.summary.minUnitPrice !== null &&
                    marketSearchResult.summary.maxUnitPrice !== null
                    ? formatPriceRange(
                        marketSearchResult.summary.minUnitPrice,
                        marketSearchResult.summary.maxUnitPrice
                      )
                    : formatPriceRange(
                        marketSearchResult.summary.minAskingPrice,
                        marketSearchResult.summary.maxAskingPrice
                      )
                  : 'Chưa có số liệu'}
              </div>
              <div className="mt-1 text-xs text-[#6B7280] truncate">
                {marketSearchResult.hasMatches && marketSearchResult.summary
                  ? marketSearchResult.summary.medianUnitPrice !== null
                    ? `Trung vị: ${formatCurrencyVnd(marketSearchResult.summary.medianUnitPrice)}/m² (giá rao bán)`
                    : 'Giá rao bán, không phải giá giao dịch thành công'
                  : EMPTY_MARKET_SURVEY_MESSAGE}
              </div>
            </div>
          </div>

          {/* DETAILED PILLAR 1: STATE LAND PRICE */}
          <section className="banking-card overflow-hidden">
            <div className="px-4 py-3.5 sm:px-5 border-b border-[#E2E5E9] flex flex-wrap items-center justify-between gap-2 bg-white">
              <div className="flex items-center gap-2">
                <Landmark className="h-4 w-4 text-[#09a463]" />
                <h3 className="text-[15px] font-semibold text-[#1F2429]">
                  Bảng giá đất Nhà nước
                </h3>
              </div>
            </div>

            <div className="p-4 sm:p-5 space-y-3">
              {lookupResult.statePrice.exactMatches.length > 0 ? (
                <div className="space-y-2.5">
                  <div className="text-xs font-semibold uppercase tracking-wide text-[#0B5D3F]">
                    Khớp đúng vị trí ({lookupResult.statePrice.exactMatches.length} bản ghi)
                  </div>
                  <div className="divide-y divide-[#E2E5E9] rounded-md border border-[#E2E5E9]">
                    {lookupResult.statePrice.exactMatches.slice(0, 12).map((item) => (
                      <StatePriceRow key={item.record.id} item={item} />
                    ))}
                  </div>
                </div>
              ) : (
                <div className="text-[13px] text-[#4B5563]">
                  {lookupResult.statePrice.missingDataReason ||
                    'Chưa có bản ghi Bảng giá đất Nhà nước khớp đúng vị trí này.'}
                </div>
              )}

              {lookupResult.statePrice.nearbyMatches.length > 0 && (
                <div className="pt-2 border-t border-[#E2E5E9]">
                  <button
                    type="button"
                    onClick={() => setExpandStateNearby((prev) => !prev)}
                    className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-[#09a463] hover:underline cursor-pointer"
                  >
                    {expandStateNearby ? (
                      <ChevronUp className="h-4 w-4" />
                    ) : (
                      <ChevronDown className="h-4 w-4" />
                    )}
                    Tham chiếu khu vực lân cận ({lookupResult.statePrice.nearbyMatches.length} bản ghi)
                  </button>
                  {expandStateNearby && (
                    <div className="mt-2.5 divide-y divide-[#E2E5E9] rounded-md border border-[#E2E5E9]">
                      {lookupResult.statePrice.nearbyMatches.slice(0, 15).map((item) => (
                        <StatePriceRow key={item.record.id} item={item} />
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          </section>

          {/* DETAILED PILLAR 2: ECOVIS */}
          <section className="banking-card overflow-hidden">
            <div className="px-4 py-3.5 sm:px-5 border-b border-[#E2E5E9] flex flex-wrap items-center justify-between gap-2 bg-white">
              <div className="flex items-center gap-2">
                <Building2 className="h-4 w-4 text-[#0B5D3F]" />
                <h3 className="text-[15px] font-semibold text-[#1F2429]">
                  Giá đất khảo sát ECOVIS
                </h3>
              </div>
            </div>

            <div className="p-4 sm:p-5 space-y-3">
              {lookupResult.ecovis.exactMatches.length > 0 ? (
                <div className="space-y-2.5">
                  <div className="text-xs font-semibold uppercase tracking-wide text-[#0B5D3F]">
                    Khớp đúng vị trí ({lookupResult.ecovis.exactMatches.length} bản ghi)
                  </div>
                  <div className="divide-y divide-[#E2E5E9] rounded-md border border-[#E2E5E9]">
                    {lookupResult.ecovis.exactMatches.slice(0, 12).map((item) => (
                      <EcovisRow key={item.record.id} item={item} />
                    ))}
                  </div>
                </div>
              ) : (
                <div className="text-[13px] text-[#4B5563]">
                  {lookupResult.ecovis.missingDataReason ||
                    'Chưa có bản ghi khảo sát ECOVIS khớp đúng vị trí này.'}
                </div>
              )}

              {lookupResult.ecovis.nearbyMatches.length > 0 && (
                <div className="pt-2 border-t border-[#E2E5E9]">
                  <button
                    type="button"
                    onClick={() => setExpandEcovisNearby((prev) => !prev)}
                    className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-[#0B5D3F] hover:underline cursor-pointer"
                  >
                    {expandEcovisNearby ? (
                      <ChevronUp className="h-4 w-4" />
                    ) : (
                      <ChevronDown className="h-4 w-4" />
                    )}
                    Tham chiếu khu vực lân cận ({lookupResult.ecovis.nearbyMatches.length} bản ghi)
                  </button>
                  {expandEcovisNearby && (
                    <div className="mt-2.5 divide-y divide-[#E2E5E9] rounded-md border border-[#E2E5E9]">
                      {lookupResult.ecovis.nearbyMatches.slice(0, 15).map((item) => (
                        <EcovisRow key={item.record.id} item={item} />
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          </section>

          {/* DETAILED PILLAR 3: MARKET REFERENCE */}
          <section className="banking-card overflow-hidden">
            <div className="px-4 py-3.5 sm:px-5 border-b border-[#E2E5E9] flex flex-wrap items-center justify-between gap-2 bg-white">
              <div className="flex items-center gap-2">
                <Store className="h-4 w-4 text-[#374151]" />
                <h3 className="text-[15px] font-semibold text-[#1F2429]">
                  Giá thị trường tham khảo
                </h3>
              </div>
              <span className="text-xs text-[#6B7280]">
                {marketSearchResult.disclaimer}
              </span>
            </div>

            <div className="p-4 sm:p-5 space-y-3.5">
              {marketSearchResult.hasMatches && marketSearchResult.summary ? (
                <>
                  {/* Tổng hợp thống kê mẫu rao bán khớp vị trí */}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
                    <div className="rounded border border-[#E2E5E9] bg-[#F8F9FA] p-3">
                      <div className="text-[11px] text-[#6B7280]">Khoảng đơn giá rao bán</div>
                      <div className="mt-0.5 font-mono font-bold text-sm text-[#1F2429]">
                        {marketSearchResult.summary.minUnitPrice !== null &&
                        marketSearchResult.summary.maxUnitPrice !== null
                          ? `${formatPriceRange(
                              marketSearchResult.summary.minUnitPrice,
                              marketSearchResult.summary.maxUnitPrice
                            )} /m²`
                          : formatPriceRange(
                              marketSearchResult.summary.minAskingPrice,
                              marketSearchResult.summary.maxAskingPrice
                            )}
                      </div>
                    </div>

                    <div className="rounded border border-[#E2E5E9] bg-[#F8F9FA] p-3">
                      <div className="text-[11px] text-[#6B7280]">
                        Trung vị đơn giá ({marketSearchResult.summary.unitPriceSampleCount} mẫu đủ dữ liệu)
                      </div>
                      <div className="mt-0.5 font-mono font-bold text-sm text-[#0B5D3F]">
                        {marketSearchResult.summary.medianUnitPrice !== null
                          ? `${formatCurrencyVnd(marketSearchResult.summary.medianUnitPrice)} /m²`
                          : 'Chưa đủ dữ liệu quy đổi m²'}
                      </div>
                    </div>

                    <div className="rounded border border-[#E2E5E9] bg-[#F8F9FA] p-3">
                      <div className="text-[11px] text-[#6B7280]">Số lượng mẫu &amp; phạm vi so sánh</div>
                      <div className="mt-0.5 font-semibold text-[#1F2429]">
                        {marketSearchResult.summary.sampleCount} tin rao hợp lệ
                      </div>
                      <div className="text-[11px] text-[#4B5563]">
                        {marketSearchResult.summary.comparisonScopeLabel}
                      </div>
                    </div>
                  </div>

                  {/* Danh sách từng tin rao có địa điểm xác định và URL gốc */}
                  <div className="divide-y divide-[#E2E5E9] rounded-md border border-[#E2E5E9]">
                    {marketSearchResult.items.slice(0, 15).map((item) => (
                      <MarketComparableRow key={item.record.id} item={item} />
                    ))}
                  </div>
                </>
              ) : (
                <div className="rounded-md border border-[#E2E5E9] bg-[#F8F9FA] px-4 py-3 text-sm font-medium text-[#1F2429]">
                  {EMPTY_MARKET_SURVEY_MESSAGE}
                </div>
              )}
            </div>
          </section>
        </div>
      )}
    </div>
  );
};

const StatePriceRow: React.FC<{ item: MatchedLookupItem<StateLandPriceRecord> }> = ({ item }) => {
  const { record, distanceMeters, matchReason } = item;
  return (
    <div className="p-3.5 bg-white flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2.5">
      <div className="min-w-0 space-y-1">
        <div className="text-sm font-semibold text-[#1F2429]">
          {record.streetName !== '-' ? record.streetName : record.landType}
          {record.roadSegment ? (
            <span className="font-normal text-[#4B5563]"> · {record.roadSegment}</span>
          ) : null}
        </div>
        <div className="text-xs text-[#4B5563] flex flex-wrap gap-x-3 gap-y-0.5">
          <span>
            Địa bàn: <strong className="text-[#1F2429]">{record.wardCommune}</strong>
            {record.districtCity ? `, ${record.districtCity}` : ''}
          </span>
          <span>Loại đất: {record.landType}</span>
          <span>Vị trí: {record.position}</span>
        </div>
        {(distanceMeters !== null || matchReason) && (
          <div className="text-[11px] text-[#6B7280] flex flex-wrap gap-x-3 gap-y-0.5">
            {distanceMeters !== null && <span>Cách {formatDistanceVi(distanceMeters)}</span>}
            {matchReason && <span className="text-[#0B5D3F]">{matchReason}</span>}
          </div>
        )}
      </div>
      <div className="sm:text-right shrink-0">
        <div className="banking-figure text-base font-bold text-[#09a463]">
          {formatCurrencyVnd(record.unitPrice)}
        </div>
        <div className="text-[11px] text-[#6B7280]">{record.unit || 'đ/m²'}</div>
      </div>
    </div>
  );
};

const EcovisRow: React.FC<{ item: MatchedLookupItem<EcovisRecord> }> = ({ item }) => {
  const { record, distanceMeters, matchReason } = item;
  return (
    <div className="p-3.5 bg-white flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2.5">
      <div className="min-w-0 space-y-1">
        <div className="text-sm font-semibold text-[#1F2429]">
          {record.streetName !== '-' ? record.streetName : record.landType}
          {record.roadSegment ? (
            <span className="font-normal text-[#4B5563]"> · {record.roadSegment}</span>
          ) : null}
        </div>
        <div className="text-xs text-[#4B5563] flex flex-wrap gap-x-3 gap-y-0.5">
          <span>
            Địa bàn: <strong className="text-[#1F2429]">{record.wardCommune || 'Toàn địa bàn'}</strong>
            {record.districtCity ? `, ${record.districtCity}` : ''}
          </span>
          <span>Loại đất: {record.landType}</span>
          <span>Vị trí: {record.position}</span>
        </div>
        {(distanceMeters !== null || matchReason) && (
          <div className="text-[11px] text-[#6B7280] flex flex-wrap gap-x-3 gap-y-0.5">
            {distanceMeters !== null && <span>Cách {formatDistanceVi(distanceMeters)}</span>}
            {matchReason && <span className="text-[#0B5D3F]">{matchReason}</span>}
          </div>
        )}
      </div>
      <div className="sm:text-right shrink-0">
        <div className="banking-figure text-base font-bold text-[#0B5D3F]">
          {formatCurrencyVnd(record.surveyUnitPrice)}
        </div>
        <div className="text-[11px] text-[#6B7280]">{record.unit || 'đ/m²'}</div>
      </div>
    </div>
  );
};

const MarketComparableRow: React.FC<{ item: MarketSurveyComparableItem }> = ({ item }) => {
  const safeUrl = sanitizeExternalUrl(item.sourceUrl);
  return (
    <div className="p-3.5 bg-white flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2.5">
      <div className="min-w-0 space-y-1">
        <div className="text-sm font-semibold text-[#1F2429] flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span>{item.locationLabel}</span>
          {safeUrl && (
            <a
              href={safeUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-0.5 text-xs font-medium text-[#09a463] hover:underline whitespace-nowrap"
            >
              (Nguồn)
              <ExternalLink className="h-3 w-3" />
            </a>
          )}
        </div>
        <div className="text-xs text-[#4B5563] flex flex-wrap gap-x-3 gap-y-0.5">
          {item.askingPriceVnd !== null && (
            <span>
              Giá rao bán: <strong className="text-[#1F2429]">{formatCurrencyVnd(item.askingPriceVnd)}</strong>
            </span>
          )}
          {item.areaSqm !== null && (
            <span>Diện tích: {item.areaSqm.toLocaleString('vi-VN')} m²</span>
          )}
          {item.distanceMeters !== null && (
            <span className="text-[#0B5D3F] font-medium">
              Khoảng cách: {formatDistanceVi(item.distanceMeters)}
            </span>
          )}
        </div>
        <div className="text-[11px] text-[#6B7280] flex flex-wrap gap-x-3 gap-y-0.5">
          {item.postedDate && <span>Ngày đăng tin: {item.postedDate}</span>}
          {item.discoveredDate && (
            <span>Cập nhật hệ thống: {formatDateTimeVi(item.discoveredDate)}</span>
          )}
          {item.matchedSameStreet && (
            <span className="text-[#0B5D3F]">Cùng tuyến đường</span>
          )}
        </div>
      </div>
      <div className="sm:text-right shrink-0">
        <div className="banking-figure text-base font-bold text-[#1F2429]">
          {item.unitPricePerSqm !== null
            ? formatCurrencyVnd(item.unitPricePerSqm)
            : item.askingPriceVnd !== null
            ? formatCurrencyVnd(item.askingPriceVnd)
            : '—'}
        </div>
        <div className="text-[11px] text-[#6B7280]">
          {item.unitPricePerSqm !== null ? 'đồng/m² (Giá rao bán)' : 'Tổng giá rao bán'}
        </div>
      </div>
    </div>
  );
};
