import { MarketListingRecord } from '../types/valuation';
import { normalizeVietnameseText } from './formatters';
import { calculateHaversineMeters } from './geoLookup';

export const EMPTY_MARKET_SURVEY_MESSAGE =
  'Chưa có số liệu về giá trị thị trường.';

export const MARKET_ASKING_PRICE_DISCLAIMER =
  'Đây là giá rao bán tham khảo, không phải giá giao dịch thành công.';

export type MarketMatchTier =
  | 'same_location_or_segment'
  | 'same_area_or_ward'
  | 'district_reference';

export type MarketLandCategory =
  | 'residential'
  | 'commercial_service'
  | 'agricultural'
  | 'other';

export type MarketSampleConfidence =
  | 'insufficient'
  | 'low'
  | 'moderate'
  | 'sufficient';

export interface MarketSurveyQuery {
  latitude?: number | null;
  longitude?: number | null;
  radiusMeters: number;
  currentUnitName?: string;
  legacyDistrict?: string;
  legacyWard?: string;
  legacyWardCandidates?: string[];
  streetName?: string;
  roadSegment?: string;
  addressText?: string;
  landType?: string;
  configuredSourceUrls: string[];
}

export interface MarketSurveyComparableItem {
  record: MarketListingRecord;
  sourceUrl: string;
  sourceName: string;
  sourceDomain: string;
  matchedConfiguredSourceUrl: string | null;
  askingPriceVnd: number | null;
  areaSqm: number | null;
  unitPricePerSqm: number | null;
  address: string;
  streetName: string;
  wardCommune: string;
  propertyType: string;
  landCategory: MarketLandCategory;
  locationLabel: string;
  distanceMeters: number | null;
  /** Chỉ hiển thị khi nguồn tin gốc có ngày đăng tin rõ ràng */
  postedDate: string | null;
  /** Ngày hệ thống ghi nhận / thu thập tin */
  discoveredDate: string | null;
  matchedSameStreet: boolean;
  matchedSameSegment: boolean;
  matchedSameArea: boolean;
  matchTier: MarketMatchTier;
  matchTierLabel: string;
  relevanceScore: number;
}

export interface ConfiguredMarketSourceStatus {
  sourceUrl: string;
  sourceLabel: string;
  domain: string;
  configuredCount: number;
  totalDatasetRecordsForSource: number;
  matchedCount: number;
  status: 'has_matching_data' | 'no_matching_data_in_dataset' | 'browser_crawl_restricted';
  statusLabel: string;
  browserDirectQueryAllowed: boolean;
  reason: string;
}

export interface MarketSurveySummaryStats {
  sampleCount: number;
  totalMatchedCount: number;
  unitPriceSampleCount: number;
  minUnitPrice: number | null;
  maxUnitPrice: number | null;
  medianUnitPrice: number | null;
  /** Khoảng giá phổ biến (P25–P75), chỉ tính khi có từ 4 mẫu đơn giá hợp lệ trở lên */
  commonPriceRangeMin: number | null;
  commonPriceRangeMax: number | null;
  minAskingPrice: number | null;
  maxAskingPrice: number | null;
  sampleConfidence: MarketSampleConfidence;
  lowSampleWarning: string | null;
  excludedIncompatibleLandTypeCount: number;
  homogeneousLandCategoryLabel: string | null;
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
  excludedByConfiguredSourcesCount: number;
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
 * Các tỉnh/thành ngoài Khánh Hòa dùng để loại bỏ tin rao trùng tên đường phổ biến
 * (ví dụ: đường Lê Duẩn, Trần Phú, Nguyễn Trãi ở Hà Nội, TP.HCM, Đà Nẵng...).
 */
const NON_KHANH_HOA_PROVINCE_TOKENS = [
  'ha noi',
  'ho chi minh',
  'tp hcm',
  'tphcm',
  'sai gon',
  'da nang',
  'hai phong',
  'can tho',
  'binh duong',
  'dong nai',
  'ba ria vung tau',
  'lam dong',
  'da lat',
  'dak lak',
  'buon ma thuot',
  'gia lai',
  'kon tum',
  'phu yen',
  'tuy hoa',
  'binh dinh',
  'quy nhon',
  'quang nam',
  'quang ngai',
  'thua thien hue',
  'nghe an',
  'thanh hoa',
  'quang ninh',
  'bac ninh',
  'long an',
  'tien giang',
  'binh thuan',
  'phan thiet',
];

function isExplicitlyOutsideKhanhHoa(recordLocationNorm: string): boolean {
  if (!recordLocationNorm) return false;
  if (
    recordLocationNorm.includes('khanh hoa') ||
    recordLocationNorm.includes('nha trang') ||
    recordLocationNorm.includes('cam ranh') ||
    recordLocationNorm.includes('ninh hoa') ||
    recordLocationNorm.includes('van ninh') ||
    recordLocationNorm.includes('dien khanh') ||
    recordLocationNorm.includes('cam lam') ||
    recordLocationNorm.includes('khanh vinh') ||
    recordLocationNorm.includes('khanh son')
  ) {
    return false;
  }
  return NON_KHANH_HOA_PROVINCE_TOKENS.some((token) =>
    new RegExp(`\\b${token}\\b`, 'i').test(recordLocationNorm)
  );
}

/**
 * Chuẩn hóa giá rao bán và diện tích từ văn bản tiếng Việt khi dữ liệu văn bản có thông tin rõ ràng:
 * - "2,5 tỷ", "2.5 tỷ", "2 tỷ 500 triệu", "850 triệu"
 * - "35 tr/m2", "35 triệu/m²"
 * - Diện tích: "100 m2", "100m²", "5x20"
 * Chỉ trích xuất khi mẫu rõ ràng; không đoán giá từ con số mơ hồ.
 */
export function parseStructuredVietnamesePriceAndArea(text: string): {
  askingPriceVnd: number | null;
  areaSqm: number | null;
  explicitUnitPricePerSqm: number | null;
} {
  const raw = (text || '').trim();
  if (!raw) {
    return { askingPriceVnd: null, areaSqm: null, explicitUnitPricePerSqm: null };
  }

  let askingPriceVnd: number | null = null;
  let areaSqm: number | null = null;
  let explicitUnitPricePerSqm: number | null;
  explicitUnitPricePerSqm = null;

  // 1. Đơn giá tường minh theo m²: "35 tr/m2", "35,5 triệu/m²"
  const unitPriceMatch = raw.match(
    /(\d+(?:[.,]\d+)?)\s*(?:triệu|tr)\s*(?:\/|trên\s*)(?:m2\b|m²(?=$|[\s,.;:)!?]))/i
  );
  if (unitPriceMatch) {
    const val = Number(unitPriceMatch[1].replace(',', '.'));
    if (Number.isFinite(val) && val > 0.5 && val < 2000) {
      explicitUnitPricePerSqm = Math.round(val * 1_000_000);
    }
  }

