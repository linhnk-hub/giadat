import type { ReverseGeocodeResult } from '../types/valuation';
import { buildApiUrl } from './apiClient';
import { isValidCoordinatePair, normalizeVietnameseText } from './formatters';
import { validateCoordinateForKhanhHoa } from './geoLookup';
import { getGoogleMapsClientApiKey } from './googleRoadGeometry';
import {
  findKhanhHoaDistrictPre2025,
  resolveCanonicalWardPre2025,
} from '../constants/khanhHoaAdminUnitsPre2025';

function resolveKhanhHoaCanonicalFromRaw(params: {
  rawDistrictCandidates: string[];
  rawWardCandidates: string[];
  displayName: string;
  province: string;
  geoInKhanhHoa: boolean | null;
}) {
  let districtCity = params.rawDistrictCandidates[0] || '';
  let wardCommune = params.rawWardCandidates[0] || '';

  for (const candidate of params.rawDistrictCandidates) {
    const matched = findKhanhHoaDistrictPre2025(candidate);
    if (matched) {
      districtCity = matched.name;
      break;
    }
  }

  for (const candidate of params.rawWardCandidates) {
    const matchedWard = resolveCanonicalWardPre2025(candidate, districtCity || undefined);
    if (matchedWard) {
      wardCommune = matchedWard.ward;
      if (!findKhanhHoaDistrictPre2025(districtCity)) {
        districtCity = matchedWard.district;
      }
      break;
    }
  }

  const combinedNorm = normalizeVietnameseText(
    `${params.displayName} ${params.province} ${districtCity}`
  );
  const inKhanhHoa = combinedNorm.includes('khanh hoa') ? true : params.geoInKhanhHoa;

  return { districtCity, wardCommune, inKhanhHoa };
}

/**
 * Reverse geocoding strictly via Google Maps Platform (ZERO OpenStreetMap / Nominatim):
 * 1. Server-side proxy `/api/reverse-geocode` (calls Google Maps Geocoding REST API cleanly without browser CORS).
 * 2. Client-side Google Maps Places API (New) `Place.searchNearby` via `google.maps.importLibrary('places')`
 *    when deployed statically without a custom Node backend.
 *
 * Docs:
 * - https://developers.google.com/maps/documentation/geocoding/requests-reverse-geocoding?utm_campaign=gmp_mcp_codeassist_v1_aistudio
 * - https://developers.google.com/maps/documentation/javascript/place-search?utm_campaign=gmp_mcp_codeassist_v1_aistudio
 */
