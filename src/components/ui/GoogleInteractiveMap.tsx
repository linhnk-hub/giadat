import React, { useCallback, useEffect, useState } from 'react';
import {
  APIProvider,
  APILoadingStatus,
  AdvancedMarker,
  Map as GoogleMap,
  type MapMouseEvent,
  useApiLoadingStatus,
  useMap,
} from '@vis.gl/react-google-maps';
import { Crosshair, ExternalLink, Layers, MapPin } from 'lucide-react';
import { buildGoogleMapsUrl } from '../../utils/formatters';
import { getGoogleMapsClientApiKey, type LatLngPoint } from '../../utils/googleRoadGeometry';

export interface GoogleMapPolylineOverlay {
  id: string;
  points: LatLngPoint[];
  color: string;
  width?: number;
  dashed?: boolean;
  opacity?: number;
}

export interface GoogleMapMarkerOverlay {
  id: string;
  lat: number;
  lng: number;
  label: string;
  badgeText?: string;
  variant: 'parcel' | 'start' | 'end' | 'candidate' | 'projected';
}

interface GoogleInteractiveMapProps {
  centerLat: number;
  centerLng: number;
  initialZoom?: number;
  heightClassName?: string;
  polylines?: GoogleMapPolylineOverlay[];
  markers?: GoogleMapMarkerOverlay[];
  /** Optional click handler (used by Admin verification to click-pick Start/End coordinates) */
  onMapClick?: (lat: number, lng: number) => void;
  clickHint?: string | null;
  googleMapsLat?: number | null;
  googleMapsLng?: number | null;
}

/**
 * Renders imperative `google.maps.Polyline` vector overlays on the active Google Map instance.
 */
const MapPolylinesOverlay: React.FC<{ polylines: GoogleMapPolylineOverlay[] }> = ({
  polylines,
}) => {
  const map = useMap();

  useEffect(() => {
    if (!map || typeof google === 'undefined' || !google.maps?.Polyline) return;

    const instances: google.maps.Polyline[] = [];

    for (const line of polylines) {
      if (!line.points || line.points.length < 2) continue;
      const path = line.points.map((pt) => ({ lat: pt.lat, lng: pt.lng }));

      const poly = new google.maps.Polyline({
        map,
        path,
        strokeColor: line.color,
        strokeWeight: line.width ?? 4,
        strokeOpacity: line.dashed ? 0 : (line.opacity ?? 0.92),
        icons: line.dashed
          ? [
              {
                icon: {
                  path: 'M 0,-1 0,1',
                  strokeOpacity: line.opacity ?? 0.9,
                  strokeColor: line.color,
                  scale: Math.max(2, Math.round((line.width ?? 3) * 0.85)),
                },
                offset: '0',
                repeat: '12px',
              },
            ]
          : undefined,
        clickable: false,
      });

      instances.push(poly);
    }

    return () => {
      for (const poly of instances) {
        poly.setMap(null);
      }
    };
  }, [map, polylines]);

  return null;
};

/**
 * Keeps camera synced when external coordinates change and exposes recenter control.
 */
const MapCameraSync: React.FC<{
  centerLat: number;
  centerLng: number;
  recenterSignal: number;
}> = ({ centerLat, centerLng, recenterSignal }) => {
  const map = useMap();

  useEffect(() => {
    if (!map) return;
    map.panTo({ lat: centerLat, lng: centerLng });
  }, [map, centerLat, centerLng, recenterSignal]);

  return null;
};