  // 2. Giá tổng theo "tỷ" (ví dụ: "2,5 tỷ", "2.5 tỷ", "2 tỷ 450 triệu")
  const tyMatch = raw.match(
    /(\d+(?:[.,]\d+)?)\s*tỷ(?:\s*(\d{1,3})\s*(?:triệu|tr)\b)?(?!\s*(?:\/|trên\s*)(?:m2\b|m²))/i
  );
  if (tyMatch) {
    const tyVal = Number(tyMatch[1].replace(',', '.'));
    const trieuAddon = tyMatch[2] ? Number(tyMatch[2]) : 0;
    if (Number.isFinite(tyVal) && tyVal > 0 && tyVal < 1000) {
      askingPriceVnd = Math.round(
        tyVal * 1_000_000_000 + (Number.isFinite(trieuAddon) ? trieuAddon * 1_000_000 : 0)
      );
    }
  } else {
    // 3. Giá tổng theo "triệu" (không đi kèm /m2, ví dụ: "850 triệu")
    const trieuTotalMatch = raw.match(
      /(\d{2,4}(?:[.,]\d+)?)\s*(?:triệu|tr)\b(?!\s*(?:\/|trên\s*)?(?:m2\b|m²))/i
    );
    if (trieuTotalMatch) {
      const trieuVal = Number(trieuTotalMatch[1].replace(',', '.'));
      if (Number.isFinite(trieuVal) && trieuVal >= 50 && trieuVal < 50000) {
        askingPriceVnd = Math.round(trieuVal * 1_000_000);
      }
    }
  }

  // 4. Diện tích m² tường minh (ví dụ: "100 m2", "100m²", "85.5 m2") hoặc kích thước "5x20"
  const areaMatch =
    raw.match(/(?:diện tích|dt|[:\s(])(\d+(?:[.,]\d+)?)\s*(?:m2\b|m²(?=$|[\s,.;:)!?]))/i) ||
    raw.match(/\b(\d+(?:[.,]\d+)?)\s*(?:m2\b|m²(?=$|[\s,.;:)!?]))/i);
  if (areaMatch) {
    const parsedArea = Number(areaMatch[1].replace(',', '.'));
    if (Number.isFinite(parsedArea) && parsedArea >= 10 && parsedArea <= 100000) {
      areaSqm = parsedArea;
    }
  } else {
    const dimMatch = raw.match(/\b(\d+(?:[.,]\d+)?)\s*[xX×]\s*(\d+(?:[.,]\d+)?)(?:\s*m)?\b/);
    if (dimMatch) {
      const w = Number(dimMatch[1].replace(',', '.'));
      const l = Number(dimMatch[2].replace(',', '.'));
      const product = Math.round(w * l * 100) / 100;
      if (Number.isFinite(w) && Number.isFinite(l) && w >= 2 && w <= 200 && l >= 4 && l <= 500 && product >= 10) {
        areaSqm = product;
      }
    }
  }

  return { askingPriceVnd, areaSqm, explicitUnitPricePerSqm };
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
    return new URL(rawUrl.trim()).hostname.toLowerCase().replace(/^(www|m)\./, '');
  } catch {
    return rawUrl.trim();
  }
}