export async function reverseGeocodeInBrowser(
  latitude: number,
  longitude: number
): Promise<ReverseGeocodeResult> {
  const resolvedAt = new Date().toISOString();

  if (!isValidCoordinatePair(latitude, longitude)) {
    return {
      available: false,
      source: 'none',
      resolvedAt,
      displayName: '',
      streetName: '',
      wardCommune: '',
      districtCity: '',
      province: '',
      country: '',
      inKhanhHoa: null,
      note: 'Tọa độ GPS không hợp lệ để định danh địa chỉ.',
    };
  }

  const geoCheck = validateCoordinateForKhanhHoa(latitude, longitude);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7500);

  let serverFallbackNote = '';

  try {
    // 1. Primary path: Server-side Google Maps Geocoding REST proxy (/api/reverse-geocode)
    const resp = await fetch(buildApiUrl('/api/reverse-geocode'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ latitude, longitude }),
      signal: controller.signal,
    }).catch(() => null);

    if (resp && resp.ok) {
      const contentType = resp.headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        const data = (await resp.json()) as Partial<ReverseGeocodeResult>;
        if (data.available) {
          const canonical = resolveKhanhHoaCanonicalFromRaw({
            rawDistrictCandidates: [data.districtCity || ''].filter(Boolean),
            rawWardCandidates: [data.wardCommune || ''].filter(Boolean),
            displayName: data.displayName || '',
            province: data.province || '',
            geoInKhanhHoa: geoCheck.inKhanhHoa,
          });
          return {
            available: true,
            source: 'google_maps',
            resolvedAt: data.resolvedAt || resolvedAt,
            displayName: data.displayName || '',
            streetName: data.streetName || '',
            wardCommune: canonical.wardCommune,
            districtCity: canonical.districtCity,
            province: data.province || '',
            country: data.country || '',
            inKhanhHoa: canonical.inKhanhHoa,
            note:
              data.note ||
              'Địa chỉ gợi ý trực tiếp từ Google Maps Platform theo tọa độ GPS.',
          };
        }
        if (typeof data.note === 'string' && data.note.trim()) {
          serverFallbackNote = data.note.trim();
        }
      }
    }

    // 2. Static hosting path: Client-side Google Maps Places API (New) via official JS SDK wrapper
    if (typeof window !== 'undefined' && window.google?.maps?.importLibrary) {
      try {
        const placesLib = (await window.google.maps.importLibrary(
          'places'
        )) as google.maps.PlacesLibrary;

        if (placesLib?.Place?.searchNearby) {
          const { places } = await placesLib.Place.searchNearby({
            fields: ['formattedAddress', 'addressComponents'],
            locationRestriction: {
              center: { lat: latitude, lng: longitude },
              radius: 140,
            },
            language: 'vi',
            region: 'VN',
            maxResultCount: 5,
          });

          if (Array.isArray(places) && places.length > 0) {
            const first = places[0];
            const displayName = first.formattedAddress?.trim() || '';
            const allComps = places.flatMap((p) => p.addressComponents ?? []);

            const pickByTypes = (types: string[]): string[] => {
              const found: string[] = [];
              for (const t of types) {
                for (const c of allComps) {
                  if (Array.isArray(c.types) && c.types.includes(t) && c.longText?.trim()) {
                    found.push(c.longText.trim());
                  }
                }
              }
              return Array.from(new Set(found));
            };

            const streetName = pickByTypes(['route', 'street_address'])[0] || '';
            const rawWardCandidates = pickByTypes([
              'administrative_area_level_3',
              'sublocality_level_1',
              'sublocality',
              'neighborhood',
            ]);
            const rawDistrictCandidates = pickByTypes([
              'administrative_area_level_2',
              'locality',
              'sublocality_level_1',
            ]);
            const province = pickByTypes(['administrative_area_level_1'])[0] || '';
            const country = pickByTypes(['country'])[0] || '';

            const canonical = resolveKhanhHoaCanonicalFromRaw({
              rawDistrictCandidates,
              rawWardCandidates,
              displayName,
              province,
              geoInKhanhHoa: geoCheck.inKhanhHoa,
            });

            if (displayName || streetName || canonical.wardCommune || canonical.districtCity) {
              return {
                available: true,
                source: 'google_maps',
                resolvedAt,
                displayName,
                streetName,
                wardCommune: canonical.wardCommune,
                districtCity: canonical.districtCity,
                province,
                country,
                inKhanhHoa: canonical.inKhanhHoa,
                note: 'Địa chỉ gợi ý trực tiếp từ Google Maps Platform theo tọa độ GPS.',
              };
            }
          }
        }
      } catch {
        // Ignore SDK failure and return clean fallback below
      }
    }

    const hasClientKey = Boolean(getGoogleMapsClientApiKey());
    return {
      available: false,
      source: 'none',
      resolvedAt,
      displayName: '',
      streetName: '',
      wardCommune: '',
      districtCity: '',
      province: '',
      country: '',
      inKhanhHoa: geoCheck.inKhanhHoa,
      note:
        serverFallbackNote ||
        (hasClientKey
          ? 'Google Maps chưa tìm thấy địa chỉ chi tiết tại tọa độ này. Bạn có thể đối chiếu địa chỉ OCR từ ảnh hoặc chọn thủ công bên dưới.'
          : 'Chưa cấu hình Google Maps API key (VITE_GOOGLE_MAPS_API_KEY) để định danh địa chỉ tự động từ GPS. Bạn vẫn có thể dùng kết quả OCR từ ảnh hoặc chọn địa chỉ thủ công bên dưới.'),
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      available: false,
      source: 'none',
      resolvedAt,
      displayName: '',
      streetName: '',
      wardCommune: '',
      districtCity: '',
      province: '',
      country: '',
      inKhanhHoa: geoCheck.inKhanhHoa,
      note: isAbort
        ? 'Hết thời gian định danh địa chỉ từ Google Maps. Vui lòng chọn hoặc nhập địa chỉ thủ công.'
        : 'Không thể kết nối Google Maps để gợi ý địa chỉ từ GPS. Hệ thống vẫn giữ tọa độ GPS để tra cứu hoặc bạn có thể nhập địa chỉ thủ công.',
    };
  } finally {
    clearTimeout(timeout);
  }
}
