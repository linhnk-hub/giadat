import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Compass,
  ExternalLink,
  Globe,
  Info,
  Landmark,
  Loader2,
  MapPin,
  RefreshCw,
  Route,
  Search,
  ShieldCheck,
  Store,
} from 'lucide-react';
import type { EcovisRecord, StateLandPriceRecord } from '../../types/valuation';
import {
  searchGoogleLandPricesByLocation,
  type GoogleLandPriceSearchInput,
  type GoogleLandPriceSearchResponse,
} from '../../services/googleMarketPriceSearch';
import {
  buildGoogleMapsLocationCheckUrl,
  formatCurrencyVnd,
  formatDateTimeVi,
  isValidCoordinatePair,
  normalizeVietnameseText,
  sanitizeExternalUrl,
} from '../../utils/formatters';

import { formatDistanceVi } from '../../utils/geoLookup';
import type {
  MarketSurveyComparableItem,
  MarketSurveySearchResult,
} from '../../utils/marketSurveySearch';
import type { OsmRoadsAroundResult } from '../../utils/osmRoadGeometry';
import {
  UNMATCHED_SEGMENT_MESSAGE,
  type CoordinateSegmentMatchResult,
  type MatchedSegmentCandidate,
  type PriceTableSegmentSummary,
} from '../../utils/roadSegmentMatcher';
import {
  OsmInteractiveMap,
  type OsmMapMarkerOverlay,
  type OsmMapPolylineOverlay,
} from '../ui/OsmInteractiveMap';

export type LandPositionOption = 'Vị trí 1' | 'Vị trí 2' | 'Vị trí 3';

export const LAND_POSITION_OPTIONS: readonly LandPositionOption[] = [
  'Vị trí 1',
  'Vị trí 2',
  'Vị trí 3',
] as const;

export const EMPTY_MARKET_REFERENCE_TEXT = 'Chưa có số liệu về giá trị thị trường.';

export const LAND_POSITION_EXPLANATION = {
  title: 'Giải thích vị trí đất',
  generalPrinciple:
    'Trong dữ liệu Bảng giá đất Nhà nước và Khảo sát giá đất ECOVIS hiện có trên hệ thống, mỗi đoạn đường được phân tách độc lập thành 3 mức vị trí (Vị trí 1, Vị trí 2, Vị trí 3). Hệ thống không tự động gán vị trí đất chỉ từ tọa độ GPS hay địa chỉ.',
  positions: [
    {
      position: 'Vị trí 1' as LandPositionOption,
      description:
        'Áp dụng cho thửa đất có ít nhất một mặt tiếp giáp trực tiếp với mặt tiền tuyến đường/đoạn đường được quy định trong bảng giá, có điều kiện kết nối hạ tầng và sinh lợi thuận lợi nhất trên đoạn đường.',
    },
    {
      position: 'Vị trí 2' as LandPositionOption,
      description:
        'Áp dụng cho thửa đất không tiếp giáp trực tiếp mặt tiền đường chính (nằm trong ngõ, hẻm, lối đi thông ra đoạn đường đang tra cứu) có điều kiện tiếp cận ở mức kế tiếp sau Vị trí 1 theo phân loại dữ liệu của đoạn đường.',
    },
    {
      position: 'Vị trí 3' as LandPositionOption,
      description:
        'Áp dụng cho các thửa đất còn lại thuộc phạm vi đoạn đường đang tra cứu có điều kiện tiếp cận, bề rộng lối đi hoặc khoảng cách ra đường chính kém thuận lợi hơn Vị trí 1 và Vị trí 2 theo phân loại dữ liệu của đoạn đường.',
    },
  ],
  legalVerificationNote:
    'Lưu ý đối chiếu: Tiêu chí định lượng chi tiết (bề rộng ngõ/hẻm, chiều sâu hoặc khoảng cách tính từ mặt tiền đường chính) cần được đối chiếu trực tiếp với văn bản quy định bảng giá đất hiện hành của tỉnh Khánh Hòa và hiện trạng tiếp giáp thực tế của thửa đất.',
} as const;

/**
 * Pure matcher checking whether a record's `position` field matches the user-selected
 * land position (`Vị trí 1`, `Vị trí 2`, `Vị trí 3`).
 * When `selectedPosition` is null or empty, returns `true` (shows all positions without auto-assigning).
 */
export function matchesSelectedLandPosition(
  recordPosition: string,
  selectedPosition: LandPositionOption | '' | null | undefined
): boolean {
  if (!selectedPosition) return true;
  const normRec = normalizeVietnameseText(recordPosition).replace(/\s+/g, ' ').trim();
  if (!normRec) return false;

  if (selectedPosition === 'Vị trí 1') {
    return (
      normRec === 'vi tri 1' ||
      normRec === 'vt1' ||
      normRec === 'vt 1' ||
      normRec === '1' ||
      /\b(vi tri 1|vt\s*1)\b/.test(normRec)
    );
  }
  if (selectedPosition === 'Vị trí 2') {
    return (
      normRec === 'vi tri 2' ||
      normRec === 'vt2' ||
      normRec === 'vt 2' ||
      normRec === '2' ||
      /\b(vi tri 2|vt\s*2)\b/.test(normRec)
    );
  }
  if (selectedPosition === 'Vị trí 3') {
    return (
      normRec === 'vi tri 3' ||
      normRec === 'vt3' ||
      normRec === 'vt 3' ||
      normRec === '3' ||
      /\b(vi tri 3|vt\s*3)\b/.test(normRec)
    );
  }
  return normRec === normalizeVietnameseText(selectedPosition);
}

/**
 * Filters State Price or ECOVIS records by the user-selected land position (`Vị trí 1`, `Vị trí 2`, `Vị trí 3`).
 * Never mutates the input array or fabricates new values.
 */
export function filterRecordsByLandPosition<T extends { position: string }>(
  records: readonly T[],
  selectedPosition: LandPositionOption | '' | null | undefined
): T[] {
  if (!selectedPosition) return [...records];
  return records.filter((r) => matchesSelectedLandPosition(r.position, selectedPosition));
}

function formatPriceRange(min: number | null, max: number | null): string {
  if (min === null || max === null) return 'Chưa có số liệu';
  if (min === max) return formatCurrencyVnd(min);
  return `${formatCurrencyVnd(min)} – ${formatCurrencyVnd(max)}`;
}

interface ParcelMapAndSegmentCardProps {
  latitude: number | null;
  longitude: number | null;
  coordSource: 'exif' | 'ocr' | 'manual' | 'manual_address';
  currentUnitName?: string;
  districtCity: string;
  wardCommune: string;
  streetName?: string;
  ocrStreetName?: string | null;
  ocrWardCommune?: string | null;
  gpsStreetName?: string | null;
  gpsWardCommune?: string | null;
  selectedLandType?: string;
  loadingOsm: boolean;
  osmResult: OsmRoadsAroundResult | null;
  segmentMatch: CoordinateSegmentMatchResult | null;
  selectedSegmentKey?: string | null;
  onSelectSegment?: (segment: PriceTableSegmentSummary) => void;
  fallbackStateRecords?: StateLandPriceRecord[];
  fallbackEcovisRecords?: EcovisRecord[];
  marketSearchResult?: MarketSurveySearchResult | null;
  loadingMarketSources?: boolean;
  selectedLandPosition?: LandPositionOption | null;
  onSelectLandPosition?: (position: LandPositionOption | null) => void;
  manualGeocodeStatus?: 'idle' | 'loading' | 'resolved' | 'not_found' | 'error';
  manualGeocodeMessage?: string | null;
  manualGeocodeDisplayName?: string | null;
  onRetryManualGeocode?: () => void;
  onEditManualAddress?: () => void;
}

export interface RecognizedOrManualRouteAndWard {
  streetLabel: string;
  wardLabel: string;
}

/**
 * Resolves the street name (`tên đường`) and ward/commune (`xã phường`) strictly from
 * GPS recognition (reverse geocode / OCR / GPS OSM road) or manual user input,
 * never pulling internal dataset `canonicalWard` or `canonicalDistrict` into "Tuyến đường & Địa bàn".
 */
export function resolveRecognizedOrManualRouteAndWard(params: {
  coordSource: 'exif' | 'ocr' | 'manual' | 'manual_address';
  streetName?: string | null;
  currentUnitName?: string | null;
  wardCommune?: string | null;
  gpsStreetName?: string | null;
  gpsWardCommune?: string | null;
  ocrStreetName?: string | null;
  ocrWardCommune?: string | null;
}): RecognizedOrManualRouteAndWard {
  const manualStreet = (params.streetName || '').trim();
  const manualWard =
    (params.currentUnitName || '').trim() || (params.wardCommune || '').trim();
  const gpsStreet =
    (params.gpsStreetName || '').trim() || (params.ocrStreetName || '').trim();
  const gpsWard =
    (params.gpsWardCommune || '').trim() || (params.ocrWardCommune || '').trim();

  if (params.coordSource === 'manual_address') {
    return {
      streetLabel: manualStreet,
      wardLabel: manualWard,
    };
  }

  return {
    streetLabel: manualStreet || gpsStreet,
    wardLabel: manualWard || gpsWard,
  };
}

function filterRecordByLandType(recordLandType: string, selectedLandType?: string): boolean {
  const filter = (selectedLandType || '').trim();
  if (!filter) return true;
  const normFilter = normalizeVietnameseText(filter);
  if (normFilter === 'tat ca' || normFilter === 'tat ca loai dat') return true;
  const normRec = normalizeVietnameseText(recordLandType);
  if (!normRec) return false;
  return normRec === normFilter || normRec.includes(normFilter) || normFilter.includes(normRec);
}

