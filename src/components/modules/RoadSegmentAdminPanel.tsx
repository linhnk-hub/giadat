import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Compass,
  Loader2,
  MapPin,
  Search,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { useAppData } from '../../context/AppDataContext';
import {
  fetchVerifiedSegmentAnchors,
  removeVerifiedSegmentAnchor,
  upsertVerifiedSegmentAnchor,
} from '../../services/segmentAnchorStore';
import {
  doesRoadWayMatchStreetName,
  fetchGoogleRoadContextAroundPoint,
  findGoogleLandmarkCandidates,
  haversineDistanceMeters,
  searchGoogleKhanhHoaCandidates,
  slicePolylineBetweenAnchors,
  stitchWaysIntoPolylines,
  type GoogleLandmarkCandidate,
  type RoadGeometryWay,
} from '../../utils/googleRoadGeometry';
import {
  extractUniquePriceSegments,
  type PriceTableSegmentSummary,
  type VerifiedSegmentAnchor,
} from '../../utils/roadSegmentMatcher';
import {
  GoogleInteractiveMap,
  type GoogleMapMarkerOverlay,
  type GoogleMapPolylineOverlay,
} from '../ui/GoogleInteractiveMap';

type FilterTab = 'all' | 'verified' | 'candidate_unverified' | 'needs_data';

// Default Khánh Hòa center (Thị trấn Tô Hạp, Khánh Sơn) when searching a segment with no coordinates yet
const DEFAULT_MAP_CENTER = { lat: 12.00589, lng: 108.9468 };

