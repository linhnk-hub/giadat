import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Compass,
  Info,
  Loader2,
  MapPin,
  Search,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { useAppData } from '../../context/AppDataContext';
import {
  fetchVerifiedSegmentAnchorsWithStatus,
  removeVerifiedSegmentAnchor,
  upsertVerifiedSegmentAnchor,
  type FetchSegmentAnchorsResult,
} from '../../services/segmentAnchorStore';
import { KHANH_HOA_GEO_BOUNDS } from '../../utils/geoLookup';
import {
  doesOsmWayMatchStreetName,
  fetchOsmRoadsAroundPoint,
  findOsmLandmarkCandidatesDetailed,
  haversineDistanceMeters,
  searchNominatimKhanhHoaCandidatesDetailed,
  slicePolylineBetweenAnchors,
  stitchOsmWaysIntoPolylines,
  type OsmLandmarkCandidate,
  type OsmRoadWay,
} from '../../utils/osmRoadGeometry';
import {
  extractUniquePriceSegments,
  type PriceTableSegmentSummary,
  type VerifiedSegmentAnchor,
} from '../../utils/roadSegmentMatcher';
import {
  OsmInteractiveMap,
  type OsmMapMarkerOverlay,
  type OsmMapPolylineOverlay,
} from '../ui/OsmInteractiveMap';

type FilterTab = 'all' | 'verified' | 'candidate_unverified' | 'needs_data';

// Default map viewport center (Thị trấn Tô Hạp, Khánh Sơn) used ONLY for map display when
// no coordinates have been entered yet — NEVER passed to Overpass or saved to Firestore.
const DEFAULT_MAP_CENTER = { lat: 12.00589, lng: 108.9468 };

export const ADMIN_MIN_SEGMENT_SPAN_METERS = 5;
export const ADMIN_MAX_SEGMENT_SPAN_METERS = 120_000;

const VIETNAM_GEO_BOUNDS = {
  minLat: 8.0,
  maxLat: 23.6,
  minLng: 102.0,
  maxLng: 117.5,
};

const KHANH_HOA_BORDER_MARGIN_DEG = 0.08;
const STRICT_NUMBER_REGEX = /^[+-]?\d+(?:[.,]\d+)?$/;

/**
 * Strictly parse a coordinate input string.
 * - Empty or whitespace-only returns null (NEVER 0).
 * - Rejects mixed decimal separators (e.g. "12,34.5"), multiple separators ("12.3.4"),
 *   and non-numeric text ("abc").
 */
export function parseNum(v: string): number | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  if (!trimmed) return null;
  if (trimmed.includes('.') && trimmed.includes(',')) return null;
  if (!STRICT_NUMBER_REGEX.test(trimmed)) return null;
  const normalized = trimmed.replace(',', '.');
  const n = Number(normalized);
  return Number.isFinite(n) ? n : null;
}

export function isValidWgs84Point(lat: number | null, lng: number | null): boolean {
  if (lat === null || lng === null) return false;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return false;
  if (lat === 0 && lng === 0) return false;
  return true;
}

function isInsideBounds(
  lat: number,
  lng: number,
  bounds: { minLat: number; maxLat: number; minLng: number; maxLng: number }
): boolean {
  return (
    lat >= bounds.minLat &&
    lat <= bounds.maxLat &&
    lng >= bounds.minLng &&
    lng <= bounds.maxLng
  );
}

function isNearKhanhHoaRoughBoundary(lat: number, lng: number): boolean {
  return (
    lat < KHANH_HOA_GEO_BOUNDS.minLat + KHANH_HOA_BORDER_MARGIN_DEG ||
    lat > KHANH_HOA_GEO_BOUNDS.maxLat - KHANH_HOA_BORDER_MARGIN_DEG ||
    lng < KHANH_HOA_GEO_BOUNDS.minLng + KHANH_HOA_BORDER_MARGIN_DEG ||
    lng > KHANH_HOA_GEO_BOUNDS.maxLng - KHANH_HOA_BORDER_MARGIN_DEG
  );
}

export interface AdminSegmentValidationResult {
  valid: boolean;
  errorMessage: string | null;
  startLat: number | null;
  startLng: number | null;
  endLat: number | null;
  endLng: number | null;
  spanMeters: number | null;
  osmStreetCorroborated: boolean;
  requiresManualGeoConfirmation: boolean;
  manualGeoConfirmationReason: string | null;
}

/**
 * Validate Admin GIS segment anchor inputs before saving to Firestore.
 * Enforces strict WGS84 range, non-(0,0), both endpoints complete, valid span length,
 * Vietnam geographic sanity, and multi-signal Khánh Hòa corroboration (requiring
 * explicit Admin confirmation whenever OSM street corroboration is absent or points
 * lie near/outside the rough Khánh Hòa bounds).
 */