const MapLoadStatusNotice: React.FC<{ gMapsUrl: string | null }> = ({ gMapsUrl }) => {
  const status = useApiLoadingStatus();
  if (status !== APILoadingStatus.FAILED && status !== APILoadingStatus.AUTH_FAILURE) {
    return null;
  }
  return (
    <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-[#F8F9FA]/95 p-4 text-center">
      <MapPin className="h-6 w-6 text-[#09a463] mb-2" />
      <div className="text-xs font-semibold text-[#1F2429]">
        Không thể tải Google Maps JavaScript API
      </div>
      <p className="mt-1 max-w-md text-[11px] text-[#4B5563]">
        Vui lòng kiểm tra kết nối mạng, khóa API Google Maps Platform hoặc cấu hình tên miền được phép (HTTP referrers).
      </p>
      {gMapsUrl && (
        <a
          href={gMapsUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-2.5 inline-flex items-center gap-1 rounded border border-[#09a463] bg-white px-3 py-1.5 text-xs font-semibold text-[#09a463] hover:bg-[#ECFDF5]"
        >
          Mở trực tiếp trên Google Maps
          <ExternalLink className="h-3.5 w-3.5" />
        </a>
      )}
    </div>
  );
};

/**
 * Interactive Google Maps Platform component built with `@vis.gl/react-google-maps`,
 * `AdvancedMarker`, `mapId="DEMO_MAP_ID"`, and `internalUsageAttributionIds`.
 * Zero OpenStreetMap tiles or dependencies.
 *
 * Docs: https://developers.google.com/maps/documentation/javascript/advanced-markers/overview?utm_campaign=gmp_mcp_codeassist_v1_aistudio
 */
export const GoogleInteractiveMap: React.FC<GoogleInteractiveMapProps> = ({
  centerLat,
  centerLng,
  initialZoom = 17,
  heightClassName = 'h-[300px] sm:h-[340px]',
  polylines = [],
  markers = [],
  onMapClick,
  clickHint,
  googleMapsLat,
  googleMapsLng,
}) => {
  const apiKey = getGoogleMapsClientApiKey();
  const [mapTypeId, setMapTypeId] = useState<'roadmap' | 'hybrid'>('hybrid');
  const [recenterSignal, setRecenterSignal] = useState(0);

  const gMapsUrl = buildGoogleMapsUrl(
    googleMapsLat ?? centerLat,
    googleMapsLng ?? centerLng
  );

  const handleClick = useCallback(
    (event: MapMouseEvent) => {
      if (!onMapClick) return;
      const latLng = event.detail?.latLng;
      if (!latLng) return;
      onMapClick(Number(latLng.lat.toFixed(6)), Number(latLng.lng.toFixed(6)));
    },
    [onMapClick]
  );

  return (
    <div className="space-y-1.5">
      <div
        className={`relative w-full ${heightClassName} overflow-hidden rounded-md border border-[#CBD2D9] bg-[#F3F4F6]`}
        aria-label="Bản đồ Google Maps tương tác"
      >
        {apiKey ? (
          <APIProvider apiKey={apiKey} language="vi" region="VN">
            <GoogleMap
              defaultCenter={{ lat: centerLat, lng: centerLng }}
              defaultZoom={initialZoom}
              mapId="DEMO_MAP_ID"
              mapTypeId={mapTypeId}
              gestureHandling="greedy"
              streetViewControl={false}
              fullscreenControl={true}
              mapTypeControl={false}
              onClick={onMapClick ? handleClick : undefined}
              internalUsageAttributionIds={['gmp_mcp_codeassist_v1_aistudio']}
              className="w-full h-full"
            >
              <MapCameraSync
                centerLat={centerLat}
                centerLng={centerLng}
                recenterSignal={recenterSignal}
              />
              <MapPolylinesOverlay polylines={polylines} />

              {markers.map((m) => {
                if (m.variant === 'projected') {
                  return (
                    <AdvancedMarker
                      key={m.id}
                      position={{ lat: m.lat, lng: m.lng }}
                      title={m.label}
                    >
                      <div className="h-3 w-3 rounded-full bg-[#0B5D3F] border-2 border-white shadow" />
                    </AdvancedMarker>
                  );
                }

                if (m.variant === 'parcel') {
                  return (
                    <AdvancedMarker
                      key={m.id}
                      position={{ lat: m.lat, lng: m.lng }}
                      title={m.label}
                    >
                      <div className="flex items-center gap-1.5">
                        <div className="relative flex items-center justify-center">
                          <span className="absolute h-7 w-7 rounded-full bg-[#09a463]/25" />
                          <span className="relative h-3.5 w-3.5 rounded-full bg-[#09a463] border-2 border-white shadow" />
                        </div>
                        <span className="rounded bg-[#1F2429]/90 px-2 py-0.5 text-[11px] font-semibold text-white shadow whitespace-nowrap">
                          {m.label}
                        </span>
                      </div>
                    </AdvancedMarker>
                  );
                }

                const bgColor =
                  m.variant === 'start'
                    ? 'bg-[#0B5D3F]'
                    : m.variant === 'end'
                    ? 'bg-[#B45309]'
                    : 'bg-[#2563EB]';
                const badge =
                  m.badgeText || (m.variant === 'start' ? 'A' : m.variant === 'end' ? 'B' : '•');

                return (
                  <AdvancedMarker
                    key={m.id}
                    position={{ lat: m.lat, lng: m.lng }}
                    title={m.label}
                  >
                    <div
                      className={`flex h-6 w-6 items-center justify-center rounded-full ${bgColor} border-2 border-white text-[10px] font-bold text-white shadow`}
                    >
                      {badge}
                    </div>
                  </AdvancedMarker>
                );
              })}
            </GoogleMap>

            <MapLoadStatusNotice gMapsUrl={gMapsUrl} />

            {/* Map Type Toggle & Recenter Controls */}
            <div className="absolute top-2.5 right-14 z-10 flex items-center gap-1.5">
              <button
                type="button"
                onClick={() =>
                  setMapTypeId((prev) => (prev === 'hybrid' ? 'roadmap' : 'hybrid'))
                }
                title="Chuyển lớp bản đồ Google Maps (Vệ tinh / Đường phố)"
                className="inline-flex items-center gap-1 rounded border border-[#CBD2D9] bg-white/95 px-2.5 py-1.5 text-[11px] font-medium text-[#1F2429] shadow-sm hover:bg-[#F3F4F6] cursor-pointer"
              >
                <Layers className="h-3.5 w-3.5 text-[#09a463]" />
                {mapTypeId === 'hybrid' ? 'Vệ tinh' : 'Bản đồ'}
              </button>
              <button
                type="button"
                onClick={() => setRecenterSignal((n) => n + 1)}
                title="Về lại tâm tọa độ"
                className="flex h-7 w-7 items-center justify-center rounded border border-[#CBD2D9] bg-white/95 text-[#09a463] shadow-sm hover:bg-[#ECFDF5] cursor-pointer"
              >
                <Crosshair className="h-3.5 w-3.5" />
              </button>
            </div>

            {clickHint && (
              <div className="absolute top-2.5 left-2.5 z-10 max-w-[75%] rounded border border-[#0B5D3F] bg-white/95 px-2.5 py-1 text-[11px] font-medium text-[#0B5D3F] shadow-sm pointer-events-none">
                {clickHint}
              </div>
            )}
          </APIProvider>
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center bg-[#F8F9FA] p-5 text-center">
            <div className="flex h-10 w-10 items-center justify-center rounded-full bg-[#ECFDF5] border border-[#A7F3D0] text-[#09a463]">
              <MapPin className="h-5 w-5" />
            </div>
            <div className="mt-2.5 text-sm font-semibold text-[#1F2429]">
              Bản đồ Google Maps chưa được cấu hình khóa API
            </div>
            <p className="mt-1 max-w-md text-xs text-[#4B5563] leading-relaxed">
              Vui lòng cấu hình biến môi trường <code className="font-mono text-[#1F2429]">VITE_GOOGLE_MAPS_API_KEY</code> để hiển thị bản đồ Google Maps tương tác trực tiếp tại đây.
            </p>
            <div className="mt-2 font-mono text-xs text-[#374151] bg-white border border-[#E2E5E9] rounded px-2.5 py-1">
              {centerLat.toFixed(6)}, {centerLng.toFixed(6)}
            </div>
            {gMapsUrl && (
              <a
                href={gMapsUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="mt-3 inline-flex items-center gap-1.5 rounded-md bg-[#09a463] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#078550]"
              >
                Xem vị trí trực tiếp trên Google Maps
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            )}
          </div>
        )}
      </div>

      {/* Footer legend + direct Google Maps link */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#4B5563]">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="inline-flex items-center gap-1">
            <span className="inline-block h-2.5 w-2.5 rounded-full bg-[#09a463]" />
            Điểm GPS lô đất
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="inline-block h-2.5 w-2.5 rounded-full bg-[#0B5D3F]" />
            Điểm đầu (A)
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="inline-block h-2.5 w-2.5 rounded-full bg-[#B45309]" />
            Điểm cuối (B)
          </span>
        </div>
        {gMapsUrl && (
          <a
            href={gMapsUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 font-semibold text-[#09a463] hover:underline"
          >
            Mở điểm trên Google Maps
            <ExternalLink className="h-3 w-3" />
          </a>
        )}
      </div>
    </div>
  );
};
