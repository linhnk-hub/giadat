/**
 * GATE 2.2.7 — Location-Based Market Web Search Query Builder
 *
 * Pure, frontend-only, zero-backend, zero-paid-API query builder.
 * - Generates location-aware web search queries strictly from the active parcel's
 *   real geographic information (street, ward/commune, district, Khánh Hòa, land type).
 * - NEVER hardcodes sample locations, search results, or fabricated real estate prices.
 * - NEVER fetches blocked external HTML or bypasses CORS / Cloudflare / login / CAPTCHA.
 * - NEVER auto-opens browser popups/tabs; returns safe HTTPS links for explicit user clicks.
 */

import { normalizeVietnameseText, sanitizeExternalUrl } from './formatters';

export interface PriorityMarketWebSource {
  id: string;
  name: string;
  domain: string;
  priority: number;
}

/**
 * 7 nguồn tìm kiếm bất động sản ưu tiên theo thứ tự yêu cầu Gate 2.2.7.
 */
export const PRIORITY_MARKET_WEB_SOURCES: readonly PriorityMarketWebSource[] = [
  { id: 'nhatot', name: 'Nhà Tốt', domain: 'nhatot.com', priority: 1 },
  { id: 'alonhadat', name: 'Alonhadat', domain: 'alonhadat.com.vn', priority: 2 },
  { id: 'mogi', name: 'Mogi', domain: 'mogi.vn', priority: 3 },
  { id: 'meeyland', name: 'Meey Land', domain: 'meeyland.com', priority: 4 },
  { id: 'homedy', name: 'Homedy', domain: 'homedy.com', priority: 5 },
  { id: 'batdongsan', name: 'Batdongsan.com.vn', domain: 'batdongsan.com.vn', priority: 6 },
  { id: 'guland', name: 'Guland', domain: 'guland.vn', priority: 7 },
] as const;

export const MARKET_WEB_SEARCH_PROVINCE = 'Khánh Hòa';

export type MarketWebQueryCategory = 'street' | 'ward_district' | 'area' | 'source';

export interface MarketWebSearchLocationInput {
  latitude?: number | null;
  longitude?: number | null;
  streetName?: string | null;
  nearestOsmRoadName?: string | null;
  ocrStreetName?: string | null;
  roadSegment?: string | null;
  currentUnitName?: string | null;
  wardCommune?: string | null;
  districtCity?: string | null;
  landType?: string | null;
  selectedLandPosition?: 'Vị trí 1' | 'Vị trí 2' | 'Vị trí 3' | null;
}

export interface ResolvedMarketWebLocation {
  hasLocation: boolean;
  street: string;
  ward: string;
  district: string;
  province: string;
  propertyKeyword: string;
  primaryLocationLabel: string;
}

export interface MarketWebSearchQueryItem {
  id: string;
  category: MarketWebQueryCategory;
  label: string;
  query: string;
  searchUrl: string;
  sourceDomain?: string;
  sourceName?: string;
  /** Luôn là 'external_web_search_link' để khẳng định không thu thập dữ liệu tự động trong app */
  deliveryMode: 'external_web_search_link';
}

export interface LocationMarketWebSearchPlan {
  location: ResolvedMarketWebLocation;
  byStreet: MarketWebSearchQueryItem[];
  byWardDistrict: MarketWebSearchQueryItem[];
  byArea: MarketWebSearchQueryItem[];
  bySource: MarketWebSearchQueryItem[];
  allQueries: MarketWebSearchQueryItem[];
  transparencyNotice: string;
}

function cleanPart(value?: string | null): string {
  const trimmed = (value || '').replace(/\s+/g, ' ').trim();
  if (!trimmed || trimmed === '-' || trimmed === '—') return '';
  return trimmed;
}

function isValidKhanhHoaCoord(lat?: number | null, lng?: number | null): boolean {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= 11.4 &&
    lat <= 13.0 &&
    lng >= 108.5 &&
    lng <= 109.6
  );
}

/**
 * Map loại đất thực tế đang chọn sang từ khóa bất động sản phổ biến khi tìm tin rao.
 */
export function resolvePropertySearchKeyword(landType?: string | null): string {
  const norm = normalizeVietnameseText(landType || '');
  if (!norm) return 'đất bán';
  if (norm.includes('odt') || norm.includes('do thi') || norm.includes('ont') || norm.includes('nong thon') || norm.includes('dat o')) {
    return 'đất thổ cư';
  }
  if (norm.includes('tmd') || norm.includes('thuong mai') || norm.includes('dich vu')) {
    return 'đất thương mại dịch vụ';
  }
  if (norm.includes('skc') || norm.includes('sxk') || norm.includes('san xuat') || norm.includes('phi nong nghiep')) {
    return 'đất sản xuất kinh doanh';
  }
  if (
    norm.includes('cln') ||
    norm.includes('bhk') ||
    norm.includes('luc') ||
    norm.includes('rsx') ||
    norm.includes('nong nghiep') ||
    norm.includes('cay lau nam') ||
    norm.includes('cay hang nam') ||
    norm.includes('trong lua')
  ) {
    return 'đất nông nghiệp';
  }
  return 'đất bán';
}