export function validateAdminSegmentInput(params: {
  startLatInput: string;
  startLngInput: string;
  endLatInput: string;
  endLngInput: string;
  streetName?: string;
  localOsmWays?: ReadonlyArray<OsmRoadWay>;
}): AdminSegmentValidationResult {
  const sLat = parseNum(params.startLatInput);
  const sLng = parseNum(params.startLngInput);
  const eLat = parseNum(params.endLatInput);
  const eLng = parseNum(params.endLngInput);

  const fail = (errorMessage: string): AdminSegmentValidationResult => ({
    valid: false,
    errorMessage,
    startLat: sLat,
    startLng: sLng,
    endLat: eLat,
    endLng: eLng,
    spanMeters: null,
    osmStreetCorroborated: false,
    requiresManualGeoConfirmation: false,
    manualGeoConfirmationReason: null,
  });

  if (sLat === null || sLng === null || eLat === null || eLng === null) {
    return fail(
      'Vui lòng nhập hoặc chọn đầy đủ tọa độ số hợp lệ (LAT và LON) cho cả Điểm đầu (A) và Điểm cuối (B) trước khi lưu.'
    );
  }

  if (sLat < -90 || sLat > 90 || eLat < -90 || eLat > 90) {
    return fail('Vĩ độ (LAT) không hợp lệ — phải nằm trong khoảng [-90, 90].');
  }

  if (sLng < -180 || sLng > 180 || eLng < -180 || eLng > 180) {
    return fail('Kinh độ (LON) không hợp lệ — phải nằm trong khoảng [-180, 180].');
  }

  if ((sLat === 0 && sLng === 0) || (eLat === 0 && eLng === 0)) {
    return fail('Không được phép lưu tọa độ (0, 0). Vui lòng nhập hoặc chấm tọa độ thực tế trên bản đồ.');
  }

  const spanMeters = haversineDistanceMeters(sLat, sLng, eLat, eLng);
  if (!Number.isFinite(spanMeters) || spanMeters < ADMIN_MIN_SEGMENT_SPAN_METERS) {
    return fail(
      `Điểm đầu (A) và Điểm cuối (B) quá gần nhau (< ${ADMIN_MIN_SEGMENT_SPAN_METERS} m). Vui lòng kiểm tra lại.`
    );
  }
  if (spanMeters > ADMIN_MAX_SEGMENT_SPAN_METERS) {
    return fail(
      `Khoảng cách giữa Điểm đầu (A) và Điểm cuối (B) quá lớn (${Math.round(spanMeters / 1000)} km > ${ADMIN_MAX_SEGMENT_SPAN_METERS / 1000} km). Vui lòng kiểm tra lại tọa độ.`
    );
  }

  if (
    !isInsideBounds(sLat, sLng, VIETNAM_GEO_BOUNDS) ||
    !isInsideBounds(eLat, eLng, VIETNAM_GEO_BOUNDS)
  ) {
    return fail(
      'Tọa độ Điểm đầu (A) hoặc Điểm cuối (B) nằm ngoài lãnh thổ Việt Nam. Không thể lưu mốc đoạn đường Khánh Hòa.'
    );
  }

  // Multi-signal geographic corroboration:
  // 1) Rough Khánh Hòa bounds + border margin check
  // 2) Matching OSM street geometry proximity check (<= 150 m for both A and B)
  let osmStreetCorroborated = false;
  if (
    params.streetName &&
    params.streetName !== '-' &&
    params.localOsmWays &&
    params.localOsmWays.length > 0
  ) {
    const streetWays = params.localOsmWays.filter(
      (w) => w.name && doesOsmWayMatchStreetName(w.name, params.streetName!)
    );
    if (streetWays.length > 0) {
      const stitched = stitchOsmWaysIntoPolylines(streetWays);
      for (const poly of stitched) {
        const sliced = slicePolylineBetweenAnchors(
          poly,
          { lat: sLat, lng: sLng },
          { lat: eLat, lng: eLng }
        );
        if (
          sliced &&
          sliced.startDistanceToRoadMeters <= 150 &&
          sliced.endDistanceToRoadMeters <= 150
        ) {
          osmStreetCorroborated = true;
          break;
        }
      }
    }
  }

  const startInKhanhHoaRough = isInsideBounds(sLat, sLng, KHANH_HOA_GEO_BOUNDS);
  const endInKhanhHoaRough = isInsideBounds(eLat, eLng, KHANH_HOA_GEO_BOUNDS);

  let requiresManualGeoConfirmation = false;
  let manualGeoConfirmationReason: string | null = null;

  if (!startInKhanhHoaRough || !endInKhanhHoaRough) {
    requiresManualGeoConfirmation = true;
    manualGeoConfirmationReason =
      'Tọa độ nằm ngoài khung tham chiếu sơ bộ của tỉnh Khánh Hòa (trước 01/07/2025). Hệ thống không thể tự xác nhận địa giới — Quản trị viên vui lòng kiểm tra bản đồ và tích xác nhận thủ công trước khi lưu.';
  } else if (
    !osmStreetCorroborated &&
    (isNearKhanhHoaRoughBoundary(sLat, sLng) || isNearKhanhHoaRoughBoundary(eLat, eLng))
  ) {
    requiresManualGeoConfirmation = true;
    manualGeoConfirmationReason =
      'Tọa độ nằm gần ranh giới tỉnh Khánh Hòa và chưa có hình học đường OSM khớp tuyến xác nhận. Vui lòng tích xác nhận thủ công rằng hai mốc thuộc đúng địa bàn Khánh Hòa.';
  } else if (!osmStreetCorroborated) {
    requiresManualGeoConfirmation = true;
    manualGeoConfirmationReason =
      'Chưa có dữ liệu đường OpenStreetMap khớp tên tuyến để đối chiếu tự động (hệ thống không kết luận chắc chắn chỉ dựa vào khung chữ nhật). Vui lòng kiểm tra vị trí trên bản đồ và tích xác nhận thủ công trước khi lưu.';
  }

  return {
    valid: true,
    errorMessage: null,
    startLat: sLat,
    startLng: sLng,
    endLat: eLat,
    endLng: eLng,
    spanMeters,
    osmStreetCorroborated,
    requiresManualGeoConfirmation,
    manualGeoConfirmationReason,
  };
}