export interface ResolvedRoadSegmentSelectionState {
  mode:
    | 'auto_concluded_single'
    | 'user_selected_verified'
    | 'user_selected_suggested'
    | 'awaiting_user_selection'
    | 'insufficient_basis';
  activeVerifiedCandidate: MatchedSegmentCandidate | null;
  activeSuggestedSegment: PriceTableSegmentSummary | null;
  activeSegment: PriceTableSegmentSummary | null;
  suggestedSegments: PriceTableSegmentSummary[];
  matchedStateRecords: StateLandPriceRecord[];
  matchedEcovisRecords: EcovisRecord[];
  matchedLandTypes: string[];
}

/**
 * Pure state resolver for Gate 2.2.3 User-Driven Road Segment Selection:
 * - Single unambiguous verified segment -> auto_concluded_single
 * - Multiple candidates (verified or coordinate-based suggested segments) -> never auto-selects;
 *   lists suggestions and resolves the exact segment once the user selects `selectedSegmentKey`.
 * - Insufficient basis -> never auto-selects a wrong segment.
 */
export function resolveRoadSegmentSelectionState(params: {
  segmentMatch: CoordinateSegmentMatchResult | null;
  selectedSegmentKey: string | null;
  selectedLandType?: string;
}): ResolvedRoadSegmentSelectionState {
  const { segmentMatch, selectedSegmentKey, selectedLandType = '' } = params;
  if (!segmentMatch) {
    return {
      mode: 'insufficient_basis',
      activeVerifiedCandidate: null,
      activeSuggestedSegment: null,
      activeSegment: null,
      suggestedSegments: [],
      matchedStateRecords: [],
      matchedEcovisRecords: [],
      matchedLandTypes: [],
    };
  }

  // 1. Single unambiguous verified match -> auto-concluded
  if (segmentMatch.concludedSegment) {
    const c = segmentMatch.concludedSegment;
    return {
      mode: 'auto_concluded_single',
      activeVerifiedCandidate: c,
      activeSuggestedSegment: null,
      activeSegment: c.segment,
      suggestedSegments: [c.segment],
      matchedStateRecords: c.matchedStateRecords,
      matchedEcovisRecords: c.matchedEcovisRecords,
      matchedLandTypes: c.matchedLandTypes,
    };
  }

  // 2. Multiple verified candidates -> user selects from verifiedCandidates
  if (segmentMatch.status === 'ambiguous_multiple_segments') {
    const chosenCand = selectedSegmentKey
      ? segmentMatch.verifiedCandidates.find(
          (c) => c.segment.segmentKey === selectedSegmentKey
        ) ?? null
      : null;

    if (chosenCand) {
      return {
        mode: 'user_selected_verified',
        activeVerifiedCandidate: chosenCand,
        activeSuggestedSegment: null,
        activeSegment: chosenCand.segment,
        suggestedSegments: segmentMatch.verifiedCandidates.map((c) => c.segment),
        matchedStateRecords: chosenCand.matchedStateRecords,
        matchedEcovisRecords: chosenCand.matchedEcovisRecords,
        matchedLandTypes: chosenCand.matchedLandTypes,
      };
    }

    return {
      mode: 'awaiting_user_selection',
      activeVerifiedCandidate: null,
      activeSuggestedSegment: null,
      activeSegment: null,
      suggestedSegments: segmentMatch.verifiedCandidates.map((c) => c.segment),
      matchedStateRecords: [],
      matchedEcovisRecords: [],
      matchedLandTypes: [],
    };
  }

  // 3. Coordinate-based suggested segments from price table (`unverifiedStreetSegments`)
  if (segmentMatch.unverifiedStreetSegments.length > 0) {
    const chosenSeg = selectedSegmentKey
      ? segmentMatch.unverifiedStreetSegments.find(
          (s) => s.segmentKey === selectedSegmentKey
        ) ?? null
      : null;

    if (chosenSeg) {
      const matchedStateRecords = chosenSeg.stateRecords.filter((r) =>
        filterRecordByLandType(r.landType, selectedLandType)
      );
      const matchedEcovisRecords = chosenSeg.ecovisRecords.filter((r) =>
        filterRecordByLandType(r.landType, selectedLandType)
      );
      const matchedLandTypes = Array.from(
        new Set([
          ...matchedStateRecords.map((r) => r.landType.trim()).filter(Boolean),
          ...matchedEcovisRecords.map((r) => r.landType.trim()).filter(Boolean),
        ])
      );
      return {
        mode: 'user_selected_suggested',
        activeVerifiedCandidate: null,
        activeSuggestedSegment: chosenSeg,
        activeSegment: chosenSeg,
        suggestedSegments: segmentMatch.unverifiedStreetSegments,
        matchedStateRecords,
        matchedEcovisRecords,
        matchedLandTypes,
      };
    }

    return {
      mode: 'awaiting_user_selection',
      activeVerifiedCandidate: null,
      activeSuggestedSegment: null,
      activeSegment: null,
      suggestedSegments: segmentMatch.unverifiedStreetSegments,
      matchedStateRecords: [],
      matchedEcovisRecords: [],
      matchedLandTypes: [],
    };
  }

  // 4. Insufficient basis to determine or suggest any road segment
  return {
    mode: 'insufficient_basis',
    activeVerifiedCandidate: null,
    activeSuggestedSegment: null,
    activeSegment: null,
    suggestedSegments: [],
    matchedStateRecords: [],
    matchedEcovisRecords: [],
    matchedLandTypes: [],
  };
}

function getCoordSourceLabel(
  source: 'exif' | 'ocr' | 'manual' | 'manual_address'
): string {
  if (source === 'exif') return 'GPS EXIF từ ảnh gốc';
  if (source === 'ocr') return 'Tọa độ OCR đọc từ chữ trên ảnh';
  if (source === 'manual_address') return 'Định vị từ địa chỉ nhập thủ công';
  return 'Tọa độ nhập thủ công';
}

