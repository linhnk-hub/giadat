import {
  formatCurrencyVnd,
  normalizeVietnameseText,
  sanitizeExternalUrl,
} from '../utils/formatters';
import {
  parseStructuredVietnamesePriceAndArea,
  type MarketSurveyComparableItem,
} from '../utils/marketSurveySearch';
import {
  buildSafeGoogleSearchUrl,
  PRIORITY_MARKET_WEB_SOURCES,
  resolvePropertySearchKeyword,
} from '../utils/marketWebSearch';

export interface GoogleLandPriceSearchInput {
  sourceType: 'ocr_gps' | 'manual';
  latitude?: number | null;
  longitude?: number | null;
  streetName?: string | null;
  wardOrUnitName?: string | null;
  districtCity?: string | null;
  landType?: string | null;
  rawRecognizedAddress?: string | null;
}

export interface GoogleLandPriceResultItem {
  id: string;
  title: string;
  priceText: string;
  unitPriceText: string;
  areaText: string;
  askingPriceVnd: number | null;
  unitPricePerSqm: number | null;
  areaSqm: number | null;
  locationText: string;
  snippet: string;
  url: string;
  sourceDomain: string;
  isDirectSearchLink?: boolean;
}

export interface GoogleLandPriceSearchResponse {
  ok: boolean;
  sourceType: 'ocr_gps' | 'manual';
  sourceLabel: string;
  locationSummary: string;
  queryUsed: string;
  googleSearchUrl: string;
  items: GoogleLandPriceResultItem[];
  directPortalLinks: Array<{
    id: string;
    label: string;
    domain: string;
    url: string;
  }>;
  summaryNote: string;
  searchedAt: string;
}

function cleanTextPart(val?: string | null): string {
  const trimmed = (val || '').replace(/\s+/g, ' ').trim();
  if (!trimmed || trimmed === '-' || trimmed === '—') return '';
  return trimmed;
}

function extractDomainFromUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return 'google.com';
  }
}

function formatCompactPriceVi(amountVnd: number | null): string {
  if (amountVnd === null || !Number.isFinite(amountVnd) || amountVnd <= 0) return '';
  if (amountVnd >= 1_000_000_000) {
    const ty = Math.round((amountVnd / 1_000_000_000) * 100) / 100;
    return `${ty.toLocaleString('vi-VN')} tỷ (${formatCurrencyVnd(amountVnd)})`;
  }
  if (amountVnd >= 1_000_000) {
    const tr = Math.round((amountVnd / 1_000_000) * 10) / 10;
    return `${tr.toLocaleString('vi-VN')} triệu (${formatCurrencyVnd(amountVnd)})`;
  }
  return formatCurrencyVnd(amountVnd);
}

/**
 * Build deterministic location summary and Google search query strictly from
 * OCR-GPS recognition or manual user input.
 */
export function buildGoogleLandPriceSearchQuery(input: GoogleLandPriceSearchInput): {
  hasLocation: boolean;
  sourceLabel: string;
  street: string;
  wardOrUnit: string;
  district: string;
  locationSummary: string;
  queryUsed: string;
  googleSearchUrl: string;
  directPortalLinks: Array<{
    id: string;
    label: string;
    domain: string;
    url: string;
  }>;
} {
  const street = cleanTextPart(input.streetName);
  const wardOrUnit = cleanTextPart(input.wardOrUnitName);
  const district = cleanTextPart(input.districtCity);
  const rawAddr = cleanTextPart(input.rawRecognizedAddress);

  const sourceLabel =
    input.sourceType === 'ocr_gps'
      ? 'Thông tin ghi nhận từ OCR / GPS'
      : 'Thông tin địa chỉ nhập thủ công';

  const uniqueLocParts: string[] = [];
  const seenNorm = new Set<string>();
  const pushPart = (p: string) => {
    const c = cleanTextPart(p);
    if (!c) return;
    const n = normalizeVietnameseText(c);
    if (!n) return;
    for (const existing of seenNorm) {
      if (existing === n || existing.includes(n) || n.includes(existing)) {
        return;
      }
    }
    seenNorm.add(n);
    uniqueLocParts.push(c);
  };

  pushPart(street);
  pushPart(wardOrUnit);
  // Only include legacy district if current wardOrUnit is not already a post-01/07/2025 unit or when explicitly provided
  if (district) {
    pushPart(district);
  }
  if (uniqueLocParts.length === 0 && rawAddr) {
    pushPart(rawAddr);
  }

  const hasLocation = uniqueLocParts.length > 0;
  if (!hasLocation) {
    return {
      hasLocation: false,
      sourceLabel,
      street,
      wardOrUnit,
      district,
      locationSummary: '',
      queryUsed: '',
      googleSearchUrl: 'https://www.google.com/search?hl=vi&gl=vn',
      directPortalLinks: [],
    };
  }

  pushPart('Khánh Hòa');
  const locationSummary = uniqueLocParts.join(', ');

  const propKeyword = resolvePropertySearchKeyword(input.landType);
  const searchPrefix = propKeyword !== 'đất bán' ? `bán ${propKeyword}` : 'bán đất';
  const queryUsed = `${searchPrefix} ${locationSummary} giá`.replace(/\s+/g, ' ').trim();
  const googleSearchUrl = buildSafeGoogleSearchUrl(queryUsed);

  const directPortalLinks = [
    {
      id: 'google-all',
      label: `Google: "${queryUsed}"`,
      domain: 'google.com',
      url: googleSearchUrl,
    },
    ...PRIORITY_MARKET_WEB_SOURCES.slice(0, 5).map((src) => {
      const siteQuery = `site:${src.domain} ${searchPrefix} ${locationSummary}`.trim();
      return {
        id: `portal-${src.id}`,
        label: `${src.name} (${src.domain})`,
        domain: src.domain,
        url: buildSafeGoogleSearchUrl(siteQuery),
      };
    }),
  ];

  return {
    hasLocation: true,
    sourceLabel,
    street,
    wardOrUnit,
    district,
    locationSummary,
    queryUsed,
    googleSearchUrl,
    directPortalLinks,
  };
}