export const RoadSegmentAdminPanel: React.FC = () => {
  const { activeStateRecords, activeEcovisRecords } = useAppData();

  const [anchors, setAnchors] = useState<VerifiedSegmentAnchor[]>([]);
  const [anchorFetchStatus, setAnchorFetchStatus] = useState<FetchSegmentAnchorsResult | null>(null);
  const [loadingAnchors, setLoadingAnchors] = useState(true);
  const [filterTab, setFilterTab] = useState<FilterTab>('all');
  const [searchText, setSearchText] = useState('');

  // Selected segment currently open for Admin verification
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [startLatInput, setStartLatInput] = useState('');
  const [startLngInput, setStartLngInput] = useState('');
  const [endLatInput, setEndLatInput] = useState('');
  const [endLngInput, setEndLngInput] = useState('');
  const [pickMode, setPickMode] = useState<'start' | 'end' | null>(null);
  const [manualGeoConfirmed, setManualGeoConfirmed] = useState(false);

  const [findingCandidates, setFindingCandidates] = useState(false);
  const [localOsmWays, setLocalOsmWays] = useState<OsmRoadWay[]>([]);
  const [startCandidates, setStartCandidates] = useState<OsmLandmarkCandidate[]>([]);
  const [endCandidates, setEndCandidates] = useState<OsmLandmarkCandidate[]>([]);
  const [savingAnchor, setSavingAnchor] = useState(false);
  const [panelFeedback, setPanelFeedback] = useState<{
    type: 'success' | 'error' | 'info';
    message: string;
  } | null>(null);

  const reloadAnchors = useCallback(async () => {
    setLoadingAnchors(true);
    try {
      const res = await fetchVerifiedSegmentAnchorsWithStatus();
      setAnchors(res.anchors);
      setAnchorFetchStatus(res);
    } finally {
      setLoadingAnchors(false);
    }
  }, []);

  useEffect(() => {
    void reloadAnchors();
  }, [reloadAnchors]);

  const allSegments = useMemo(
    () => extractUniquePriceSegments(activeStateRecords, activeEcovisRecords, anchors),
    [activeStateRecords, activeEcovisRecords, anchors]
  );

  const counts = useMemo(() => {
    let verified = 0;
    let candidateUnverified = 0;
    let needsData = 0;
    for (const s of allSegments) {
      if (s.status === 'verified') verified++;
      else if (s.status === 'candidate_unverified') candidateUnverified++;
      else needsData++;
    }
    return {
      total: allSegments.length,
      verified,
      candidateUnverified,
      needsData,
    };
  }, [allSegments]);

  const filteredSegments = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return allSegments.filter((seg) => {
      if (filterTab !== 'all' && seg.status !== filterTab) return false;
      if (!q) return true;
      return (
        seg.streetName.toLowerCase().includes(q) ||
        seg.roadSegment.toLowerCase().includes(q) ||
        seg.wardCommune.toLowerCase().includes(q) ||
        seg.districtCity.toLowerCase().includes(q) ||
        seg.canonicalDistrict.toLowerCase().includes(q)
      );
    });
  }, [allSegments, filterTab, searchText]);

  const selectedSegment = useMemo<PriceTableSegmentSummary | null>(
    () => allSegments.find((s) => s.segmentKey === selectedKey) ?? null,
    [allSegments, selectedKey]
  );

  // Reset manual geographic confirmation whenever coordinates or selected segment change
  useEffect(() => {
    setManualGeoConfirmed(false);
  }, [selectedKey, startLatInput, startLngInput, endLatInput, endLngInput]);

  const handleSelectSegment = (seg: PriceTableSegmentSummary) => {
    setSelectedKey(seg.segmentKey);
    setPanelFeedback(null);
    setStartCandidates([]);
    setEndCandidates([]);
    setLocalOsmWays([]);
    setPickMode(null);
    setManualGeoConfirmed(false);

    if (seg.verifiedAnchor) {
      setStartLatInput(String(seg.verifiedAnchor.startLat));
      setStartLngInput(String(seg.verifiedAnchor.startLng));
      setEndLatInput(String(seg.verifiedAnchor.endLat));
      setEndLngInput(String(seg.verifiedAnchor.endLng));
    } else {
      setStartLatInput('');
      setStartLngInput('');
      setEndLatInput('');
      setEndLngInput('');
    }
  };

  const handleDiscoverOsmCandidates = async () => {
    if (!selectedSegment) return;
    setFindingCandidates(true);
    setPanelFeedback(null);
    setStartCandidates([]);
    setEndCandidates([]);

    try {
      const diagnostics: string[] = [];

      // 1. Seed point ONLY from valid user-entered coordinates (never (0,0) or partial axis)
      const sLat = parseNum(startLatInput);
      const sLng = parseNum(startLngInput);
      const eLat = parseNum(endLatInput);
      const eLng = parseNum(endLngInput);

      let seedLat: number | null = null;
      let seedLng: number | null = null;

      if (isValidWgs84Point(sLat, sLng)) {
        seedLat = sLat;
        seedLng = sLng;
      } else if (isValidWgs84Point(eLat, eLng)) {
        seedLat = eLat;
        seedLng = eLng;
      }

      // 2. If no valid seed point yet, query Nominatim sequentially (street first, then ward)
      const areaParts = [
        selectedSegment.streetName !== '-' ? selectedSegment.streetName : '',
        selectedSegment.canonicalWard || selectedSegment.wardCommune,
        selectedSegment.canonicalDistrict || selectedSegment.districtCity,
        'Khánh Hòa',
      ]
        .map((s) => s.replace(/\(cũ\)/gi, '').replace(/^Địa bàn\s+/i, '').trim())
        .filter(Boolean);

      if (seedLat === null || seedLng === null) {
        const streetRes = await searchNominatimKhanhHoaCandidatesDetailed(areaParts.join(', '));
        if (!streetRes.ok && streetRes.errorMessage) {
          diagnostics.push(`Nominatim (tuyến đường): ${streetRes.errorMessage}`);
        }
        if (streetRes.candidates.length > 0) {
          seedLat = streetRes.candidates[0].lat;
          seedLng = streetRes.candidates[0].lng;
        } else if (streetRes.errorType !== 'rate_limited') {
          const wardQuery = [
            selectedSegment.canonicalWard || selectedSegment.wardCommune,
            selectedSegment.canonicalDistrict || selectedSegment.districtCity,
            'Khánh Hòa',
          ]
            .filter(Boolean)
            .join(', ');
          const wardRes = await searchNominatimKhanhHoaCandidatesDetailed(wardQuery);
          if (!wardRes.ok && wardRes.errorMessage) {
            diagnostics.push(`Nominatim (địa bàn): ${wardRes.errorMessage}`);
          }
          if (wardRes.candidates.length > 0) {
            seedLat = wardRes.candidates[0].lat;
            seedLng = wardRes.candidates[0].lng;
          }
        }
      }

      // 3. Call Overpass ONLY with valid non-(0,0) seed coordinates (never DEFAULT_MAP_CENTER)
      let ways: OsmRoadWay[] = [];
      let overpassNote: string | null = null;
      if (isValidWgs84Point(seedLat, seedLng)) {
        const osmRes = await fetchOsmRoadsAroundPoint(seedLat!, seedLng!, 1200);
        if (osmRes.available) {
          ways = osmRes.ways;
          setLocalOsmWays(ways);
          if (osmRes.status === 'empty' && osmRes.note) {
            overpassNote = osmRes.note;
          }
        } else {
          setLocalOsmWays([]);
          overpassNote = osmRes.note || 'Không thể tải hình học đường từ Overpass API.';
        }
      } else {
        setLocalOsmWays([]);
        diagnostics.push(
          'Chưa xác định được tọa độ tâm hợp lệ từ ô nhập hoặc Nominatim nên chưa thể truy vấn hình học đường Overpass.'
        );
      }

      // 4. Discover start and end landmark candidates SEQUENTIALLY (avoid concurrent Nominatim 429 burst)
      const startDiscovery = selectedSegment.startPoint
        ? await findOsmLandmarkCandidatesDetailed({
            landmarkText: selectedSegment.startPoint,
            streetName: selectedSegment.streetName,
            wardCommune: selectedSegment.canonicalWard || selectedSegment.wardCommune,
            districtCity: selectedSegment.canonicalDistrict || selectedSegment.districtCity,
            localOsmWays: ways,
          })
        : { candidates: [], nominatimErrors: [], hadRateLimit: false, hadTimeout: false };

      const endDiscovery = selectedSegment.endPoint
        ? await findOsmLandmarkCandidatesDetailed({
            landmarkText: selectedSegment.endPoint,
            streetName: selectedSegment.streetName,
            wardCommune: selectedSegment.canonicalWard || selectedSegment.wardCommune,
            districtCity: selectedSegment.canonicalDistrict || selectedSegment.districtCity,
            localOsmWays: ways,
          })
        : { candidates: [], nominatimErrors: [], hadRateLimit: false, hadTimeout: false };

      setStartCandidates(startDiscovery.candidates);
      setEndCandidates(endDiscovery.candidates);

      for (const errMsg of [...startDiscovery.nominatimErrors, ...endDiscovery.nominatimErrors]) {
        if (!diagnostics.includes(errMsg)) {
          diagnostics.push(errMsg);
        }
      }
      if (overpassNote) {
        diagnostics.push(overpassNote);
      }

      const startCount = startDiscovery.candidates.length;
      const endCount = endDiscovery.candidates.length;

      if (startCount === 0 && endCount === 0) {
        const hasNetworkOrRateIssue =
          startDiscovery.hadRateLimit ||
          endDiscovery.hadRateLimit ||
          startDiscovery.hadTimeout ||
          endDiscovery.hadTimeout ||
          diagnostics.length > 0;

        setPanelFeedback({
          type: hasNetworkOrRateIssue ? 'error' : 'info',
          message: hasNetworkOrRateIssue
            ? `Truy vấn OpenStreetMap gặp sự cố/hạn chế: ${diagnostics.join(' | ')} Quản trị viên vẫn có thể chấm trực tiếp Điểm đầu (A) và Điểm cuối (B) trên bản đồ.`
            : 'OpenStreetMap chưa có sẵn mốc địa danh trùng tên cho điểm đầu/điểm cuối này. Quản trị viên vui lòng dùng nút "Chấm Điểm đầu (A) / Điểm cuối (B) trên bản đồ".',
        });
      } else {
        const extraNote = diagnostics.length > 0 ? ` Lưu ý OSM: ${diagnostics.join(' | ')}` : '';
        setPanelFeedback({
          type: 'info',
          message: `Đã tìm thấy ${startCount} ứng viên điểm đầu và ${endCount} ứng viên điểm cuối từ OpenStreetMap (trạng thái: chưa xác minh). Vui lòng kiểm tra trên bản đồ trước khi bấm xác nhận.${extraNote}`,
        });
      }
    } catch (err) {
      setPanelFeedback({
        type: 'error',
        message:
          err instanceof Error
            ? err.message
            : 'Không tìm được ứng viên tọa độ từ OpenStreetMap.',
      });
    } finally {
      setFindingCandidates(false);
    }
  };

  // Live validation of current inputs for UI feedback and save gating
  const currentValidation = useMemo(
    () =>
      validateAdminSegmentInput({
        startLatInput,
        startLngInput,
        endLatInput,
        endLngInput,
        streetName: selectedSegment?.streetName,
        localOsmWays,
      }),
    [
      startLatInput,
      startLngInput,
      endLatInput,
      endLngInput,
      selectedSegment?.streetName,
      localOsmWays,
    ]
  );

  const handleSaveVerifiedAnchor = async () => {
    if (!selectedSegment) return;

    if (!currentValidation.valid || currentValidation.startLat === null || currentValidation.startLng === null || currentValidation.endLat === null || currentValidation.endLng === null || currentValidation.spanMeters === null) {
      setPanelFeedback({
        type: 'error',
        message:
          currentValidation.errorMessage ||
          'Vui lòng chọn hoặc nhập đầy đủ tọa độ hợp lệ cho cả Điểm đầu (A) và Điểm cuối (B) trước khi xác nhận.',
      });
      return;
    }

    if (currentValidation.requiresManualGeoConfirmation && !manualGeoConfirmed) {
      setPanelFeedback({
        type: 'error',
        message:
          'Vui lòng tích ô xác nhận thủ công vị trí thuộc đúng địa bàn Khánh Hòa trước khi lưu vào Cloud Firestore.',
      });
      return;
    }

    if (anchorFetchStatus && !anchorFetchStatus.firestoreReachable) {
      setPanelFeedback({
        type: 'error',
        message:
          'Cloud Firestore hiện chưa kết nối được (đang hiển thị dữ liệu đệm tạm thời). Vui lòng tải lại khi có mạng trước khi lưu để tránh ghi đè dữ liệu.',
      });
      return;
    }

    if (anchorFetchStatus?.truncatedByLimit) {
      setPanelFeedback({
        type: 'error',
        message:
          'Dữ liệu mốc đoạn đường trên Cloud Firestore bị cắt trang (chưa đọc đầy đủ toàn bộ danh sách). Chức năng lưu tạm khóa để bảo vệ toàn vẹn các mốc đã xác minh.',
      });
      return;
    }

    setSavingAnchor(true);
    setPanelFeedback(null);
    try {
      const updated = await upsertVerifiedSegmentAnchor({
        segmentKey: selectedSegment.segmentKey,
        startLat: currentValidation.startLat,
        startLng: currentValidation.startLng,
        endLat: currentValidation.endLat,
        endLng: currentValidation.endLng,
      });
      setAnchors(updated);
      setAnchorFetchStatus({
        anchors: updated,
        source: updated.length > 0 ? 'firestore' : 'firestore_empty',
        firestoreReachable: true,
        errorMessage: null,
        truncatedByLimit: false,
      });
      setPickMode(null);
      setPanelFeedback({
        type: 'success',
        message: `Đã xác minh và lưu tọa độ đoạn "${selectedSegment.streetName} — ${selectedSegment.roadSegment}" (${Math.round(currentValidation.spanMeters)} m) vào Cloud Firestore. Không làm thay đổi 423 dòng bảng giá gốc.`,
      });
    } catch (err) {
      setPanelFeedback({
        type: 'error',
        message:
          err instanceof Error
            ? err.message
            : 'Lưu tọa độ xác minh đoạn đường thất bại.',
      });
    } finally {
      setSavingAnchor(false);
    }
  };

  const handleRemoveVerifiedAnchor = async () => {
    if (!selectedSegment?.verifiedAnchor) return;
    if (anchorFetchStatus && !anchorFetchStatus.firestoreReachable) {
      setPanelFeedback({
        type: 'error',
        message:
          'Cloud Firestore hiện chưa kết nối được. Không thể hủy xác minh khi đang ở chế độ bộ đệm tạm thời.',
      });
      return;
    }
    if (anchorFetchStatus?.truncatedByLimit) {
      setPanelFeedback({
        type: 'error',
        message:
          'Dữ liệu mốc đoạn đường trên Cloud Firestore bị cắt trang (chưa đọc đầy đủ toàn bộ danh sách). Chức năng hủy xác minh tạm khóa để bảo vệ toàn vẹn các mốc đã xác minh.',
      });
      return;
    }
    setSavingAnchor(true);
    setPanelFeedback(null);
    try {
      const updated = await removeVerifiedSegmentAnchor(selectedSegment.segmentKey);
      setAnchors(updated);
      setAnchorFetchStatus({
        anchors: updated,
        source: updated.length > 0 ? 'firestore' : 'firestore_empty',
        firestoreReachable: true,
        errorMessage: null,
        truncatedByLimit: false,
      });
      setStartLatInput('');
      setStartLngInput('');
      setEndLatInput('');
      setEndLngInput('');
      setManualGeoConfirmed(false);
      setPanelFeedback({
        type: 'success',
        message: 'Đã hủy xác minh tọa độ đoạn đường này. Hệ thống sẽ không còn tự động kết luận giá cho đoạn này.',
      });
    } catch (err) {
      setPanelFeedback({
        type: 'error',
        message:
          err instanceof Error ? err.message : 'Hủy xác minh đoạn đường thất bại.',
      });
    } finally {
      setSavingAnchor(false);
    }
  };

  // Compute interactive map center, polylines & markers ONLY from valid non-(0,0) WGS84 points
  const parsedStartLat = parseNum(startLatInput);
  const parsedStartLng = parseNum(startLngInput);
  const parsedEndLat = parseNum(endLatInput);
  const parsedEndLng = parseNum(endLngInput);

  const hasValidStart = isValidWgs84Point(parsedStartLat, parsedStartLng);
  const hasValidEnd = isValidWgs84Point(parsedEndLat, parsedEndLng);

  const mapCenter = useMemo(() => {
    if (hasValidStart && hasValidEnd) {
      return {
        lat: (parsedStartLat! + parsedEndLat!) / 2,
        lng: (parsedStartLng! + parsedEndLng!) / 2,
      };
    }
    if (hasValidStart) {
      return { lat: parsedStartLat!, lng: parsedStartLng! };
    }
    if (hasValidEnd) {
      return { lat: parsedEndLat!, lng: parsedEndLng! };
    }
    if (startCandidates[0] && isValidWgs84Point(startCandidates[0].lat, startCandidates[0].lng)) {
      return { lat: startCandidates[0].lat, lng: startCandidates[0].lng };
    }
    if (endCandidates[0] && isValidWgs84Point(endCandidates[0].lat, endCandidates[0].lng)) {
      return { lat: endCandidates[0].lat, lng: endCandidates[0].lng };
    }
    return DEFAULT_MAP_CENTER;
  }, [
    hasValidStart,
    hasValidEnd,
    parsedStartLat,
    parsedStartLng,
    parsedEndLat,
    parsedEndLng,
    startCandidates,
    endCandidates,
  ]);

  const mapPolylines = useMemo<OsmMapPolylineOverlay[]>(() => {
    const lines: OsmMapPolylineOverlay[] = [];
    if (selectedSegment && localOsmWays.length > 0 && selectedSegment.streetName !== '-') {
      const streetWays = localOsmWays.filter(
        (w) => w.name && doesOsmWayMatchStreetName(w.name, selectedSegment.streetName)
      );
      for (const w of streetWays) {
        lines.push({
          id: `osm_street_${w.id}`,
          points: w.geometry,
          color: '#2563EB',
          width: 4,
          opacity: 0.5,
        });
      }

      if (hasValidStart && hasValidEnd) {
        const stitched = stitchOsmWaysIntoPolylines(streetWays);
        let slicedPoly: { lat: number; lng: number }[] | null = null;
        for (const poly of stitched) {
          const s = slicePolylineBetweenAnchors(
            poly,
            { lat: parsedStartLat!, lng: parsedStartLng! },
            { lat: parsedEndLat!, lng: parsedEndLng! }
          );
          if (s && s.startDistanceToRoadMeters <= 65 && s.endDistanceToRoadMeters <= 65) {
            slicedPoly = s.subPolyline;
            break;
          }
        }
        lines.push({
          id: 'verified_segment_preview',
          points: slicedPoly ?? [
            { lat: parsedStartLat!, lng: parsedStartLng! },
            { lat: parsedEndLat!, lng: parsedEndLng! },
          ],
          color: '#09a463',
          width: 6,
          dashed: !slicedPoly,
          opacity: 0.95,
        });
      }
    } else if (hasValidStart && hasValidEnd) {
      lines.push({
        id: 'verified_segment_direct',
        points: [
          { lat: parsedStartLat!, lng: parsedStartLng! },
          { lat: parsedEndLat!, lng: parsedEndLng! },
        ],
        color: '#09a463',
        width: 5,
        dashed: true,
        opacity: 0.9,
      });
    }
    return lines;
  }, [
    selectedSegment,
    localOsmWays,
    hasValidStart,
    hasValidEnd,
    parsedStartLat,
    parsedStartLng,
    parsedEndLat,
    parsedEndLng,
  ]);

  const mapMarkers = useMemo<OsmMapMarkerOverlay[]>(() => {
    const out: OsmMapMarkerOverlay[] = [];
    if (hasValidStart) {
      out.push({
        id: 'anchor_start',
        lat: parsedStartLat!,
        lng: parsedStartLng!,
        label: 'Điểm đầu (A)',
        badgeText: 'A',
        variant: 'start',
      });
    }
    if (hasValidEnd) {
      out.push({
        id: 'anchor_end',
        lat: parsedEndLat!,
        lng: parsedEndLng!,
        label: 'Điểm cuối (B)',
        badgeText: 'B',
        variant: 'end',
      });
    }
    return out;
  }, [hasValidStart, hasValidEnd, parsedStartLat, parsedStartLng, parsedEndLat, parsedEndLng]);

  const handleMapClick = (lat: number, lng: number) => {
    if (!isValidWgs84Point(lat, lng)) return;
    if (pickMode === 'start') {
      setStartLatInput(String(lat));
      setStartLngInput(String(lng));
      setPickMode('end');
    } else if (pickMode === 'end') {
      setEndLatInput(String(lat));
      setEndLngInput(String(lng));
      setPickMode(null);
    }
  };

  return (
    <section className="banking-card overflow-hidden">
      <div className="px-4 py-3.5 sm:px-5 border-b border-[#E2E5E9] flex flex-wrap items-center justify-between gap-3 bg-white">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-[#F2F8F5] border border-[#D4E4DC] text-[#0B5D3F]">
            <Compass className="h-4 w-4" />
          </div>
          <div>
            <h2 className="text-[15px] font-semibold text-[#1F2429]">
              Xác minh tọa độ đoạn đường bảng giá (GIS · OpenStreetMap)
            </h2>
            <p className="text-xs text-[#6B7280]">
              Gắn mốc Điểm đầu – Điểm cuối cho các đoạn đường từ {activeStateRecords.length + activeEcovisRecords.length} dòng Nhà nước &amp; ECOVIS hiện hành (không sửa đổi dữ liệu gốc). Chỉ đoạn đã Admin xác minh mới được dùng để tự động kết luận giá.
            </p>
          </div>
        </div>
        {loadingAnchors && (
          <span className="inline-flex items-center gap-1.5 text-xs text-[#6B7280]">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[#0B5D3F]" />
            Đang tải mốc xác minh...
          </span>
        )}
      </div>

      <div className="p-4 sm:p-5 space-y-4">
        {anchorFetchStatus && !anchorFetchStatus.firestoreReachable && (
          <div className="rounded-md border border-[#E5D3A8] bg-[#FFFBEB] px-3.5 py-2.5 text-xs text-[#784A0A] flex flex-wrap items-start justify-between gap-2">
            <div className="flex items-start gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-[#B45309]" />
              <span>
                <strong>Đang dùng bộ đệm tạm thời (cache fallback):</strong> Không thể đọc mốc xác minh từ Cloud Firestore ({anchorFetchStatus.errorMessage || 'lỗi kết nối'}). Chức năng lưu/hủy tạm khóa cho đến khi kết nối lại Firestore để tránh ghi đè dữ liệu.
              </span>
            </div>
            <button
              type="button"
              onClick={() => void reloadAnchors()}
              className="rounded border border-[#D97706] bg-white px-2.5 py-1 text-[11px] font-medium text-[#92400E] hover:bg-[#FEF3C7] cursor-pointer"
            >
              Tải lại Firestore
            </button>
          </div>
        )}

        {anchorFetchStatus?.truncatedByLimit && (
          <div className="rounded-md border border-[#E5D3A8] bg-[#FFFBEB] px-3.5 py-2.5 text-xs text-[#784A0A] flex flex-wrap items-start justify-between gap-2">
            <div className="flex items-start gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-[#B45309]" />
              <span>
                <strong>Cảnh báo giới hạn phân trang Firestore (truncatedByLimit):</strong> Danh sách tài liệu trong kho công khai vượt quá số trang quét an toàn nên hệ thống chưa tải đủ toàn bộ mốc đoạn đường. Chức năng Lưu và Hủy xác minh đã được khóa tự động để tuyệt đối không ghi đè hoặc xóa mất các mốc hiện có.
              </span>
            </div>
            <button
              type="button"
              onClick={() => void reloadAnchors()}
              className="rounded border border-[#D97706] bg-white px-2.5 py-1 text-[11px] font-medium text-[#92400E] hover:bg-[#FEF3C7] cursor-pointer"
            >
              Kiểm tra lại
            </button>
          </div>
        )}

        {/* Summary Counts */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
          <button
            type="button"
            onClick={() => setFilterTab('all')}
            className={`rounded-md border p-3 text-left cursor-pointer transition-colors ${
              filterTab === 'all'
                ? 'border-[#1F2429] bg-[#F8F9FA]'
                : 'border-[#E2E5E9] bg-white hover:bg-[#F8F9FA]'
            }`}
          >
            <div className="text-[#6B7280]">Tổng đoạn tuyến</div>
            <div className="mt-1 font-mono text-base font-bold text-[#1F2429]">
              {counts.total}
            </div>
          </button>

          <button
            type="button"
            onClick={() => setFilterTab('verified')}
            className={`rounded-md border p-3 text-left cursor-pointer transition-colors ${
              filterTab === 'verified'
                ? 'border-[#0B5D3F] bg-[#F2F8F5]'
                : 'border-[#E2E5E9] bg-white hover:bg-[#F8F9FA]'
            }`}
          >
            <div className="text-[#0B5D3F] font-medium">Đã xác minh</div>
            <div className="mt-1 font-mono text-base font-bold text-[#0B5D3F]">
              {counts.verified}
            </div>
          </button>

          <button
            type="button"
            onClick={() => setFilterTab('candidate_unverified')}
            className={`rounded-md border p-3 text-left cursor-pointer transition-colors ${
              filterTab === 'candidate_unverified'
                ? 'border-[#B45309] bg-[#FFFBEB]'
                : 'border-[#E2E5E9] bg-white hover:bg-[#F8F9FA]'
            }`}
          >
            <div className="text-[#B45309] font-medium">Chờ xác minh</div>
            <div className="mt-1 font-mono text-base font-bold text-[#B45309]">
              {counts.candidateUnverified}
            </div>
          </button>

          <button
            type="button"
            onClick={() => setFilterTab('needs_data')}
            className={`rounded-md border p-3 text-left cursor-pointer transition-colors ${
              filterTab === 'needs_data'
                ? 'border-[#09a463] bg-[#ECFDF5]'
                : 'border-[#E2E5E9] bg-white hover:bg-[#F8F9FA]'
            }`}
          >
            <div className="text-[#09a463] font-medium">Cần bổ sung dữ liệu</div>
            <div className="mt-1 font-mono text-base font-bold text-[#09a463]">
              {counts.needsData}
            </div>
          </button>
        </div>

        {/* Search Input */}
        <div className="relative">
          <Search className="h-4 w-4 text-[#6B7280] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            placeholder="Tìm theo tên đường, điểm đầu/cuối, xã/phường hoặc huyện (VD: Lê Duẩn, Nghĩa trang Liệt sỹ)..."
            className="banking-input !pl-9"
          />
        </div>

        {/* Segment List + Verification Workspace */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* Left: Scrollable list of segments */}
          <div className="lg:col-span-5 max-h-[460px] overflow-y-auto rounded-md border border-[#E2E5E9] divide-y divide-[#E2E5E9] bg-white">
            {filteredSegments.length === 0 ? (
              <div className="p-4 text-xs text-[#6B7280] text-center">
                Không có đoạn đường nào khớp bộ lọc hiện tại.
              </div>
            ) : (
              filteredSegments.map((seg) => {
                const isSelected = seg.segmentKey === selectedKey;
                return (
                  <button
                    key={seg.segmentKey}
                    type="button"
                    onClick={() => handleSelectSegment(seg)}
                    className={`w-full text-left p-3 transition-colors cursor-pointer space-y-1 ${
                      isSelected ? 'bg-[#ECFDF5]' : 'hover:bg-[#F8F9FA]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="text-xs font-semibold text-[#1F2429]">
                        {seg.streetName !== '-' ? seg.streetName : '(Không gắn tuyến đường)'}
                      </div>
                      {seg.status === 'verified' ? (
                        <span className="shrink-0 inline-flex items-center gap-1 rounded bg-[#E8F5EE] px-1.5 py-0.5 text-[10px] font-semibold text-[#0B5D3F]">
                          <ShieldCheck className="h-3 w-3" />
                          Đã xác minh
                        </span>
                      ) : seg.status === 'candidate_unverified' ? (
                        <span className="shrink-0 rounded bg-[#FEF3C7] px-1.5 py-0.5 text-[10px] font-semibold text-[#92400E]">
                          Chưa xác minh
                        </span>
                      ) : (
                        <span className="shrink-0 rounded bg-[#DCFCE7] px-1.5 py-0.5 text-[10px] font-semibold text-[#09a463]">
                          Cần bổ sung
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-[#4B5563] line-clamp-2">
                      {seg.roadSegment || seg.needsDataReason || 'Chưa có mô tả đoạn đường'}
                    </div>
                    <div className="text-[10px] text-[#6B7280] flex flex-wrap gap-x-2">
                      <span>{seg.canonicalWard || seg.wardCommune}</span>
                      <span>·</span>
                      <span>{seg.canonicalDistrict || seg.districtCity}</span>
                      <span>·</span>
                      <span>
                        NN: {seg.stateRecords.length} / ECOVIS: {seg.ecovisRecords.length}
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {/* Right: Detail & Interactive OSM Map Verification Panel */}
          <div className="lg:col-span-7 rounded-md border border-[#E2E5E9] bg-[#F8F9FA] p-3.5 space-y-3">
            {!selectedSegment ? (
              <div className="py-16 text-center text-xs text-[#6B7280] space-y-1.5">
                <MapPin className="h-5 w-5 mx-auto text-[#9CA3AF]" />
                <div>
                  Chọn một đoạn đường ở danh sách bên trái để kiểm tra ứng viên tọa độ OpenStreetMap và xác minh trên bản đồ.
                </div>
              </div>
            ) : (
              <>
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold text-[#1F2429]">
                      {selectedSegment.streetName !== '-'
                        ? selectedSegment.streetName
                        : 'Dòng dữ liệu không gắn tuyến đường'}
                    </h3>
                    <span className="text-[11px] font-mono text-[#6B7280]">
                      #{selectedSegment.anchorHash}
                    </span>
                  </div>
                  <div className="text-xs text-[#374151]">
                    <strong>Đoạn:</strong>{' '}
                    {selectedSegment.roadSegment || 'Không có mô tả đoạn đường'}
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[11px] text-[#4B5563]">
                    <div>
                      <strong>Điểm đầu:</strong> {selectedSegment.startPoint || '—'}
                    </div>
                    <div>
                      <strong>Điểm cuối:</strong> {selectedSegment.endPoint || '—'}
                    </div>
                    <div>
                      <strong>Địa bàn:</strong>{' '}
                      {[
                        selectedSegment.canonicalWard || selectedSegment.wardCommune,
                        selectedSegment.canonicalDistrict || selectedSegment.districtCity,
                      ]
                        .filter(Boolean)
                        .join(', ')}
                    </div>
                    <div>
                      <strong>Số dòng khớp:</strong> {selectedSegment.stateRecords.length} Nhà nước ·{' '}
                      {selectedSegment.ecovisRecords.length} ECOVIS
                    </div>
                  </div>
                </div>

                {selectedSegment.status === 'needs_data' && selectedSegment.needsDataReason && (
                  <div className="rounded border border-[#A7F3D0] bg-[#ECFDF5] px-3 py-2 text-xs text-[#05633B] flex items-start gap-2">
                    <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-[#09a463]" />
                    <span>
                      <strong>Thuộc danh sách "Cần bổ sung dữ liệu":</strong>{' '}
                      {selectedSegment.needsDataReason} Hệ thống không tự động kết luận giá cho các dòng này trừ khi Quản trị viên xác minh rõ phạm vi.
                    </span>
                  </div>
                )}

                {!selectedSegment.verifiedAnchor && (!hasValidStart || !hasValidEnd) && (
                  <div className="rounded border border-[#E5D3A8] bg-[#FFFBEB] px-3 py-2 text-xs text-[#784A0A] flex items-start gap-2">
                    <Info className="h-4 w-4 shrink-0 mt-0.5 text-[#B45309]" />
                    <span>
                      Đoạn đường này <strong>chưa có tọa độ xác minh</strong>. Vui lòng nhập tọa độ hợp lệ cho cả <strong>Điểm đầu (A)</strong> và <strong>Điểm cuối (B)</strong>, hoặc dùng các nút <em>Tìm ứng viên tọa độ OSM</em> / <em>Chấm trên bản đồ</em> trước khi lưu.
                    </span>
                  </div>
                )}

                {/* Action buttons: OSM Discovery + Map Click Pick */}
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={findingCandidates || selectedSegment.streetName === '-'}
                    onClick={() => void handleDiscoverOsmCandidates()}
                    className="banking-btn-secondary !min-h-[34px] !px-3 !text-xs"
                  >
                    {findingCandidates ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Search className="h-3.5 w-3.5" />
                    )}
                    Tìm ứng viên tọa độ OSM
                  </button>

                  <button
                    type="button"
                    onClick={() => setPickMode((m) => (m === 'start' ? null : 'start'))}
                    className={`rounded border px-2.5 py-1.5 text-xs font-medium cursor-pointer ${
                      pickMode === 'start'
                        ? 'border-[#0B5D3F] bg-[#0B5D3F] text-white'
                        : 'border-[#CBD2D9] bg-white text-[#1F2429] hover:bg-[#F3F4F6]'
                    }`}
                  >
                    {pickMode === 'start' ? 'Đang chấm Điểm đầu (A)...' : 'Chấm Điểm đầu (A) trên bản đồ'}
                  </button>

                  <button
                    type="button"
                    onClick={() => setPickMode((m) => (m === 'end' ? null : 'end'))}
                    className={`rounded border px-2.5 py-1.5 text-xs font-medium cursor-pointer ${
                      pickMode === 'end'
                        ? 'border-[#B45309] bg-[#B45309] text-white'
                        : 'border-[#CBD2D9] bg-white text-[#1F2429] hover:bg-[#F3F4F6]'
                    }`}
                  >
                    {pickMode === 'end' ? 'Đang chấm Điểm cuối (B)...' : 'Chấm Điểm cuối (B) trên bản đồ'}
                  </button>
                </div>

                {/* Unverified OSM Candidates (if found) */}
                {(startCandidates.length > 0 || endCandidates.length > 0) && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
                    <div className="rounded border border-[#E2E5E9] bg-white p-2 space-y-1">
                      <div className="font-semibold text-[#0B5D3F]">
                        Ứng viên Điểm đầu (A) — chưa xác minh
                      </div>
                      {startCandidates.length === 0 ? (
                        <div className="text-[#6B7280]">Không tìm thấy ứng viên tự động.</div>
                      ) : (
                        startCandidates.slice(0, 3).map((c) => (
                          <button
                            key={c.id}
                            type="button"
                            onClick={() => {
                              setStartLatInput(String(c.lat));
                              setStartLngInput(String(c.lng));
                            }}
                            className="w-full text-left rounded border border-[#E2E5E9] hover:border-[#0B5D3F] px-2 py-1 cursor-pointer"
                          >
                            <div className="font-medium text-[#1F2429] truncate">{c.label}</div>
                            <div className="font-mono text-[10px] text-[#4B5563]">
                              {c.lat.toFixed(6)}, {c.lng.toFixed(6)}
                            </div>
                          </button>
                        ))
                      )}
                    </div>

                    <div className="rounded border border-[#E2E5E9] bg-white p-2 space-y-1">
                      <div className="font-semibold text-[#B45309]">
                        Ứng viên Điểm cuối (B) — chưa xác minh
                      </div>
                      {endCandidates.length === 0 ? (
                        <div className="text-[#6B7280]">Không tìm thấy ứng viên tự động.</div>
                      ) : (
                        endCandidates.slice(0, 3).map((c) => (
                          <button
                            key={c.id}
                            type="button"
                            onClick={() => {
                              setEndLatInput(String(c.lat));
                              setEndLngInput(String(c.lng));
                            }}
                            className="w-full text-left rounded border border-[#E2E5E9] hover:border-[#B45309] px-2 py-1 cursor-pointer"
                          >
                            <div className="font-medium text-[#1F2429] truncate">{c.label}</div>
                            <div className="font-mono text-[10px] text-[#4B5563]">
                              {c.lat.toFixed(6)}, {c.lng.toFixed(6)}
                            </div>
                          </button>
                        ))
                      )}
                    </div>
                  </div>
                )}

                {/* Interactive OSM Map */}
                <OsmInteractiveMap
                  centerLat={mapCenter.lat}
                  centerLng={mapCenter.lng}
                  initialZoom={16}
                  heightClassName="h-[250px]"
                  polylines={mapPolylines}
                  markers={mapMarkers}
                  onMapClick={pickMode ? handleMapClick : undefined}
                  clickHint={
                    pickMode === 'start'
                      ? 'Nhấp lên bản đồ để đặt tọa độ Điểm đầu (A)'
                      : pickMode === 'end'
                      ? 'Nhấp lên bản đồ để đặt tọa độ Điểm cuối (B)'
                      : null
                  }
                />

                {/* Editable Start / End Coordinate Inputs */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  <div>
                    <label className="block text-[11px] font-medium text-[#0B5D3F] mb-0.5">
                      Đầu (A) · LAT
                    </label>
                    <input
                      value={startLatInput}
                      onChange={(e) => setStartLatInput(e.target.value)}
                      placeholder="12.005860"
                      className="banking-input !py-1.5 !text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-[#0B5D3F] mb-0.5">
                      Đầu (A) · LON
                    </label>
                    <input
                      value={startLngInput}
                      onChange={(e) => setStartLngInput(e.target.value)}
                      placeholder="108.940467"
                      className="banking-input !py-1.5 !text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-[#B45309] mb-0.5">
                      Cuối (B) · LAT
                    </label>
                    <input
                      value={endLatInput}
                      onChange={(e) => setEndLatInput(e.target.value)}
                      placeholder="12.006223"
                      className="banking-input !py-1.5 !text-xs font-mono"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-[#B45309] mb-0.5">
                      Cuối (B) · LON
                    </label>
                    <input
                      value={endLngInput}
                      onChange={(e) => setEndLngInput(e.target.value)}
                      placeholder="108.942966"
                      className="banking-input !py-1.5 !text-xs font-mono"
                    />
                  </div>
                </div>

                {currentValidation.valid && currentValidation.requiresManualGeoConfirmation && (
                  <div className="rounded border border-[#E5D3A8] bg-[#FFFBEB] px-3 py-2.5 text-xs text-[#784A0A] space-y-2">
                    <div className="flex items-start gap-2">
                      <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-[#B45309]" />
                      <span>{currentValidation.manualGeoConfirmationReason}</span>
                    </div>
                    <label className="flex items-start gap-2 pl-6 cursor-pointer font-medium text-[#1F2429]">
                      <input
                        type="checkbox"
                        checked={manualGeoConfirmed}
                        onChange={(e) => setManualGeoConfirmed(e.target.checked)}
                        className="mt-0.5 h-3.5 w-3.5 accent-[#0B5D3F] cursor-pointer"
                      />
                      <span>
                        Tôi (Quản trị viên) đã đối chiếu bản đồ thực tế và xác nhận Điểm đầu (A) &amp; Điểm cuối (B) thuộc đúng đoạn đường này trên địa bàn tỉnh Khánh Hòa.
                      </span>
                    </label>
                  </div>
                )}

                {panelFeedback && (
                  <div
                    className={`rounded border px-3 py-2 text-xs ${
                      panelFeedback.type === 'success'
                        ? 'border-[#D4E4DC] bg-[#F2F8F5] text-[#0B5D3F]'
                        : panelFeedback.type === 'error'
                        ? 'border-[#A7F3D0] bg-[#ECFDF5] text-[#05633B]'
                        : 'border-[#E5D3A8] bg-[#FFFBEB] text-[#784A0A]'
                    }`}
                  >
                    {panelFeedback.message}
                  </div>
                )}

                {/* Confirm / Remove Buttons */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <button
                    type="button"
                    disabled={savingAnchor}
                    onClick={() => void handleSaveVerifiedAnchor()}
                    className="banking-btn-primary !min-h-[38px] !px-4 !text-xs"
                  >
                    {savingAnchor ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <CheckCircle2 className="h-3.5 w-3.5" />
                    )}
                    Xác nhận &amp; Lưu tọa độ đoạn đường
                  </button>

                  {selectedSegment.verifiedAnchor && (
                    <button
                      type="button"
                      disabled={savingAnchor}
                      onClick={() => void handleRemoveVerifiedAnchor()}
                      className="inline-flex items-center gap-1 rounded border border-[#A7F3D0] bg-white px-3 py-2 text-xs font-medium text-[#09a463] hover:bg-[#ECFDF5] cursor-pointer"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      Hủy xác minh đoạn này
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </section>
  );
};