export function formatConfiguredSourceLabel(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase().replace(/^(www|m)\./, '');
    const path = parsed.pathname.replace(/\/+$/, '');
    if (host.endsWith('facebook.com') || host === 'fb.com') {
      const groupMatch = path.match(/^\/groups\/([^/]+)/i);
      if (groupMatch) {
        return `Facebook Group (${groupMatch[1]})`;
      }
      return 'facebook.com';
    }
    if (path && path !== '/') {
      return `${host}${path}`;
    }
    return host;
  } catch {
    return rawUrl.trim();
  }
}

/**
 * Kiểm tra một URL tin đăng cụ thể có thuộc về một nguồn URL đã được Admin cấu hình hay không.
 * - Nếu nguồn Admin là một Facebook Group cụ thể (`/groups/<groupId>`), chỉ khớp tin thuộc đúng group đó
 *   (hoặc tin Facebook chung nếu nguồn cấu hình là trang gốc facebook.com).
 * - Nếu nguồn Admin là một website/chuyên mục (ví dụ `batdongsan.com.vn`, `guland.vn/mua-ban-bat-dong-san`),
 *   khớp theo tên miền chuẩn hóa của nguồn đó.
 */
export function doesListingMatchSingleConfiguredUrl(
  listingUrl: string,
  configuredUrl: string
): boolean {
  let parsedListing: URL;
  let parsedConfigured: URL;
  try {
    parsedListing = new URL(listingUrl.trim());
    parsedConfigured = new URL(configuredUrl.trim());
  } catch {
    return false;
  }

  const listingHost = parsedListing.hostname.toLowerCase().replace(/^(www|m)\./, '');
  const configuredHost = parsedConfigured.hostname.toLowerCase().replace(/^(www|m)\./, '');

  const isListingFb = listingHost.endsWith('facebook.com') || listingHost === 'fb.com';
  const isConfiguredFb = configuredHost.endsWith('facebook.com') || configuredHost === 'fb.com';

  if (isListingFb && isConfiguredFb) {
    const configPath = parsedConfigured.pathname.replace(/\/+$/, '').toLowerCase();
    const listingPath = parsedListing.pathname.replace(/\/+$/, '').toLowerCase();
    const configGroupMatch = configPath.match(/^\/groups\/([^/]+)/i);
    const listingGroupMatch = listingPath.match(/^\/groups\/([^/]+)/i);

    if (configGroupMatch) {
      const configGroupId = configGroupMatch[1].toLowerCase();
      if (listingGroupMatch) {
        return listingGroupMatch[1].toLowerCase() === configGroupId;
      }
      // Tin Facebook không ghi group ID trong path chỉ khớp nếu URL chứa groupId trong query/path
      return listingUrl.toLowerCase().includes(configGroupId);
    }
    return true;
  }

  return (
    listingHost === configuredHost ||
    listingHost.endsWith(`.${configuredHost}`) ||
    configuredHost.endsWith(`.${listingHost}`)
  );
}

/**
 * Tìm URL nguồn cấu hình của Admin khớp với URL tin đăng.
 * Trả về `null` nếu không khớp nguồn nào trong danh sách Admin đã cấu hình.
 */
export function findMatchingConfiguredSourceUrl(
  listingUrl: string,
  configuredSourceUrls: string[]
): string | null {
  for (const rawConfigUrl of configuredSourceUrls) {
    const trimmed = (rawConfigUrl || '').trim();
    if (!trimmed) continue;
    if (doesListingMatchSingleConfiguredUrl(listingUrl, trimmed)) {
      return trimmed;
    }
  }
  return null;
}