function joinUniqueParts(parts: string[]): string {
  const out: string[] = [];
  const seenNorm: string[] = [];
  for (const raw of parts) {
    const cleaned = cleanPart(raw);
    if (!cleaned) continue;
    const norm = normalizeVietnameseText(cleaned);
    if (!norm) continue;
    if (seenNorm.some((existing) => existing === norm || existing.includes(norm))) {
      continue;
    }
    seenNorm.push(norm);
    out.push(cleaned);
  }
  return out.join(' ');
}

export function buildSafeGoogleSearchUrl(query: string): string {
  const trimmed = query.replace(/\s+/g, ' ').trim();
  const rawUrl = `https://www.google.com/search?q=${encodeURIComponent(trimmed)}&hl=vi&gl=vn`;
  return sanitizeExternalUrl(rawUrl) ?? 'https://www.google.com/search?hl=vi&gl=vn';
}

/**
 * Chuẩn hóa thông tin địa lý thực tế từ thửa đất đang tra cứu.
 * Không bao giờ gán địa điểm mẫu cố định nếu người dùng chưa nhập hoặc chưa định vị được vị trí.
 */
export function resolveMarketWebSearchLocation(
  input: MarketWebSearchLocationInput
): ResolvedMarketWebLocation {
  const street =
    cleanPart(input.streetName) ||
    cleanPart(input.nearestOsmRoadName) ||
    cleanPart(input.ocrStreetName);

  const ward = cleanPart(input.wardCommune) || cleanPart(input.currentUnitName);
  const district = cleanPart(input.districtCity);
  const hasCoord = isValidKhanhHoaCoord(input.latitude, input.longitude);

  const hasLocation = Boolean(street || ward || district || hasCoord);
  const province = hasLocation ? MARKET_WEB_SEARCH_PROVINCE : '';
  const propertyKeyword = resolvePropertySearchKeyword(input.landType);

  const primaryLocationLabel = hasLocation
    ? joinUniqueParts([street, ward, district, province])
    : '';

  return {
    hasLocation,
    street,
    ward,
    district,
    province,
    propertyKeyword,
    primaryLocationLabel,
  };
}

/**
 * Tạo kế hoạch truy vấn tìm kiếm web theo đúng vị trí đất đang tra cứu:
 * - Theo tên đường (đất bán, đất mặt tiền, đất trong hẻm, loại đất nếu xác định được)
 * - Theo xã / phường / huyện / thị xã
 * - Theo khu vực (nhà đất chính chủ, mua bán đất, đất trong hẻm)
 * - Theo từng nguồn bất động sản ưu tiên (7 nguồn: nhatot.com, alonhadat.com.vn, mogi.vn, meeyland.com, homedy.com, batdongsan.com.vn, guland.vn)
 */