/**
 * Normalize and enrich a raw search result item with structured Vietnamese
 * land price (`askingPriceVnd`, `unitPricePerSqm`, `areaSqm`) and safe detail URL.
 */
export function normalizeGoogleLandPriceItem(
  raw: {
    id?: string;
    title?: string;
    priceText?: string;
    unitPriceText?: string;
    areaText?: string;
    locationText?: string;
    snippet?: string;
    url?: string;
    isDirectSearchLink?: boolean;
  },
  fallbackLocationSummary: string,
  fallbackSearchUrl: string,
  index: number
): GoogleLandPriceResultItem {
  const title = cleanTextPart(raw.title) || `Kết quả giá đất tham khảo #${index + 1}`;
  const snippet = cleanTextPart(raw.snippet);
  const rawPriceText = cleanTextPart(raw.priceText);
  const rawUnitPriceText = cleanTextPart(raw.unitPriceText);
  const rawAreaText = cleanTextPart(raw.areaText);

  const combinedForParse = [title, rawPriceText, rawUnitPriceText, rawAreaText, snippet]
    .filter(Boolean)
    .join(' · ');

  const parsed = parseStructuredVietnamesePriceAndArea(combinedForParse);
  const askingPriceVnd = parsed.askingPriceVnd;
  const areaSqm = parsed.areaSqm;
  const unitPricePerSqm =
    parsed.explicitUnitPricePerSqm ??
    (askingPriceVnd !== null && areaSqm !== null && areaSqm > 0
      ? Math.round(askingPriceVnd / areaSqm)
      : null);

  const priceText =
    rawPriceText ||
    (askingPriceVnd !== null ? formatCompactPriceVi(askingPriceVnd) : '');

  const unitPriceText =
    rawUnitPriceText ||
    (unitPricePerSqm !== null ? `${formatCurrencyVnd(unitPricePerSqm)}/m²` : '');

  const areaText =
    rawAreaText ||
    (areaSqm !== null ? `${areaSqm.toLocaleString('vi-VN')} m²` : '');

  const safeUrl = sanitizeExternalUrl(raw.url || '') || fallbackSearchUrl;
  const sourceDomain = extractDomainFromUrl(safeUrl);

  return {
    id: raw.id || `google-price-${index + 1}`,
    title,
    priceText: priceText || 'Xem giá trong link chi tiết',
    unitPriceText,
    areaText,
    askingPriceVnd,
    unitPricePerSqm,
    areaSqm,
    locationText: cleanTextPart(raw.locationText) || fallbackLocationSummary,
    snippet:
      snippet ||
      `Thông tin rao bán / giá đất khu vực ${fallbackLocationSummary}. Bấm vào link đường dẫn chi tiết để xem toàn bộ nội dung.`,
    url: safeUrl,
    sourceDomain,
    isDirectSearchLink: raw.isDirectSearchLink,
  };
}

/**
 * Convert existing matched market comparables (if present) + direct Google search links
 * into fallback items when offline or when running on a static host without `/api/market-google-search`.
 */
