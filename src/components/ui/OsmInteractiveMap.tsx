import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Crosshair,
  ExternalLink,
  Minus,
  Plus,
} from 'lucide-react';
import { buildGoogleMapsLocationCheckUrl } from '../../utils/formatters';
import type { LatLngPoint } from '../../utils/osmRoadGeometry';


export interface OsmMapPolylineOverlay {
  id: string;
  points: LatLngPoint[];
  color: string;
  width?: number;
  dashed?: boolean;
  opacity?: number;
}

export interface OsmMapMarkerOverlay {
  id: string;
  lat: number;
  lng: number;
  label: string;
  badgeText?: string;
  variant: 'parcel' | 'start' | 'end' | 'candidate' | 'projected';
}

interface OsmInteractiveMapProps {
  centerLat: number;
  centerLng: number;
  initialZoom?: number;
  heightClassName?: string;
  polylines?: OsmMapPolylineOverlay[];
  markers?: OsmMapMarkerOverlay[];
  /** Optional click handler (used by Admin verification to click-pick Start/End coordinates) */
  onMapClick?: (lat: number, lng: number) => void;
  clickHint?: string | null;
  googleMapsLat?: number | null;
  googleMapsLng?: number | null;
}

const TILE_SIZE = 256;
const MIN_ZOOM = 12;
const MAX_ZOOM = 19;