function normalizeUrlForDedup(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase().replace(/^(www|m)\./, '');
    const path = parsed.pathname.replace(/\/+$/, '').toLowerCase();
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

export function getMatchTierLabel(tier: MarketMatchTier): string {
  switch (tier) {
    case 'same_location_or_segment':
      return 'Cùng vị trí / đoạn đường';
    case 'same_area_or_ward':
      return 'Cùng khu vực';
    case 'district_reference':
      return 'Tham khảo rộng trong khu vực';
  }
}

/**
 * Báo cáo minh bạch trạng thái từng nguồn Admin đã cấu hình:
 * - Phân biệt rõ: Đã lưu cấu hình vs Có dữ liệu khớp vị trí trong kho dữ liệu vs Bị giới hạn thu thập tự động từ trình duyệt (CORS / Đăng nhập / Cloudflare).
 * - Không giả lập kết quả và không vượt rào cản robots.txt / đăng nhập / Cloudflare / CORS.
 */
export function buildConfiguredSourceStatuses(
  configuredSourceUrls: string[],
  allListings: MarketListingRecord[] = [],
  matchedItems: MarketSurveyComparableItem[] = []
): ConfiguredMarketSourceStatus[] {
  const uniqueUrls: string[] = [];
  const seen = new Set<string>();

  for (const raw of configuredSourceUrls) {
    const trimmed = (raw || '').trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    uniqueUrls.push(trimmed);
  }

  return uniqueUrls.map((sourceUrl) => {
    const domain = extractDomainLabel(sourceUrl);
    const sourceLabel = formatConfiguredSourceLabel(sourceUrl);

    const totalDatasetRecordsForSource = allListings.filter(
      (r) =>
        !r.isDemo &&
        r.verificationStatus !== 'loai_tru' &&
        !r.isDuplicate &&
        Boolean(r.url) &&
        doesListingMatchSingleConfiguredUrl(r.url, sourceUrl)
    ).length;

    const matchedCount = matchedItems.filter((item) =>
      doesListingMatchSingleConfiguredUrl(item.sourceUrl, sourceUrl)
    ).length;

    let reason =
      'Nguồn bên ngoài không hỗ trợ truy vấn trực tiếp từ trình duyệt (chặn CORS / bảo vệ nguồn); chỉ đối chiếu các tin đã nạp hợp lệ có URL gốc.';
    if (domain.endsWith('facebook.com') || domain === 'fb.com') {
      reason =
        'Facebook Group yêu cầu đăng nhập tài khoản, quyền thành viên nhóm, chặn CORS trình duyệt và robots.txt cấm tự động thu thập trực tiếp từ frontend.';
    } else if (domain.endsWith('batdongsan.com.vn')) {
      reason =
        'batdongsan.com.vn bật lớp chống bot Cloudflare (HTTP 403) và không cấp header CORS cho trình duyệt tự động thu thập trực tiếp.';
    } else if (domain.endsWith('guland.vn')) {
      reason =
        'guland.vn bật lớp chống bot Cloudflare (HTTP 403) và không cấp header CORS cho trình duyệt tự động thu thập trực tiếp.';
    }

    if (matchedCount > 0) {
      return {
        sourceUrl,
        sourceLabel,
        domain,
        configuredCount: 1,
        totalDatasetRecordsForSource,
        matchedCount,
        status: 'has_matching_data',
        statusLabel: `Đã cấu hình · ${matchedCount} tin khớp vị trí`,
        browserDirectQueryAllowed: false,
        reason,
      };
    }

    if (totalDatasetRecordsForSource > 0) {
      return {
        sourceUrl,
        sourceLabel,
        domain,
        configuredCount: 1,
        totalDatasetRecordsForSource,
        matchedCount: 0,
        status: 'no_matching_data_in_dataset',
        statusLabel: `Đã cấu hình · Chưa có tin khớp vị trí (${totalDatasetRecordsForSource} tin trong kho)`,
        browserDirectQueryAllowed: false,
        reason,
      };
    }

    return {
      sourceUrl,
      sourceLabel,
      domain,
      configuredCount: 1,
      totalDatasetRecordsForSource: 0,
      matchedCount: 0,
      status: 'browser_crawl_restricted',
      statusLabel: 'Đã cấu hình · Giới hạn thu thập trực tiếp từ trình duyệt (CORS/Chống bot)',
      browserDirectQueryAllowed: false,
      reason,
    };
  });
}

function buildLocationLabel(record: MarketListingRecord): string {
  const parts = [record.address, record.locationInfo, record.wardCommune]
    .map((p) => (p || '').trim())
    .filter(Boolean);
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

function extractSignificantSegmentTokens(roadSegment?: string, addressText?: string): string[] {
  const combined = `${roadSegment || ''} ${addressText || ''}`;
  const norm = stripAdminPrefix(combined);
  if (!norm) return [];
  const stopWords = new Set([
    'tu',
    'den',
    'doan',
    'het',
    'giap',
    'ranh',
    'nga',
    'ba',
    'tu',
    'vong',
    'xoay',
    'cau',
    'hem',
    'ngo',
    'nha',
    'trang',
    'khanh',
    'hoa',
    'cam',
    'ranh',
    'ninh',
    'van',
    'dien',
    'lam',
  ]);
  return Array.from(
    new Set(
      norm
        .split(' ')
        .map((w) => w.trim())
        .filter((w) => w.length >= 4 && !stopWords.has(w))
    )
  );
}

/**
 * Tra cứu và tổng hợp giá thị trường tham khảo theo vị trí địa lý, tuyến đường, đoạn đường và khu vực.
 * - Tuân thủ danh sách nguồn `configuredSourceUrls` do Admin cấu hình (thêm/xóa nguồn có hiệu lực ngay).
 * - Chỉ sử dụng tin thật có vị trí địa lý xác định tại Khánh Hòa và URL gốc kiểm chứng được.
 * - Phân loại rõ 3 mức độ khớp vị trí:
 *   1. Cùng vị trí / đoạn đường (`same_location_or_segment`)
 *   2. Cùng khu vực (`same_area_or_ward`)
 *   3. Tham khảo rộng trong khu vực (`district_reference`)
 * - Chỉ tính Đơn giá/m² = Giá rao bán / Diện tích khi cả hai thông số hợp lệ và rõ ràng.
 */
export function searchMarketSurveyListings(
  listings: MarketListingRecord[],
  query: MarketSurveyQuery
): MarketSurveySearchResult {
  const normalizedConfiguredUrls = Array.from(
    new Set(
      (query.configuredSourceUrls || [])
        .map((u) => (u || '').trim())
        .filter(Boolean)
    )
  );
  const enforceConfiguredSources = normalizedConfiguredUrls.length > 0;

  const hasQueryGps = hasValidGps(query.latitude, query.longitude);
  const effectiveRadiusMeters = Math.max(200, Math.min(query.radiusMeters || 1500, 5000));

  const streetCore = stripAdminPrefix(query.streetName || '');
  const segmentTokens = extractSignificantSegmentTokens(query.roadSegment, query.addressText);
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
    hasQueryGps || streetCore || areaCandidateCores.length > 0 || districtCore || segmentTokens.length > 0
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
      excludedByConfiguredSourcesCount: 0,
      configuredSourceStatuses: buildConfiguredSourceStatuses(
        normalizedConfiguredUrls,
        listings,
        []
      ),
    };
  }

  let rejectedUnverifiableCount = 0;
  let deduplicatedCount = 0;
  let excludedByConfiguredSourcesCount = 0;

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

    // 2. Nếu Admin đã cấu hình danh sách nguồn: chỉ lấy tin thuộc các nguồn đang được cấu hình.
    // Khi Admin xóa nguồn -> tin từ nguồn đó bị loại ngay ở lần tra cứu kế tiếp.
    let matchedConfiguredSourceUrl: string | null = null;
    if (enforceConfiguredSources) {
      matchedConfiguredSourceUrl = findMatchingConfiguredSourceUrl(
        record.url,
        normalizedConfiguredUrls
      );
      if (!matchedConfiguredSourceUrl) {
        excludedByConfiguredSourcesCount += 1;
        continue;
      }
    }

    // 3. Trích xuất và kiểm tra nghiêm ngặt Giá rao bán, Diện tích và Đơn giá/m²
    const parsedFromText = parseStructuredVietnamesePriceAndArea(
      `${record.locationInfo || ''} ${record.verificationNote || ''} ${record.address || ''}`
    );

    const askingPriceVnd =
      typeof record.askingPriceVnd === 'number' &&
      Number.isFinite(record.askingPriceVnd) &&
      record.askingPriceVnd > 0
        ? record.askingPriceVnd
        : parsedFromText.askingPriceVnd;

    const areaSqm =
      typeof record.areaSqm === 'number' &&
      Number.isFinite(record.areaSqm) &&
      record.areaSqm > 0
        ? record.areaSqm
        : parsedFromText.areaSqm;

    // Chỉ tính Đơn giá/m² = Giá rao bán / Diện tích khi cả Giá rao bán và Diện tích đều hợp lệ, rõ ràng
    let unitPricePerSqm: number | null = null;
    if (askingPriceVnd !== null && askingPriceVnd > 0 && areaSqm !== null && areaSqm > 0) {
      unitPricePerSqm = Math.round(askingPriceVnd / areaSqm);
    } else if (
      typeof record.unitPricePerSqm === 'number' &&
      Number.isFinite(record.unitPricePerSqm) &&
      record.unitPricePerSqm > 0 &&
      askingPriceVnd === null &&
      parsedFromText.explicitUnitPricePerSqm !== null
    ) {
      unitPricePerSqm = record.unitPricePerSqm;
    } else if (askingPriceVnd === null && parsedFromText.explicitUnitPricePerSqm !== null) {
      unitPricePerSqm = parsedFromText.explicitUnitPricePerSqm;
    }

    if (askingPriceVnd === null && unitPricePerSqm === null) {
      rejectedUnverifiableCount += 1;
      continue;
    }

    // 4. Kiểm tra vị trí địa lý xác định và loại bỏ các tin thuộc tỉnh/thành ngoài Khánh Hòa
    const recordHasGps = hasValidGps(record.latitude, record.longitude);
    const locationLabel = buildLocationLabel(record);
    const recordLocationNorm = normalizeToken(
      `${record.address || ''} ${record.locationInfo || ''} ${record.wardCommune || ''} ${record.verificationNote || ''}`
    );

    if (!recordHasGps && recordLocationNorm.length < 4) {
      rejectedUnverifiableCount += 1;
      continue;
    }

    if (isExplicitlyOutsideKhanhHoa(recordLocationNorm)) {
      rejectedUnverifiableCount += 1;
      continue;
    }

    // Nếu bản ghi có GPS thật nhưng nằm ngoài khung tọa độ tỉnh Khánh Hòa (11.4..13.0, 108.5..109.6) -> loại bỏ
    if (recordHasGps) {
      const rLat = record.latitude as number;
      const rLon = record.longitude as number;
      if (rLat < 11.4 || rLat > 13.0 || rLon < 108.5 || rLon > 109.6) {
        rejectedUnverifiableCount += 1;
        continue;
      }
    }

    // 5. Tính khoảng cách thật nếu CẢ hai phía đều có tọa độ thật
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
      if (distanceMeters > effectiveRadiusMeters) {
        continue;
      }
    }

    // 6. Đối chiếu cùng tuyến đường / đoạn đường / khu vực / huyện
    const matchedSameStreet =
      streetCore.length >= 3 && recordLocationNorm.includes(streetCore);

    const matchedSameSegment =
      matchedSameStreet &&
      segmentTokens.length > 0 &&
      segmentTokens.some((tok) => recordLocationNorm.includes(tok));

    const matchedSameWard =
      areaCandidateCores.length > 0 &&
      areaCandidateCores.some((core) => recordLocationNorm.includes(core));

    const matchedSameDistrict =
      districtCore.length >= 3 && recordLocationNorm.includes(districtCore);

    const matchedSameArea = matchedSameWard || matchedSameDistrict;

    // Nếu trùng tên đường phổ biến nhưng người dùng đã xác định địa bàn (xã/huyện) mà tin rao lại không khớp địa bàn xã/huyện của Khánh Hòa và cũng không có GPS gần -> loại bỏ để tránh nhầm đường trùng tên ở huyện/tỉnh khác
    if (
      distanceMeters === null &&
      matchedSameStreet &&
      (areaCandidateCores.length > 0 || districtCore.length >= 3) &&
      !matchedSameArea
    ) {
      continue;
    }

    // Phân loại 3 mức độ khớp vị trí theo yêu cầu Gate 2.2.6 Phần C4:
    // - same_location_or_segment: Cùng tuyến đường/đoạn đường hoặc khoảng cách GPS <= 350m
    // - same_area_or_ward: Cùng phường/xã/đơn vị hành chính hoặc khoảng cách GPS <= 1200m
    // - district_reference: Chỉ khớp cùng quận/huyện/thị xã/thành phố (không hiển thị như giao dịch cùng vị trí)
    let matchTier: MarketMatchTier | null = null;
    if (
      matchedSameStreet ||
      (distanceMeters !== null && distanceMeters <= 350 && (matchedSameWard || areaCandidateCores.length === 0))
    ) {
      matchTier = 'same_location_or_segment';
    } else if (
      matchedSameWard ||
      (distanceMeters !== null && distanceMeters <= 1200)
    ) {
      matchTier = 'same_area_or_ward';
    } else if (
      matchedSameDistrict ||
      (distanceMeters !== null && distanceMeters <= effectiveRadiusMeters)
    ) {
      matchTier = 'district_reference';
    }

    // Nếu không thuộc bất kỳ mức khớp nào (ví dụ chỉ có chữ "Khánh Hòa" chung chung) -> loại bỏ
    if (matchTier === null) {
      continue;
    }

    // 7. Khử trùng lặp tin đăng (cùng URL hoặc trùng địa chỉ + giá + diện tích)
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

    // 8. Tính điểm ưu tiên: Cùng vị trí/đoạn đường -> Cùng khu vực -> Tham khảo rộng trong khu vực
    let relevanceScore = 0;
    if (matchTier === 'same_location_or_segment') relevanceScore += 100;
    else if (matchTier === 'same_area_or_ward') relevanceScore += 55;
    else relevanceScore += 15;

    if (matchedSameSegment) relevanceScore += 25;
    if (matchedSameStreet) relevanceScore += 30;
    if (matchedSameWard) relevanceScore += 20;
    else if (matchedSameDistrict) relevanceScore += 8;

    if (distanceMeters !== null) {
      relevanceScore += Math.max(0, 40 - Math.round((distanceMeters / effectiveRadiusMeters) * 40));
    }

    const extractedStreetName = extractStreetNameFromListing(record);
    const landCategory = normalizeMarketLandCategory(
      `${record.propertyType || ''} ${record.locationInfo || ''}`
    );

    matched.push({
      record,
      sourceUrl: record.url.trim(),
      sourceName: (record.sourceName || '').trim() || extractDomainLabel(record.url),
      sourceDomain: extractDomainLabel(record.url),
      matchedConfiguredSourceUrl,
      askingPriceVnd,
      areaSqm,
      unitPricePerSqm,
      address: (record.address || '').trim(),
      streetName: extractedStreetName,
      wardCommune: (record.wardCommune || '').trim(),
      propertyType: (record.propertyType || '').trim() || 'Chưa phân loại',
      landCategory,
      locationLabel: locationLabel || 'Không rõ chi tiết tuyến đường',
      distanceMeters,
      postedDate: sanitizeOptionalDate(record.postedDate),
      discoveredDate: sanitizeOptionalDate(record.createdAt),
      matchedSameStreet,
      matchedSameSegment,
      matchedSameArea,
      matchTier,
      matchTierLabel: getMatchTierLabel(matchTier),
      relevanceScore,
    });
  }

  const tierRank: Record<MarketMatchTier, number> = {
    same_location_or_segment: 1,
    same_area_or_ward: 2,
    district_reference: 3,
  };

  matched.sort((a, b) => {
    if (tierRank[a.matchTier] !== tierRank[b.matchTier]) {
      return tierRank[a.matchTier] - tierRank[b.matchTier];
    }
    if (a.matchedSameSegment !== b.matchedSameSegment) {
      return a.matchedSameSegment ? -1 : 1;
    }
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

  const configuredSourceStatuses = buildConfiguredSourceStatuses(
    normalizedConfiguredUrls,
    listings,
    matched
  );

  if (matched.length === 0) {
    return {
      hasMatches: false,
      items: [],
      summary: null,
      emptyMessage: EMPTY_MARKET_SURVEY_MESSAGE,
      disclaimer: MARKET_ASKING_PRICE_DISCLAIMER,
      deduplicatedCount,
      rejectedUnverifiableCount,
      excludedByConfiguredSourcesCount,
      configuredSourceStatuses,
    };
  }

  // 1. Không gộp vị trí quá xa khác biệt lớn thành cùng một tập thống kê:
  //    Ưu tiên Cùng vị trí / đoạn đường -> nếu chưa có thì Cùng khu vực -> cuối cùng mới tới Tham khảo rộng.
  const sameLocationMatches = matched.filter((m) => m.matchTier === 'same_location_or_segment');
  const sameAreaMatches = matched.filter((m) => m.matchTier === 'same_area_or_ward');
  const localMatches = [...sameLocationMatches, ...sameAreaMatches];

  let locationHomogeneousPool =
    sameLocationMatches.length > 0
      ? sameLocationMatches
      : sameAreaMatches.length > 0
      ? sameAreaMatches
      : matched;

  // Nếu cùng vị trí mới chỉ có 1 tin nhưng cùng khu vực có thêm tin cùng loại đất,
  // vẫn ưu tiên tách riêng khi có đủ mẫu ở cùng vị trí (>= 2); chỉ mở rộng sang cùng khu vực nếu cần
  if (sameLocationMatches.length === 1 && sameAreaMatches.length > 0) {
    locationHomogeneousPool = localMatches;
  }

  // 2. Không gộp các loại đất khác biệt lớn (ví dụ Đất ở vs Đất nông nghiệp) vào cùng tập thống kê
  const queryLandCategory = query.landType?.trim()
    ? normalizeMarketLandCategory(query.landType)
    : null;

  let statsPool = locationHomogeneousPool;
  let excludedIncompatibleLandTypeCount = 0;
  let homogeneousLandCategoryLabel: string | null = null;

  if (queryLandCategory && queryLandCategory !== 'other') {
    const compatible = locationHomogeneousPool.filter(
      (item) => item.landCategory === queryLandCategory || item.landCategory === 'other'
    );
    if (compatible.length > 0) {
      excludedIncompatibleLandTypeCount = locationHomogeneousPool.length - compatible.length;
      statsPool = compatible;
      homogeneousLandCategoryLabel = getMarketLandCategoryLabel(queryLandCategory);
    }
  } else {
    // Khi người dùng chưa lọc loại đất nhưng tập thống kê pha trộn Đất ở và Đất nông nghiệp,
    // tách nhóm chủ đạo để không tính trung bình/trung vị sai lệch giữa đất thổ cư và đất nông nghiệp.
    const distinctConcreteCategories = Array.from(
      new Set(
        locationHomogeneousPool
          .map((item) => item.landCategory)
          .filter((cat): cat is Exclude<MarketLandCategory, 'other'> => cat !== 'other')
      )
    );
    if (distinctConcreteCategories.length > 1) {
      const counts = new Map<MarketLandCategory, number>();
      for (const item of locationHomogeneousPool) {
        if (item.landCategory !== 'other') {
          counts.set(item.landCategory, (counts.get(item.landCategory) || 0) + 1);
        }
      }
      const dominantCategory = Array.from(counts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0];
      if (dominantCategory) {
        const compatible = locationHomogeneousPool.filter(
          (item) => item.landCategory === dominantCategory
        );
        excludedIncompatibleLandTypeCount = locationHomogeneousPool.length - compatible.length;
        statsPool = compatible;
        homogeneousLandCategoryLabel = getMarketLandCategoryLabel(dominantCategory);
      }
    } else if (distinctConcreteCategories.length === 1) {
      homogeneousLandCategoryLabel = getMarketLandCategoryLabel(distinctConcreteCategories[0]);
    }
  }

  const unitPrices = statsPool
    .map((m) => m.unitPricePerSqm)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
  const askingPrices = statsPool
    .map((m) => m.askingPriceVnd)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);

  // Chỉ tính khoảng giá phổ biến (P25–P75) khi có >= 4 mẫu đơn giá/m² hợp lệ
  const commonRange = computeCommonPriceRange(unitPrices);

  let sampleConfidence: MarketSampleConfidence = 'insufficient';
  let lowSampleWarning: string | null = null;
  if (unitPrices.length >= 4) {
    sampleConfidence = 'sufficient';
    lowSampleWarning = null;
  } else if (unitPrices.length === 3) {
    sampleConfidence = 'moderate';
    lowSampleWarning =
      'Số mẫu còn hạn chế (3 tin rao hợp lệ có đủ đơn giá/m²). Đây là giá rao bán tham khảo, cần đối chiếu thêm trước khi nhận định.';
  } else if (unitPrices.length > 0) {
    sampleConfidence = 'low';
    lowSampleWarning = `Số mẫu thấp (chỉ có ${unitPrices.length} tin rao hợp lệ có đủ đơn giá/m²). Mức giá rao bán chỉ mang tính tham khảo sơ bộ, không phải giá giao dịch.`;
  } else {
    sampleConfidence = 'insufficient';
    lowSampleWarning =
      'Chưa đủ tin rao có đồng thời Giá tổng và Diện tích hợp lệ để tính thống kê đơn giá/m².';
  }

  const scopeParts: string[] = [];
  if (sameLocationMatches.length === 0 && sameAreaMatches.length === 0) {
    scopeParts.push('Tham khảo rộng trong khu vực');
  } else if (sameLocationMatches.length > 0 && locationHomogeneousPool === sameLocationMatches) {
    scopeParts.push('Cùng vị trí / đoạn đường');
  } else {
    scopeParts.push('Cùng khu vực');
  }
  if (homogeneousLandCategoryLabel) {
    scopeParts.push(homogeneousLandCategoryLabel);
  }
  if (query.streetName?.trim()) scopeParts.push(`tuyến ${query.streetName.trim()}`);
  if (query.currentUnitName?.trim()) scopeParts.push(query.currentUnitName.trim());
  else if (query.legacyWard?.trim()) scopeParts.push(query.legacyWard.trim());
  else if (query.legacyDistrict?.trim()) scopeParts.push(query.legacyDistrict.trim());

  const distances = statsPool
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
    sampleCount: statsPool.length,
    totalMatchedCount: matched.length,
    unitPriceSampleCount: unitPrices.length,
    minUnitPrice: unitPrices.length > 0 ? Math.min(...unitPrices) : null,
    maxUnitPrice: unitPrices.length > 0 ? Math.max(...unitPrices) : null,
    medianUnitPrice: computeMedian(unitPrices),
    commonPriceRangeMin: commonRange.min,
    commonPriceRangeMax: commonRange.max,
    minAskingPrice: askingPrices.length > 0 ? Math.min(...askingPrices) : null,
    maxAskingPrice: askingPrices.length > 0 ? Math.max(...askingPrices) : null,
    sampleConfidence,
    lowSampleWarning,
    excludedIncompatibleLandTypeCount,
    homogeneousLandCategoryLabel,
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
    excludedByConfiguredSourcesCount,
    configuredSourceStatuses,
  };
}

