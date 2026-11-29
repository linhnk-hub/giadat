import { MarketListingRecord } from '../types/valuation';
import { normalizeVietnameseText } from './formatters';
import { calculateHaversineMeters } from './geoLookup';

export const EMPTY_MARKET_SURVEY_MESSAGE =
  'Chưa có số liệu về giá trị thị trường vị trí đất.';

export const MARKET_ASKING_PRICE_DISCLAIMER =
  'Đây là giá rao bán tham khảo, không phải giá giao dịch thành công.';

export interface MarketSurveyQuery {
  latitude?: number | null;
  longitude?: number | null;
  radiusMeters: number;
  currentUnitName?: string;
  legacyDistrict?: string;
  legacyWard?: string;
  legacyWardCandidates?: string[];
  streetName?: string;
  addressText?: string;
  configuredSourceUrls: string[];
}

export interface MarketSurveyComparableItem {
  record: MarketListingRecord;
  sourceUrl: string;
  sourceDomain: string;
  askingPriceVnd: number | null;
  areaSqm: number | null;
  unitPricePerSqm: number | null;
  locationLabel: string;
  distanceMeters: number | null;
  /** Chỉ hiển thị khi nguồn tin gốc có ngày đăng tin rõ ràng */
  postedDate: string | null;
  /** Ngày hệ thống ghi nhận / cập nhật tin */
  discoveredDate: string | null;
  matchedSameStreet: boolean;
  matchedSameArea: boolean;
  relevanceScore: number;
}

export interface ConfiguredMarketSourceStatus {
  domain: string;
  configuredCount: number;
  browserDirectQueryAllowed: boolean;
  reason: string;
}

export interface MarketSurveySummaryStats {
  sampleCount: number;
  unitPriceSampleCount: number;
  minUnitPrice: number | null;
  maxUnitPrice: number | null;
  medianUnitPrice: number | null;
  minAskingPrice: number | null;
  maxAskingPrice: number | null;
  comparisonScopeLabel: string;
}

export interface MarketSurveySearchResult {
  hasMatches: boolean;
  items: MarketSurveyComparableItem[];
  summary: MarketSurveySummaryStats | null;
  emptyMessage: string | null;
  disclaimer: string;
  deduplicatedCount: number;
  rejectedUnverifiableCount: number;
  configuredSourceStatuses: ConfiguredMarketSourceStatus[];
}