function parseNum(v: string): number | null {
  const n = Number(v.trim().replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

export const RoadSegmentAdminPanel: React.FC = () => {
  const { activeStateRecords, activeEcovisRecords } = useAppData();

  const [anchors, setAnchors] = useState<VerifiedSegmentAnchor[]>([]);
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

  const [findingCandidates, setFindingCandidates] = useState(false);
  const [localRoadWays, setLocalRoadWays] = useState<RoadGeometryWay[]>([]);
  const [startCandidates, setStartCandidates] = useState<GoogleLandmarkCandidate[]>([]);
  const [endCandidates, setEndCandidates] = useState<GoogleLandmarkCandidate[]>([]);
  const [savingAnchor, setSavingAnchor] = useState(false);
  const [panelFeedback, setPanelFeedback] = useState<{
    type: 'success' | 'error' | 'info';
    message: string;
  } | null>(null);

  const reloadAnchors = useCallback(async () => {
    setLoadingAnchors(true);
    try {
      const list = await fetchVerifiedSegmentAnchors();
      setAnchors(list);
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

  const handleSelectSegment = (seg: PriceTableSegmentSummary) => {
    setSelectedKey(seg.segmentKey);
    setPanelFeedback(null);
    setStartCandidates([]);
    setEndCandidates([]);
    setLocalRoadWays([]);
    setPickMode(null);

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

  const handleDiscoverGoogleCandidates = async () => {
    if (!selectedSegment) return;
    setFindingCandidates(true);
    setPanelFeedback(null);
    setStartCandidates([]);
    setEndCandidates([]);

    try {
      const areaParts = [
        selectedSegment.streetName !== '-' ? selectedSegment.streetName : '',
        selectedSegment.canonicalWard || selectedSegment.wardCommune,
        selectedSegment.canonicalDistrict || selectedSegment.districtCity,
        'Khánh Hòa',
        'Việt Nam',
      ]
        .map((s) => s.replace(/\(cũ\)/gi, '').replace(/^Địa bàn\s+/i, '').trim())
        .filter(Boolean);

      let seedLat = parseNum(startLatInput) ?? parseNum(endLatInput);
      let seedLng = parseNum(startLngInput) ?? parseNum(endLngInput);

      if (seedLat === null || seedLng === null) {
        const streetHits = await searchGoogleKhanhHoaCandidates(areaParts.join(', '));
        if (streetHits.length > 0) {
          seedLat = streetHits[0].lat;
          seedLng = streetHits[0].lng;
        } else {
          const wardHits = await searchGoogleKhanhHoaCandidates(
            [
              selectedSegment.canonicalWard || selectedSegment.wardCommune,
              selectedSegment.canonicalDistrict || selectedSegment.districtCity,
              'Khánh Hòa',
              'Việt Nam',
            ]
              .filter(Boolean)
              .join(', ')
          );
          if (wardHits.length > 0) {
            seedLat = wardHits[0].lat;
            seedLng = wardHits[0].lng;
          }
        }
      }

      let ways: RoadGeometryWay[] = [];
      if (seedLat !== null && seedLng !== null) {
        const roadRes = await fetchGoogleRoadContextAroundPoint(seedLat, seedLng);
        if (roadRes.available) {
          ways = roadRes.ways;
          setLocalRoadWays(ways);
        }
      }

      const [startHits, endHits] = await Promise.all([
        selectedSegment.startPoint
          ? findGoogleLandmarkCandidates({
              landmarkText: selectedSegment.startPoint,
              streetName: selectedSegment.streetName,
              wardCommune: selectedSegment.canonicalWard || selectedSegment.wardCommune,
              districtCity: selectedSegment.canonicalDistrict || selectedSegment.districtCity,
              localRoadWays: ways,
            })
          : Promise.resolve([]),
        selectedSegment.endPoint
          ? findGoogleLandmarkCandidates({
              landmarkText: selectedSegment.endPoint,
              streetName: selectedSegment.streetName,
              wardCommune: selectedSegment.canonicalWard || selectedSegment.wardCommune,
              districtCity: selectedSegment.canonicalDistrict || selectedSegment.districtCity,
              localRoadWays: ways,
            })
          : Promise.resolve([]),
      ]);

      setStartCandidates(startHits);
      setEndCandidates(endHits);

      if (startHits.length === 0 && endHits.length === 0) {
        setPanelFeedback({
          type: 'info',
          message:
            'Google Maps chưa trả về sẵn mốc địa danh trùng tên cho điểm đầu/điểm cuối này (hoặc chưa cấu hình khóa API Google Maps). Quản trị viên vui lòng dùng nút "Chấm Điểm đầu (A) / Điểm cuối (B)" trực tiếp trên bản đồ hoặc nhập tọa độ.',
        });
      } else {
        setPanelFeedback({
          type: 'info',
          message: `Đã tìm thấy ${startHits.length} ứng viên điểm đầu và ${endHits.length} ứng viên điểm cuối từ Google Maps (trạng thái: chưa xác minh). Vui lòng kiểm tra trên bản đồ trước khi bấm xác nhận.`,
        });
      }
    } catch (err) {
      setPanelFeedback({
        type: 'error',
        message:
          err instanceof Error
            ? err.message
            : 'Không tìm được ứng viên tọa độ từ Google Maps.',
      });
    } finally {
      setFindingCandidates(false);
    }
  };

  const handleSaveVerifiedAnchor = async () => {
    if (!selectedSegment) return;
    const sLat = parseNum(startLatInput);
    const sLng = parseNum(startLngInput);
    const eLat = parseNum(endLatInput);
    const eLng = parseNum(endLngInput);

    if (sLat === null || sLng === null || eLat === null || eLng === null) {
      setPanelFeedback({
        type: 'error',
        message:
          'Vui lòng chọn hoặc nhập đầy đủ tọa độ hợp lệ cho cả Điểm đầu (A) và Điểm cuối (B) trước khi xác nhận.',
      });
      return;
    }

    const spanMeters = haversineDistanceMeters(sLat, sLng, eLat, eLng);
    if (spanMeters < 5) {
      setPanelFeedback({
        type: 'error',
        message: 'Điểm đầu (A) và Điểm cuối (B) quá gần nhau (< 5 m). Vui lòng kiểm tra lại.',
      });
      return;
    }

    setSavingAnchor(true);
    setPanelFeedback(null);
    try {
      const updated = await upsertVerifiedSegmentAnchor({
        segmentKey: selectedSegment.segmentKey,
        startLat: sLat,
        startLng: sLng,
        endLat: eLat,
        endLng: eLng,
      });
      setAnchors(updated);
      setPickMode(null);
      setPanelFeedback({
        type: 'success',
        message: `Đã xác minh và lưu tọa độ đoạn "${selectedSegment.streetName} — ${selectedSegment.roadSegment}" (${Math.round(spanMeters)} m) vào Cloud Firestore. Không làm thay đổi 423 dòng bảng giá gốc.`,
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
    setSavingAnchor(true);
    setPanelFeedback(null);
    try {
      const updated = await removeVerifiedSegmentAnchor(selectedSegment.segmentKey);
      setAnchors(updated);
      setStartLatInput('');
      setStartLngInput('');
      setEndLatInput('');
      setEndLngInput('');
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

  // Compute interactive map center, polylines & markers for currently selected segment
  const parsedStartLat = parseNum(startLatInput);
  const parsedStartLng = parseNum(startLngInput);
  const parsedEndLat = parseNum(endLatInput);
  const parsedEndLng = parseNum(endLngInput);

  const mapCenter = useMemo(() => {
    if (
      parsedStartLat !== null &&
      parsedStartLng !== null &&
      parsedEndLat !== null &&
      parsedEndLng !== null
    ) {
      return {
        lat: (parsedStartLat + parsedEndLat) / 2,
        lng: (parsedStartLng + parsedEndLng) / 2,
      };
    }
    if (parsedStartLat !== null && parsedStartLng !== null) {
      return { lat: parsedStartLat, lng: parsedStartLng };
    }
    if (parsedEndLat !== null && parsedEndLng !== null) {
      return { lat: parsedEndLat, lng: parsedEndLng };
    }
    if (startCandidates[0]) {
      return { lat: startCandidates[0].lat, lng: startCandidates[0].lng };
    }
    if (endCandidates[0]) {
      return { lat: endCandidates[0].lat, lng: endCandidates[0].lng };
    }
    return DEFAULT_MAP_CENTER;
  }, [
    parsedStartLat,
    parsedStartLng,
    parsedEndLat,
    parsedEndLng,
    startCandidates,
    endCandidates,
  ]);

  const mapPolylines = useMemo<GoogleMapPolylineOverlay[]>(() => {
    const lines: GoogleMapPolylineOverlay[] = [];
    if (selectedSegment && localRoadWays.length > 0 && selectedSegment.streetName !== '-') {
      const streetWays = localRoadWays.filter(
        (w) => w.name && doesRoadWayMatchStreetName(w.name, selectedSegment.streetName)
      );
      for (const w of streetWays) {
        lines.push({
          id: `gm_street_${w.id}`,
          points: w.geometry,
          color: '#2563EB',
          width: 4,
          opacity: 0.5,
        });
      }

      if (
        parsedStartLat !== null &&
        parsedStartLng !== null &&
        parsedEndLat !== null &&
        parsedEndLng !== null
      ) {
        const stitched = stitchWaysIntoPolylines(streetWays);
        let slicedPoly: { lat: number; lng: number }[] | null = null;
        for (const poly of stitched) {
          const s = slicePolylineBetweenAnchors(
            poly,
            { lat: parsedStartLat, lng: parsedStartLng },
            { lat: parsedEndLat, lng: parsedEndLng }
          );
          if (s && s.startDistanceToRoadMeters <= 65 && s.endDistanceToRoadMeters <= 65) {
            slicedPoly = s.subPolyline;
            break;
          }
        }
        lines.push({
          id: 'verified_segment_preview',
          points: slicedPoly ?? [
            { lat: parsedStartLat, lng: parsedStartLng },
            { lat: parsedEndLat, lng: parsedEndLng },
          ],
          color: '#09a463',
          width: 6,
          dashed: !slicedPoly,
          opacity: 0.95,
        });
      }
    } else if (
      parsedStartLat !== null &&
      parsedStartLng !== null &&
      parsedEndLat !== null &&
      parsedEndLng !== null
    ) {
      lines.push({
        id: 'verified_segment_direct',
        points: [
          { lat: parsedStartLat, lng: parsedStartLng },
          { lat: parsedEndLat, lng: parsedEndLng },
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
    localRoadWays,
    parsedStartLat,
    parsedStartLng,
    parsedEndLat,
    parsedEndLng,
  ]);

  const mapMarkers = useMemo<GoogleMapMarkerOverlay[]>(() => {
    const out: GoogleMapMarkerOverlay[] = [];
    if (parsedStartLat !== null && parsedStartLng !== null) {
      out.push({
        id: 'anchor_start',
        lat: parsedStartLat,
        lng: parsedStartLng,
        label: 'Điểm đầu (A)',
        badgeText: 'A',
        variant: 'start',
      });
    }
    if (parsedEndLat !== null && parsedEndLng !== null) {
      out.push({
        id: 'anchor_end',
        lat: parsedEndLat,
        lng: parsedEndLng,
        label: 'Điểm cuối (B)',
        badgeText: 'B',
        variant: 'end',
      });
    }
    return out;
  }, [parsedStartLat, parsedStartLng, parsedEndLat, parsedEndLng]);

  const handleMapClick = (lat: number, lng: number) => {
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
              Xác minh tọa độ đoạn đường bảng giá (Google Maps)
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
                  Chọn một đoạn đường ở danh sách bên trái để kiểm tra ứng viên tọa độ Google Maps và xác minh trên bản đồ.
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

                {/* Action buttons: OSM Discovery + Map Click Pick */}
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={findingCandidates || selectedSegment.streetName === '-'}
                    onClick={() => void handleDiscoverGoogleCandidates()}
                    className="banking-btn-secondary !min-h-[34px] !px-3 !text-xs"
                  >
                    {findingCandidates ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Search className="h-3.5 w-3.5" />
                    )}
                    Tìm ứng viên tọa độ Google Maps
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

                {/* Interactive Google Maps View */}
                <GoogleInteractiveMap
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