export function buildFallbackGooglePriceItems(params: {
  queryPlan: ReturnType<typeof buildGoogleLandPriceSearchQuery>;
  comparableItems?: readonly MarketSurveyComparableItem[];
}): GoogleLandPriceResultItem[] {
  const { queryPlan, comparableItems = [] } = params;
  if (!queryPlan.hasLocation) return [];

  const out: GoogleLandPriceResultItem[] = [];

  for (let i = 0; i < Math.min(comparableItems.length, 6); i++) {
    const comp = comparableItems[i];
    const safeUrl = sanitizeExternalUrl(comp.sourceUrl) || queryPlan.googleSearchUrl;
    out.push({
      id: `comp-google-${comp.record.id || i}`,
      title: `${comp.propertyType || 'Đất rao bán'} tại ${comp.locationLabel}`,
      priceText:
        comp.askingPriceVnd !== null
          ? formatCompactPriceVi(comp.askingPriceVnd)
          : 'Xem chi tiết tại nguồn',
      unitPriceText:
        comp.unitPricePerSqm !== null ? `${formatCurrencyVnd(comp.unitPricePerSqm)}/m²` : '',
      areaText: comp.areaSqm !== null ? `${comp.areaSqm.toLocaleString('vi-VN')} m²` : '',
      askingPriceVnd: comp.askingPriceVnd,
      unitPricePerSqm: comp.unitPricePerSqm,
      areaSqm: comp.areaSqm,
      locationText: comp.locationLabel,
      snippet: `Tin khảo sát thị trường khớp khu vực ${queryPlan.locationSummary} (${comp.matchTierLabel}).`,
      url: safeUrl,
      sourceDomain: comp.sourceDomain || extractDomainFromUrl(safeUrl),
      isDirectSearchLink: false,
    });
  }

  return out;
}

/**
 * Automatically search Google for land prices at the location recognized from OCR-GPS
 * or entered manually by the user, returning extracted prices and detailed source links.
 */
export async function searchGoogleLandPricesByLocation(
  input: GoogleLandPriceSearchInput,
  options?: {
    signal?: AbortSignal;
    comparableItems?: readonly MarketSurveyComparableItem[];
    fetchFn?: typeof fetch;
  }
): Promise<GoogleLandPriceSearchResponse> {
  const queryPlan = buildGoogleLandPriceSearchQuery(input);
  const searchedAt = new Date().toISOString();

  if (!queryPlan.hasLocation) {
    return {
      ok: false,
      sourceType: input.sourceType,
      sourceLabel: queryPlan.sourceLabel,
      locationSummary: '',
      queryUsed: '',
      googleSearchUrl: queryPlan.googleSearchUrl,
      items: [],
      directPortalLinks: [],
      summaryNote: 'Chưa có thông tin tên đường hoặc xã/phường từ OCR-GPS hoặc nhập thủ công để tra cứu Google.',
      searchedAt,
    };
  }

  const fetcher = options?.fetchFn ?? (typeof fetch !== 'undefined' ? fetch : null);

  if (fetcher) {
    try {
      const response = await fetcher('/api/market-google-search', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          sourceType: input.sourceType,
          latitude: input.latitude ?? null,
          longitude: input.longitude ?? null,
          streetName: queryPlan.street,
          wardOrUnitName: queryPlan.wardOrUnit,
          districtCity: queryPlan.district,
          landType: input.landType ?? '',
          queryUsed: queryPlan.queryUsed,
          locationSummary: queryPlan.locationSummary,
        }),
        signal: options?.signal,
      });

      if (response.ok) {
        const data = (await response.json()) as {
          ok?: boolean;
          items?: Array<{
            id?: string;
            title?: string;
            priceText?: string;
            unitPriceText?: string;
            areaText?: string;
            locationText?: string;
            snippet?: string;
            url?: string;
          }>;
          summaryNote?: string;
        };

        const rawItems = Array.isArray(data.items) ? data.items : [];
        if (rawItems.length > 0) {
          const normalizedItems = rawItems.map((item, idx) =>
            normalizeGoogleLandPriceItem(
              item,
              queryPlan.locationSummary,
              queryPlan.googleSearchUrl,
              idx
            )
          );

          return {
            ok: true,
            sourceType: input.sourceType,
            sourceLabel: queryPlan.sourceLabel,
            locationSummary: queryPlan.locationSummary,
            queryUsed: queryPlan.queryUsed,
            googleSearchUrl: queryPlan.googleSearchUrl,
            items: normalizedItems,
            directPortalLinks: queryPlan.directPortalLinks,
            summaryNote:
              data.summaryNote ||
              `Đã tự động tra cứu Google theo vị trí "${queryPlan.locationSummary}" và trích xuất ${normalizedItems.length} kết quả kèm link chi tiết.`,
            searchedAt,
          };
        }
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw err;
      }
      // Graceful fallback below if backend endpoint is unavailable
    }
  }

  const fallbackItems = buildFallbackGooglePriceItems({
    queryPlan,
    comparableItems: options?.comparableItems,
  });

  return {
    ok: true,
    sourceType: input.sourceType,
    sourceLabel: queryPlan.sourceLabel,
    locationSummary: queryPlan.locationSummary,
    queryUsed: queryPlan.queryUsed,
    googleSearchUrl: queryPlan.googleSearchUrl,
    items: fallbackItems,
    directPortalLinks: queryPlan.directPortalLinks,
    summaryNote:
      fallbackItems.length > 0
        ? `Kết quả giá đất tham khảo và liên kết tra cứu Google chi tiết cho khu vực "${queryPlan.locationSummary}".`
        : `Đã tạo truy vấn tra cứu giá đất trên Google cho khu vực "${queryPlan.locationSummary}". Bấm vào các đường dẫn chi tiết bên dưới để xem tin rao trực tiếp.`,
    searchedAt,
  };
}