export function normalizeMarketLandCategory(rawLandType: string): MarketLandCategory {
  const norm = normalizeVietnameseText(rawLandType || '');
  if (!norm) return 'other';
  if (
    norm.includes('odt') ||
    norm.includes('ont') ||
    norm.includes('dat o') ||
    norm.includes('tho cu') ||
    norm.includes('nha pho') ||
    norm.includes('dat nen')
  ) {
    return 'residential';
  }
  if (
    norm.includes('tmd') ||
    norm.includes('skc') ||
    norm.includes('sxk') ||
    norm.includes('thuong mai') ||
    norm.includes('dich vu') ||
    norm.includes('san xuat') ||
    norm.includes('phi nong nghiep')
  ) {
    return 'commercial_service';
  }
  if (
    norm.includes('cln') ||
    norm.includes('bhk') ||
    norm.includes('luc') ||
    norm.includes('rsx') ||
    norm.includes('nong nghiep') ||
    norm.includes('cay lau nam') ||
    norm.includes('cay hang nam') ||
    norm.includes('dat rung') ||
    norm.includes('dat vuon') ||
    norm.includes('dat ray')
  ) {
    return 'agricultural';
  }
  return 'other';
}

export function getMarketLandCategoryLabel(category: MarketLandCategory): string {
  switch (category) {
    case 'residential':
      return 'Đất ở / Thổ cư';
    case 'commercial_service':
      return 'Đất TMDV / SXKD';
    case 'agricultural':
      return 'Đất nông nghiệp';
    default:
      return 'Loại đất khác';
  }
}

function extractStreetNameFromListing(record: MarketListingRecord): string {
  const combined = `${record.address || ''} ${record.locationInfo || ''}`.trim();
  const match = combined.match(
    /(?:đường|phố|đại lộ|quốc lộ|tỉnh lộ)\s+([^,;·\-\n]{2,50})/i
  );
  if (match) {
    return match[0].replace(/\s+/g, ' ').trim();
  }
  return '';
}

function computePercentile(sortedValues: number[], percentile: number): number {
  const index = (sortedValues.length - 1) * percentile;
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) return sortedValues[lower];
  const weight = index - lower;
  return Math.round(sortedValues[lower] * (1 - weight) + sortedValues[upper] * weight);
}

/**
 * Tính khoảng giá phổ biến (P25–P75) chỉ khi có từ 4 mẫu đơn giá/m² hợp lệ trở lên.
 */
function computeCommonPriceRange(unitPrices: number[]): {
  min: number | null;
  max: number | null;
} {
  if (unitPrices.length < 4) {
    return { min: null, max: null };
  }
  const sorted = [...unitPrices].sort((a, b) => a - b);
  return {
    min: computePercentile(sorted, 0.25),
    max: computePercentile(sorted, 0.75),
  };
}