function normalizeToken(value: string): string {
  return normalizeVietnameseText(value)
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripAdminPrefix(value: string): string {
  return normalizeToken(value)
    .replace(/\b(tinh|thanh pho|thi xa|huyen|phuong|xa|thi tran|dac khu|duong|pho|tuyen|tp|tx|tt|p)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasValidGps(lat?: number | null, lng?: number | null): lat is number {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) > 0.0001 &&
    Math.abs(lng) > 0.0001 &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

/**
 * Kiểm tra URL tin đăng gốc có hợp lệ và trỏ tới tin đăng / bài viết cụ thể hay không.
 * Loại bỏ các URL không có giao thức http(s) hoặc chỉ là trang chủ / trang danh mục / link nhóm chung chung
 * (ví dụ: https://batdongsan.com.vn/, https://guland.vn/mua-ban-bat-dong-san, https://www.facebook.com/groups/12345/).
 */
export function isVerifiableSpecificListingUrl(rawUrl: string | undefined | null): boolean {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const path = parsed.pathname.replace(/\/+$/, '');
  const search = parsed.search;

  // Trang chủ domain chung chung -> không phải URL tin đăng cụ thể
  if (!path && !search) {
    return false;
  }

  // Link nhóm Facebook chung chung chưa trỏ tới bài viết (posts / permalink / share / story)
  if (host.endsWith('facebook.com') || host === 'fb.com' || host === 'm.facebook.com') {
    const isGenericGroupHome = /^\/groups\/[^/]+$/i.test(path) && !search;
    if (isGenericGroupHome) return false;
    const hasSpecificPostPattern =
      /\/(posts|permalink|videos|reel|photo|story\.php|permalink\.php|share\/p)\b/i.test(
        `${path}${search}`
      ) ||
      /[?&](story_fbid|multi_permalinks|fbid)=/i.test(search) ||
      /\/groups\/[^/]+\/\d{6,}/i.test(path);
    return hasSpecificPostPattern;
  }

  // Trang danh mục chung chung của batdongsan.com.vn hoặc guland.vn
  if (host.endsWith('batdongsan.com.vn')) {
    // Tin đăng cụ thể thường có mã tin (ví dụ -pr12345678) hoặc đường dẫn chi tiết
    if (/^\/(nha-dat-ban|nha-dat-cho-thue|ban-dat|ban-nha)[^/]*$/i.test(path) && !/-pr\d+/i.test(path)) {
      return false;
    }
    return path.length >= 6;
  }

  if (host.endsWith('guland.vn')) {
    if (/^\/(mua-ban-bat-dong-san|mua-ban-dat[^/]*)$/i.test(path)) {
      return false;
    }
    return path.length >= 6;
  }

  return path.length >= 4 || search.length >= 4;
}

export function extractDomainLabel(rawUrl: string): string {
  try {
    return new URL(rawUrl.trim()).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return rawUrl.trim();
  }
}

function normalizeUrlForDedup(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const path = parsed.pathname.replace(/\/+$/, '').toLowerCase();
    // Giữ lại các tham số nhận diện bài đăng, loại bỏ utm/fbclid
    const keepParams = new URLSearchParams();
    parsed.searchParams.forEach((value, key) => {
      const k = key.toLowerCase();
      if (['story_fbid', 'fbid', 'id', 'multi_permalinks'].includes(k)) {
        keepParams.set(k, value);
      }
    });
    const qs = keepParams.toString();
    return `${host}${path}${qs ? `?${qs}` : ''}`;
  } catch {
    return rawUrl.trim().toLowerCase();
  }
}

function sanitizeOptionalDate(value?: string | null): string | null {
  const trimmed = (value || '').trim();
  if (!trimmed) return null;
  // Loại bỏ giá trị giữ chỗ không phải ngày thật
  const norm = normalizeToken(trimmed);
  if (
    !norm ||
    norm === 'n a' ||
    norm === 'khong ro' ||
    norm === 'chua ro' ||
    norm === 'unknown' ||
    norm === '-'
  ) {
    return null;
  }
  return trimmed;
}

function computeMedian(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }
  return Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/**
 * Báo cáo minh bạch khả năng truy vấn trực tiếp từ trình duyệt đối với các nguồn Admin cấu hình.
 * Không giả lập kết quả và không vượt rào cản robots.txt / đăng nhập / Cloudflare / CORS.
 */
export function buildConfiguredSourceStatuses(
  configuredSourceUrls: string[]
): ConfiguredMarketSourceStatus[] {
  const domainCounts = new Map<string, number>();

  for (const raw of configuredSourceUrls) {
    const trimmed = (raw || '').trim();
    if (!trimmed) continue;
    const domain = extractDomainLabel(trimmed);
    if (!domain) continue;
    domainCounts.set(domain, (domainCounts.get(domain) || 0) + 1);
  }

  return Array.from(domainCounts.entries()).map(([domain, configuredCount]) => {
    if (domain.endsWith('facebook.com') || domain === 'fb.com') {
      return {
        domain,
        configuredCount,
        browserDirectQueryAllowed: false,
        reason:
          'Facebook yêu cầu đăng nhập, chặn CORS từ trình duyệt và robots.txt nghiêm cấm thu thập dữ liệu tự động.',
      };
    }

    if (domain.endsWith('batdongsan.com.vn')) {
      return {
        domain,
        configuredCount,
        browserDirectQueryAllowed: false,
        reason:
          'batdongsan.com.vn bật lớp bảo vệ chống bot (Cloudflare HTTP 403) và không cấp quyền CORS cho trình duyệt truy vấn tự động.',
      };
    }

    if (domain.endsWith('guland.vn')) {
      return {
        domain,
        configuredCount,
        browserDirectQueryAllowed: false,
        reason:
          'guland.vn bật lớp bảo vệ chống bot (Cloudflare HTTP 403) và không cấp quyền CORS cho trình duyệt truy vấn tự động.',
      };
    }

    return {
      domain,
      configuredCount,
      browserDirectQueryAllowed: false,
      reason:
        'Nguồn bên ngoài không hỗ trợ truy vấn trực tiếp từ trình duyệt (CORS/bảo vệ nguồn); chỉ đối chiếu tin đã nạp hợp lệ có URL gốc.',
    };
  });
}

function buildLocationLabel(record: MarketListingRecord): string {
  const parts = [record.address, record.locationInfo, record.wardCommune]
    .map((p) => (p || '').trim())
    .filter(Boolean);
  // Tránh lặp chuỗi gần giống nhau
  const unique: string[] = [];
  for (const p of parts) {
    const pNorm = normalizeToken(p);
    if (!pNorm) continue;
    if (unique.some((existing) => normalizeToken(existing).includes(pNorm))) {
      continue;
    }
    unique.push(p);
  }
  return unique.join(' · ');
}

/**
 * Tra cứu và tổng hợp giá thị trường tham khảo theo vị trí địa lý, tuyến đường và khu vực.
 * - Chỉ sử dụng tin thật có vị trí địa lý xác định và URL gốc kiểm chứng được.
 * - Loại bỏ tin trùng lặp, tin ở khu vực xa hoặc không khớp vị trí.
 * - Không suy đoán tọa độ từ tên xã/huyện và không tạo dữ liệu giả.
 */
export function searchMarketSurveyListings(
  listings: MarketListingRecord[],
  query: MarketSurveyQuery
): MarketSurveySearchResult {
  const configuredSourceStatuses = buildConfiguredSourceStatuses(
    query.configuredSourceUrls
  );

  const hasQueryGps = hasValidGps(query.latitude, query.longitude);
  const effectiveRadiusMeters = Math.max(200, Math.min(query.radiusMeters || 1500, 5000));

  const streetCore = stripAdminPrefix(query.streetName || '');
  const areaCandidateCores = Array.from(
    new Set(
      [
        query.currentUnitName,
        query.legacyWard,
        ...(query.legacyWardCandidates || []),
      ]
        .filter((v): v is string => Boolean(v && v.trim()))
        .map((v) => stripAdminPrefix(v))
        .filter((v) => v.length >= 2)
    )
  );
  const districtCore = stripAdminPrefix(query.legacyDistrict || '');

  const hasAnyLocationCriteria = Boolean(
    hasQueryGps || streetCore || areaCandidateCores.length > 0 || districtCore
  );

  if (!hasAnyLocationCriteria) {
    return {
      hasMatches: false,
      items: [],
      summary: null,
      emptyMessage: EMPTY_MARKET_SURVEY_MESSAGE,
      disclaimer: MARKET_ASKING_PRICE_DISCLAIMER,
      deduplicatedCount: 0,
      rejectedUnverifiableCount: 0,
      configuredSourceStatuses,
    };
  }

  let rejectedUnverifiableCount = 0;
  let deduplicatedCount = 0;

  const seenUrls = new Set<string>();
  const seenContentFingerprints = new Set<string>();
  const matched: MarketSurveyComparableItem[] = [];

  for (const record of listings) {
    if (record.isDemo || record.verificationStatus === 'loai_tru' || record.isDuplicate) {
      continue;
    }

    // 1. Bắt buộc có URL tin đăng gốc kiểm chứng được
    if (!isVerifiableSpecificListingUrl(record.url)) {
      rejectedUnverifiableCount += 1;
      continue;
    }

    // 2. Bắt buộc có mức giá thật (giá rao bán hoặc đơn giá quy đổi > 0)
    const askingPriceVnd =
      typeof record.askingPriceVnd === 'number' &&
      Number.isFinite(record.askingPriceVnd) &&
      record.askingPriceVnd > 0
        ? record.askingPriceVnd
        : null;
    const areaSqm =
      typeof record.areaSqm === 'number' &&
      Number.isFinite(record.areaSqm) &&
      record.areaSqm > 0
        ? record.areaSqm
        : null;
    let unitPricePerSqm =
      typeof record.unitPricePerSqm === 'number' &&
      Number.isFinite(record.unitPricePerSqm) &&
      record.unitPricePerSqm > 0
        ? record.unitPricePerSqm
        : null;

    if (unitPricePerSqm === null && askingPriceVnd !== null && areaSqm !== null) {
      unitPricePerSqm = Math.round(askingPriceVnd / areaSqm);
    }

    if (askingPriceVnd === null && unitPricePerSqm === null) {
      rejectedUnverifiableCount += 1;
      continue;
    }

    // 3. Bắt buộc tin đăng có vị trí địa lý xác định (tọa độ thật hoặc địa chỉ/xã rõ ràng)
    const recordHasGps = hasValidGps(record.latitude, record.longitude);
    const locationLabel = buildLocationLabel(record);
    const recordLocationNorm = normalizeToken(
      `${record.address} ${record.locationInfo} ${record.wardCommune}`
    );
    if (!recordHasGps && recordLocationNorm.length < 4) {
      rejectedUnverifiableCount += 1;
      continue;
    }

    // 4. Tính khoảng cách thật nếu CẢ hai phía đều có tọa độ thật (không suy đoán GPS từ tên xã/huyện)
    let distanceMeters: number | null = null;
    if (hasQueryGps && recordHasGps) {
      distanceMeters = Math.round(
        calculateHaversineMeters(
          query.latitude as number,
          query.longitude as number,
          record.latitude as number,
          record.longitude as number
        )
      );
      // Không lấy tin rao ở khu vực xa làm so sánh trực tiếp
      if (distanceMeters > effectiveRadiusMeters) {
        continue;
      }
    }

    // 5. Đối chiếu cùng tuyến đường / cùng khu vực
    const matchedSameStreet =
      streetCore.length >= 3 && recordLocationNorm.includes(streetCore);

    const matchedSameWard =
      areaCandidateCores.length > 0 &&
      areaCandidateCores.some((core) => recordLocationNorm.includes(core));

    const matchedSameDistrict =
      districtCore.length >= 3 && recordLocationNorm.includes(districtCore);

    const matchedSameArea = matchedSameWard || matchedSameDistrict;

    // Nếu không có khoảng cách GPS xác định, bắt buộc khớp địa bàn (ưu tiên cùng đường hoặc cùng xã/phường)
    if (distanceMeters === null) {
      if (streetCore.length >= 3) {
        // Khi người dùng đã chọn tuyến đường: yêu cầu khớp tuyến đường hoặc khớp trực tiếp xã/phường
        if (!matchedSameStreet && !matchedSameWard) {
          continue;
        }
        // Nếu địa bàn đã chọn rõ mà tin không nhắc xã/phường lẫn huyện -> loại để tránh trùng tên đường khác địa bàn
        if (
          (areaCandidateCores.length > 0 || districtCore.length >= 3) &&
          !matchedSameArea
        ) {
          continue;
        }
      } else {
        if (!matchedSameWard && !matchedSameDistrict) {
          continue;
        }
      }
    }

    // 6. Khử trùng lặp tin đăng (cùng URL hoặc trùng địa chỉ + giá + diện tích)
    const canonicalUrl = normalizeUrlForDedup(record.url);
    if (seenUrls.has(canonicalUrl)) {
      deduplicatedCount += 1;
      continue;
    }

    const contentFingerprint = [
      recordLocationNorm.slice(0, 64),
      askingPriceVnd ?? '',
      areaSqm ? Math.round(areaSqm) : '',
      unitPricePerSqm ? Math.round(unitPricePerSqm / 100000) : '',
    ].join('|');

    if (
      (askingPriceVnd !== null || unitPricePerSqm !== null) &&
      seenContentFingerprints.has(contentFingerprint)
    ) {
      deduplicatedCount += 1;
      continue;
    }

    seenUrls.add(canonicalUrl);
    seenContentFingerprints.add(contentFingerprint);

    // 7. Tính điểm ưu tiên: cùng tuyến đường -> khoảng cách gần nhất -> cùng xã/phường
    let relevanceScore = 0;
    if (matchedSameStreet) relevanceScore += 60;
    if (matchedSameWard) relevanceScore += 30;
    else if (matchedSameDistrict) relevanceScore += 12;

    if (distanceMeters !== null) {
      relevanceScore += Math.max(0, 50 - Math.round((distanceMeters / effectiveRadiusMeters) * 50));
    }

    matched.push({
      record,
      sourceUrl: record.url.trim(),
      sourceDomain: extractDomainLabel(record.url),
      askingPriceVnd,
      areaSqm,
      unitPricePerSqm,
      locationLabel: locationLabel || 'Không rõ chi tiết tuyến đường',
      distanceMeters,
      postedDate: sanitizeOptionalDate(record.postedDate),
      discoveredDate: sanitizeOptionalDate(record.createdAt),
      matchedSameStreet,
      matchedSameArea,
      relevanceScore,
    });
  }

  // Sắp xếp ưu tiên cùng đường -> khoảng cách gần nhất -> điểm liên quan -> đơn giá gần nhất
  matched.sort((a, b) => {
    if (a.matchedSameStreet !== b.matchedSameStreet) {
      return a.matchedSameStreet ? -1 : 1;
    }
    if (a.distanceMeters !== null && b.distanceMeters !== null && a.distanceMeters !== b.distanceMeters) {
      return a.distanceMeters - b.distanceMeters;
    }
    if (a.distanceMeters !== null && b.distanceMeters === null) return -1;
    if (a.distanceMeters === null && b.distanceMeters !== null) return 1;
    return b.relevanceScore - a.relevanceScore;
  });

  if (matched.length === 0) {
    return {
      hasMatches: false,
      items: [],
      summary: null,
      emptyMessage: EMPTY_MARKET_SURVEY_MESSAGE,
      disclaimer: MARKET_ASKING_PRICE_DISCLAIMER,
      deduplicatedCount,
      rejectedUnverifiableCount,
      configuredSourceStatuses,
    };
  }

  const unitPrices = matched
    .map((m) => m.unitPricePerSqm)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
  const askingPrices = matched
    .map((m) => m.askingPriceVnd)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);

  const scopeParts: string[] = [];
  if (query.streetName?.trim()) scopeParts.push(`tuyến ${query.streetName.trim()}`);
  if (query.currentUnitName?.trim()) scopeParts.push(query.currentUnitName.trim());
  else if (query.legacyWard?.trim()) scopeParts.push(query.legacyWard.trim());
  else if (query.legacyDistrict?.trim()) scopeParts.push(query.legacyDistrict.trim());

  const distances = matched
    .map((m) => m.distanceMeters)
    .filter((d): d is number => d !== null);
  if (distances.length > 0) {
    const maxDist = Math.max(...distances);
    scopeParts.push(
      maxDist >= 1000
        ? `trong phạm vi ${(maxDist / 1000).toFixed(2)} km`
        : `trong phạm vi ${maxDist} m`
    );
  }

  const summary: MarketSurveySummaryStats = {
    sampleCount: matched.length,
    unitPriceSampleCount: unitPrices.length,
    minUnitPrice: unitPrices.length > 0 ? Math.min(...unitPrices) : null,
    maxUnitPrice: unitPrices.length > 0 ? Math.max(...unitPrices) : null,
    medianUnitPrice: computeMedian(unitPrices),
    minAskingPrice: askingPrices.length > 0 ? Math.min(...askingPrices) : null,
    maxAskingPrice: askingPrices.length > 0 ? Math.max(...askingPrices) : null,
    comparisonScopeLabel:
      scopeParts.length > 0 ? scopeParts.join(' · ') : 'Khu vực tra cứu',
  };

  return {
    hasMatches: true,
    items: matched,
    summary,
    emptyMessage: null,
    disclaimer: MARKET_ASKING_PRICE_DISCLAIMER,
    deduplicatedCount,
    rejectedUnverifiableCount,
    configuredSourceStatuses,
  };
}
