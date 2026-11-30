import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Compass,
  Info,
  Loader2,
  MapPin,
  Route,
  ShieldCheck,
} from 'lucide-react';
import type { EcovisRecord, StateLandPriceRecord } from '../../types/valuation';
import { formatCurrencyVnd, normalizeVietnameseText } from '../../utils/formatters';
import { formatDistanceVi } from '../../utils/geoLookup';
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

interface ParcelMapAndSegmentCardProps {
  latitude: number;
  longitude: number;
  coordSource: 'exif' | 'ocr' | 'manual';
  currentUnitName?: string;
  districtCity: string;
  wardCommune: string;
  ocrStreetName?: string | null;
  selectedLandType?: string;
  loadingOsm: boolean;
  osmResult: OsmRoadsAroundResult | null;
  segmentMatch: CoordinateSegmentMatchResult | null;
  selectedSegmentKey?: string | null;
  onSelectSegment?: (segment: PriceTableSegmentSummary) => void;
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

function getCoordSourceLabel(source: 'exif' | 'ocr' | 'manual'): string {
  if (source === 'exif') return 'GPS EXIF từ ảnh gốc';
  if (source === 'ocr') return 'Tọa độ OCR đọc từ chữ trên ảnh';
  return 'Tọa độ nhập thủ công';
}

export const ParcelMapAndSegmentCard: React.FC<ParcelMapAndSegmentCardProps> = ({
  latitude,
  longitude,
  coordSource,
  currentUnitName,
  districtCity,
  wardCommune,
  ocrStreetName,
  selectedLandType = '',
  loadingOsm,
  osmResult,
  segmentMatch,
  selectedSegmentKey,
  onSelectSegment,
}) => {
  const [internalSelectedKey, setInternalSelectedKey] = useState<string | null>(null);
  const effectiveSelectedKey =
    selectedSegmentKey !== undefined ? selectedSegmentKey : internalSelectedKey;

  const handleChooseSegment = (segment: PriceTableSegmentSummary) => {
    setInternalSelectedKey(segment.segmentKey);
    onSelectSegment?.(segment);
  };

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
  }, [osmResult, segmentMatch, activeDisplayCandidate, latitude, longitude]);

  const mapMarkers = useMemo<OsmMapMarkerOverlay[]>(() => {
    const out: OsmMapMarkerOverlay[] = [
      {
        id: 'parcel_point',
        lat: latitude,
        lng: longitude,
        label: 'Lô đất (GPS)',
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
  }, [latitude, longitude, activeDisplayCandidate, segmentMatch]);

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

  return (
    <div className="space-y-4">
      {/* SECTION A: VỊ TRÍ LÔ ĐẤT TRÊN BẢN ĐỒ */}
      <section className="banking-card overflow-hidden">
        <div className="px-4 py-3 sm:px-5 border-b border-[#E2E5E9] flex flex-wrap items-center justify-between gap-2 bg-white">
          <div className="flex items-center gap-2">
            <Compass className="h-4 w-4 text-[#09a463] shrink-0" />
            <h3 className="text-[14px] font-bold uppercase tracking-wide text-[#1F2429]">
              Vị trí lô đất trên bản đồ
            </h3>
          </div>
          <span className="inline-flex items-center gap-1 rounded border border-[#E2E5E9] bg-[#F8F9FA] px-2 py-0.5 text-[11px] font-medium text-[#374151]">
            <MapPin className="h-3 w-3 text-[#09a463]" />
            {getCoordSourceLabel(coordSource)}
          </span>
        </div>

        <div className="p-4 sm:p-5 space-y-3.5">
          {/* Structured Spatial Readout */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 text-xs">
            <div className="rounded border border-[#E2E5E9] bg-[#F8F9FA] p-2.5">
              <div className="text-[11px] text-[#6B7280]">Điểm tọa độ GPS (WGS84)</div>
              <div className="mt-0.5 font-mono font-semibold text-[#1F2429]">
                {latitude.toFixed(6)}, {longitude.toFixed(6)}
              </div>
            </div>

            <div className="rounded border border-[#E2E5E9] bg-[#F8F9FA] p-2.5">
              <div className="text-[11px] text-[#6B7280]">Tên đường theo hình học OSM</div>
              <div className="mt-0.5 font-semibold text-[#1F2429]">
                {loadingOsm ? (
                  <span className="inline-flex items-center gap-1 text-[#4B5563] font-normal">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    Đang đối chiếu OSM...
                  </span>
                ) : nearestRoad?.roadName ? (
                  nearestRoad.roadName
                ) : (
                  'Chưa có tuyến đường đặt tên gần điểm này'
                )}
              </div>
              {ocrStreetName &&
                nearestRoad?.roadName &&
                ocrStreetName.trim().toLowerCase() !== nearestRoad.roadName.trim().toLowerCase() && (
                  <div className="mt-0.5 text-[10px] text-[#B45309]">
                    OCR đọc: "{ocrStreetName}" (khác tên đường OSM gần nhất)
                  </div>
                )}
            </div>

            <div className="rounded border border-[#E2E5E9] bg-[#F8F9FA] p-2.5">
              <div className="text-[11px] text-[#6B7280]">Khoảng cách tới tuyến đường gần nhất</div>
              <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                <span className="font-mono font-semibold text-[#1F2429]">
                  {loadingOsm
                    ? '...'
                    : nearestRoad
                    ? formatDistanceVi(nearestRoad.projection.perpendicularDistanceMeters)
                    : 'Không xác định'}
                </span>
                {!loadingOsm && (
                  <span
                    className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                      proximityClass === 'on_road'
                        ? 'bg-[#E8F5EE] text-[#0B5D3F]'
                        : proximityClass === 'near_road'
                        ? 'bg-[#FEF3C7] text-[#92400E]'
                        : 'bg-[#DCFCE7] text-[#09a463]'
                    }`}
                  >
                    {proximityLabel}
                  </span>
                )}
              </div>
            </div>

            <div className="rounded border border-[#E2E5E9] bg-[#F8F9FA] p-2.5">
              <div className="text-[11px] text-[#6B7280]">Địa chỉ</div>
              <div className="mt-0.5 font-semibold text-[#1F2429]">
                {adminAreaLabel || 'Chưa xác định đầy đủ địa chỉ'}
              </div>
              {currentUnitName?.trim() && legacyAdminLabel && (
                <div className="mt-0.5 text-[10px] text-[#6B7280]">
                  Trước 01/07/2025: {legacyAdminLabel}
                </div>
              )}
            </div>
          </div>

          {osmResult && !osmResult.available && osmResult.note && (
            <div className="rounded border border-[#E5D3A8] bg-[#FFFBEB] px-3 py-2 text-xs text-[#784A0A] flex items-start gap-2">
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

          <div className="text-[11px] text-[#4B5563] bg-[#F8F9FA] border border-[#E2E5E9] rounded px-3 py-2 flex items-start gap-2">
            <Info className="h-3.5 w-3.5 shrink-0 mt-0.5 text-[#6B7280]" />
            <span>
              <strong>Lưu ý pháp lý &amp; độ tin cậy:</strong> Tọa độ GPS từ ảnh (EXIF/OCR) hoặc nhập tay chỉ phục vụ định vị tham khảo trên bản đồ, <strong>không phải bằng chứng pháp lý về ranh giới thửa đất</strong>. Tên đường trên ảnh OCR chỉ là gợi ý ban đầu, không dùng để tự kết luận vị trí giá đất.
            </span>
          </div>
        </div>
      </section>

      {/* SECTION B: ĐỐI CHIẾU DỮ LIỆU */}
      <section className="banking-card overflow-hidden">
        <div className="px-4 py-3 sm:px-5 border-b border-[#E2E5E9] flex flex-wrap items-center justify-between gap-2 bg-white">
          <div className="flex items-center gap-2">
            <Route className="h-4 w-4 text-[#0B5D3F] shrink-0" />
            <h3 className="text-[14px] font-bold uppercase tracking-wide text-[#1F2429]">
              Đối chiếu dữ liệu
            </h3>
          </div>
          {segmentMatch && (
            <span
              className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-semibold ${
                selectionState.mode === 'auto_concluded_single' ||
                selectionState.mode === 'user_selected_verified' ||
                selectionState.mode === 'user_selected_suggested'
                  ? 'bg-[#E8F5EE] text-[#0B5D3F]'
                  : selectionState.mode === 'awaiting_user_selection'
                  ? 'bg-[#FEF3C7] text-[#92400E]'
                  : 'bg-[#F3F4F6] text-[#4B5563]'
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

        <div className="p-4 sm:p-5 space-y-3.5">
          {loadingOsm && !segmentMatch ? (
            <div className="flex items-center gap-2 text-xs text-[#4B5563]">
              <Loader2 className="h-4 w-4 animate-spin text-[#0B5D3F]" />
              <span>Đang chiếu tọa độ lô đất lên hình học tuyến đường và đối chiếu bảng giá...</span>
            </div>
          ) : !segmentMatch ? null : (
            <>
              {/* Case 1: Ambiguous multiple verified candidates — require explicit user selection */}
              {segmentMatch.status === 'ambiguous_multiple_segments' && (
                <div className="space-y-2.5">
                  <div className="rounded border border-[#E5D3A8] bg-[#FFFBEB] px-3 py-2.5 text-xs text-[#784A0A] flex items-start gap-2">
                    <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-[#B45309]" />
                    <div className="space-y-1">
                      <div className="font-semibold">
                        Hệ thống gợi ý {segmentMatch.verifiedCandidates.length} đoạn đường phù hợp — vui lòng chọn đoạn đường tương ứng với vị trí thực tế
                      </div>
                      <div>{segmentMatch.reasonDetail}</div>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-2">
                    {segmentMatch.verifiedCandidates.map((cand) => {
                      const selected =
                        effectiveSelectedKey === cand.segment.segmentKey;
                      return (
                        <button
                          key={cand.segment.segmentKey}
                          type="button"
                          onClick={() => handleChooseSegment(cand.segment)}
                          className={`w-full text-left rounded-md border p-3 transition-colors cursor-pointer ${
                            selected
                              ? 'border-[#0B5D3F] bg-[#F2F8F5]'
                              : 'border-[#E2E5E9] bg-white hover:bg-[#F8F9FA]'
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
                          <div className="mt-1 text-[11px] text-[#4B5563]">
                            Vị trí tương đối: cách điểm đầu {Math.round(cand.distanceFromStartMeters)} m / {Math.round(cand.segmentLengthMeters)} m ({cand.relativePercent}%) · {cand.segment.stateRecords.length} dòng Nhà nước · {cand.segment.ecovisRecords.length} dòng ECOVIS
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
                  showingAllLandTypes={segmentMatch.showingAllLandTypes}
                  userConfirmedFromAmbiguous={
                    segmentMatch.status === 'ambiguous_multiple_segments'
                  }
                />
              )}

              {/* Case 3: Coordinate-based suggested segments or insufficient basis */}
              {!activeDisplayCandidate &&
                segmentMatch.status !== 'ambiguous_multiple_segments' && (
                  <div className="space-y-3">
                    {!activeSuggestedSegment && (
                      <div className="rounded-md border border-[#A7F3D0] bg-[#ECFDF5] px-3.5 py-3 text-xs text-[#05633B] flex items-start gap-2.5">
                        <Info className="h-4 w-4 shrink-0 mt-0.5 text-[#09a463]" />
                        <div className="space-y-1">
                          <div className="font-bold text-[13px]">
                            {segmentMatch.unverifiedStreetSegments.length > 0
                              ? 'Chọn đoạn đường phù hợp từ danh sách gợi ý'
                              : UNMATCHED_SEGMENT_MESSAGE}
                          </div>
                          <div className="leading-relaxed">
                            {segmentMatch.reasonDetail}
                          </div>
                        </div>
                      </div>
                    )}

                    {/* User-selectable list of suggested road segments matching the current coordinate/street */}
                    {segmentMatch.unverifiedStreetSegments.length > 0 && (
                      <div className="rounded-md border border-[#E2E5E9] bg-[#F8F9FA] p-3 space-y-2">
                        <div className="text-xs font-semibold text-[#374151]">
                          Đoạn đường gợi ý theo vị trí ({segmentMatch.unverifiedStreetSegments.length} đoạn) — bấm chọn đoạn đường phù hợp để tra cứu:
                        </div>
                        <div className="grid grid-cols-1 gap-2">
                          {segmentMatch.unverifiedStreetSegments.map((seg) => {
                            const isSelected = effectiveSelectedKey === seg.segmentKey;
                            return (
                              <button
                                key={seg.segmentKey}
                                type="button"
                                onClick={() => handleChooseSegment(seg)}
                                className={`w-full text-left rounded-md border p-3 text-xs flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 transition-colors cursor-pointer ${
                                  isSelected
                                    ? 'border-[#0B5D3F] bg-[#F2F8F5]'
                                    : 'border-[#E2E5E9] bg-white hover:bg-[#F8F9FA]'
                                }`}
                              >
                                <div className="min-w-0 space-y-0.5">
                                  <div className="font-semibold text-[#1F2429]">
                                    {seg.streetName} · {seg.roadSegment || '(Toàn tuyến)'}
                                  </div>
                                  <div className="text-[11px] text-[#6B7280]">
                                    Điểm đầu: {seg.startPoint || '—'} · Điểm cuối: {seg.endPoint || '—'} · Loại đất: {seg.landTypes.join(', ') || '—'}
                                  </div>
                                  <div className="text-[11px] text-[#4B5563]">
                                    {seg.stateRecords.length} dòng Nhà nước · {seg.ecovisRecords.length} dòng ECOVIS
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
                    {activeSuggestedSegment && (
                      <SuggestedSegmentDetails
                        segment={activeSuggestedSegment}
                        matchedStateRecords={selectionState.matchedStateRecords}
                        matchedEcovisRecords={selectionState.matchedEcovisRecords}
                        matchedLandTypes={selectionState.matchedLandTypes}
                        showingAllLandTypes={segmentMatch.showingAllLandTypes}
                      />
                    )}
                  </div>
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
  showingAllLandTypes: boolean;
  userConfirmedFromAmbiguous: boolean;
}> = ({ candidate, showingAllLandTypes, userConfirmedFromAmbiguous }) => {
  const { segment } = candidate;

  return (
    <div className="space-y-3">
      <div className="rounded-md border border-[#D4E4DC] bg-[#F2F8F5] px-3.5 py-2.5 text-xs text-[#174632] flex items-start gap-2">
        <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5 text-[#0B5D3F]" />
        <div>
          <span className="font-semibold">
            {userConfirmedFromAmbiguous
              ? 'Đoạn đường người dùng đã chọn: '
              : 'Đã xác định đoạn đường khớp tọa độ GPS: '}
          </span>
          <span>
            {segment.streetName} ({segment.roadSegment})
          </span>
        </div>
      </div>

      {/* Segment geometry & position metrics */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 text-xs">
        <div className="rounded border border-[#E2E5E9] bg-[#F8F9FA] p-2.5">
          <div className="text-[11px] text-[#6B7280]">Tuyến đường &amp; Địa bàn</div>
          <div className="mt-0.5 font-semibold text-[#1F2429]">{segment.streetName}</div>
          <div className="text-[11px] text-[#4B5563]">
            {[segment.canonicalWard || segment.wardCommune, segment.canonicalDistrict || segment.districtCity]
              .filter(Boolean)
              .join(', ')}
          </div>
        </div>

        <div className="rounded border border-[#E2E5E9] bg-[#F8F9FA] p-2.5">
          <div className="text-[11px] text-[#6B7280]">Điểm đầu – Điểm cuối</div>
          <div className="mt-0.5 font-medium text-[#1F2429]">
            <span className="text-[#0B5D3F] font-semibold">A:</span> {segment.startPoint || '—'}
          </div>
          <div className="font-medium text-[#1F2429]">
            <span className="text-[#B45309] font-semibold">B:</span> {segment.endPoint || '—'}
          </div>
        </div>

        <div className="rounded border border-[#E2E5E9] bg-[#F8F9FA] p-2.5">
          <div className="text-[11px] text-[#6B7280]">Vị trí tương đối trên đoạn</div>
          <div className="mt-0.5 font-semibold text-[#1F2429]">
            Cách điểm đầu {Math.round(candidate.distanceFromStartMeters)} m /{' '}
            {Math.round(candidate.segmentLengthMeters)} m ({candidate.relativePercent}%)
          </div>
          <div className="text-[11px] text-[#4B5563]">
            Cách tim đoạn: {formatDistanceVi(candidate.perpendicularDistanceMeters)} ({candidate.proximityLabel})
          </div>
        </div>
      </div>

      <SegmentPriceTables
        matchedStateRecords={candidate.matchedStateRecords}
        matchedEcovisRecords={candidate.matchedEcovisRecords}
        matchedLandTypes={candidate.matchedLandTypes}
        showingAllLandTypes={showingAllLandTypes}
      />
    </div>
  );
};

const SuggestedSegmentDetails: React.FC<{
  segment: PriceTableSegmentSummary;
  matchedStateRecords: StateLandPriceRecord[];
  matchedEcovisRecords: EcovisRecord[];
  matchedLandTypes: string[];
  showingAllLandTypes: boolean;
}> = ({
  segment,
  matchedStateRecords,
  matchedEcovisRecords,
  matchedLandTypes,
  showingAllLandTypes,
}) => {
  return (
    <div className="space-y-3">
      <div className="rounded-md border border-[#D4E4DC] bg-[#F2F8F5] px-3.5 py-2.5 text-xs text-[#174632] flex items-start gap-2">
        <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5 text-[#0B5D3F]" />
        <div>
          <span className="font-semibold">Đoạn đường người dùng đã chọn: </span>
          <span>
            {segment.streetName} ({segment.roadSegment || 'Toàn tuyến'})
          </span>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
        <div className="rounded border border-[#E2E5E9] bg-[#F8F9FA] p-2.5">
          <div className="text-[11px] text-[#6B7280]">Tuyến đường &amp; Địa bàn</div>
          <div className="mt-0.5 font-semibold text-[#1F2429]">{segment.streetName}</div>
          <div className="text-[11px] text-[#4B5563]">
            {[segment.canonicalWard || segment.wardCommune, segment.canonicalDistrict || segment.districtCity]
              .filter(Boolean)
              .join(', ')}
          </div>
        </div>

        <div className="rounded border border-[#E2E5E9] bg-[#F8F9FA] p-2.5">
          <div className="text-[11px] text-[#6B7280]">Điểm đầu – Điểm cuối</div>
          <div className="mt-0.5 font-medium text-[#1F2429]">
            <span className="text-[#0B5D3F] font-semibold">A:</span> {segment.startPoint || '—'}
          </div>
          <div className="font-medium text-[#1F2429]">
            <span className="text-[#B45309] font-semibold">B:</span> {segment.endPoint || '—'}
          </div>
        </div>
      </div>

      <SegmentPriceTables
        matchedStateRecords={matchedStateRecords}
        matchedEcovisRecords={matchedEcovisRecords}
        matchedLandTypes={matchedLandTypes}
        showingAllLandTypes={showingAllLandTypes}
      />
    </div>
  );
};

const SegmentPriceTables: React.FC<{
  matchedStateRecords: StateLandPriceRecord[];
  matchedEcovisRecords: EcovisRecord[];
  matchedLandTypes: string[];
  showingAllLandTypes: boolean;
}> = ({
  matchedStateRecords,
  matchedEcovisRecords,
  matchedLandTypes,
  showingAllLandTypes,
}) => {
  return (
    <>
      {showingAllLandTypes && matchedLandTypes.length > 0 && (
        <div className="text-[11px] text-[#4B5563] bg-[#F8F9FA] border border-[#E2E5E9] rounded px-3 py-1.5">
          Đang chọn <strong>"Tất cả loại đất"</strong> — hiển thị đầy đủ các loại đất khớp trên đoạn đường này ({matchedLandTypes.join('; ')}), không tự động chọn một loại đất duy nhất.
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        {/* State Price rows on this segment */}
        <div className="rounded-md border border-[#E2E5E9] overflow-hidden bg-white">
          <div className="px-3 py-2 bg-[#ECFDF5] border-b border-[#A7F3D0] text-xs font-semibold text-[#09a463] flex items-center justify-between">
            <span>Bảng giá Nhà nước ({matchedStateRecords.length} dòng)</span>
            <span className="text-[10px] font-normal">Độc lập theo vị trí</span>
          </div>
          {matchedStateRecords.length === 0 ? (
            <div className="p-3 text-xs text-[#6B7280]">
              Không có dòng giá Nhà nước khớp bộ lọc loại đất trên đoạn này.
            </div>
          ) : (
            <div className="divide-y divide-[#E2E5E9]">
              {matchedStateRecords.map((r) => (
                <div key={r.id} className="p-2.5 flex items-start justify-between gap-2 text-xs">
                  <div className="min-w-0">
                    <div className="font-semibold text-[#1F2429]">
                      {r.landType} · <span className="text-[#09a463]">{r.position}</span>
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className="font-mono font-bold text-[#09a463]">
                      {formatCurrencyVnd(r.unitPrice)}
                    </div>
                    <div className="text-[10px] text-[#6B7280]">{r.unit || 'đ/m²'}</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* ECOVIS rows on this segment */}
        <div className="rounded-md border border-[#E2E5E9] overflow-hidden bg-white">
          <div className="px-3 py-2 bg-[#F2F8F5] border-b border-[#D4E4DC] text-xs font-semibold text-[#0B5D3F] flex items-center justify-between">
            <span>Khảo sát ECOVIS ({matchedEcovisRecords.length} dòng)</span>
            <span className="text-[10px] font-normal">Độc lập theo vị trí</span>
          </div>
          {matchedEcovisRecords.length === 0 ? (
            <div className="p-3 text-xs text-[#6B7280]">
              Không có dòng khảo sát ECOVIS khớp bộ lọc loại đất trên đoạn này.
            </div>
          ) : (
            <div className="divide-y divide-[#E2E5E9]">
              {matchedEcovisRecords.map((r) => (
                <div key={r.id} className="p-2.5 flex items-start justify-between gap-2 text-xs">
                  <div className="min-w-0">
                    <div className="font-semibold text-[#1F2429]">
                      {r.landType} · <span className="text-[#0B5D3F]">{r.position}</span>
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className="font-mono font-bold text-[#0B5D3F]">
                      {formatCurrencyVnd(r.surveyUnitPrice)}
                    </div>
                    <div className="text-[10px] text-[#6B7280]">{r.unit || 'đ/m²'}</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </>
  );
};