export function buildLocationMarketWebSearchPlan(
  input: MarketWebSearchLocationInput
): LocationMarketWebSearchPlan {
  const location = resolveMarketWebSearchLocation(input);
  const transparencyNotice =
    'Các liên kết dưới đây chỉ mở trang tìm kiếm web theo vị trí đang tra cứu khi bạn chủ động bấm; ứng dụng không tự động thu thập dữ liệu hay tạo giá giả từ các website bên ngoài.';

  if (!location.hasLocation) {
    return {
      location,
      byStreet: [],
      byWardDistrict: [],
      byArea: [],
      bySource: [],
      allQueries: [],
      transparencyNotice,
    };
  }

  const { street, ward, district, province, propertyKeyword } = location;
  const wardOrDistrict = ward || district;

  const byStreet: MarketWebSearchQueryItem[] = [];
  const byWardDistrict: MarketWebSearchQueryItem[] = [];
  const byArea: MarketWebSearchQueryItem[] = [];
  const bySource: MarketWebSearchQueryItem[] = [];

  const seenQueryKeys = new Set<string>();
  const pushQuery = (
    target: MarketWebSearchQueryItem[],
    item: Omit<MarketWebSearchQueryItem, 'searchUrl' | 'deliveryMode'>
  ) => {
    const cleanedQuery = item.query.replace(/\s+/g, ' ').trim();
    if (!cleanedQuery) return;
    const dedupKey = `${item.category}|${normalizeVietnameseText(cleanedQuery)}`;
    if (seenQueryKeys.has(dedupKey)) return;
    seenQueryKeys.add(dedupKey);
    target.push({
      ...item,
      query: cleanedQuery,
      searchUrl: buildSafeGoogleSearchUrl(cleanedQuery),
      deliveryMode: 'external_web_search_link',
    });
  };

  // 1. Truy vấn theo tên đường
  if (street) {
    pushQuery(byStreet, {
      id: 'street-general',
      category: 'street',
      label: `Đất bán tại ${street}`,
      query: joinUniqueParts(['đất bán', street, ward, district, province]),
    });

    if (propertyKeyword !== 'đất bán') {
      pushQuery(byStreet, {
        id: 'street-land-type',
        category: 'street',
        label: `Bán ${propertyKeyword} tại ${street}`,
        query: joinUniqueParts(['bán', propertyKeyword, street, wardOrDistrict, province]),
      });
    }

    pushQuery(byStreet, {
      id: 'street-frontage',
      category: 'street',
      label: `Đất mặt tiền ${street}`,
      query: joinUniqueParts(['đất mặt tiền', street, wardOrDistrict, province]),
    });

    pushQuery(byStreet, {
      id: 'street-alley',
      category: 'street',
      label: `Đất trong hẻm ${street}`,
      query: joinUniqueParts(['đất trong hẻm', street, wardOrDistrict, province]),
    });
  }

  // 2. Truy vấn theo xã / phường / huyện / thị xã
  if (ward) {
    pushQuery(byWardDistrict, {
      id: 'ward-general',
      category: 'ward_district',
      label: `Đất bán tại ${ward}`,
      query: joinUniqueParts(['đất bán', ward, district, province]),
    });
  }

  if (district) {
    pushQuery(byWardDistrict, {
      id: 'district-general',
      category: 'ward_district',
      label: `Đất bán tại ${district}`,
      query: joinUniqueParts(['đất bán', district, province]),
    });
  }

  if (wardOrDistrict && propertyKeyword !== 'đất bán') {
    pushQuery(byWardDistrict, {
      id: 'ward-district-land-type',
      category: 'ward_district',
      label: `Bán ${propertyKeyword} tại ${wardOrDistrict}`,
      query: joinUniqueParts(['bán', propertyKeyword, ward, district, province]),
    });
  }

  // 3. Truy vấn theo khu vực (chính chủ, đất hẻm, giá đất rao bán)
  const areaAnchor = joinUniqueParts([street, ward, district, province]);
  const localAreaAnchor = joinUniqueParts([ward || street, district, province]);

  pushQuery(byArea, {
    id: 'area-owner',
    category: 'area',
    label: 'Nhà đất chính chủ theo vị trí',
    query: joinUniqueParts(['nhà đất chính chủ', localAreaAnchor || areaAnchor]),
  });

  if (input.selectedLandPosition === 'Vị trí 1' && street) {
    pushQuery(byArea, {
      id: 'area-position-frontage',
      category: 'area',
      label: 'Đất mặt tiền (Vị trí 1)',
      query: joinUniqueParts(['đất mặt tiền', street, wardOrDistrict, province]),
    });
  } else {
    pushQuery(byArea, {
      id: 'area-alley',
      category: 'area',
      label: 'Đất trong hẻm cùng khu vực',
      query: joinUniqueParts(['đất trong hẻm', localAreaAnchor || areaAnchor]),
    });
  }

  pushQuery(byArea, {
    id: 'area-asking-price',
    category: 'area',
    label: 'Tin rao bán đất cùng khu vực',
    query: joinUniqueParts(['mua bán đất', areaAnchor]),
  });

  // 4. Truy vấn giới hạn theo domain của 7 website bất động sản ưu tiên
  const sourceLocationScope = joinUniqueParts([street, ward, district, province]);
  const sourcePropertyTerm = propertyKeyword !== 'đất bán' ? `bán ${propertyKeyword}` : 'bán đất';

  for (const src of PRIORITY_MARKET_WEB_SOURCES) {
    pushQuery(bySource, {
      id: `source-${src.id}`,
      category: 'source',
      label: `Tìm trên ${src.name} (${src.domain})`,
      query: `site:${src.domain} ${sourcePropertyTerm} ${sourceLocationScope}`.trim(),
      sourceDomain: src.domain,
      sourceName: src.name,
    });
  }

  return {
    location,
    byStreet,
    byWardDistrict,
    byArea,
    bySource,
    allQueries: [...byStreet, ...byWardDistrict, ...byArea, ...bySource],
    transparencyNotice,
  };
}