export const ParcelMapAndSegmentCard: React.FC<ParcelMapAndSegmentCardProps> = ({
  latitude,
  longitude,
  coordSource,
  currentUnitName,
  districtCity,
  wardCommune,
  streetName = '',
  ocrStreetName,
  ocrWardCommune,
  gpsStreetName,
  gpsWardCommune,
  selectedLandType = '',
  loadingOsm,
  osmResult,
  segmentMatch,
  selectedSegmentKey,
  onSelectSegment,
  fallbackStateRecords = [],
  fallbackEcovisRecords = [],
  marketSearchResult = null,
  loadingMarketSources = false,
  selectedLandPosition,
  onSelectLandPosition,
  manualGeocodeStatus = 'idle',
  manualGeocodeMessage = null,
  manualGeocodeDisplayName = null,
  onRetryManualGeocode,
  onEditManualAddress,
}) => {
  const [internalSelectedKey, setInternalSelectedKey] = useState<string | null>(null);
  const [internalSelectedPosition, setInternalSelectedPosition] =
    useState<LandPositionOption | null>(null);

  const effectiveSelectedKey =
    selectedSegmentKey !== undefined ? selectedSegmentKey : internalSelectedKey;
  const effectiveSelectedPosition =
    selectedLandPosition !== undefined ? selectedLandPosition : internalSelectedPosition;

  const handleChooseSegment = (segment: PriceTableSegmentSummary) => {
    setInternalSelectedKey(segment.segmentKey);
    onSelectSegment?.(segment);
  };

  const handleChooseLandPosition = (pos: LandPositionOption | null) => {
    setInternalSelectedPosition(pos);
    onSelectLandPosition?.(pos);
  };

  const hasValidCoordinates = isValidCoordinatePair(latitude, longitude);

  const selectionState = useMemo(
    () =>
      resolveRoadSegmentSelectionState({
        segmentMatch,
        selectedSegmentKey: effectiveSelectedKey,
        selectedLandType,
      }),
    [segmentMatch, effectiveSelectedKey, selectedLandType]
  );

  const activeDisplayCandidate = selectionState.activeVerifiedCandidate;
  const activeSuggestedSegment = selectionState.activeSuggestedSegment;

  // Build map vector overlays: nearby roads, nearest road, matched segment & perpendicular projection line
  const mapPolylines = useMemo<OsmMapPolylineOverlay[]>(() => {
    if (!hasValidCoordinates || latitude === null || longitude === null) return [];
    const lines: OsmMapPolylineOverlay[] = [];

    if (osmResult?.ways) {
      // Draw nearby named roads subtly for spatial context
      for (const w of osmResult.ways.slice(0, 60)) {
        if (!w.name) continue;
        lines.push({
          id: `bg_${w.id}`,
          points: w.geometry,
          color: '#64748B',
          width: 2.5,
          opacity: 0.35,
        });
      }
    }

    const nearest = segmentMatch?.nearestNamedOsmRoad ?? segmentMatch?.nearestOsmRoad;
    if (nearest && nearest.way.geometry.length >= 2) {
      lines.push({
        id: `nearest_${nearest.way.id}`,
        points: nearest.way.geometry,
        color: '#2563EB',
        width: 4.5,
        opacity: 0.78,
      });

      // Dashed line from parcel GPS to nearest road projection (if <= 300m)
      if (nearest.projection.perpendicularDistanceMeters <= 300) {
        lines.push({
          id: 'perp_nearest',
          points: [
            { lat: latitude, lng: longitude },
            nearest.projection.projectedPoint,
          ],
          color: '#2563EB',
          width: 2,
          dashed: true,
          opacity: 0.85,
        });
      }
    }

    // Highlight active verified segment (or all ambiguous candidates)
    const segmentsToDraw = activeDisplayCandidate
      ? [activeDisplayCandidate]
      : segmentMatch?.verifiedCandidates ?? [];

    for (const cand of segmentsToDraw) {
      lines.push({
        id: `seg_${cand.segment.anchorHash}`,
        points: cand.segmentPolyline,
        color: '#09a463',
        width: 6,
        dashed: cand.geometrySource === 'verified_anchor_line',
        opacity: 0.92,
      });
      lines.push({
        id: `perp_seg_${cand.segment.anchorHash}`,
        points: [{ lat: latitude, lng: longitude }, cand.projectedPoint],
        color: '#09a463',
        width: 2.5,
        dashed: true,
        opacity: 0.9,
      });
    }

    return lines;
  }, [hasValidCoordinates, osmResult, segmentMatch, activeDisplayCandidate, latitude, longitude]);

  const mapMarkers = useMemo<OsmMapMarkerOverlay[]>(() => {
    if (!hasValidCoordinates || latitude === null || longitude === null) return [];
    const out: OsmMapMarkerOverlay[] = [
      {
        id: 'parcel_point',
        lat: latitude,
        lng: longitude,
        label:
          coordSource === 'manual_address' ? 'Vị trí địa chỉ tra cứu' : 'Lô đất (GPS)',
        variant: 'parcel',
      },
    ];

    const segToMark = activeDisplayCandidate ?? segmentMatch?.verifiedCandidates[0] ?? null;
    if (segToMark) {
      out.push(
        {
          id: 'seg_start',
          lat: segToMark.anchor.startLat,
          lng: segToMark.anchor.startLng,
          label: segToMark.segment.startPoint || 'Điểm đầu',
          badgeText: 'A',
          variant: 'start',
        },
        {
          id: 'seg_end',
          lat: segToMark.anchor.endLat,
          lng: segToMark.anchor.endLng,
          label: segToMark.segment.endPoint || 'Điểm cuối',
          badgeText: 'B',
          variant: 'end',
        },
        {
          id: 'seg_proj',
          lat: segToMark.projectedPoint.lat,
          lng: segToMark.projectedPoint.lng,
          label: 'Hình chiếu lên đoạn đường',
          variant: 'projected',
        }
      );
    }

    return out;
  }, [hasValidCoordinates, latitude, longitude, coordSource, activeDisplayCandidate, segmentMatch]);

  const nearestRoad = segmentMatch?.nearestNamedOsmRoad ?? segmentMatch?.nearestOsmRoad ?? null;
  const proximityClass = segmentMatch?.roadProximityClass ?? 'outside_road';
  const proximityLabel =
    segmentMatch?.roadProximityLabel ?? 'Chưa có dữ liệu khoảng cách tới tuyến đường';

  const legacyAdminLabel = [wardCommune.trim(), districtCity.trim()]
    .filter(Boolean)
    .join(', ');
  const adminAreaLabel = currentUnitName?.trim()
    ? `${currentUnitName.trim()}, Tỉnh Khánh Hòa`
    : legacyAdminLabel;

  const recognizedOrManualRouteAndWard = useMemo(
    () =>
      resolveRecognizedOrManualRouteAndWard({
        coordSource,
        streetName,
        currentUnitName,
        wardCommune,
        gpsStreetName: gpsStreetName || nearestRoad?.roadName || null,
        gpsWardCommune: gpsWardCommune || null,
        ocrStreetName: ocrStreetName || null,
        ocrWardCommune: ocrWardCommune || null,
      }),
    [
      coordSource,
      streetName,
      currentUnitName,
      wardCommune,
      gpsStreetName,
      nearestRoad?.roadName,
      gpsWardCommune,
      ocrStreetName,
      ocrWardCommune,
    ]
  );

  const googleSearchInput = useMemo<GoogleLandPriceSearchInput>(
    () => ({
      sourceType: coordSource === 'exif' || coordSource === 'ocr' ? 'ocr_gps' : 'manual',
      latitude,
      longitude,
      streetName: recognizedOrManualRouteAndWard.streetLabel,
      wardOrUnitName: recognizedOrManualRouteAndWard.wardLabel,
      districtCity: currentUnitName?.trim() ? '' : districtCity.trim(),
      landType: selectedLandType,
    }),
    [
      coordSource,
      latitude,
      longitude,
      recognizedOrManualRouteAndWard.streetLabel,
      recognizedOrManualRouteAndWard.wardLabel,
      currentUnitName,
      districtCity,
      selectedLandType,
    ]
  );

  const [googlePriceSearchState, setGooglePriceSearchState] = useState<{
    loading: boolean;
    response: GoogleLandPriceSearchResponse | null;
  }>({
    loading: false,
    response: null,
  });

  const googleAbortRef = useRef<AbortController | null>(null);
  const comparableItemsRef = useRef(marketSearchResult?.items);
  comparableItemsRef.current = marketSearchResult?.items;

  const triggerGooglePriceSearch = useCallback(
    async (input: GoogleLandPriceSearchInput) => {
      googleAbortRef.current?.abort();
      const hasAnyLoc = Boolean(
        input.streetName?.trim() ||
          input.wardOrUnitName?.trim() ||
          input.districtCity?.trim()
      );
      if (!hasAnyLoc) {
        setGooglePriceSearchState({ loading: false, response: null });
        return;
      }

      const controller = new AbortController();
      googleAbortRef.current = controller;
      setGooglePriceSearchState((prev) => ({ ...prev, loading: true }));

      try {
        const res = await searchGoogleLandPricesByLocation(input, {
          signal: controller.signal,
          comparableItems: comparableItemsRef.current,
        });
        if (!controller.signal.aborted) {
          setGooglePriceSearchState({ loading: false, response: res });
        }
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
        if (!controller.signal.aborted) {
          setGooglePriceSearchState((prev) => ({ ...prev, loading: false }));
        }
      }
    },
    []
  );

  useEffect(() => {
    const hasAnyLoc = Boolean(
      googleSearchInput.streetName?.trim() ||
        googleSearchInput.wardOrUnitName?.trim() ||
        googleSearchInput.districtCity?.trim()
    );
    if (!hasAnyLoc) {
      googleAbortRef.current?.abort();
      setGooglePriceSearchState({ loading: false, response: null });
      return;
    }

    const timer = setTimeout(() => {
      void triggerGooglePriceSearch(googleSearchInput);
    }, 380);

    return () => {
      clearTimeout(timer);
      googleAbortRef.current?.abort();
    };
  }, [googleSearchInput, triggerGooglePriceSearch]);

  const fallbackMatchedLandTypes = useMemo(
    () =>
      Array.from(
        new Set([
          ...fallbackStateRecords.map((r) => r.landType.trim()).filter(Boolean),
          ...fallbackEcovisRecords.map((r) => r.landType.trim()).filter(Boolean),
        ])
      ),
    [fallbackStateRecords, fallbackEcovisRecords]
  );

  return (
    <div className="banking-card overflow-hidden divide-y divide-[#E2E5E9]">
      {/* SECTION A: VỊ TRÍ LÔ ĐẤT TRÊN BẢN ĐỒ */}
      {(hasValidCoordinates ||
        manualGeocodeStatus === 'loading' ||
        manualGeocodeStatus === 'not_found' ||
        manualGeocodeStatus === 'error') && (
        <section>
          <div className="px-4 py-3 sm:px-5 border-b border-[#E2E5E9] flex flex-wrap items-center justify-between gap-2 bg-white">
            <div className="flex items-center gap-2">
              <Compass className="h-4 w-4 text-[#09a463] shrink-0" />
              <h3 className="text-[14px] font-bold uppercase tracking-wide text-[#1F2429]">
                Vị trí lô đất trên bản đồ
              </h3>
            </div>
            {hasValidCoordinates ? (
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#374151]">
                  <MapPin className="h-3 w-3 text-[#09a463]" />
                  {getCoordSourceLabel(coordSource)}
                </span>
                {buildGoogleMapsLocationCheckUrl(latitude, longitude) && (
                  <a
                    href={buildGoogleMapsLocationCheckUrl(latitude, longitude)!}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 rounded border border-[#D4E4DC] bg-[#F2F8F5] px-2.5 py-1 text-[11px] font-semibold text-[#0B5D3F] hover:bg-[#E3F2EA]"
                  >
                    <span>Kiểm tra vị trí trên Google Maps</span>
                    <ExternalLink className="h-3 w-3" />
                  </a>
                )}
              </div>
            ) : manualGeocodeStatus === 'loading' ? (
              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#4B5563]">
                <Loader2 className="h-3 w-3 animate-spin text-[#09a463]" />
                Đang định vị địa chỉ...
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#B45309]">
                <AlertTriangle className="h-3 w-3" />
                Chưa xác định được vị trí trên bản đồ
              </span>
            )}
          </div>

          <div className="p-4 sm:p-5 space-y-3.5">
            {hasValidCoordinates && latitude !== null && longitude !== null ? (
              <>
                {/* Minimalist Spatial Readout (divided by thin rules instead of nested boxes) */}
                <dl className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs pb-3 border-b border-[#E2E5E9]">
                  <div>
                    <dt className="text-[11px] text-[#6B7280]">
                      {coordSource === 'manual_address'
                        ? 'Tọa độ địa chỉ định vị (WGS84)'
                        : 'Điểm tọa độ GPS (WGS84)'}
                    </dt>
                    <dd className="mt-0.5 font-mono font-semibold text-[#1F2429]">
                      {latitude.toFixed(6)}, {longitude.toFixed(6)}
                    </dd>
                    {buildGoogleMapsLocationCheckUrl(latitude, longitude) && (
                      <dd className="mt-1">
                        <a
                          href={buildGoogleMapsLocationCheckUrl(latitude, longitude)!}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#09a463] hover:underline"
                        >
                          <span>Xem trên Google Maps</span>
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      </dd>
                    )}
                  </div>


                  <div>
                    <dt className="text-[11px] text-[#6B7280]">Tên đường</dt>
                    <dd className="mt-0.5 font-semibold text-[#1F2429]">
                      {loadingOsm ? (
                        <span className="inline-flex items-center gap-1 text-[#4B5563] font-normal">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          Đang đối chiếu OSM...
                        </span>
                      ) : nearestRoad?.roadName ? (
                        nearestRoad.roadName
                      ) : streetName.trim() ? (
                        streetName.trim()
                      ) : (
                        'Chưa có tuyến đường đặt tên gần điểm này'
                      )}
                    </dd>
                    {ocrStreetName &&
                      nearestRoad?.roadName &&
                      ocrStreetName.trim().toLowerCase() !== nearestRoad.roadName.trim().toLowerCase() && (
                        <div className="mt-0.5 text-[10px] text-[#B45309]">
                          OCR đọc: "{ocrStreetName}" (khác tên đường gần nhất)
                        </div>
                      )}
                  </div>

                  <div>
                    <dt className="text-[11px] text-[#6B7280]">Khoảng cách tới tuyến đường gần nhất</dt>
                    <dd className="mt-0.5 flex flex-wrap items-center gap-1.5">
                      <span className="font-mono font-semibold text-[#1F2429]">
                        {loadingOsm
                          ? '...'
                          : nearestRoad
                          ? formatDistanceVi(nearestRoad.projection.perpendicularDistanceMeters)
                          : 'Không xác định'}
                      </span>
                      {!loadingOsm && (
                        <span
                          className={`text-[10px] font-semibold ${
                            proximityClass === 'on_road'
                              ? 'text-[#0B5D3F]'
                              : proximityClass === 'near_road'
                              ? 'text-[#92400E]'
                              : 'text-[#09a463]'
                          }`}
                        >
                          ({proximityLabel})
                        </span>
                      )}
                    </dd>
                  </div>

                  <div>
                    <dt className="text-[11px] text-[#6B7280]">Địa chỉ</dt>
                    <dd className="mt-0.5 font-semibold text-[#1F2429]">
                      {adminAreaLabel || manualGeocodeDisplayName || 'Chưa xác định đầy đủ địa chỉ'}
                    </dd>
                    {currentUnitName?.trim() && legacyAdminLabel && (
                      <div className="mt-0.5 text-[10px] text-[#6B7280]">
                        Trước 01/07/2025: {legacyAdminLabel}
                      </div>
                    )}
                    {coordSource === 'manual_address' && manualGeocodeDisplayName && (
                      <div className="mt-0.5 text-[10px] text-[#0B5D3F]">
                        Định vị bản đồ: {manualGeocodeDisplayName}
                      </div>
                    )}
                  </div>
                </dl>

                {manualGeocodeStatus === 'loading' && (
                  <div className="flex items-center gap-2 text-xs text-[#4B5563]">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[#09a463] shrink-0" />
                    <span>Đang cập nhật vị trí mới trên bản đồ theo địa chỉ vừa thay đổi...</span>
                  </div>
                )}

                {osmResult && !osmResult.available && osmResult.note && (
                  <div className="text-xs text-[#784A0A] flex items-start gap-2">
                    <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-[#B45309]" />
                    <span>{osmResult.note}</span>
                  </div>
                )}

                {/* Interactive OpenStreetMap View + Google Maps Link */}
                <OsmInteractiveMap
                  centerLat={latitude}
                  centerLng={longitude}
                  initialZoom={17}
                  polylines={mapPolylines}
                  markers={mapMarkers}
                  googleMapsLat={latitude}
                  googleMapsLng={longitude}
                />

                <p className="text-[11px] text-[#4B5563] pt-2 border-t border-[#E2E5E9] flex items-start gap-2">
                  <Info className="h-3.5 w-3.5 shrink-0 mt-0.5 text-[#6B7280]" />
                  <span>
                    <strong>Lưu ý pháp lý &amp; độ tin cậy:</strong> Tọa độ GPS từ ảnh (EXIF/OCR), định vị địa chỉ OpenStreetMap hoặc nhập tay chỉ phục vụ định vị tham khảo trên bản đồ, <strong>không phải bằng chứng pháp lý về ranh giới thửa đất</strong>. Tên đường trên ảnh OCR chỉ là gợi ý ban đầu, không dùng để tự kết luận vị trí giá đất.
                  </span>
                </p>
              </>
            ) : manualGeocodeStatus === 'loading' ? (
              <div className="py-6 flex flex-col sm:flex-row items-center justify-center gap-2.5 text-xs text-[#4B5563]">
                <Loader2 className="h-4 w-4 animate-spin text-[#09a463] shrink-0" />
                <span>
                  Đang định vị địa chỉ nhập thủ công trên bản đồ OpenStreetMap (Khánh Hòa)...
                </span>
              </div>
            ) : (
              <div className="space-y-3 text-xs">
                <div className="flex items-start gap-2 text-[#784A0A]">
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-[#B45309]" />
                  <div className="space-y-1">
                    <div className="font-semibold text-[#1F2429]">
                      Chưa xác định được vị trí địa chỉ trên bản đồ
                    </div>
                    <p className="text-[#4B5563] leading-relaxed">
                      {manualGeocodeMessage ||
                        'Không tìm thấy tọa độ tương ứng trên OpenStreetMap cho địa chỉ đã nhập. Hệ thống không tự tạo tọa độ giả và không đặt marker sai vị trí.'}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2 pl-6">
                  {onEditManualAddress && (
                    <button
                      type="button"
                      onClick={onEditManualAddress}
                      className="banking-btn-secondary !min-h-[34px] !px-3 !text-xs"
                    >
                      Chỉnh sửa địa chỉ
                    </button>
                  )}
                  {onRetryManualGeocode && (
                    <button
                      type="button"
                      onClick={onRetryManualGeocode}
                      className="banking-btn-primary !min-h-[34px] !px-3 !text-xs"
                    >
                      Thử lại định vị bản đồ
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        </section>
      )}

      {/* SECTION B: ĐỐI CHIẾU DỮ LIỆU */}
      <section>
        <div className="px-4 py-3 sm:px-5 border-b border-[#E2E5E9] flex flex-wrap items-center justify-between gap-2 bg-white">
          <div className="flex items-center gap-2">
            <Route className="h-4 w-4 text-[#0B5D3F] shrink-0" />
            <h3 className="text-[14px] font-bold uppercase tracking-wide text-[#1F2429]">
              Đối chiếu dữ liệu
            </h3>
          </div>
          {segmentMatch && (
            <span
              className={`inline-flex items-center gap-1 text-[11px] font-semibold ${
                selectionState.mode === 'auto_concluded_single' ||
                selectionState.mode === 'user_selected_verified' ||
                selectionState.mode === 'user_selected_suggested'
                  ? 'text-[#0B5D3F]'
                  : selectionState.mode === 'awaiting_user_selection'
                  ? 'text-[#92400E]'
                  : 'text-[#4B5563]'
              }`}
            >
              {selectionState.mode === 'auto_concluded_single' ? (
                <>
                  <ShieldCheck className="h-3.5 w-3.5" />
                  Đã xác định đoạn đường
                </>
              ) : selectionState.mode === 'user_selected_verified' ||
                selectionState.mode === 'user_selected_suggested' ? (
                <>
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  Đoạn đường đã chọn
                </>
              ) : selectionState.mode === 'awaiting_user_selection' ? (
                <>
                  <AlertTriangle className="h-3.5 w-3.5" />
                  Chọn đoạn đường gợi ý ({selectionState.suggestedSegments.length} đoạn)
                </>
              ) : (
                'Chưa đủ căn cứ kết luận tự động'
              )}
            </span>
          )}
        </div>

        <div className="p-4 sm:p-5 space-y-4">
          {loadingOsm && !segmentMatch && hasValidCoordinates ? (
            <div className="flex items-center gap-2 text-xs text-[#4B5563]">
              <Loader2 className="h-4 w-4 animate-spin text-[#0B5D3F]" />
              <span>Đang chiếu tọa độ lô đất lên hình học tuyến đường và đối chiếu bảng giá...</span>
            </div>
          ) : (
            <>
              {/* Case 1: Ambiguous multiple verified candidates — require explicit user selection */}
              {segmentMatch?.status === 'ambiguous_multiple_segments' && (
                <div className="space-y-2.5 pb-3 border-b border-[#E2E5E9]">
                  <div className="text-xs text-[#784A0A] flex items-start gap-2">
                    <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-[#B45309]" />
                    <div className="space-y-0.5">
                      <div className="font-semibold">
                        Hệ thống gợi ý {segmentMatch.verifiedCandidates.length} đoạn đường phù hợp — vui lòng chọn đoạn đường tương ứng với vị trí thực tế
                      </div>
                      <div className="text-[#4B5563]">{segmentMatch.reasonDetail}</div>
                    </div>
                  </div>

                  <div className="divide-y divide-[#E2E5E9] border-t border-b border-[#E2E5E9]">
                    {segmentMatch.verifiedCandidates.map((cand) => {
                      const selected =
                        effectiveSelectedKey === cand.segment.segmentKey;
                      return (
                        <button
                          key={cand.segment.segmentKey}
                          type="button"
                          onClick={() => handleChooseSegment(cand.segment)}
                          className={`w-full text-left py-2.5 px-2 transition-colors cursor-pointer ${
                            selected
                              ? 'bg-[#F2F8F5]'
                              : 'bg-white hover:bg-[#F8F9FA]'
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                            <span className="font-semibold text-[#1F2429]">
                              {cand.segment.streetName} · {cand.segment.roadSegment}
                            </span>
                            <span className="font-mono text-[#0B5D3F]">
                              Cách tim đoạn: {formatDistanceVi(cand.perpendicularDistanceMeters)}
                            </span>
                          </div>
                          <div className="mt-0.5 text-[11px] text-[#4B5563]">
                            Vị trí tương đối: cách điểm đầu {Math.round(cand.distanceFromStartMeters)} m / {Math.round(cand.segmentLengthMeters)} m ({cand.relativePercent}%)
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Case 2: Matched single verified segment OR user-confirmed candidate from ambiguous list */}
              {activeDisplayCandidate && (
                <VerifiedSegmentDetails
                  candidate={activeDisplayCandidate}
                  routeAndWard={recognizedOrManualRouteAndWard}
                  showingAllLandTypes={Boolean(segmentMatch?.showingAllLandTypes)}
                  userConfirmedFromAmbiguous={
                    segmentMatch?.status === 'ambiguous_multiple_segments'
                  }
                  selectedLandPosition={effectiveSelectedPosition}
                  onSelectLandPosition={handleChooseLandPosition}
                  marketSearchResult={marketSearchResult}
                  loadingMarketSources={loadingMarketSources}
                  googlePriceSearchState={googlePriceSearchState}
                  onRefreshGooglePriceSearch={() => void triggerGooglePriceSearch(googleSearchInput)}
                />
              )}

              {/* Case 3: Coordinate-based suggested segments or manual address / insufficient basis */}
              {!activeDisplayCandidate &&
                segmentMatch?.status !== 'ambiguous_multiple_segments' && (
                  <div className="space-y-4">
                    {segmentMatch && !activeSuggestedSegment && (
                      <div className="pb-3 border-b border-[#E2E5E9] text-xs text-[#05633B] flex items-start gap-2">
                        <Info className="h-4 w-4 shrink-0 mt-0.5 text-[#09a463]" />
                        <div className="space-y-0.5">
                          <div className="font-bold text-[13px] text-[#1F2429]">
                            {segmentMatch.unverifiedStreetSegments.length > 0
                              ? 'Chọn đoạn đường phù hợp từ danh sách gợi ý'
                              : UNMATCHED_SEGMENT_MESSAGE}
                          </div>
                          <div className="leading-relaxed text-[#4B5563]">
                            {segmentMatch.reasonDetail}
                          </div>
                        </div>
                      </div>
                    )}

                    {/* Manual address summary when looking up without GPS coordinates */}
                    {!segmentMatch && (streetName.trim() || adminAreaLabel) && (
                      <div className="pb-3 border-b border-[#E2E5E9] text-xs">
                        <div className="text-[11px] text-[#6B7280]">Thông tin vị trí / tuyến đường đang tra cứu</div>
                        <div className="mt-0.5 font-semibold text-[#1F2429]">
                          {streetName.trim() || 'Tất cả tuyến đường thuộc địa bàn'}
                        </div>
                        {adminAreaLabel && (
                          <div className="text-[11px] text-[#4B5563] mt-0.5">{adminAreaLabel}</div>
                        )}
                      </div>
                    )}

                    {/* User-selectable list of suggested road segments matching the current coordinate/street */}
                    {segmentMatch && segmentMatch.unverifiedStreetSegments.length > 0 && (
                      <div className="space-y-2 pb-3 border-b border-[#E2E5E9]">
                        <div className="text-xs font-semibold text-[#374151]">
                          Đoạn đường gợi ý theo vị trí ({segmentMatch.unverifiedStreetSegments.length} đoạn) — bấm chọn đoạn đường phù hợp để tra cứu:
                        </div>
                        <div className="divide-y divide-[#E2E5E9] border-t border-b border-[#E2E5E9]">
                          {segmentMatch.unverifiedStreetSegments.map((seg) => {
                            const isSelected = effectiveSelectedKey === seg.segmentKey;
                            return (
                              <button
                                key={seg.segmentKey}
                                type="button"
                                onClick={() => handleChooseSegment(seg)}
                                className={`w-full text-left py-2.5 px-2 text-xs flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 transition-colors cursor-pointer ${
                                  isSelected
                                    ? 'bg-[#F2F8F5]'
                                    : 'bg-white hover:bg-[#F8F9FA]'
                                }`}
                              >
                                <div className="min-w-0 space-y-0.5">
                                  <div className="font-semibold text-[#1F2429]">
                                    {seg.streetName} · {seg.roadSegment || '(Toàn tuyến)'}
                                  </div>
                                  <div className="text-[11px] text-[#6B7280]">
                                    Điểm đầu: {seg.startPoint || '—'} · Điểm cuối: {seg.endPoint || '—'} · Loại đất: {seg.landTypes.join(', ') || '—'}
                                  </div>
                                </div>
                                <span
                                  className={`shrink-0 inline-flex items-center gap-1 rounded px-2.5 py-1 text-[11px] font-semibold ${
                                    isSelected
                                      ? 'bg-[#0B5D3F] text-white'
                                      : 'border border-[#0B5D3F] bg-white text-[#0B5D3F]'
                                  }`}
                                >
                                  {isSelected ? (
                                    <>
                                      <CheckCircle2 className="h-3.5 w-3.5" />
                                      Đang chọn
                                    </>
                                  ) : (
                                    'Chọn đoạn đường này'
                                  )}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {/* Detailed price breakdown once user selects a suggested segment */}
                    {activeSuggestedSegment ? (
                      <SuggestedSegmentDetails
                        segment={activeSuggestedSegment}
                        routeAndWard={recognizedOrManualRouteAndWard}
                        matchedStateRecords={selectionState.matchedStateRecords}
                        matchedEcovisRecords={selectionState.matchedEcovisRecords}
                        matchedLandTypes={selectionState.matchedLandTypes}
                        showingAllLandTypes={Boolean(segmentMatch?.showingAllLandTypes)}
                        selectedLandPosition={effectiveSelectedPosition}
                        onSelectLandPosition={handleChooseLandPosition}
                        marketSearchResult={marketSearchResult}
                        loadingMarketSources={loadingMarketSources}
                        googlePriceSearchState={googlePriceSearchState}
                        onRefreshGooglePriceSearch={() => void triggerGooglePriceSearch(googleSearchInput)}
                      />
                    ) : (
                      /* Unified 3-group result layout even before a specific segment is clicked or during manual lookup */
                      <SegmentPriceTables
                        matchedStateRecords={fallbackStateRecords}
                        matchedEcovisRecords={fallbackEcovisRecords}
                        matchedLandTypes={fallbackMatchedLandTypes}
                        showingAllLandTypes={!selectedLandType.trim()}
                        selectedLandPosition={effectiveSelectedPosition}
                        onSelectLandPosition={handleChooseLandPosition}
                        marketSearchResult={marketSearchResult}
                        loadingMarketSources={loadingMarketSources}
                        googlePriceSearchState={googlePriceSearchState}
                        onRefreshGooglePriceSearch={() => void triggerGooglePriceSearch(googleSearchInput)}
                      />
                    )}
                  </div>
                )}

              {/* When ambiguous verified candidates exist and none is picked yet, still render unified 3 price sections */}
              {!activeDisplayCandidate &&
                segmentMatch?.status === 'ambiguous_multiple_segments' && (
                  <SegmentPriceTables
                    matchedStateRecords={fallbackStateRecords}
                    matchedEcovisRecords={fallbackEcovisRecords}
                    matchedLandTypes={fallbackMatchedLandTypes}
                    showingAllLandTypes={!selectedLandType.trim()}
                    selectedLandPosition={effectiveSelectedPosition}
                    onSelectLandPosition={handleChooseLandPosition}
                    marketSearchResult={marketSearchResult}
                    loadingMarketSources={loadingMarketSources}
                    googlePriceSearchState={googlePriceSearchState}
                    onRefreshGooglePriceSearch={() => void triggerGooglePriceSearch(googleSearchInput)}
                  />
                )}
            </>
          )}
        </div>
      </section>
    </div>
  );
};

const VerifiedSegmentDetails: React.FC<{
  candidate: MatchedSegmentCandidate;
  routeAndWard: RecognizedOrManualRouteAndWard;
  showingAllLandTypes: boolean;
  userConfirmedFromAmbiguous: boolean;
  selectedLandPosition: LandPositionOption | null;
  onSelectLandPosition: (pos: LandPositionOption | null) => void;
  marketSearchResult: MarketSurveySearchResult | null;
  loadingMarketSources?: boolean;
  googlePriceSearchState: {
    loading: boolean;
    response: GoogleLandPriceSearchResponse | null;
  };
  onRefreshGooglePriceSearch: () => void;
}> = ({
  candidate,
  routeAndWard,
  showingAllLandTypes,
  userConfirmedFromAmbiguous,
  selectedLandPosition,
  onSelectLandPosition,
  marketSearchResult,
  loadingMarketSources = false,
  googlePriceSearchState,
  onRefreshGooglePriceSearch,
}) => {
  const { segment } = candidate;

  return (
    <div className="space-y-4">
      <div className="pb-3 border-b border-[#E2E5E9] space-y-2.5">
        <div className="text-xs text-[#174632] flex items-start gap-2">
          <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5 text-[#0B5D3F]" />
          <div>
            <span className="font-semibold">
              {userConfirmedFromAmbiguous
                ? 'Đoạn đường đã chọn: '
                : 'Đã xác định đoạn đường khớp tọa độ GPS: '}
            </span>
            <span>
              {segment.streetName} ({segment.roadSegment})
            </span>
          </div>
        </div>

        {/* 1. Thông tin vị trí / đoạn đường đang chọn */}
        <dl className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 text-xs pt-1">
          <div>
            <dt className="text-[11px] text-[#6B7280]">Tuyến đường &amp; Địa bàn</dt>
            {routeAndWard.streetLabel && (
              <dd className="mt-0.5 font-semibold text-[#1F2429]">{routeAndWard.streetLabel}</dd>
            )}
            {routeAndWard.wardLabel && (
              <dd className="text-[11px] text-[#4B5563]">{routeAndWard.wardLabel}</dd>
            )}
            {!routeAndWard.streetLabel && !routeAndWard.wardLabel && (
              <dd className="mt-0.5 text-[11px] text-[#6B7280]">Chưa ghi nhận tên đường / xã phường</dd>
            )}
          </div>

          <div>
            <dt className="text-[11px] text-[#6B7280]">Điểm đầu – Điểm cuối</dt>
            <dd className="mt-0.5 font-medium text-[#1F2429]">
              <span className="text-[#0B5D3F] font-semibold">A:</span> {segment.startPoint || '—'}
            </dd>
            <dd className="font-medium text-[#1F2429]">
              <span className="text-[#B45309] font-semibold">B:</span> {segment.endPoint || '—'}
            </dd>
          </div>

          <div>
            <dt className="text-[11px] text-[#6B7280]">Vị trí tương đối trên đoạn</dt>
            <dd className="mt-0.5 font-semibold text-[#1F2429]">
              Cách điểm đầu {Math.round(candidate.distanceFromStartMeters)} m /{' '}
              {Math.round(candidate.segmentLengthMeters)} m ({candidate.relativePercent}%)
            </dd>
            <dd className="text-[11px] text-[#4B5563]">
              Cách tim đoạn: {formatDistanceVi(candidate.perpendicularDistanceMeters)} ({candidate.proximityLabel})
            </dd>
          </div>
        </dl>
      </div>

      <SegmentPriceTables
        matchedStateRecords={candidate.matchedStateRecords}
        matchedEcovisRecords={candidate.matchedEcovisRecords}
        matchedLandTypes={candidate.matchedLandTypes}
        showingAllLandTypes={showingAllLandTypes}
        selectedLandPosition={selectedLandPosition}
        onSelectLandPosition={onSelectLandPosition}
        marketSearchResult={marketSearchResult}
        loadingMarketSources={loadingMarketSources}
        googlePriceSearchState={googlePriceSearchState}
        onRefreshGooglePriceSearch={onRefreshGooglePriceSearch}
      />
    </div>
  );
};

const SuggestedSegmentDetails: React.FC<{
  segment: PriceTableSegmentSummary;
  routeAndWard: RecognizedOrManualRouteAndWard;
  matchedStateRecords: StateLandPriceRecord[];
  matchedEcovisRecords: EcovisRecord[];
  matchedLandTypes: string[];
  showingAllLandTypes: boolean;
  selectedLandPosition: LandPositionOption | null;
  onSelectLandPosition: (pos: LandPositionOption | null) => void;
  marketSearchResult: MarketSurveySearchResult | null;
  loadingMarketSources?: boolean;
  googlePriceSearchState: {
    loading: boolean;
    response: GoogleLandPriceSearchResponse | null;
  };
  onRefreshGooglePriceSearch: () => void;
}> = ({
  segment,
  routeAndWard,
  matchedStateRecords,
  matchedEcovisRecords,
  matchedLandTypes,
  showingAllLandTypes,
  selectedLandPosition,
  onSelectLandPosition,
  marketSearchResult,
  loadingMarketSources = false,
  googlePriceSearchState,
  onRefreshGooglePriceSearch,
}) => {
  return (
    <div className="space-y-4">
      <div className="pb-3 border-b border-[#E2E5E9] space-y-2.5">
        <div className="text-xs text-[#174632] flex items-start gap-2">
          <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5 text-[#0B5D3F]" />
          <div>
            <span className="font-semibold">Đoạn đường đã chọn: </span>
            <span>
              {segment.streetName} ({segment.roadSegment || 'Toàn tuyến'})
            </span>
          </div>
        </div>

        {/* 1. Thông tin vị trí / đoạn đường đang chọn */}
        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs pt-1">
          <div>
            <dt className="text-[11px] text-[#6B7280]">Tuyến đường &amp; Địa bàn</dt>
            {routeAndWard.streetLabel && (
              <dd className="mt-0.5 font-semibold text-[#1F2429]">{routeAndWard.streetLabel}</dd>
            )}
            {routeAndWard.wardLabel && (
              <dd className="text-[11px] text-[#4B5563]">{routeAndWard.wardLabel}</dd>
            )}
            {!routeAndWard.streetLabel && !routeAndWard.wardLabel && (
              <dd className="mt-0.5 text-[11px] text-[#6B7280]">Chưa ghi nhận tên đường / xã phường</dd>
            )}
          </div>

          <div>
            <dt className="text-[11px] text-[#6B7280]">Điểm đầu – Điểm cuối</dt>
            <dd className="mt-0.5 font-medium text-[#1F2429]">
              <span className="text-[#0B5D3F] font-semibold">A:</span> {segment.startPoint || '—'}
            </dd>
            <dd className="font-medium text-[#1F2429]">
              <span className="text-[#B45309] font-semibold">B:</span> {segment.endPoint || '—'}
            </dd>
          </div>
        </dl>
      </div>

      <SegmentPriceTables
        matchedStateRecords={matchedStateRecords}
        matchedEcovisRecords={matchedEcovisRecords}
        matchedLandTypes={matchedLandTypes}
        showingAllLandTypes={showingAllLandTypes}
        selectedLandPosition={selectedLandPosition}
        onSelectLandPosition={onSelectLandPosition}
        marketSearchResult={marketSearchResult}
        loadingMarketSources={loadingMarketSources}
        googlePriceSearchState={googlePriceSearchState}
        onRefreshGooglePriceSearch={onRefreshGooglePriceSearch}
      />
    </div>
  );
};

const SegmentPriceTables: React.FC<{
  matchedStateRecords: StateLandPriceRecord[];
  matchedEcovisRecords: EcovisRecord[];
  matchedLandTypes: string[];
  showingAllLandTypes: boolean;
  selectedLandPosition: LandPositionOption | null;
  onSelectLandPosition: (pos: LandPositionOption | null) => void;
  marketSearchResult: MarketSurveySearchResult | null;
  loadingMarketSources?: boolean;
  googlePriceSearchState?: {
    loading: boolean;
    response: GoogleLandPriceSearchResponse | null;
  };
  onRefreshGooglePriceSearch?: () => void;
}> = ({
  matchedStateRecords,
  matchedEcovisRecords,
  selectedLandPosition,
  onSelectLandPosition,
  marketSearchResult,
  loadingMarketSources = false,
  googlePriceSearchState,
  onRefreshGooglePriceSearch,
}) => {
  const [showPositionExplanation, setShowPositionExplanation] = useState(false);

  const filteredStateRecords = useMemo(
    () => filterRecordsByLandPosition(matchedStateRecords, selectedLandPosition),
    [matchedStateRecords, selectedLandPosition]
  );

  const filteredEcovisRecords = useMemo(
    () => filterRecordsByLandPosition(matchedEcovisRecords, selectedLandPosition),
    [matchedEcovisRecords, selectedLandPosition]
  );

  const configuredSources = marketSearchResult?.configuredSourceStatuses ?? [];
  const googleRes = googlePriceSearchState?.response ?? null;
  const googleLoading = Boolean(googlePriceSearchState?.loading);

  return (
    <div className="divide-y divide-[#E2E5E9]">
      {/* 2. LỰA CHỌN VỊ TRÍ ĐẤT (Vị trí 1, Vị trí 2, Vị trí 3) + GIẢI THÍCH VỊ TRÍ ĐẤT */}
      <div className="pb-4 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold text-[#1F2429]">Vị trí đất:</span>
            <span className="text-[11px] font-medium text-[#0B5D3F]">
              {selectedLandPosition
                ? `Đang chọn: ${selectedLandPosition}`
                : 'Hiển thị tất cả vị trí (chưa chọn vị trí cụ thể)'}
            </span>
          </div>

          <button
            type="button"
            onClick={() => setShowPositionExplanation((prev) => !prev)}
            className="inline-flex items-center gap-1 text-xs font-medium text-[#0B5D3F] hover:underline cursor-pointer"
          >
            <Info className="h-3.5 w-3.5" />
            <span>{LAND_POSITION_EXPLANATION.title}</span>
            {showPositionExplanation ? (
              <ChevronUp className="h-3.5 w-3.5" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" />
            )}
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {LAND_POSITION_OPTIONS.map((pos) => {
            const isSelected = selectedLandPosition === pos;
            return (
              <button
                key={pos}
                type="button"
                onClick={() => onSelectLandPosition(isSelected ? null : pos)}
                aria-pressed={isSelected}
                className={`inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
                  isSelected
                    ? 'border-[#0B5D3F] bg-[#0B5D3F] text-white'
                    : 'border-[#CBD2D9] bg-white text-[#1F2429] hover:bg-[#F2F8F5] hover:border-[#0B5D3F]'
                }`}
              >
                {isSelected && <CheckCircle2 className="h-3.5 w-3.5" />}
                <span>{pos}</span>
              </button>
            );
          })}

          {selectedLandPosition && (
            <button
              type="button"
              onClick={() => onSelectLandPosition(null)}
              className="inline-flex items-center rounded-md border border-[#E2E5E9] bg-white px-2.5 py-1.5 text-xs font-medium text-[#4B5563] hover:text-[#1F2429] hover:bg-[#F3F4F6] cursor-pointer"
            >
              Xem tất cả vị trí
            </button>
          )}
        </div>

        {showPositionExplanation && (
          <div className="pt-2 border-t border-[#E2E5E9] text-xs text-[#374151] space-y-2">
            <div className="font-semibold text-[#1F2429]">
              {LAND_POSITION_EXPLANATION.title}
            </div>
            <p className="text-[11px] text-[#4B5563] leading-relaxed">
              {LAND_POSITION_EXPLANATION.generalPrinciple}
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
              {LAND_POSITION_EXPLANATION.positions.map((item) => (
                <div
                  key={item.position}
                  className={`border-l-2 pl-2.5 space-y-0.5 ${
                    selectedLandPosition === item.position
                      ? 'border-[#0B5D3F]'
                      : 'border-[#E2E5E9]'
                  }`}
                >
                  <div className="font-semibold text-[#0B5D3F]">{item.position}</div>
                  <div className="text-[11px] text-[#4B5563] leading-relaxed">
                    {item.description}
                  </div>
                </div>
              ))}
            </div>
            <div className="text-[11px] text-[#6B7280] pt-1">
              {LAND_POSITION_EXPLANATION.legalVerificationNote}
            </div>
          </div>
        )}
      </div>

      {/* 3. BẢNG GIÁ ĐẤT NHÀ NƯỚC */}
      <div className="py-4">
        <div className="pb-2 text-xs font-semibold text-[#09a463] flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5">
            <Landmark className="h-3.5 w-3.5 shrink-0" />
            <span>BẢNG GIÁ ĐẤT NHÀ NƯỚC</span>
          </span>
          <span className="text-[10px] font-normal text-[#6B7280]">
            {selectedLandPosition ? `Đang lọc: ${selectedLandPosition}` : 'Độc lập theo vị trí'}
          </span>
        </div>
        {filteredStateRecords.length === 0 ? (
          <div className="py-2 text-xs text-[#6B7280]">
            {selectedLandPosition
              ? `Không có bản ghi Bảng giá đất Nhà nước cho ${selectedLandPosition} trên phạm vi đang chọn.`
              : 'Không có dòng giá Nhà nước khớp bộ lọc loại đất trên đoạn này.'}
          </div>
        ) : (
          <div className="divide-y divide-[#E2E5E9] border-t border-[#E2E5E9]">
            {filteredStateRecords.map((r) => {
              const isHighlighted =
                Boolean(selectedLandPosition) &&
                matchesSelectedLandPosition(r.position, selectedLandPosition);
              return (
                <div
                  key={r.id}
                  className={`py-2.5 px-1 flex items-start justify-between gap-2 text-xs ${
                    isHighlighted ? 'bg-[#F2F8F5]' : ''
                  }`}
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="font-semibold text-[#1F2429]">
                      {r.landType} · <span className="text-[#09a463]">{r.position}</span>
                    </div>
                    {r.roadSegment && (
                      <div className="text-[11px] text-[#6B7280]">
                        {r.streetName !== '-' ? `${r.streetName} · ` : ''}
                        {r.roadSegment}
                      </div>
                    )}
                  </div>
                  <div className="text-right shrink-0">
                    <div className="font-mono font-bold text-[#09a463]">
                      {formatCurrencyVnd(r.unitPrice)}
                    </div>
                    <div className="text-[10px] text-[#6B7280]">{r.unit || 'đ/m²'}</div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 4. KHẢO SÁT ECOVIS */}
      <div className="py-4">
        <div className="pb-2 text-xs font-semibold text-[#0B5D3F] flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5">
            <Building2 className="h-3.5 w-3.5 shrink-0" />
            <span>KHẢO SÁT ECOVIS</span>
          </span>
          <span className="text-[10px] font-normal text-[#6B7280]">
            {selectedLandPosition ? `Đang lọc: ${selectedLandPosition}` : 'Độc lập theo vị trí'}
          </span>
        </div>
        {filteredEcovisRecords.length === 0 ? (
          <div className="py-2 text-xs text-[#6B7280]">
            {selectedLandPosition
              ? `Không có bản ghi Khảo sát ECOVIS cho ${selectedLandPosition} trên phạm vi đang chọn.`
              : 'Không có dòng khảo sát ECOVIS khớp bộ lọc loại đất trên đoạn này.'}
          </div>
        ) : (
          <div className="divide-y divide-[#E2E5E9] border-t border-[#E2E5E9]">
            {filteredEcovisRecords.map((r) => {
              const isHighlighted =
                Boolean(selectedLandPosition) &&
                matchesSelectedLandPosition(r.position, selectedLandPosition);
              return (
                <div
                  key={r.id}
                  className={`py-2.5 px-1 flex items-start justify-between gap-2 text-xs ${
                    isHighlighted ? 'bg-[#F2F8F5]' : ''
                  }`}
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="font-semibold text-[#1F2429]">
                      {r.landType} · <span className="text-[#0B5D3F]">{r.position}</span>
                    </div>
                    {r.roadSegment && (
                      <div className="text-[11px] text-[#6B7280]">
                        {r.streetName !== '-' ? `${r.streetName} · ` : ''}
                        {r.roadSegment}
                      </div>
                    )}
                  </div>
                  <div className="text-right shrink-0">
                    <div className="font-mono font-bold text-[#0B5D3F]">
                      {formatCurrencyVnd(r.surveyUnitPrice)}
                    </div>
                    <div className="text-[10px] text-[#6B7280]">{r.unit || 'đ/m²'}</div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 5. GIÁ THỊ TRƯỜNG (THAM KHẢO) & TRA CỨU TỰ ĐỘNG TRÊN GOOGLE — Ngay phía dưới KHẢO SÁT ECOVIS */}
      <div className="pt-4 space-y-3.5">
        {/* 5.1 Tiêu đề GIÁ THỊ TRƯỜNG (THAM KHẢO) */}
        <div className="text-xs font-semibold text-[#374151] flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5">
            <Store className="h-3.5 w-3.5 shrink-0 text-[#09a463]" />
            <span>GIÁ THỊ TRƯỜNG (THAM KHẢO)</span>
          </span>
          <span className="text-[10px] font-normal text-[#6B7280]">
            {marketSearchResult?.disclaimer ||
              'Đây là giá rao bán tham khảo, không phải giá giao dịch thành công.'}
          </span>
        </div>

        {/* 5.1b Khối Tự động tra cứu giá đất trên Google theo vị trí OCR-GPS hoặc Nhập thủ công */}
        {(googleLoading || (googleRes && googleRes.locationSummary)) && (
          <div className="rounded-md border border-[#D4E4DC] bg-[#F8FBF9] p-3 space-y-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 font-semibold text-[#0B5D3F]">
                  <Search className="h-3.5 w-3.5 shrink-0" />
                  <span>Tra cứu giá đất tự động trên Google</span>
                </span>
                {googleRes?.sourceLabel && (
                  <span className="inline-flex items-center rounded border border-[#A7F3D0] bg-white px-2 py-0.5 text-[10px] font-medium text-[#05633B]">
                    Nguồn: {googleRes.sourceLabel}
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {onRefreshGooglePriceSearch && (
                  <button
                    type="button"
                    onClick={onRefreshGooglePriceSearch}
                    disabled={googleLoading}
                    className="inline-flex items-center gap-1 rounded border border-[#CBD2D9] bg-white px-2 py-1 text-[11px] font-medium text-[#374151] hover:bg-[#F3F4F6] disabled:opacity-50 cursor-pointer"
                  >
                    <RefreshCw className={`h-3 w-3 ${googleLoading ? 'animate-spin' : ''}`} />
                    <span>Tra cứu lại</span>
                  </button>
                )}
                {googleRes?.googleSearchUrl && (
                  <a
                    href={googleRes.googleSearchUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 rounded border border-[#0B5D3F] bg-[#0B5D3F] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[#094C33]"
                  >
                    <span>Mở toàn bộ kết quả Google</span>
                    <ExternalLink className="h-3 w-3" />
                  </a>
                )}
              </div>
            </div>

            {googleRes?.locationSummary && (
              <div className="text-[11px] text-[#4B5563] flex flex-wrap items-center gap-x-3 gap-y-1">
                <span>
                  Vị trí tra cứu: <strong className="text-[#1F2429]">{googleRes.locationSummary}</strong>
                </span>
                {googleRes.queryUsed && (
                  <span className="text-[#6B7280]">
                    (Từ khóa: &ldquo;{googleRes.queryUsed}&rdquo;)
                  </span>
                )}
              </div>
            )}

            {googleLoading ? (
              <div className="py-2 flex items-center gap-2 text-xs text-[#0B5D3F]">
                <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                <span>Đang tự động tra cứu giá đất trên Google theo vị trí...</span>
              </div>
            ) : googleRes ? (
              <div className="space-y-2.5">
                {googleRes.items.length > 0 && (
                  <div className="divide-y divide-[#E2E5E9] rounded border border-[#E2E5E9] bg-white">
                    {googleRes.items.map((gItem) => (
                      <div
                        key={gItem.id}
                        className="p-2.5 flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2"
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="font-semibold text-[#1F2429] flex flex-wrap items-center gap-1.5">
                            <a
                              href={gItem.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="hover:text-[#09a463] hover:underline"
                            >
                              {gItem.title}
                            </a>
                            <span className="inline-flex items-center rounded border border-[#E5E7EB] bg-[#F8F9FA] px-1.5 py-0.5 text-[10px] font-medium text-[#4B5563]">
                              {gItem.sourceDomain}
                            </span>
                          </div>

                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
                            <span className="text-[#1F2429]">
                              Giá đất: <strong className="text-[#0B5D3F] font-mono">{gItem.priceText}</strong>
                            </span>
                            {gItem.unitPriceText && (
                              <span className="text-[#1F2429]">
                                Đơn giá: <strong className="text-[#09a463] font-mono">{gItem.unitPriceText}</strong>
                              </span>
                            )}
                            {gItem.areaText && (
                              <span className="text-[#4B5563]">
                                Diện tích: <strong>{gItem.areaText}</strong>
                              </span>
                            )}
                          </div>

                          {gItem.snippet && (
                            <p className="text-[11px] text-[#4B5563] leading-relaxed">
                              {gItem.snippet}
                            </p>
                          )}

                          <div className="text-[11px] flex flex-wrap items-center gap-1.5 pt-0.5">
                            <span className="text-[#6B7280]">Link chi tiết:</span>
                            <a
                              href={gItem.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="font-medium text-[#09a463] hover:underline break-all inline-flex items-center gap-1"
                            >
                              <span>{gItem.url}</span>
                              <ExternalLink className="h-3 w-3 shrink-0" />
                            </a>
                          </div>
                        </div>

                        <div className="shrink-0 flex sm:flex-col items-end justify-between gap-1">
                          <a
                            href={gItem.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 rounded border border-[#0B5D3F] bg-white px-2.5 py-1 text-[11px] font-semibold text-[#0B5D3F] hover:bg-[#F2F8F5] whitespace-nowrap"
                          >
                            <span>Xem chi tiết</span>
                            <ExternalLink className="h-3 w-3" />
                          </a>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {googleRes.directPortalLinks.length > 0 && (
                  <div className="space-y-1.5 pt-1">
                    <div className="text-[11px] font-medium text-[#374151] flex items-center gap-1">
                      <Globe className="h-3 w-3 text-[#0B5D3F]" />
                      <span>Đường dẫn tra cứu chi tiết trên Google theo vị trí này:</span>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {googleRes.directPortalLinks.map((portal) => (
                        <a
                          key={portal.id}
                          href={portal.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 rounded border border-[#D4E4DC] bg-white px-2.5 py-1 text-[11px] font-medium text-[#0B5D3F] hover:bg-[#E3F2EA] hover:border-[#0B5D3F]"
                        >
                          <span>{portal.label}</span>
                          <ExternalLink className="h-3 w-3 shrink-0" />
                        </a>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            ) : null}
          </div>
        )}

        {/* 5.2 Danh sách nguồn khảo sát thị trường & trạng thái (không hiển thị dòng đếm tiêu đề cấu hình Admin theo Gate 2.2.8 Task 4) */}
        {(loadingMarketSources || configuredSources.length > 0) && (
          <div className="py-2 border-t border-b border-[#E2E5E9] space-y-1.5 text-xs">
            {loadingMarketSources && (
              <div className="inline-flex items-center gap-1 text-[11px] text-[#6B7280]">
                <Loader2 className="h-3 w-3 animate-spin" />
                Đang đồng bộ nguồn...
              </div>
            )}

            {configuredSources.length > 0 && (
              <div className="divide-y divide-[#E2E5E9]">
                {configuredSources.map((src) => {
                  const safeSourceUrl = sanitizeExternalUrl(src.sourceUrl);
                  return (
                    <div
                      key={src.sourceUrl}
                      className="py-2 flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2 text-[11px]"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-[#1F2429]">{src.sourceLabel}</span>
                          <span
                            className={`text-[10px] font-medium ${
                              src.status === 'has_matching_data'
                                ? 'text-[#05633B]'
                                : src.status === 'no_matching_data_in_dataset'
                                ? 'text-[#0B5D3F]'
                                : 'text-[#B45309]'
                            }`}
                          >
                            · {src.statusLabel}
                          </span>
                        </div>
                        <div className="text-[10px] text-[#6B7280] leading-relaxed">
                          {src.reason}
                        </div>
                      </div>
                      {safeSourceUrl && (
                        <a
                          href={safeSourceUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="shrink-0 inline-flex items-center gap-1 text-[11px] font-medium text-[#09a463] hover:underline whitespace-nowrap"
                        >
                          Mở nguồn
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* 5.3 Danh sách tin rao phù hợp nếu có HOẶC 5.4 Empty state nếu không có tin rao phù hợp */}
        {marketSearchResult &&
        marketSearchResult.hasMatches &&
        marketSearchResult.summary ? (
          <div className="space-y-3">
            {marketSearchResult.summary.lowSampleWarning && (
              <div className="text-[11px] text-[#784A0A] flex items-start gap-2">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5 text-[#B45309]" />
                <span>{marketSearchResult.summary.lowSampleWarning}</span>
              </div>
            )}

            <dl className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs pb-2.5 border-b border-[#E2E5E9]">
              <div>
                <dt className="text-[11px] text-[#6B7280]">Khoảng đơn giá rao bán (Min – Max)</dt>
                <dd className="mt-0.5 font-mono font-bold text-sm text-[#1F2429]">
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
                </dd>
              </div>

              <div>
                <dt className="text-[11px] text-[#6B7280]">
                  Đơn giá trung vị/m² ({marketSearchResult.summary.unitPriceSampleCount} mẫu)
                </dt>
                <dd className="mt-0.5 font-mono font-bold text-sm text-[#0B5D3F]">
                  {marketSearchResult.summary.medianUnitPrice !== null
                    ? `${formatCurrencyVnd(marketSearchResult.summary.medianUnitPrice)} /m²`
                    : 'Chưa đủ dữ liệu quy đổi m²'}
                </dd>
              </div>

              <div>
                <dt className="text-[11px] text-[#6B7280]">Khoảng giá phổ biến (P25–P75)</dt>
                <dd className="mt-0.5 font-mono font-semibold text-[#1F2429]">
                  {marketSearchResult.summary.commonPriceRangeMin !== null &&
                  marketSearchResult.summary.commonPriceRangeMax !== null
                    ? `${formatPriceRange(
                        marketSearchResult.summary.commonPriceRangeMin,
                        marketSearchResult.summary.commonPriceRangeMax
                      )} /m²`
                    : 'Cần tối thiểu 4 mẫu hợp lệ'}
                </dd>
              </div>

              <div>
                <dt className="text-[11px] text-[#6B7280]">Số tin &amp; phạm vi thống kê</dt>
                <dd className="mt-0.5 font-semibold text-[#1F2429]">
                  {marketSearchResult.summary.sampleCount} tin cùng nhóm
                  {marketSearchResult.summary.totalMatchedCount >
                    marketSearchResult.summary.sampleCount && (
                    <span className="font-normal text-[#6B7280]">
                      {' '}
                      / {marketSearchResult.summary.totalMatchedCount} tin khớp
                    </span>
                  )}
                </dd>
                <dd className="text-[11px] text-[#4B5563]">
                  {marketSearchResult.summary.comparisonScopeLabel}
                </dd>
              </div>
            </dl>

            {marketSearchResult.summary.excludedIncompatibleLandTypeCount > 0 && (
              <div className="text-[11px] text-[#4B5563] flex items-center gap-1.5">
                <Info className="h-3.5 w-3.5 shrink-0 text-[#6B7280]" />
                <span>
                  Đã tách riêng {marketSearchResult.summary.excludedIncompatibleLandTypeCount} tin
                  khác loại đất khỏi tập thống kê để tránh sai lệch đơn giá.
                </span>
              </div>
            )}

            <div className="divide-y divide-[#E2E5E9]">
              {marketSearchResult.items.slice(0, 15).map((item) => (
                <MarketComparableRow key={item.record.id} item={item} />
              ))}
            </div>
          </div>
        ) : (
          <div className="text-xs font-medium text-[#4B5563]">
            {EMPTY_MARKET_REFERENCE_TEXT}
          </div>
        )}
      </div>
    </div>
  );
};

const MarketComparableRow: React.FC<{ item: MarketSurveyComparableItem }> = ({ item }) => {
  const safeUrl = sanitizeExternalUrl(item.sourceUrl);
  const tierBadgeClass =
    item.matchTier === 'same_location_or_segment'
      ? 'border-[#A7F3D0] bg-[#ECFDF5] text-[#05633B]'
      : item.matchTier === 'same_area_or_ward'
      ? 'border-[#D1FAE5] bg-[#F0FDF4] text-[#0B5D3F]'
      : 'border-[#E5E7EB] bg-[#F9FAFB] text-[#4B5563]';

  return (
    <div className="p-3 bg-white flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2 text-xs">
      <div className="min-w-0 space-y-1">
        <div className="font-semibold text-[#1F2429] flex flex-wrap items-center gap-x-2 gap-y-1">
          <span>{item.locationLabel}</span>
          <span
            className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] font-semibold ${tierBadgeClass}`}
          >
            {item.matchTierLabel}
          </span>
          {item.propertyType && item.propertyType !== 'Chưa phân loại' && (
            <span className="inline-flex items-center rounded border border-[#E5E7EB] bg-[#F8F9FA] px-1.5 py-0.5 text-[10px] font-medium text-[#4B5563]">
              {item.propertyType}
            </span>
          )}
          {safeUrl && (
            <a
              href={safeUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-0.5 text-xs font-medium text-[#09a463] hover:underline whitespace-nowrap"
            >
              ({item.sourceDomain || 'Nguồn'})
              <ExternalLink className="h-3 w-3" />
            </a>
          )}
        </div>
        <div className="text-[#4B5563] flex flex-wrap gap-x-3 gap-y-0.5">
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
            <span>Thời gian thu thập: {formatDateTimeVi(item.discoveredDate)}</span>
          )}
          {item.matchedSameSegment ? (
            <span className="text-[#0B5D3F]">Khớp đoạn đường</span>
          ) : item.matchedSameStreet ? (
            <span className="text-[#0B5D3F]">Cùng tuyến đường</span>
          ) : null}
        </div>
      </div>
      <div className="sm:text-right shrink-0">
        <div className="font-mono font-bold text-[#1F2429]">
          {item.unitPricePerSqm !== null
            ? formatCurrencyVnd(item.unitPricePerSqm)
            : item.askingPriceVnd !== null
            ? formatCurrencyVnd(item.askingPriceVnd)
            : '—'}
        </div>
        <div className="text-[10px] text-[#6B7280]">
          {item.unitPricePerSqm !== null ? 'đồng/m² (Giá rao bán)' : 'Tổng giá rao bán'}
        </div>
      </div>
    </div>
  );
};