function latLngToWorldPixel(lat: number, lng: number, zoom: number): { x: number; y: number } {
  const scale = TILE_SIZE * Math.pow(2, zoom);
  const clampedLat = Math.max(-85.0511, Math.min(85.0511, lat));
  const sinLat = Math.sin((clampedLat * Math.PI) / 180);
  const x = ((lng + 180) / 360) * scale;
  const y = (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * scale;
  return { x, y };
}

function worldPixelToLatLng(x: number, y: number, zoom: number): LatLngPoint {
  const scale = TILE_SIZE * Math.pow(2, zoom);
  const lng = (x / scale) * 360 - 180;
  const n = Math.PI - (2 * Math.PI * y) / scale;
  const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  return {
    lat: Number(lat.toFixed(6)),
    lng: Number(lng.toFixed(6)),
  };
}

/**
 * Lightweight, zero-dependency interactive OpenStreetMap Slippy Tile Map.
 * Uses strictly free OSM tiles (`https://tile.openstreetmap.org/{z}/{x}/{y}.png`)
 * with zoom, drag-to-pan, vector SVG overlays for road/segment geometry,
 * optional click-to-pick coordinate support, ODbL attribution, and direct Google Maps link.
 */
export const OsmInteractiveMap: React.FC<OsmInteractiveMapProps> = ({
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
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState({ width: 640, height: 320 });
  const [zoom, setZoom] = useState(
    Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, initialZoom))
  );
  const [viewCenter, setViewCenter] = useState<LatLngPoint>({
    lat: centerLat,
    lng: centerLng,
  });

  // Drag state
  const dragRef = useRef<{
    active: boolean;
    pointerId: number;
    startX: number;
    startY: number;
    startWorldX: number;
    startWorldY: number;
    moved: boolean;
  } | null>(null);

  // Sync map center when external target changes significantly
  useEffect(() => {
    setViewCenter({ lat: centerLat, lng: centerLng });
  }, [centerLat, centerLng]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setViewport({ width: rect.width, height: rect.height });
      }
    };
    updateSize();
    if (typeof ResizeObserver !== 'undefined') {
      const obs = new ResizeObserver(updateSize);
      obs.observe(el);
      return () => obs.disconnect();
    }
    window.addEventListener('resize', updateSize);
    return () => window.removeEventListener('resize', updateSize);
  }, []);

  const centerWorld = useMemo(
    () => latLngToWorldPixel(viewCenter.lat, viewCenter.lng, zoom),
    [viewCenter.lat, viewCenter.lng, zoom]
  );

  const topLeftWorldX = centerWorld.x - viewport.width / 2;
  const topLeftWorldY = centerWorld.y - viewport.height / 2;

  const tiles = useMemo(() => {
    const maxTileIdx = Math.pow(2, zoom) - 1;
    const minTileX = Math.floor(topLeftWorldX / TILE_SIZE);
    const maxTileX = Math.floor((topLeftWorldX + viewport.width) / TILE_SIZE);
    const minTileY = Math.max(0, Math.floor(topLeftWorldY / TILE_SIZE));
    const maxTileY = Math.min(
      maxTileIdx,
      Math.floor((topLeftWorldY + viewport.height) / TILE_SIZE)
    );

    const list: Array<{
      key: string;
      url: string;
      left: number;
      top: number;
    }> = [];

    const tileCount = Math.pow(2, zoom);
    for (let tx = minTileX; tx <= maxTileX; tx++) {
      const wrappedX = ((tx % tileCount) + tileCount) % tileCount;
      for (let ty = minTileY; ty <= maxTileY; ty++) {
        list.push({
          key: `${zoom}_${tx}_${ty}`,
          url: `https://tile.openstreetmap.org/${zoom}/${wrappedX}/${ty}.png`,
          left: tx * TILE_SIZE - topLeftWorldX,
          top: ty * TILE_SIZE - topLeftWorldY,
        });
      }
    }
    return list;
  }, [zoom, topLeftWorldX, topLeftWorldY, viewport.width, viewport.height]);

  const projectToScreen = (lat: number, lng: number) => {
    const w = latLngToWorldPixel(lat, lng, zoom);
    return {
      x: w.x - topLeftWorldX,
      y: w.y - topLeftWorldY,
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      active: true,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startWorldX: centerWorld.x,
      startWorldY: centerWorld.y,
      moved: false,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || !drag.active) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
      drag.moved = true;
    }
    if (!drag.moved) return;
    const nextCenter = worldPixelToLatLng(
      drag.startWorldX - dx,
      drag.startWorldY - dy,
      zoom
    );
    setViewCenter(nextCenter);
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const wasMoved = drag.moved;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }

    if (!wasMoved && onMapClick && containerRef.current) {
      const rect = containerRef.current.getBoundingClientRect();
      const localX = e.clientX - rect.left;
      const localY = e.clientY - rect.top;
      const clicked = worldPixelToLatLng(
        topLeftWorldX + localX,
        topLeftWorldY + localY,
        zoom
      );
      onMapClick(clicked.lat, clicked.lng);
    }
  };

  const gMapsUrl = buildGoogleMapsLocationCheckUrl(
    googleMapsLat ?? centerLat,
    googleMapsLng ?? centerLng
  );


  return (
    <div className="space-y-1.5">
      <div
        ref={containerRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        className={`relative w-full ${heightClassName} overflow-hidden rounded-md border border-[#CBD2D9] bg-[#E8ECEF] select-none touch-none ${
          onMapClick ? 'cursor-crosshair' : 'cursor-grab active:cursor-grabbing'
        }`}
        aria-label="Bản đồ OpenStreetMap tương tác"
      >
        {/* OSM Raster Tiles Layer */}
        <div className="absolute inset-0 pointer-events-none">
          {tiles.map((t) => (
            <img
              key={t.key}
              src={t.url}
              alt=""
              draggable={false}
              className="absolute max-w-none"
              style={{
                width: TILE_SIZE,
                height: TILE_SIZE,
                left: Math.round(t.left),
                top: Math.round(t.top),
              }}
            />
          ))}
        </div>

        {/* Vector Geometry Overlay (OSM Roads, Matched Segment, Distance Line & Pins) */}
        <svg
          width={viewport.width}
          height={viewport.height}
          className="absolute inset-0 pointer-events-none"
        >
          {polylines.map((line) => {
            if (line.points.length < 2) return null;
            const d = line.points
              .map((pt, idx) => {
                const s = projectToScreen(pt.lat, pt.lng);
                return `${idx === 0 ? 'M' : 'L'}${s.x.toFixed(1)},${s.y.toFixed(1)}`;
              })
              .join(' ');
            return (
              <path
                key={line.id}
                d={d}
                fill="none"
                stroke={line.color}
                strokeWidth={line.width ?? 4}
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeDasharray={line.dashed ? '6 5' : undefined}
                opacity={line.opacity ?? 0.92}
              />
            );
          })}

          {markers.map((m) => {
            const s = projectToScreen(m.lat, m.lng);
            if (
              s.x < -40 ||
              s.x > viewport.width + 40 ||
              s.y < -40 ||
              s.y > viewport.height + 40
            ) {
              return null;
            }

            if (m.variant === 'projected') {
              return (
                <g key={m.id} transform={`translate(${s.x}, ${s.y})`}>
                  <circle r={5} fill="#0B5D3F" stroke="#FFFFFF" strokeWidth={2} />
                </g>
              );
            }

            if (m.variant === 'parcel') {
              return (
                <g key={m.id} transform={`translate(${s.x}, ${s.y})`}>
                  <circle r={14} fill="#09a463" opacity={0.18} />
                  <circle r={7} fill="#09a463" stroke="#FFFFFF" strokeWidth={2.5} />
                  <rect
                    x={11}
                    y={-12}
                    width={Math.max(76, m.label.length * 6.5 + 12)}
                    height={22}
                    rx={4}
                    fill="#1F2429"
                    opacity={0.9}
                  />
                  <text
                    x={17}
                    y={3}
                    fill="#FFFFFF"
                    fontSize={11}
                    fontWeight={600}
                    fontFamily="system-ui, sans-serif"
                  >
                    {m.label}
                  </text>
                </g>
              );
            }

            const fillColor =
              m.variant === 'start'
                ? '#0B5D3F'
                : m.variant === 'end'
                ? '#B45309'
                : '#2563EB';
            const badge = m.badgeText || (m.variant === 'start' ? 'A' : m.variant === 'end' ? 'B' : '•');

            return (
              <g key={m.id} transform={`translate(${s.x}, ${s.y})`}>
                <circle r={11} fill={fillColor} stroke="#FFFFFF" strokeWidth={2} />
                <text
                  textAnchor="middle"
                  y={4}
                  fill="#FFFFFF"
                  fontSize={10}
                  fontWeight={700}
                  fontFamily="system-ui, sans-serif"
                >
                  {badge}
                </text>
              </g>
            );
          })}
        </svg>

        {/* Zoom & Recenter Controls */}
        <div
          className="absolute top-2.5 right-2.5 flex flex-col gap-1 z-10"
          onPointerDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            onClick={() => setZoom((z) => Math.min(MAX_ZOOM, z + 1))}
            title="Phóng to"
            className="flex h-8 w-8 items-center justify-center rounded border border-[#CBD2D9] bg-white/95 text-[#1F2429] shadow-sm hover:bg-[#F3F4F6] cursor-pointer"
          >
            <Plus className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => setZoom((z) => Math.max(MIN_ZOOM, z - 1))}
            title="Thu nhỏ"
            className="flex h-8 w-8 items-center justify-center rounded border border-[#CBD2D9] bg-white/95 text-[#1F2429] shadow-sm hover:bg-[#F3F4F6] cursor-pointer"
          >
            <Minus className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => setViewCenter({ lat: centerLat, lng: centerLng })}
            title="Về lại tâm tọa độ"
            className="flex h-8 w-8 items-center justify-center rounded border border-[#CBD2D9] bg-white/95 text-[#09a463] shadow-sm hover:bg-[#ECFDF5] cursor-pointer"
          >
            <Crosshair className="h-4 w-4" />
          </button>
        </div>

        {/* Click-to-pick mode hint */}
        {clickHint && (
          <div className="absolute top-2.5 left-2.5 z-10 max-w-[78%] rounded border border-[#0B5D3F] bg-white/95 px-2.5 py-1 text-[11px] font-medium text-[#0B5D3F] shadow-sm pointer-events-none">
            {clickHint}
          </div>
        )}

        {/* Zoom indicator & OSM ODbL Attribution */}
        <div className="absolute bottom-1.5 left-2 right-2 flex flex-wrap items-center justify-between gap-2 pointer-events-none">
          <span className="rounded bg-white/90 px-2 py-0.5 text-[10px] font-mono text-[#374151] border border-[#E2E5E9]">
            Zoom {zoom} · Kéo để di chuyển
          </span>
          <span className="rounded bg-white/90 px-2 py-0.5 text-[10px] text-[#4B5563] border border-[#E2E5E9]">
            © OpenStreetMap contributors (ODbL)
          </span>
        </div>
      </div>

      {/* Footer legend + direct Google Maps link (no API key required) */}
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
