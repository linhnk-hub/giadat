import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import exifr from 'exifr';
import {
  AlertCircle,
  AlertTriangle,
  Building2,
  Camera,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  FileSearch,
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
  EMPTY_MARKET_DATA_MESSAGE,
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
  reconcileLocationForLookup,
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
import { buildGroupedLandTypeOptions } from '../../constants/vietnamLandTypes';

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

function parseNumericCoord(val: string): number | null {
  const trimmed = val.trim().replace(',', '.');
  if (!trimmed) return null;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : null;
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
    activeMarketMeta,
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
  const [activeCoordSource, setActiveCoordSource] = useState<'exif' | 'ocr' | null>(null);
  const [ocrConfirmed, setOcrConfirmed] = useState(false);

  // Reverse geocoding state (browser-only Nominatim)
  const [geocoding, setGeocoding] = useState(false);
  const [reverseGeo, setReverseGeo] = useState<ReverseGeocodeResult | null>(null);

  // Optional Admin-configured Market Survey source website URLs
  const [marketSurveySourceUrls, setMarketSurveySourceUrls] = useState<string[]>([]);

  // Query inputs (auto-populated from EXIF + reverse geocoding, editable by user)
  const [latInput, setLatInput] = useState('');
  const [lngInput, setLngInput] = useState('');
  const [districtCity, setDistrictCity] = useState('');
  const [wardCommune, setWardCommune] = useState('');
  const [streetName, setStreetName] = useState('');
  const [landType, setLandType] = useState('');
  const [radiusMeters, setRadiusMeters] = useState(1000);
  const [showAdvancedFilters, setShowAdvancedFilters] = useState(true);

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
  const [expandMarketNearby, setExpandMarketNearby] = useState(false);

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
    if (!selectedWard) return recordsForDistrict;
    return recordsForDistrict.filter((r) => matchesLocationLabel(selectedWard, r.wardCommune));
  }, [recordsForDistrict, wardCommune]);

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

  const handleDistrictChange = (nextDistrict: string) => {
    setDistrictCity(nextDistrict);
    const trimmedNext = nextDistrict.trim();
    if (trimmedNext && nextDistrict !== districtCity) {
      const canonicalDistrict = findKhanhHoaDistrictPre2025(trimmedNext);
      if (canonicalDistrict) {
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

      if (overwriteExisting) {
        if (reconciled.districtCity) setDistrictCity(reconciled.districtCity);
        if (reconciled.wardCommune) setWardCommune(reconciled.wardCommune);
        if (reconciled.streetName) setStreetName(reconciled.streetName);
      } else {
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
        if (geo.available) {
          applyReconciledLocationToForm(
            latestOcrRef.current,
            geo,
            Boolean(options?.overwriteAddress)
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
      void runReverseGeocode(ocrResult.latitude, ocrResult.longitude, {
        overwriteAddress: !ocrResult.hasAddress,
      });
    }

    if (ocrResult.hasAddress) {
      applyReconciledLocationToForm(ocrResult, latestReverseGeoRef.current, true);
    }

    setOcrConfirmed(true);
    setShowAdvancedFilters(true);
    window.setTimeout(() => {
      locationSectionRef.current?.scrollIntoView({
        behavior: 'smooth',
        block: 'nearest',
      });
    }, 80);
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
    setOcrResult(null);
    setOcrErrorMessage(null);
    setOcrConfirmed(false);
    setActiveCoordSource(null);
    setOcrRunning(true);
    setOcrProgress({ stage: 'Đang chuẩn bị nhận diện chữ trên ảnh...', progress: 5 });
    setExpandStateNearby(false);
    setExpandEcovisNearby(false);
    setExpandMarketNearby(false);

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
        // Clear previous address fields so new GPS reverse geocode populates fresh location
        setDistrictCity('');
        setWardCommune('');
        setStreetName('');
        setShowAdvancedFilters(true);
        void runReverseGeocode(exifLat, exifLng, { runId });
      } else {
        setLatInput('');
        setLngInput('');
        setDistrictCity('');
        setWardCommune('');
        setStreetName('');
        setShowAdvancedFilters(true);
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

    const hasReliableOcrCoords =
      parsed.hasCoordinates &&
      parsed.latitude !== null &&
      parsed.longitude !== null &&
      (parsed.coordinateConfidence === 'high' || parsed.coordinateConfidence === 'medium');

    // Auto-fill reliable OCR coordinates when photo has no EXIF GPS and reverse-geocode immediately
    if (exifLat === null && hasReliableOcrCoords && parsed.latitude !== null && parsed.longitude !== null) {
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

    // If neither EXIF nor OCR found anything usable, gently guide user to manual selection
    if (exifLat === null && !parsed.hasCoordinates && !parsed.hasAddress) {
      window.setTimeout(() => {
        locationSectionRef.current?.scrollIntoView({
          behavior: 'smooth',
          block: 'nearest',
        });
      }, 120);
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
    Boolean(districtCity.trim() || wardCommune.trim() || streetName.trim());

  const lookupResult = useMemo(
    () =>
      runUnifiedLandPriceLookup({
        query: {
          latitude: parsedLat,
          longitude: parsedLng,
          districtCity,
          wardCommune,
          streetName,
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
      streetName,
      landType,
      radiusMeters,
      effectiveStateRecords,
      effectiveEcovisRecords,
      effectiveMarketListings,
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
    setLatInput('');
    setLngInput('');
    setDistrictCity('');
    setWardCommune('');
    setStreetName('');
    setLandType('');
    setTargetedRecords(null);
    setTargetedQueryError(null);
    setExpandStateNearby(false);
    setExpandEcovisNearby(false);
    setExpandMarketNearby(false);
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
          <Loader2 className="h-4 w-4 animate-spin text-[#9D1D26] shrink-0" />
          <span>Đang tải dữ liệu giá đất chính thức từ Cloud Firestore...</span>
        </div>
      )}

      {serverDatasetStatus === 'offline' && (
        <div
          role="alert"
          className="rounded-md border border-[#E8B8BC] bg-[#FDF2F3] px-4 py-3.5 text-sm text-[#641016] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3"
        >
          <div className="flex items-start gap-2.5">
            <AlertCircle className="h-4 w-4 text-[#9D1D26] shrink-0 mt-0.5" />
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
            Kho dữ liệu Cloud Firestore hiện chưa có phiên bản giá đất nào được kích hoạt. Khi Quản trị viên nạp và kích hoạt dữ liệu chính thức, kết quả sẽ hiển thị ngay tại đây.
          </div>
        </div>
      )}

      {/* STEP 1: GeoSnapCam Photo Upload & GPS Extraction */}
      <section className="banking-card overflow-visible">
        <div className="px-4 py-3.5 sm:px-5 sm:py-4 border-b border-[#E2E5E9] flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-[#FDF2F3] border border-[#E8B8BC] text-[#9D1D26]">
              <Camera className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h2 className="text-[15px] font-semibold text-[#1F2429]">
                1. Chụp hoặc tải ảnh GeoSnapCam có GPS
              </h2>
              <p className="text-xs text-[#6B7280]">
                Ảnh được đọc GPS EXIF và nhận diện chữ (OCR) trực tiếp trên trình duyệt, không tải ảnh lên máy chủ.
              </p>
            </div>
          </div>

          {(photo || hasAnyActiveInput) && (
            <button
              type="button"
              onClick={handleResetLookup}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-[#4B5563] hover:text-[#9D1D26] px-2.5 py-2 rounded-md border border-[#E2E5E9] bg-white cursor-pointer shrink-0"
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
              <span>{photo ? 'Chọn ảnh GeoSnapCam khác' : 'Tải ảnh GeoSnapCam từ máy'}</span>
            </button>

            <button
              type="button"
              onClick={() => setShowAdvancedFilters((prev) => !prev)}
              className="banking-btn-secondary w-full !min-h-[48px]"
            >
              <Search className="h-4 w-4" />
              <span>
                {showAdvancedFilters
                  ? 'Thu gọn nhập địa chỉ / tọa độ'
                  : 'Hoặc nhập địa chỉ / tọa độ thủ công'}
              </span>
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
                          className="inline-flex items-center gap-1 font-medium text-[#9D1D26] hover:underline"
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
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-[#9D1D26] shrink-0" />
                      <span>
                        {ocrProgress?.stage || 'Đang nhận diện chữ trên ảnh...'}
                        {ocrProgress && ocrProgress.progress > 0 ? ` (${ocrProgress.progress}%)` : ''}
                      </span>
                    </div>
                    <div className="h-1.5 w-full rounded bg-[#E5E7EB] overflow-hidden">
                      <div
                        className="h-full bg-[#9D1D26] transition-all duration-200"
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
                        {ocrConfirmed && (
                          <span className="inline-flex items-center gap-0.5 text-[#0B5D3F] font-medium">
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            Đã áp dụng tự động
                          </span>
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
                            className="inline-flex items-center gap-1 font-medium text-[#9D1D26] hover:underline"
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
                              <span className="text-[#6B7280]">LAT: </span>
                              <span className="font-semibold text-[#1F2429]">
                                {ocrResult.latitude.toFixed(6)}
                              </span>
                            </div>
                            <div className="rounded bg-[#F8F9FA] border border-[#E2E5E9] px-2.5 py-1">
                              <span className="text-[#6B7280]">LON: </span>
                              <span className="font-semibold text-[#1F2429]">
                                {ocrResult.longitude.toFixed(6)}
                              </span>
                            </div>
                          </div>
                        )}
                      {ocrResult.hasCoordinates && ocrResult.coordinateConfidence === 'low' && (
                        <div className="rounded border border-[#E5D3A8] bg-[#FFFBEB] px-2.5 py-1.5 text-[11px] text-[#784A0A] flex items-start gap-1.5">
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5 text-[#B45309]" />
                          <span>
                            Tọa độ OCR có độ tin cậy thấp nên hệ thống chưa tự động áp dụng. Vui lòng kiểm tra lại và bấm xác nhận hoặc chỉnh sửa thủ công bên dưới.
                          </span>
                        </div>
                      )}
                      {ocrResult.hasAddress && !ocrResult.address.matchedCatalog && (
                        <div className="rounded border border-[#E5D3A8] bg-[#FFFBEB] px-2.5 py-1.5 text-[11px] text-[#784A0A] flex items-start gap-1.5">
                          <Info className="h-3.5 w-3.5 shrink-0 mt-0.5 text-[#B45309]" />
                          <span>
                            Địa chỉ OCR chưa khớp địa bàn Khánh Hòa (trước 01/07/2025) nên hệ thống không tự chọn sai địa bàn. Bạn có thể chọn hoặc nhập thủ công bên dưới.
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
                            ? 'Áp dụng lại kết quả OCR'
                            : 'Xác nhận sử dụng kết quả OCR'
                          : 'Áp dụng lại địa chỉ OCR'}
                      </button>

                      {photo.latitude !== null &&
                        photo.longitude !== null &&
                        activeCoordSource === 'ocr' && (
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
                    districtCity.trim() ||
                    wardCommune.trim() ||
                    streetName.trim()) && (
                    <div className="rounded border border-[#E2E5E9] bg-white px-3 py-2.5 space-y-1.5 text-xs">
                      <div className="font-semibold text-[#1F2429]">
                        Thông tin đã nhận diện &amp; điền tự động (có thể chỉnh sửa bên dưới):
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 text-[#1F2429]">
                        <div className="sm:col-span-2">
                          <span className="text-[#6B7280]">Địa chỉ nhận diện: </span>
                          <span className="font-medium">
                            {ocrResult?.address.rawAddress ||
                              reverseGeo?.displayName ||
                              ([streetName, wardCommune, districtCity].filter(Boolean).join(', ') ||
                                'Chưa nhận diện được')}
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
                        <div>
                          <span className="text-[#6B7280]">Huyện / Thị xã / TP: </span>
                          <span className="font-medium">
                            {districtCity.trim() || 'Chưa xác định (chọn bên dưới)'}
                          </span>
                        </div>
                        <div>
                          <span className="text-[#6B7280]">Xã / Phường / Thị trấn: </span>
                          <span className="font-medium">
                            {wardCommune.trim() || 'Chưa xác định (chọn bên dưới)'}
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
                          ? 'border-[#E8B8BC] bg-[#FDF2F3] text-[#641016]'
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
                                ? 'text-[#9D1D26]'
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

                {!geocoding && reverseGeo?.available && (
                  <div className="text-xs text-[#1F2429] bg-white border border-[#E2E5E9] rounded px-2.5 py-2">
                    <span className="font-semibold text-[#0B5D3F]">Vị trí gợi ý từ GPS: </span>
                    <span>{reverseGeo.displayName}</span>
                  </div>
                )}

                {!geocoding && reverseGeo && !reverseGeo.available && (
                  <div className="text-xs text-[#784A0A]">{reverseGeo.note}</div>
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
            <div className="rounded-md border border-[#E8B8BC] bg-[#FDF2F3] px-3.5 py-2.5 text-[13px] text-[#641016] flex items-start gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-[#9D1D26]" />
              <span>{coordValidation.message}</span>
            </div>
          )}

          {/* Location Confirmation / Manual Input Panel */}
          {(showAdvancedFilters || photo !== null || hasAnyActiveInput) && (
            <div
              ref={locationSectionRef}
              className="pt-3 border-t border-[#E2E5E9] space-y-3 scroll-mt-20"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-[13px] font-semibold text-[#1F2429]">
                  Xác nhận địa bàn &amp; tuyến đường tra cứu (trước sáp nhập 01/07/2025)
                </h3>
                {isValidCoordinatePair(parsedLat, parsedLng) && !geocoding && (
                  <button
                    type="button"
                    onClick={() => void runReverseGeocode(parsedLat!, parsedLng!)}
                    className="text-xs font-medium text-[#0B5D3F] hover:underline cursor-pointer"
                  >
                    Định danh lại từ GPS
                  </button>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                <SearchableSelect
                  id="lookup-district"
                  label="Huyện / Thị xã / TP"
                  value={districtCity}
                  options={districtOptions}
                  placeholder="Chọn hoặc tìm Huyện / TP..."
                  onChange={handleDistrictChange}
                />

                <SearchableSelect
                  id="lookup-ward"
                  label="Xã / Phường / Thị trấn"
                  value={wardCommune}
                  options={wardOptions}
                  placeholder="Chọn hoặc tìm Xã / Phường..."
                  emptyOptionsHint={
                    districtCity.trim()
                      ? 'Không có danh sách Xã/Phường cho địa bàn này — bạn có thể nhập thủ công.'
                      : 'Chưa có danh sách Xã/Phường — bạn có thể nhập thủ công.'
                  }
                  onChange={handleWardChange}
                />

                <SearchableSelect
                  id="lookup-street"
                  label="Tên đường / Tuyến đường"
                  value={streetName}
                  options={streetOptions}
                  placeholder="Chọn hoặc tìm tên đường..."
                  emptyOptionsHint="Không có tuyến đường tương ứng trong danh sách — bạn có thể nhập thủ công."
                  onChange={setStreetName}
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

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label htmlFor="lookup-lat" className="banking-label">
                    Vĩ độ (Latitude · tùy chọn)
                  </label>
                  <input
                    id="lookup-lat"
                    inputMode="decimal"
                    value={latInput}
                    onChange={(e) => setLatInput(e.target.value)}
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
                    onChange={(e) => setLngInput(e.target.value)}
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
        <div className="rounded-md border border-[#E8B8BC] bg-[#FDF2F3] px-4 py-3 text-[13px] text-[#641016]">
          {targetedQueryError}
        </div>
      )}

      {/* STEP 2: Three Independent Land Price Pillars */}
      {!hasAnyActiveInput ? (
        <section className="banking-card p-6 sm:p-8 text-center">
          <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-md bg-[#F6F7F8] border border-[#E2E5E9] text-[#4B5563]">
            <FileSearch className="h-5 w-5" />
          </div>
          <h2 className="mt-3 text-[15px] font-semibold text-[#1F2429]">
            Sẵn sàng tra cứu giá đất Khánh Hòa
          </h2>
          <p className="mt-1.5 text-[13px] leading-relaxed text-[#6B7280] max-w-lg mx-auto">
            Tải ảnh chụp từ GeoSnapCam (có tọa độ GPS EXIF) hoặc nhập Huyện / Xã / Tên tuyến đường để đối chiếu độc lập 3 nhóm giá: Giá đất Nhà nước, Giá ECOVIS và Giá tham khảo thị trường.
          </p>
          <div className="mt-4 pt-4 border-t border-[#E2E5E9] grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs text-[#4B5563] max-w-2xl mx-auto">
            <div className="rounded border border-[#E2E5E9] bg-[#F8F9FA] px-3 py-2">
              <div className="font-semibold text-[#1F2429]">Bảng giá Nhà nước</div>
              <div className="mt-0.5 font-mono">
                {activeStateMeta
                  ? `${activeStateMeta.rowCount.toLocaleString('vi-VN')} bản ghi`
                  : 'Chưa nạp dữ liệu'}
              </div>
            </div>
            <div className="rounded border border-[#E2E5E9] bg-[#F8F9FA] px-3 py-2">
              <div className="font-semibold text-[#1F2429]">Khảo sát ECOVIS</div>
              <div className="mt-0.5 font-mono">
                {activeEcovisMeta
                  ? `${activeEcovisMeta.rowCount.toLocaleString('vi-VN')} bản ghi`
                  : 'Chưa nạp dữ liệu'}
              </div>
            </div>
            <div className="rounded border border-[#E2E5E9] bg-[#F8F9FA] px-3 py-2">
              <div className="font-semibold text-[#1F2429]">Tham khảo thị trường</div>
              <div className="mt-0.5 font-mono">
                {activeMarketMeta
                  ? `${activeMarketMeta.rowCount.toLocaleString('vi-VN')} tin rao`
                  : 'Chưa có số liệu'}
              </div>
            </div>
          </div>
        </section>
      ) : (
        <div className="space-y-4">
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
              <div className="flex items-center justify-between gap-2 text-xs font-semibold text-[#9D1D26]">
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
                {activeStateMeta
                  ? `${activeStateMeta.sourceDocumentName} (${activeStateMeta.effectiveDate})`
                  : 'Chưa có phiên bản Nhà nước'}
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
                {activeEcovisMeta
                  ? `${activeEcovisMeta.sourceDocumentName} (${activeEcovisMeta.effectiveDate})`
                  : 'Chưa có phiên bản ECOVIS'}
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
                  {lookupResult.market.exactMatches.length > 0
                    ? `${lookupResult.market.exactMatches.length} đúng vị trí`
                    : `${lookupResult.market.nearbyMatches.length} lân cận`}
                </span>
              </div>
              <div className="mt-2 banking-figure text-lg font-bold text-[#1F2429]">
                {lookupResult.market.exactMatches.length > 0
                  ? formatPriceRange(
                      lookupResult.market.exactStats.min,
                      lookupResult.market.exactStats.max
                    )
                  : lookupResult.market.nearbyMatches.length > 0
                  ? formatPriceRange(
                      lookupResult.market.nearbyStats.min,
                      lookupResult.market.nearbyStats.max
                    )
                  : 'Chưa có số liệu'}
              </div>
              <div className="mt-1 text-xs text-[#6B7280] truncate">
                {lookupResult.market.exactMatches.length > 0 ||
                lookupResult.market.nearbyMatches.length > 0
                  ? 'Giá rao bán tham khảo (không phải giao dịch thành công)'
                  : EMPTY_MARKET_DATA_MESSAGE}
              </div>
            </div>
          </div>

          {/* DETAILED PILLAR 1: STATE LAND PRICE */}
          <section className="banking-card overflow-hidden">
            <div className="px-4 py-3.5 sm:px-5 border-b border-[#E2E5E9] flex flex-wrap items-center justify-between gap-2 bg-white">
              <div className="flex items-center gap-2">
                <Landmark className="h-4 w-4 text-[#9D1D26]" />
                <h3 className="text-[15px] font-semibold text-[#1F2429]">
                  Bảng giá đất Nhà nước
                </h3>
              </div>
              {activeStateMeta && (
                <span className="text-xs text-[#6B7280]">
                  Nguồn: <strong className="text-[#1F2429]">{activeStateMeta.sourceDocumentName}</strong> · Hiệu lực: {activeStateMeta.effectiveDate}
                </span>
              )}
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
                    className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-[#9D1D26] hover:underline cursor-pointer"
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
              {activeEcovisMeta && (
                <span className="text-xs text-[#6B7280]">
                  Nguồn: <strong className="text-[#1F2429]">{activeEcovisMeta.sourceDocumentName}</strong> · Ngày: {activeEcovisMeta.effectiveDate}
                </span>
              )}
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
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[#6B7280]">
                <span>
                  Chỉ mang tính chất tham khảo · Giá rao bán, không phải giá giao dịch thành công
                </span>
                {marketSurveySourceUrls.map((url, idx) => {
                  let hostLabel = url;
                  try {
                    hostLabel = new URL(url).hostname.replace(/^www\./i, '');
                  } catch {
                    hostLabel = url;
                  }
                  return (
                    <a
                      key={url}
                      href={url}
                      target="_blank"
                      rel="noopener noreferrer"
                      title={url}
                      className="inline-flex items-center gap-1 font-medium text-[#9D1D26] hover:underline whitespace-nowrap"
                    >
                      {marketSurveySourceUrls.length === 1
                        ? 'Mở website nguồn khảo sát'
                        : `Nguồn ${idx + 1}: ${hostLabel}`}
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  );
                })}
              </div>
            </div>

            <div className="p-4 sm:p-5 space-y-3">
              {lookupResult.market.exactMatches.length > 0 ? (
                <div className="space-y-2.5">
                  <div className="text-xs font-semibold uppercase tracking-wide text-[#0B5D3F]">
                    Tin rao bán cùng vị trí ({lookupResult.market.exactMatches.length} tin)
                  </div>
                  <div className="divide-y divide-[#E2E5E9] rounded-md border border-[#E2E5E9]">
                    {lookupResult.market.exactMatches.slice(0, 10).map((item) => (
                      <MarketRow key={item.record.id} item={item} />
                    ))}
                  </div>
                </div>
              ) : (
                <div className="rounded-md border border-[#E2E5E9] bg-[#F8F9FA] px-4 py-3 text-sm font-medium text-[#1F2429]">
                  {EMPTY_MARKET_DATA_MESSAGE}
                </div>
              )}

              {lookupResult.market.nearbyMatches.length > 0 && (
                <div className="pt-2 border-t border-[#E2E5E9]">
                  <button
                    type="button"
                    onClick={() => setExpandMarketNearby((prev) => !prev)}
                    className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-[#374151] hover:text-[#9D1D26] hover:underline cursor-pointer"
                  >
                    {expandMarketNearby ? (
                      <ChevronUp className="h-4 w-4" />
                    ) : (
                      <ChevronDown className="h-4 w-4" />
                    )}
                    Tham chiếu khu vực lân cận ({lookupResult.market.nearbyMatches.length} tin rao bán)
                  </button>
                  {expandMarketNearby && (
                    <div className="mt-2.5 divide-y divide-[#E2E5E9] rounded-md border border-[#E2E5E9]">
                      {lookupResult.market.nearbyMatches.slice(0, 10).map((item) => (
                        <MarketRow key={item.record.id} item={item} />
                      ))}
                    </div>
                  )}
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
        <div className="text-[11px] text-[#6B7280] flex flex-wrap gap-x-3 gap-y-0.5">
          <span>
            Nguồn: {record.legalDocumentName} ({record.sourcePageOrAppendix})
          </span>
          <span>Hiệu lực: {record.effectiveDate}</span>
          {distanceMeters !== null && <span>Cách {formatDistanceVi(distanceMeters)}</span>}
          <span className="text-[#0B5D3F]">{matchReason}</span>
        </div>
      </div>
      <div className="sm:text-right shrink-0">
        <div className="banking-figure text-base font-bold text-[#9D1D26]">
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
        <div className="text-[11px] text-[#6B7280] flex flex-wrap gap-x-3 gap-y-0.5">
          <span>
            Nguồn: {record.sourceDocument} ({record.appendixAndPage})
          </span>
          <span>Ngày khảo sát: {record.surveyOrReportDate}</span>
          {distanceMeters !== null && <span>Cách {formatDistanceVi(distanceMeters)}</span>}
          <span className="text-[#0B5D3F]">{matchReason}</span>
        </div>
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

const MarketRow: React.FC<{ item: MatchedLookupItem<MarketListingRecord> }> = ({ item }) => {
  const { record, distanceMeters, matchReason } = item;
  const safeUrl = sanitizeExternalUrl(record.url);
  return (
    <div className="p-3.5 bg-white flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2.5">
      <div className="min-w-0 space-y-1">
        <div className="text-sm font-semibold text-[#1F2429]">{record.address}</div>
        <div className="text-xs text-[#4B5563] flex flex-wrap gap-x-3 gap-y-0.5">
          {record.wardCommune && <span>Xã/Phường: {record.wardCommune}</span>}
          {record.areaSqm && <span>Diện tích: {record.areaSqm.toLocaleString('vi-VN')} m²</span>}
          {record.askingPriceVnd && <span>Tổng giá rao: {formatCurrencyVnd(record.askingPriceVnd)}</span>}
          <span>Loại BĐS: {record.propertyType}</span>
        </div>
        <div className="text-[11px] text-[#6B7280] flex flex-wrap gap-x-3 gap-y-0.5">
          <span>Nguồn tin: {record.sourceName}</span>
          <span>Ngày đăng: {record.postedDate}</span>
          {distanceMeters !== null && <span>Cách {formatDistanceVi(distanceMeters)}</span>}
          <span className="text-[#0B5D3F]">{matchReason}</span>
          {safeUrl && (
            <a
              href={safeUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-0.5 text-[#9D1D26] hover:underline"
            >
              Xem tin gốc
              <ExternalLink className="h-3 w-3" />
            </a>
          )}
        </div>
      </div>
      <div className="sm:text-right shrink-0">
        <div className="banking-figure text-base font-bold text-[#1F2429]">
          {record.unitPricePerSqm ? formatCurrencyVnd(record.unitPricePerSqm) : '—'}
        </div>
        <div className="text-[11px] text-[#6B7280]">đ/m² (Giá rao bán)</div>
      </div>
    </div>
  );
};
