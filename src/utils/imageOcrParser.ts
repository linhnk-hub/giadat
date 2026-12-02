import { isValidCoordinatePair, normalizeVietnameseText } from './formatters';
import {
  KHANH_HOA_GEO_BOUNDS,
  parseVietnameseAddressText,
  stripAdminPrefix,
} from './geoLookup';
import {
  doesRecordMatchKhanhHoaDistrictPre2025,
  findKhanhHoaDistrictPre2025,
  isWardInKhanhHoaDistrictPre2025,
  KHANH_HOA_ADMIN_UNITS_PRE_2025,
  resolveCanonicalWardPre2025,
} from '../constants/khanhHoaAdminUnitsPre2025';
import { detectStatutoryLandTypeFromText } from '../constants/vietnamLandTypes';
import type { ReverseGeocodeResult } from '../types/valuation';

export type OcrCoordinateConfidence = 'high' | 'medium' | 'low';

export type OcrCoordinateConsensus =
  | 'confirmed_multi_pass'
  | 'single_pass_only'
  | 'conflicting_passes'
  | 'none';

export interface OcrCoordinatePassCandidate {
  passName: string;
  latitude: number;
  longitude: number;
  confidence: OcrCoordinateConfidence;
  matchedText: string;
  downgradeReasons: string[];
}

export interface OcrCoordinateCandidate {
  latitude: number;
  longitude: number;
  format:
    | 'labeled_decimal'
    | 'gps_labeled'
    | 'dms'
    | 'ddm'
    | 'pair_lat_lon'
    | 'pair_lon_lat';
  matchedText: string;
  confidenceScore: number;
  confidence: OcrCoordinateConfidence;
  latDecimals: number;
  lonDecimals: number;
  hadCharSubstitution: boolean;
  hadWhitespaceRepair: boolean;
  hadLabelVariant: boolean;
  downgradeReasons: string[];
}

export interface OcrParsedAddress {
  rawAddress: string;
  streetName: string;
  wardCommune: string;
  districtCity: string;
  province: string;
  matchedCatalog: boolean;
}

export interface ParsedImageOcrResult {
  rawText: string;
  latitude: number | null;
  longitude: number | null;
  coordinateFormat: OcrCoordinateCandidate['format'] | null;
  coordinateMatchedText: string | null;
  coordinateConfidence: OcrCoordinateConfidence | null;
  coordinateConsensus?: OcrCoordinateConsensus;
  coordinatePassCount?: number;
  coordinateConflictMeters?: number | null;
  coordinateReviewReasons?: string[];
  coordinatePassCandidates?: OcrCoordinatePassCandidate[];
  coordinateHadCharSubstitution?: boolean;
  coordinateHadWhitespaceRepair?: boolean;
  coordinateHadLabelVariant?: boolean;
  coordinateMinDecimals?: number | null;
  invalidCoordinateDetected: boolean;
  address: OcrParsedAddress;
  detectedLandType: string;
  hasAddress: boolean;
  hasCoordinates: boolean;
}

export interface ReconciledLocationResult {
  districtCity: string;
  wardCommune: string;
  streetName: string;
  displayAddress: string;
  sourceSummary: 'gps_and_ocr' | 'gps_only' | 'ocr_only' | 'none';
  matchedCatalog: boolean;
}

interface SanitizedNumericMeta {
  cleaned: string;
  hadCharSubstitution: boolean;
  hadInternalWhitespace: boolean;
}

/**
 * Strip a trailing degree symbol (° / º / * or OCR-misread o / O / Q immediately
 * after >= 4 fractional digits, e.g. "12.005860°" read as "12.005860o" or "12.005860O")
 * so the degree marker is not turned into an extra trailing '0' digit.
 */
function stripTrailingDegreeMarker(raw: string): string {
  return raw
    .trim()
    .replace(/^([+-]?[\dOoQqIl|]{1,3}[.,][\dOoQqIl|]{4,8}?)[oOQ°º*]+$/, '$1');
}

/**
 * Fix common OCR character confusions inside numeric coordinate tokens
 * (e.g., O/o/Q/q -> 0, l/I/| -> 1, decimal comma -> dot) while recording
 * whether any substitution or internal whitespace removal occurred.
 */
function sanitizeNumericTokenWithMeta(raw: string): SanitizedNumericMeta {
  const trimmed = stripTrailingDegreeMarker(raw);
  const hadCharSubstitution = /[OoQqIl|]/.test(trimmed);
  const hadInternalWhitespace = /\s/.test(trimmed);
  const cleaned = trimmed
    .replace(/[OoQq]/g, '0')
    .replace(/[lI|]/g, '1')
    .replace(/,/g, '.')
    .replace(/\s+/g, '')
    .replace(/[^\d.+-]/g, '');
  return { cleaned, hadCharSubstitution, hadInternalWhitespace };
}

function sanitizeNumericToken(raw: string): string {
  return sanitizeNumericTokenWithMeta(raw).cleaned;
}

function parseStrictCoordNumberWithMeta(raw: string): {
  value: number | null;
  decimals: number;
  hadCharSubstitution: boolean;
  hadInternalWhitespace: boolean;
} {
  const meta = sanitizeNumericTokenWithMeta(raw);
  if (!/^[+-]?\d{1,3}(?:\.\d+)?$/.test(meta.cleaned)) {
    return {
      value: null,
      decimals: 0,
      hadCharSubstitution: meta.hadCharSubstitution,
      hadInternalWhitespace: meta.hadInternalWhitespace,
    };
  }
  const num = Number(meta.cleaned);
  const dotIdx = meta.cleaned.indexOf('.');
  const decimals = dotIdx >= 0 ? meta.cleaned.length - dotIdx - 1 : 0;
  return {
    value: Number.isFinite(num) ? num : null,
    decimals,
    hadCharSubstitution: meta.hadCharSubstitution,
    hadInternalWhitespace: meta.hadInternalWhitespace,
  };
}

function parseStrictCoordNumber(raw: string): number | null {
  return parseStrictCoordNumberWithMeta(raw).value;
}

const UNIT_FOLLOWING_REGEX =
  /^\s*(?:m2|m²|ha|km|cm|mm|m\b|vnd|vnđ|đ|%|kg|°[cf]|giờ|phút|giây|năm)\b/i;

/**
 * Carefully repair OCR-broken horizontal whitespace inside a single coordinate token
 * (e.g. "108 . 945840", "108. 945840", "108.94 5840") WITHOUT ever merging unrelated
 * numbers, house numbers + coordinates ("43 108 945840"), units ("108.5 m2"),
 * or separate LAT LON pairs ("12.34 108.94").
 */
export function repairCoordinateWhitespace(text: string): {
  text: string;
  repairedTokens: Set<string>;
} {
  const repairedTokens = new Set<string>();
  if (!text) return { text: '', repairedTokens };

  // Pass A: horizontal whitespace immediately around decimal separator
  // e.g. "108 . 945840", "12. 025678", "108 , 945840"
  let out = text.replace(
    /(^|[^\d.])([+-]?[\dOoQqIl|]{1,3})([ \t]*)([.,])([ \t]*)([\dOoQqIl|]{3,8})(?=$|[^\d./\-:])/g,
    (full, prefix, intPart, spBefore, sep, spAfter, fracPart, offset, source) => {
      if (!spBefore && !spAfter) return full;
      const tail = source.slice(offset + full.length, offset + full.length + 12);
      if (UNIT_FOLLOWING_REGEX.test(tail)) return full;
      const intVal = Number(sanitizeNumericToken(intPart));
      if (!Number.isFinite(intVal) || Math.abs(intVal) > 180) return full;
      const repaired = `${intPart}${sep}${fracPart}`;
      repairedTokens.add(sanitizeNumericToken(repaired));
      return `${prefix}${repaired}`;
    }
  );

  // Pass B: horizontal whitespace splitting the fractional digits of a coordinate
  // e.g. "108.94 5840" -> "108.945840", ONLY when the second group is purely digits
  // (not followed by '.', ',', ':', '/', '-', or units) and combined decimals are 4..9.
  out = out.replace(
    /(^|[^\d.])([+-]?[\dOoQqIl|]{1,3})([.,])(\d{1,4})[ \t]+(\d{2,5})(?![A-Za-z\d.,:\/\-])(?=$|[ \t\r\n,;)|°*NSEW])/g,
    (full, prefix, intPart, sep, frac1, frac2, offset, source) => {
      const combinedFracLen = frac1.length + frac2.length;
      if (combinedFracLen < 4 || combinedFracLen > 9) return full;
      const tail = source.slice(offset + full.length, offset + full.length + 12);
      if (UNIT_FOLLOWING_REGEX.test(tail)) return full;

      const intVal = Number(sanitizeNumericToken(intPart));
      if (!Number.isFinite(intVal) || Math.abs(intVal) > 180) return full;

      // Avoid merging a 4-digit year (e.g. "12.05 2025")
      const frac2Clean = sanitizeNumericToken(frac2);
      if (/^(?:19|20)\d{2}$/.test(frac2Clean)) return full;

      const repaired = `${intPart}${sep}${frac1}${frac2}`;
      repairedTokens.add(sanitizeNumericToken(repaired));
      return `${prefix}${repaired}`;
    }
  );

  return { text: out, repairedTokens };
}

function isStandardLatLabel(label: string): boolean {
  const norm = normalizeVietnameseText(label).replace(/\s+/g, ' ').trim();
  return norm === 'lat' || norm === 'latitude' || norm === 'vi do';
}

function isStandardLonLabel(label: string): boolean {
  const norm = normalizeVietnameseText(label).replace(/\s+/g, ' ').trim();
  return norm === 'lon' || norm === 'long' || norm === 'longitude' || norm === 'lng' || norm === 'kinh do';
}

function isInKhanhHoaOrVietnam(lat: number, lng: number): 'khanh_hoa' | 'vietnam' | 'world' {
  if (
    lat >= KHANH_HOA_GEO_BOUNDS.minLat &&
    lat <= KHANH_HOA_GEO_BOUNDS.maxLat &&
    lng >= KHANH_HOA_GEO_BOUNDS.minLng &&
    lng <= KHANH_HOA_GEO_BOUNDS.maxLng
  ) {
    return 'khanh_hoa';
  }
  if (lat >= 8.0 && lat <= 23.6 && lng >= 102.0 && lng <= 117.5) {
    return 'vietnam';
  }
  return 'world';
}

function scoreCoordRegion(lat: number, lng: number): number {
  const region = isInKhanhHoaOrVietnam(lat, lng);
  if (region === 'khanh_hoa') return 30;
  if (region === 'vietnam') return 18;
  return 0;
}

function applyHemisphere(value: number, hemisphere?: string): number {
  if (!hemisphere) return value;
  const h = hemisphere.trim().toUpperCase();
  if (h === 'S' || h === 'W') {
    return -Math.abs(value);
  }
  if (h === 'N' || h === 'E') {
    return Math.abs(value);
  }
  return value;
}

function dmsToDecimal(
  degRaw: string,
  minRaw: string,
  secRaw: string | undefined,
  hemisphere?: string
): { value: number | null; hadCharSubstitution: boolean } {
  const degMeta = parseStrictCoordNumberWithMeta(degRaw);
  const minMeta = parseStrictCoordNumberWithMeta(minRaw);
  const secMeta =
    secRaw !== undefined && secRaw.trim() !== ''
      ? parseStrictCoordNumberWithMeta(secRaw)
      : { value: 0, decimals: 0, hadCharSubstitution: false, hadInternalWhitespace: false };

  const hadCharSubstitution =
    degMeta.hadCharSubstitution || minMeta.hadCharSubstitution || secMeta.hadCharSubstitution;

  if (degMeta.value === null || minMeta.value === null || secMeta.value === null) {
    return { value: null, hadCharSubstitution };
  }
  if (minMeta.value < 0 || minMeta.value >= 60 || secMeta.value < 0 || secMeta.value >= 60) {
    return { value: null, hadCharSubstitution };
  }

  const sign = degMeta.value < 0 ? -1 : 1;
  const absDeg = Math.abs(degMeta.value);
  const dec = sign * (absDeg + minMeta.value / 60 + secMeta.value / 3600);
  return {
    value: Number(applyHemisphere(dec, hemisphere).toFixed(6)),
    hadCharSubstitution,
  };
}

function isValidLatLon(lat: number, lon: number): boolean {
  return (
    isValidCoordinatePair(lat, lon) &&
    lat >= -90 &&
    lat <= 90 &&
    lon >= -180 &&
    lon <= 180
  );
}

function evaluateSinglePassConfidence(params: {
  lat: number;
  lon: number;
  latDecimals: number;
  lonDecimals: number;
  isLabeled: boolean;
  isDmsWithSeconds?: boolean;
  hadCharSubstitution: boolean;
  hadWhitespaceRepair: boolean;
  hadLabelVariant: boolean;
}): { confidence: OcrCoordinateConfidence; downgradeReasons: string[] } {
  const reasons: string[] = [];
  const region = isInKhanhHoaOrVietnam(params.lat, params.lon);
  const minDec = Math.min(params.latDecimals, params.lonDecimals);

  if (!params.isLabeled) {
    reasons.push('Tọa độ không có nhãn LAT/LON rõ ràng');
  }
  if (!params.isDmsWithSeconds && minDec < 4) {
    reasons.push(`Số chữ số thập phân thấp (${minDec} chữ số, cần >= 4)`);
  }
  if (params.hadCharSubstitution) {
    reasons.push('Có ký tự dễ nhầm số được chuẩn hóa (O/Q→0 hoặc l/I/|→1)');
  }
  if (params.hadWhitespaceRepair) {
    reasons.push('Có khoảng trắng bị tách trong chuỗi tọa độ đã được ghép lại');
  }
  if (params.hadLabelVariant) {
    reasons.push('Nhãn LAT/LON bị biến dạng OCR (VD: L0N, 1ON, LDN)');
  }
  if (region === 'world') {
    reasons.push('Tọa độ nằm ngoài phạm vi địa lý Việt Nam');
  }

  if (reasons.length === 0) {
    return { confidence: 'high', downgradeReasons: [] };
  }
  if (
    region === 'world' ||
    (!params.isDmsWithSeconds && minDec < 4) ||
    reasons.length >= 2
  ) {
    return { confidence: 'low', downgradeReasons: reasons };
  }
  return { confidence: 'medium', downgradeReasons: reasons };
}

/**
 * Strip non-coordinate numeric patterns (dates, timestamps, phone numbers,
 * postal codes, altitudes/speeds/accuracies, currency amounts, IP addresses)
 * before scanning for unlabeled coordinate pairs.
 */
function maskNonCoordinateNoise(text: string): string {
  return text
    // Dates like 28/11/2026, 2026-11-28, 28.11.2025, 01.07.2025
    .replace(/\b\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}\b/g, ' ')
    .replace(/\b\d{4}[\/\-.]\d{1,2}[\/\-.]\d{1,2}\b/g, ' ')
    // Times & timezones like 14:30:25, 09:15, GMT+07:00, UTC+7
    .replace(/\b(?:gmt|utc)\s*[+-]?\d{1,2}(?::\d{2})?\b/gi, ' ')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, ' ')
    // Altitude, accuracy, speed, elevation, temperature telemetry
    .replace(
      /\b(?:alt(?:itude)?|elev(?:ation)?|acc(?:uracy)?|speed|heading|bearing|azimuth|temp|wind|humidity)\s*[:=.\-]?\s*[+-]?\d+(?:[.,]\d+)?\s*(?:m|km\/h|mph|ft|°[cf]|%|deg)?/gi,
      ' '
    )
    // IP addresses like 192.168.1.1
    .replace(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g, ' ')
    // Vietnamese phone numbers (+84..., 0905..., 0258.381.2345, 090 123 4567)
    .replace(/(?:\+84|84|0)\d(?:[\s.\-]?\d){7,9}\b/g, ' ')
    // Standalone 5-6 digit postal codes (e.g. 650000, 654000, 57000)
    .replace(/(?:^|[\s,])\d{5,6}(?=$|[\s,])/g, ' ')
    // Multi-dot thousand-separated numbers like 1.250.000 or 12.500.000
    .replace(/\b\d{1,3}(?:[.,]\d{3}){2,}\b/g, ' ');
}

/**
 * Extract GPS coordinates (LAT, LON) from OCR text with strict WGS84 range
 * validation, GeoSnapCam formatting tolerance, downgrade tracking, and
 * false-positive rejection (phone numbers, dates, postal codes, telemetry).
 */
export function extractCoordinatesFromOcrText(rawText: string): {
  best: OcrCoordinateCandidate | null;
  invalidDetected: boolean;
} {
  if (!rawText || typeof rawText !== 'string') {
    return { best: null, invalidDetected: false };
  }

  const preNormalized = rawText
    .replace(/\r\n/g, '\n')
    .replace(/[–—]/g, '-')
    .replace(/[º˚◦]/g, '°')
    .replace(/[’′`´]/g, "'")
    .replace(/[”″]/g, '"')
    .replace(/''/g, '"');

  const { text: normalized, repairedTokens } = repairCoordinateWhitespace(preNormalized);

  const candidates: OcrCoordinateCandidate[] = [];
  let invalidDetected = false;

  // 1. DMS / DDM coordinates — supports paired OR individually labeled (e.g. "Lat: 12°01'32"N Long: 108°55'05"E")
  // Requires an explicit degree marker (° or o/* followed by minutes ') so plain decimal strings never match as DDM
  const dmsTokenCore =
    `(?:(?<![A-Za-z])([NSEW])\\s*)?(\\d{1,3})\\s*(?:°|(?=[\\d\\s]{1,4}')[o*])\\s*(\\d{1,2}(?:[.,]\\d+)?)\\s*'?(?:\\s*(\\d{1,2}(?:[.,]\\d+)?)\\s*"?)?\\s*(?:([NSEW])(?![A-Za-z]))?`;

  const dmsPairRegex = new RegExp(
    `(?:(?:\\b(?:lat(?:itude)?|1at(?:itude)?)\\b|v[ĩi]\\s*[đd][ộo]|\\bgps\\b)\\s*[.:=\\-]?\\s*)?` +
      dmsTokenCore.replace(/\[NSEW\]/g, '[NS]') +
      `[\\s,;/|]+` +
      `(?:(?:\\b(?:lon(?:g(?:itude)?)?|lng|l0n(?:g(?:itude)?)?|1on(?:g(?:itude)?)?|ldn)\\b|kinh\\s*[đd][ộo])\\s*[.:=\\-]?\\s*)?` +
      dmsTokenCore.replace(/\[NSEW\]/g, '[EW]'),
    'gi'
  );

  let m: RegExpExecArray | null;
  while ((m = dmsPairRegex.exec(normalized)) !== null) {
    if (!/(?:°|[o*]\s*\d{1,2}\s*')/i.test(m[0])) continue;
    const hemi1 = m[5] || m[1];
    const hemi2 = m[10] || m[6];
    const hasSeconds = Boolean(m[4] || m[9]);
    const res1 = dmsToDecimal(m[2], m[3], m[4], hemi1);
    const res2 = dmsToDecimal(m[7], m[8], m[9], hemi2);

    if (res1.value !== null && res2.value !== null) {
      if (isValidLatLon(res1.value, res2.value)) {
        const hadCharSubstitution = res1.hadCharSubstitution || res2.hadCharSubstitution;
        const hadLabelVariant = /\b(?:1at|l0n|1on|l0ng|1ong|ldn)\b/i.test(m[0]);
        const evalRes = evaluateSinglePassConfidence({
          lat: res1.value,
          lon: res2.value,
          latDecimals: hasSeconds ? 6 : 4,
          lonDecimals: hasSeconds ? 6 : 4,
          isLabeled: true,
          isDmsWithSeconds: hasSeconds,
          hadCharSubstitution,
          hadWhitespaceRepair: false,
          hadLabelVariant,
        });
        candidates.push({
          latitude: res1.value,
          longitude: res2.value,
          format: hasSeconds ? 'dms' : 'ddm',
          matchedText: m[0].trim(),
          confidenceScore: 98 + scoreCoordRegion(res1.value, res2.value),
          confidence: evalRes.confidence,
          latDecimals: hasSeconds ? 6 : 4,
          lonDecimals: hasSeconds ? 6 : 4,
          hadCharSubstitution,
          hadWhitespaceRepair: false,
          hadLabelVariant,
          downgradeReasons: evalRes.downgradeReasons,
        });
      } else {
        invalidDetected = true;
      }
    } else {
      invalidDetected = true;
    }
  }

  // Helper to compute 0-based line index of a character offset
  const getLineIndexAtOffset = (textStr: string, charOffset: number): number => {
    let lineIdx = 0;
    const limit = Math.min(charOffset, textStr.length);
    for (let i = 0; i < limit; i++) {
      if (textStr.charCodeAt(i) === 10) lineIdx++;
    }
    return lineIdx;
  };

  // 2. Explicitly labeled LAT and LON (on same line or adjacent lines)
  // Supports standard labels plus OCR variants: L0N, 1ON, L0NG, 1ONG, LDN, LCN, 1AT, L4T, LA1
  const numPattern = '([+-]?[\\dOoQqIl|]{1,3}[.,][\\dOoQqIl|]{2,9})';
  const latLabelRegex = new RegExp(
    `((?:\\b(?:lat(?:itude)?|l[ạaâ]t|1at(?:itude)?|l4t|la1)\\b|v[ĩi]\\s*[đd][ộo]))\\s*[.:=\\-]?\\s*(?:(?<![A-Za-z])([NSEW])\\s*)?${numPattern}\\s*[°*]?(?:\\s*([NSEW])(?![A-Za-z]))?`,
    'gi'
  );
  const lonLabelRegex = new RegExp(
    `((?:\\b(?:lon(?:g(?:itude)?)?|lng|l0n(?:g(?:itude)?)?|1on(?:g(?:itude)?)?|1ng|ldn|lcn)\\b|kinh\\s*[đd][ộo]))\\s*[.:=\\-]?\\s*(?:(?<![A-Za-z])([NSEW])\\s*)?${numPattern}\\s*[°*]?(?:\\s*([NSEW])(?![A-Za-z]))?`,
    'gi'
  );

  interface LabeledCoordTokenMatch {
    value: number;
    decimals: number;
    index: number;
    endIndex: number;
    lineIndex: number;
    raw: string;
    valid: boolean;
    IncompatibleHemisphere: boolean;
    hadCharSubstitution: boolean;
    hadWhitespaceRepair: boolean;
    hadLabelVariant: boolean;
  }

  const latMatches: LabeledCoordTokenMatch[] = [];
  const lonMatches: LabeledCoordTokenMatch[] = [];

  while ((m = latLabelRegex.exec(normalized)) !== null) {
    const labelText = m[1];
    const hemi = (m[4] || m[2] || '').trim().toUpperCase();
    const incompatibleHemi = hemi === 'E' || hemi === 'W';
    const numMeta = parseStrictCoordNumberWithMeta(m[3]);
    if (numMeta.value !== null) {
      const val = Number(applyHemisphere(numMeta.value, incompatibleHemi ? undefined : hemi).toFixed(6));
      const valid = !incompatibleHemi && Math.abs(val) <= 90 && val !== 0;
      const cleanedTok = sanitizeNumericToken(m[3]);
      latMatches.push({
        value: val,
        decimals: numMeta.decimals,
        index: m.index,
        endIndex: m.index + m[0].length,
        lineIndex: getLineIndexAtOffset(normalized, m.index),
        raw: m[0].trim(),
        valid,
        IncompatibleHemisphere: incompatibleHemi,
        hadCharSubstitution: numMeta.hadCharSubstitution,
        hadWhitespaceRepair: numMeta.hadInternalWhitespace || repairedTokens.has(cleanedTok),
        hadLabelVariant: !isStandardLatLabel(labelText),
      });
      if (!valid) invalidDetected = true;
    } else {
      invalidDetected = true;
    }
  }

  while ((m = lonLabelRegex.exec(normalized)) !== null) {
    const labelText = m[1];
    const hemi = (m[4] || m[2] || '').trim().toUpperCase();
    const incompatibleHemi = hemi === 'N' || hemi === 'S';
    const numMeta = parseStrictCoordNumberWithMeta(m[3]);
    if (numMeta.value !== null) {
      const val = Number(applyHemisphere(numMeta.value, incompatibleHemi ? undefined : hemi).toFixed(6));
      const valid = !incompatibleHemi && Math.abs(val) <= 180 && val !== 0;
      const cleanedTok = sanitizeNumericToken(m[3]);
      lonMatches.push({
        value: val,
        decimals: numMeta.decimals,
        index: m.index,
        endIndex: m.index + m[0].length,
        lineIndex: getLineIndexAtOffset(normalized, m.index),
        raw: m[0].trim(),
        valid,
        IncompatibleHemisphere: incompatibleHemi,
        hadCharSubstitution: numMeta.hadCharSubstitution,
        hadWhitespaceRepair: numMeta.hadInternalWhitespace || repairedTokens.has(cleanedTok),
        hadLabelVariant: !isStandardLonLabel(labelText),
      });
      if (!valid) invalidDetected = true;
    } else {
      invalidDetected = true;
    }
  }

  for (const latItem of latMatches) {
    // Case 1: Normal valid Lat (|val| <= 90) paired with valid Lon on same or adjacent line
    if (latItem.valid) {
      let bestLon: LabeledCoordTokenMatch | null = null;
      let bestRank = Infinity;
      for (const lonItem of lonMatches) {
        if (!lonItem.valid) continue;
        // Reject duplicated identical value (e.g. Lat 12.245081 and Lon 12.245081)
        if (Math.abs(latItem.value - lonItem.value) < 1e-6 && Math.abs(latItem.value) <= 25) {
          invalidDetected = true;
          continue;
        }
        const lineDiff = Math.abs(lonItem.lineIndex - latItem.lineIndex);
        const charDist = Math.abs(lonItem.index - latItem.index);
        if (lineDiff <= 2 && charDist <= 160) {
          const rank = lineDiff * 100 + charDist;
          if (rank < bestRank) {
            bestRank = rank;
            bestLon = lonItem;
          }
        }
      }
      if (bestLon && isValidLatLon(latItem.value, bestLon.value)) {
        const hadCharSubstitution = latItem.hadCharSubstitution || bestLon.hadCharSubstitution;
        const hadWhitespaceRepair = latItem.hadWhitespaceRepair || bestLon.hadWhitespaceRepair;
        const hadLabelVariant = latItem.hadLabelVariant || bestLon.hadLabelVariant;
        const evalRes = evaluateSinglePassConfidence({
          lat: latItem.value,
          lon: bestLon.value,
          latDecimals: latItem.decimals,
          lonDecimals: bestLon.decimals,
          isLabeled: true,
          hadCharSubstitution,
          hadWhitespaceRepair,
          hadLabelVariant,
        });
        candidates.push({
          latitude: latItem.value,
          longitude: bestLon.value,
          format: 'labeled_decimal',
          matchedText: `${latItem.raw} · ${bestLon.raw}`,
          confidenceScore: 102 + scoreCoordRegion(latItem.value, bestLon.value),
          confidence: evalRes.confidence,
          latDecimals: latItem.decimals,
          lonDecimals: bestLon.decimals,
          hadCharSubstitution,
          hadWhitespaceRepair,
          hadLabelVariant,
          downgradeReasons: evalRes.downgradeReasons,
        });
      }
      continue;
    }

    // Case 2: Swapped values under Lat / Lon labels (e.g. "Lat: 108.940467 Lon: 12.005860")
    // where the number under Lat is a valid Longitude in (90, 180] and the number under Lon is a valid Latitude in [-90, 90]
    if (
      !latItem.IncompatibleHemisphere &&
      Math.abs(latItem.value) > 90 &&
      Math.abs(latItem.value) <= 180
    ) {
      let swappedLonItem: LabeledCoordTokenMatch | null = null;
      let bestRank = Infinity;
      for (const lonItem of lonMatches) {
        if (lonItem.IncompatibleHemisphere) continue;
        if (Math.abs(lonItem.value) === 0 || Math.abs(lonItem.value) > 90) continue;
        const lineDiff = Math.abs(lonItem.lineIndex - latItem.lineIndex);
        const charDist = Math.abs(lonItem.index - latItem.index);
        if (lineDiff <= 1 && charDist <= 160) {
          const rank = lineDiff * 100 + charDist;
          if (rank < bestRank) {
            bestRank = rank;
            swappedLonItem = lonItem;
          }
        }
      }
      if (swappedLonItem && isValidLatLon(swappedLonItem.value, latItem.value)) {
        const hadCharSubstitution =
          latItem.hadCharSubstitution || swappedLonItem.hadCharSubstitution;
        const hadWhitespaceRepair =
          latItem.hadWhitespaceRepair || swappedLonItem.hadWhitespaceRepair;
        const evalRes = evaluateSinglePassConfidence({
          lat: swappedLonItem.value,
          lon: latItem.value,
          latDecimals: swappedLonItem.decimals,
          lonDecimals: latItem.decimals,
          isLabeled: true,
          hadCharSubstitution,
          hadWhitespaceRepair,
          hadLabelVariant: true,
        });
        const swapReasons = [
          'Giá trị dưới nhãn LAT và LON bị đảo ngược — đã chuẩn hóa lại LAT/LON, cần kiểm tra trước khi xác nhận',
          ...evalRes.downgradeReasons,
        ];
        candidates.push({
          latitude: swappedLonItem.value,
          longitude: latItem.value,
          format: 'labeled_decimal',
          matchedText: `${latItem.raw} · ${swappedLonItem.raw}`,
          confidenceScore: 88 + scoreCoordRegion(swappedLonItem.value, latItem.value),
          confidence: 'low',
          latDecimals: swappedLonItem.decimals,
          lonDecimals: latItem.decimals,
          hadCharSubstitution,
          hadWhitespaceRepair,
          hadLabelVariant: true,
          downgradeReasons: swapReasons,
        });
      }
    }
  }

  // 2b. Explicitly labeled "GPS ..." / "Coordinates ..." decimal pair
  const gpsPairRegex = new RegExp(
    `(?:\\bgps\\b|\\bcoord(?:inate)?s?\\b|t[ọo]a\\s*[đd][ộo])\\s*[.:=\\-]?\\s*(?:(?<![A-Za-z])([NS])\\s*)?${numPattern}\\s*[°*]?\\s*(?:([NS])(?![A-Za-z]))?\\s*(?:[,;/|]|\\s+)\\s*(?:(?<![A-Za-z])([EW])\\s*)?${numPattern}\\s*[°*]?\\s*(?:([EW])(?![A-Za-z]))?`,
    'gi'
  );

  while ((m = gpsPairRegex.exec(normalized)) !== null) {
    const m1 = parseStrictCoordNumberWithMeta(m[2]);
    const m2 = parseStrictCoordNumberWithMeta(m[5]);
    if (m1.value === null || m2.value === null) continue;
    const hemi1 = m[3] || m[1];
    const hemi2 = m[6] || m[4];

    let lat = Number(applyHemisphere(m1.value, hemi1).toFixed(6));
    let lon = Number(applyHemisphere(m2.value, hemi2).toFixed(6));
    let latDec = m1.decimals;
    let lonDec = m2.decimals;
    if (!hemi1 && !hemi2 && Math.abs(m1.value) > 90 && Math.abs(m1.value) <= 180 && Math.abs(m2.value) <= 90) {
      lat = Number(m2.value.toFixed(6));
      lon = Number(m1.value.toFixed(6));
      latDec = m2.decimals;
      lonDec = m1.decimals;
    }

    if (isValidLatLon(lat, lon)) {
      const hadCharSubstitution = m1.hadCharSubstitution || m2.hadCharSubstitution;
      const hadWhitespaceRepair =
        m1.hadInternalWhitespace ||
        m2.hadInternalWhitespace ||
        repairedTokens.has(sanitizeNumericToken(m[2])) ||
        repairedTokens.has(sanitizeNumericToken(m[5]));
      const evalRes = evaluateSinglePassConfidence({
        lat,
        lon,
        latDecimals: latDec,
        lonDecimals: lonDec,
        isLabeled: true,
        hadCharSubstitution,
        hadWhitespaceRepair,
        hadLabelVariant: false,
      });
      candidates.push({
        latitude: lat,
        longitude: lon,
        format: 'gps_labeled',
        matchedText: m[0].trim(),
        confidenceScore: 96 + scoreCoordRegion(lat, lon),
        confidence: evalRes.confidence,
        latDecimals: latDec,
        lonDecimals: lonDec,
        hadCharSubstitution,
        hadWhitespaceRepair,
        hadLabelVariant: false,
        downgradeReasons: evalRes.downgradeReasons,
      });
    } else {
      invalidDetected = true;
    }
  }

  // 3. Decimal coordinates with N/S and E/W indicators without Lat/Lon keyword
  const hemiDecimalRegex = new RegExp(
    `(?:(?<![A-Za-z])([NS])\\s*)?${numPattern}\\s*[°*]?\\s*(?:([NS])(?![A-Za-z]))?[\\s,;/|]+(?:(?<![A-Za-z])([EW])\\s*)?${numPattern}\\s*[°*]?\\s*(?:([EW])(?![A-Za-z]))?`,
    'gi'
  );
  const masked = maskNonCoordinateNoise(normalized);
  while ((m = hemiDecimalRegex.exec(masked)) !== null) {
    const hemi1 = m[3] || m[1];
    const hemi2 = m[6] || m[4];
    if (!hemi1 && !hemi2) continue;

    const m1 = parseStrictCoordNumberWithMeta(m[2]);
    const m2 = parseStrictCoordNumberWithMeta(m[5]);
    if (m1.value === null || m2.value === null) continue;

    const lat = Number(applyHemisphere(m1.value, hemi1).toFixed(6));
    const lon = Number(applyHemisphere(m2.value, hemi2).toFixed(6));
    if (isValidLatLon(lat, lon)) {
      const hadCharSubstitution = m1.hadCharSubstitution || m2.hadCharSubstitution;
      const hadWhitespaceRepair =
        m1.hadInternalWhitespace ||
        m2.hadInternalWhitespace ||
        repairedTokens.has(sanitizeNumericToken(m[2])) ||
        repairedTokens.has(sanitizeNumericToken(m[5]));
      const evalRes = evaluateSinglePassConfidence({
        lat,
        lon,
        latDecimals: m1.decimals,
        lonDecimals: m2.decimals,
        isLabeled: Boolean(hemi1 && hemi2),
        hadCharSubstitution,
        hadWhitespaceRepair,
        hadLabelVariant: false,
      });
      candidates.push({
        latitude: lat,
        longitude: lon,
        format: 'labeled_decimal',
        matchedText: m[0].trim(),
        confidenceScore: 92 + scoreCoordRegion(lat, lon),
        confidence: evalRes.confidence,
        latDecimals: m1.decimals,
        lonDecimals: m2.decimals,
        hadCharSubstitution,
        hadWhitespaceRepair,
        hadLabelVariant: false,
        downgradeReasons: evalRes.downgradeReasons,
      });
    } else {
      invalidDetected = true;
    }
  }

  // 4. Unlabeled coordinate pairs: "12.345678, 108.123456" or swapped "108.123456, 12.345678"
  // Mask out explicitly labeled Lat/Lon tokens first so invalid labeled numbers (e.g. "Lat: 95.12345")
  // are never re-parsed as unlabeled coordinate pairs.
  const maskedForUnlabeled = masked
    .replace(latLabelRegex, ' ')
    .replace(lonLabelRegex, ' ');

  // Require at least 3 decimal digits on BOTH numbers to prevent false positives on areas/prices/dates.
  const pairRegex =
    /(?:^|[^\d.])([+-]?[\dOoQqIl|]{1,3}[.,][\dOoQqIl|]{3,9})\s*[°*]?\s*(?:[,;/|]|\s+)\s*([+-]?[\dOoQqIl|]{1,3}[.,][\dOoQqIl|]{3,9})\s*[°*]?(?=$|[^\d.])/gm;

  while ((m = pairRegex.exec(maskedForUnlabeled)) !== null) {
    const tail = maskedForUnlabeled
      .slice(m.index + m[0].length, m.index + m[0].length + 10)
      .toLowerCase();
    if (/^\s*(m2|m²|ha|km|cm|mm|m\b|vnd|đ|%|kg|°[cf])/.test(tail)) continue;

    const m1 = parseStrictCoordNumberWithMeta(m[1]);
    const m2 = parseStrictCoordNumberWithMeta(m[2]);
    if (m1.value === null || m2.value === null) continue;

    const hadCharSubstitution = m1.hadCharSubstitution || m2.hadCharSubstitution;
    const hadWhitespaceRepair =
      m1.hadInternalWhitespace ||
      m2.hadInternalWhitespace ||
      repairedTokens.has(sanitizeNumericToken(m[1])) ||
      repairedTokens.has(sanitizeNumericToken(m[2]));

    // Case A: Standard LAT, LON
    if (Math.abs(m1.value) <= 90 && Math.abs(m2.value) <= 180) {
      const lat = Number(m1.value.toFixed(6));
      const lon = Number(m2.value.toFixed(6));
      if (isValidLatLon(lat, lon)) {
        const evalRes = evaluateSinglePassConfidence({
          lat,
          lon,
          latDecimals: m1.decimals,
          lonDecimals: m2.decimals,
          isLabeled: false,
          hadCharSubstitution,
          hadWhitespaceRepair,
          hadLabelVariant: false,
        });
        candidates.push({
          latitude: lat,
          longitude: lon,
          format: 'pair_lat_lon',
          matchedText: m[0].trim(),
          confidenceScore: 80 + scoreCoordRegion(lat, lon),
          confidence: evalRes.confidence,
          latDecimals: m1.decimals,
          lonDecimals: m2.decimals,
          hadCharSubstitution,
          hadWhitespaceRepair,
          hadLabelVariant: false,
          downgradeReasons: evalRes.downgradeReasons,
        });
        continue;
      }
    }

    // Case B: Clearly swapped LON, LAT (first number is > 90 and <= 180, second is <= 90)
    if (Math.abs(m1.value) > 90 && Math.abs(m1.value) <= 180 && Math.abs(m2.value) <= 90) {
      const lat = Number(m2.value.toFixed(6));
      const lon = Number(m1.value.toFixed(6));
      if (isValidLatLon(lat, lon)) {
        const evalRes = evaluateSinglePassConfidence({
          lat,
          lon,
          latDecimals: m2.decimals,
          lonDecimals: m1.decimals,
          isLabeled: false,
          hadCharSubstitution,
          hadWhitespaceRepair,
          hadLabelVariant: false,
        });
        candidates.push({
          latitude: lat,
          longitude: lon,
          format: 'pair_lon_lat',
          matchedText: m[0].trim(),
          confidenceScore: 76 + scoreCoordRegion(lat, lon),
          confidence: evalRes.confidence,
          latDecimals: m2.decimals,
          lonDecimals: m1.decimals,
          hadCharSubstitution,
          hadWhitespaceRepair,
          hadLabelVariant: false,
          downgradeReasons: evalRes.downgradeReasons,
        });
        continue;
      }
    }

    if (Math.abs(m1.value) > 90 || Math.abs(m2.value) > 180) {
      invalidDetected = true;
    }
  }

  if (candidates.length === 0) {
    return { best: null, invalidDetected };
  }

  const isExplicitlyLabeledFormat = (fmt: OcrCoordinateCandidate['format']): boolean =>
    fmt === 'labeled_decimal' || fmt === 'dms' || fmt === 'ddm' || fmt === 'gps_labeled';

  // Always prioritize explicitly labeled Lat/Lon candidates over unlabeled number pairs,
  // then prefer fewest downgrade reasons, then structural format/region score.
  candidates.sort((a, b) => {
    const aLabeled = isExplicitlyLabeledFormat(a.format);
    const bLabeled = isExplicitlyLabeledFormat(b.format);
    if (aLabeled !== bLabeled) {
      return aLabeled ? -1 : 1;
    }
    if (a.downgradeReasons.length !== b.downgradeReasons.length) {
      return a.downgradeReasons.length - b.downgradeReasons.length;
    }
    return b.confidenceScore - a.confidenceScore;
  });
  return { best: candidates[0], invalidDetected };
}

/**
 * Remove leading Vietnamese house/parcel numbers from a street segment
 * (e.g. "43 Le Duan" -> "Le Duan", "Số 43A/2 Trần Phú" -> "Trần Phú")
 * while keeping date-named streets intact ("Đường 23/10", "23/10", "2 Tháng 4", "19/5").
 */
export function cleanStreetCandidate(rawStreet: string): string {
  const trimmed = rawStreet.trim();
  if (!trimmed) return '';

  // Keep date-like street names such as "23/10", "2/4", "19/5", "2 Tháng 4"
  if (/^\d{1,2}\s*\/\s*\d{1,2}$/.test(trimmed)) return trimmed;
  if (/^\d{1,2}\s+th[aá]ng\s+\d{1,2}/i.test(trimmed)) return trimmed;

  const stripped = trimmed.replace(
    /^(?:s[ốo]\s*)?\d+[a-z]?(?:\/\d+[a-z]?)?(?:\s*[-–]\s*\d+[a-z]?)?\s+(?=[a-zà-ỹ]{2,})/i,
    ''
  );
  // Protect "2 tháng 4" even if matched unexpectedly
  if (/^th[aá]ng\s+\d/i.test(stripped)) {
    return trimmed;
  }
  return stripped.trim() || trimmed;
}

function isTelemetryOrNoiseLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length < 3) return true;

  const norm = normalizeVietnameseText(trimmed);

  // Purely numeric / punctuation / coordinate / date / time lines
  if (/^[\d\s.,:;\/\-+|°'"()NSEW*]+$/i.test(trimmed)) return true;

  // Common camera watermark metadata lines
  if (
    /^(lat|latitude|lon|long|longitude|lng|gps|vi do|kinh do|altitude|alt|elev|elevation|do cao|accuracy|sai so|speed|toc do|heading|azimuth|bearing|compass|time|date|ngay|gio|gmt|utc|weather|nhiet do|humidity|wind)\b/.test(
      norm
    )
  ) {
    return true;
  }

  // Watermark app branding lines
  if (
    /^(geosnapcam|gps map camera|timestamp camera|notecam|shot on|powered by|captured by|taken with)\b/.test(
      norm
    )
  ) {
    return true;
  }

  // Phone / hotline lines
  if (/^(dt|sdt|tel|phone|hotline|zalo|lh|lien he)\b/.test(norm)) {
    return true;
  }

  // Date/time strings with weekday names
  if (
    /^(thu\s+[2-7]|chu nhat|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/.test(
      norm
    ) &&
    /\d{1,2}[:\/\-]\d{1,2}/.test(trimmed)
  ) {
    return true;
  }

  return false;
}

function stripLeadingAddressLabel(line: string): string {
  return line
    .replace(/^(?:địa\s*chỉ|dia\s*chi|vị\s*trí|vi\s*tri|address|location|addr)\s*[:\-]\s*/i, '')
    .trim();
}

function stripInlineCoordinatesAndDates(line: string): string {
  return line
    // Remove inline labeled lat/lon/gps fragments (including OCR label variants)
    .replace(
      /(?:\b(?:lat(?:itude)?|1at(?:itude)?|lon(?:g(?:itude)?)?|lng|l0n(?:g(?:itude)?)?|1on(?:g(?:itude)?)?|ldn|gps)\b|v[ĩi]\s*[đd][ộo]|kinh\s*[đd][ộo])\s*[.:=\-]?\s*[+-]?[\dOoQqIl|]{1,3}[.,°][\d\s°'"NSEW.,+-]*/gi,
      ' '
    )
    // Remove inline decimal coordinate pairs
    .replace(
      /[+-]?\d{1,3}\.\d{3,9}\s*°?\s*[NS]?\s*[,;/|\s]+\s*[+-]?\d{1,3}\.\d{3,9}\s*°?\s*[EW]?/gi,
      ' '
    )
    // Remove trailing timestamps and GMT offsets
    .replace(/\b\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?\b/g, ' ')
    .replace(/\b(?:gmt|utc)\s*[+-]?\d{1,2}(?::\d{2})?\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[,;.\-\s]+|[,;.\-\s]+$/g, '')
    .trim();
}

function scoreAddressLine(line: string): number {
  const norm = normalizeVietnameseText(line);
  if (norm.length < 4) return 0;

  let score = 0;

  if (/\b(khanh hoa|viet nam|vietnam)\b/.test(norm)) score += 3;
  if (/\b(thanh pho|tp\.?|thi xa|tx\.?|huyen)\b/.test(norm)) score += 3;
  if (/\b(phuong|p\.|xa|thi tran|tt\.?)\b/.test(norm)) score += 3;
  if (
    /\b(duong|pho|dai lo|quoc lo|tinh lo|ql\s*\d|tl\s*\d|hem|ngo|thon|to\s+\d|khu pho)\b/.test(
      norm
    )
  ) {
    score += 3;
  }

  // Leading street number + street name pattern (e.g. "43 Le Duan, ...")
  if (/^\d+[a-z]?(?:\/\d+)?\s+[a-z]{2,}/.test(norm) && line.includes(',')) {
    score += 2;
  }

  // Check matches against canonical Khánh Hòa districts & wards
  for (const dist of KHANH_HOA_ADMIN_UNITS_PRE_2025) {
    const distCore = normalizeVietnameseText(dist.name)
      .replace(/\b(thanh pho|thi xa|huyen)\b/g, '')
      .trim();
    if (distCore && norm.includes(distCore)) {
      score += 4;
      break;
    }
  }

  for (const dist of KHANH_HOA_ADMIN_UNITS_PRE_2025) {
    let matchedWard = false;
    for (const ward of dist.wards) {
      const wardNorm = normalizeVietnameseText(ward);
      const wardCore = wardNorm.replace(/\b(phuong|xa|thi tran)\b/g, '').trim();
      if (norm.includes(wardNorm) || (wardCore.length >= 5 && norm.includes(wardCore))) {
        score += 4;
        matchedWard = true;
        break;
      }
    }
    if (matchedWard) break;
  }

  if (line.includes(',')) score += 1;

  return score;
}

/**
 * Deterministically resolve a free-form Vietnamese/English address string
 * (such as "43 Le Duan, Khanh Son, Khanh Hoa, Vietnam") against the official
 * pre-01/07/2025 Khánh Hòa administrative catalog without inventing unmatched units.
 */
export function resolveKhanhHoaAddressFromText(rawAddressText: string): OcrParsedAddress {
  const empty: OcrParsedAddress = {
    rawAddress: '',
    streetName: '',
    wardCommune: '',
    districtCity: '',
    province: '',
    matchedCatalog: false,
  };

  const trimmed = (rawAddressText || '').trim();
  if (!trimmed) return empty;

  const segments = trimmed
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^\d{5,6}$/.test(s));

  const parsed = parseVietnameseAddressText(trimmed);
  const combinedNorm = normalizeVietnameseText(trimmed);

  // 1. Resolve canonical pre-01/07/2025 district from individual segments first, then full text
  let canonicalDistrict = '';
  let districtSegmentIndex = -1;

  for (let i = segments.length - 1; i >= 0; i--) {
    const matched = findKhanhHoaDistrictPre2025(segments[i]);
    if (matched) {
      canonicalDistrict = matched.name;
      districtSegmentIndex = i;
      break;
    }
  }

  if (!canonicalDistrict && parsed.districtCity) {
    canonicalDistrict = findKhanhHoaDistrictPre2025(parsed.districtCity)?.name || '';
  }

  if (!canonicalDistrict) {
    for (const dist of KHANH_HOA_ADMIN_UNITS_PRE_2025) {
      const distNorm = normalizeVietnameseText(dist.name);
      const distCore = distNorm.replace(/\b(thanh pho|thi xa|huyen)\b/g, '').trim();
      const coreRegex = new RegExp(`(?:^|[^a-z0-9])${distCore.replace(/\s+/g, '\\s+')}(?=$|[^a-z0-9])`);
      if (combinedNorm.includes(distNorm) || (distCore && coreRegex.test(combinedNorm))) {
        canonicalDistrict = dist.name;
        break;
      }
    }
  }

  // 2. Resolve canonical pre-01/07/2025 ward from segments first (supports bare names like "To Hap", "Loc Tho")
  let canonicalWard = '';
  let wardSegmentIndex = -1;

  for (let i = segments.length - 1; i >= 0; i--) {
    if (i === districtSegmentIndex) continue;
    const segNorm = normalizeVietnameseText(segments[i]);
    if (segNorm === 'viet nam' || segNorm === 'vietnam' || segNorm.includes('khanh hoa')) {
      continue;
    }
    const resolved = resolveCanonicalWardPre2025(segments[i], canonicalDistrict || undefined);
    if (resolved) {
      // Avoid confusing a street name with a ward if it looks like a numbered street ("43 Le Duan")
      if (/^\d+\s+/.test(segments[i])) continue;
      canonicalWard = resolved.ward;
      if (!canonicalDistrict) canonicalDistrict = resolved.district;
      wardSegmentIndex = i;
      break;
    }
  }

  if (!canonicalWard && parsed.wardCommune) {
    const resolved = resolveCanonicalWardPre2025(
      parsed.wardCommune,
      canonicalDistrict || undefined
    );
    if (resolved) {
      canonicalWard = resolved.ward;
      if (!canonicalDistrict) canonicalDistrict = resolved.district;
    }
  }

  if (!canonicalWard) {
    const searchDistricts = canonicalDistrict
      ? KHANH_HOA_ADMIN_UNITS_PRE_2025.filter((d) => d.name === canonicalDistrict)
      : KHANH_HOA_ADMIN_UNITS_PRE_2025;

    // 2a. Exact full ward name match (e.g. "phuong loc tho", "thi tran to hap")
    for (const dist of searchDistricts) {
      for (const ward of dist.wards) {
        if (combinedNorm.includes(normalizeVietnameseText(ward))) {
          canonicalWard = ward;
          if (!canonicalDistrict) canonicalDistrict = dist.name;
          break;
        }
      }
      if (canonicalWard) break;
    }

    // 2b. Core ward name match ONLY when district is already known (e.g. "to hap" inside Huyện Khánh Sơn)
    if (!canonicalWard && canonicalDistrict) {
      for (const dist of searchDistricts) {
        for (const ward of dist.wards) {
          const core = normalizeVietnameseText(ward)
            .replace(/\b(phuong|xa|thi tran)\b/g, '')
            .trim();
          if (core.length >= 4) {
            const coreRegex = new RegExp(`(?:^|[^a-z0-9])${core.replace(/\s+/g, '\\s+')}(?=$|[^a-z0-9])`);
            if (coreRegex.test(combinedNorm)) {
              canonicalWard = ward;
              break;
            }
          }
        }
        if (canonicalWard) break;
      }
    }
  }

  // 3. Extract street segment cleanly (never copying district/ward/province/country into streetName)
  let rawStreet = parsed.streetName;
  if (!rawStreet) {
    for (let i = 0; i < segments.length; i++) {
      if (i === districtSegmentIndex || i === wardSegmentIndex) continue;
      const segNorm = normalizeVietnameseText(segments[i]);
      if (
        segNorm === 'viet nam' ||
        segNorm === 'vietnam' ||
        segNorm.includes('khanh hoa') ||
        segNorm.startsWith('tinh ')
      ) {
        continue;
      }
      rawStreet = segments[i];
      break;
    }
  }

  let finalStreet = rawStreet ? cleanStreetCandidate(rawStreet) : '';
  if (finalStreet) {
    const streetNorm = normalizeVietnameseText(finalStreet);
    const distCore = canonicalDistrict ? stripAdminPrefix(canonicalDistrict) : '';
    const wardCore = canonicalWard ? stripAdminPrefix(canonicalWard) : '';
    if (
      (distCore && streetNorm === distCore) ||
      (wardCore && streetNorm === wardCore) ||
      streetNorm === 'khanh hoa' ||
      streetNorm === 'vietnam' ||
      streetNorm === 'viet nam'
    ) {
      finalStreet = '';
    }
  }

  const matchedCatalog = Boolean(canonicalDistrict || canonicalWard);
  const province =
    combinedNorm.includes('khanh hoa') || matchedCatalog
      ? 'Khánh Hòa'
      : parsed.province;

  return {
    rawAddress: trimmed,
    streetName: finalStreet,
    wardCommune: canonicalWard,
    districtCity: canonicalDistrict,
    province,
    matchedCatalog,
  };
}

/**
 * Extract Vietnamese address components from raw OCR text, mapping detected
 * Khánh Hòa districts and wards strictly to their canonical pre-01/07/2025 names.
 */
export function extractAddressFromOcrText(rawText: string): OcrParsedAddress {
  const empty: OcrParsedAddress = {
    rawAddress: '',
    streetName: '',
    wardCommune: '',
    districtCity: '',
    province: '',
    matchedCatalog: false,
  };

  if (!rawText || typeof rawText !== 'string') return empty;

  const lines = rawText
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => stripInlineCoordinatesAndDates(stripLeadingAddressLabel(line)))
    .filter((line) => line.length >= 3 && !isTelemetryOrNoiseLine(line));

  if (lines.length === 0) return empty;

  const scoredLines = lines
    .map((line, idx) => ({ line, idx, score: scoreAddressLine(line) }))
    .filter((item) => item.score >= 3);

  if (scoredLines.length === 0) return empty;

  const bestIdx = scoredLines.reduce(
    (best, cur) => (cur.score > best.score ? cur : best),
    scoredLines[0]
  ).idx;
  const selectedLines = scoredLines
    .filter((item) => Math.abs(item.idx - bestIdx) <= 2)
    .sort((a, b) => a.idx - b.idx)
    .map((item) => item.line);

  const combinedAddress = selectedLines.join(', ');
  const resolved = resolveKhanhHoaAddressFromText(combinedAddress);

  const combinedNorm = normalizeVietnameseText(combinedAddress);
  const hasExplicitStreetOrAdminKeyword =
    /\b(duong|pho|dai lo|quoc lo|tinh lo|ql\s*\d|tl\s*\d|hem|ngo|phuong|xa|thi tran|dac khu|huyen|thi xa|thanh pho|khanh hoa)\b/.test(
      combinedNorm
    );

  if (!resolved.matchedCatalog && !hasExplicitStreetOrAdminKeyword) {
    return empty;
  }

  const hasStructured = Boolean(
    resolved.streetName || resolved.wardCommune || resolved.districtCity || resolved.province
  );
  if (!hasStructured) return empty;

  return resolved;
}

/**
 * Checks whether OCR text from an image contains any recognizable GPS coordinate,
 * Khánh Hòa / Vietnamese address token, or camera overlay keyword.
 * Returns false for meaningless random OCR characters hallucinated from natural scenery
 * (photos taken with a default phone camera app without any text/address/GPS overlay).
 */
export function hasMeaningfulOcrOverlayText(
  rawText: string,
  parsed?: ParsedImageOcrResult | null
): boolean {
  const result = parsed ?? parseImageOcrText(rawText);
  if (result.hasCoordinates || result.hasAddress) {
    return true;
  }
  const norm = normalizeVietnameseText(rawText || '');
  if (!norm || norm.length < 4) return false;

  return /\b(lat|latitude|lon|long|longitude|lng|gps|vi do|kinh do|toa do|dia chi|duong|pho|quoc lo|tinh lo|phuong|xa|thi tran|dac khu|huyen|thi xa|thanh pho|khanh hoa|nha trang|cam ranh|ninh hoa|van ninh|dien khanh|cam lam|khanh vinh|khanh son|truong sa|phan rang|ninh thuan|viet nam|vietnam|geosnap|timestamp)\b/.test(
    norm
  );
}


/**
 * Reconcile OCR address + Reverse Geocoding address against the canonical
 * pre-01/07/2025 Khánh Hòa administrative catalog and the active dataset's
 * street list (never inventing a wrong district or guessing ambiguous wards).
 */
export function reconcileLocationForLookup(params: {
  ocrAddress?: OcrParsedAddress | null;
  reverseGeo?: ReverseGeocodeResult | null;
  datasetRecords?: ReadonlyArray<{
    districtCity: string;
    wardCommune: string;
    streetName: string;
  }>;
}): ReconciledLocationResult {
  const { ocrAddress, reverseGeo, datasetRecords = [] } = params;

  const hasOcr = Boolean(
    ocrAddress &&
      (ocrAddress.rawAddress ||
        ocrAddress.streetName ||
        ocrAddress.wardCommune ||
        ocrAddress.districtCity)
  );
  const hasGeo = Boolean(reverseGeo?.available);

  // Resolve Reverse Geocode components strictly against pre-01/07/2025 Khánh Hòa catalog
  let geoDistrict = '';
  let geoWard = '';
  let geoStreet = '';

  if (hasGeo && reverseGeo) {
    const geoFromDisplay = resolveKhanhHoaAddressFromText(reverseGeo.displayName || '');

    const directDist = reverseGeo.districtCity
      ? findKhanhHoaDistrictPre2025(reverseGeo.districtCity)?.name || ''
      : '';
    geoDistrict = directDist || geoFromDisplay.districtCity;

    const directWard = reverseGeo.wardCommune
      ? resolveCanonicalWardPre2025(reverseGeo.wardCommune, geoDistrict || undefined)
      : null;

    if (directWard) {
      geoWard = directWard.ward;
      if (!geoDistrict) geoDistrict = directWard.district;
    } else if (geoFromDisplay.wardCommune) {
      if (!geoDistrict || isWardInKhanhHoaDistrictPre2025(geoFromDisplay.wardCommune, geoDistrict)) {
        geoWard = geoFromDisplay.wardCommune;
        if (!geoDistrict) {
          geoDistrict =
            resolveCanonicalWardPre2025(geoFromDisplay.wardCommune)?.district || '';
        }
      }
    }

    geoStreet = reverseGeo.streetName ? cleanStreetCandidate(reverseGeo.streetName) : '';
  }

  // Resolve OCR components strictly against pre-01/07/2025 catalog
  let ocrDistrict = '';
  let ocrWard = '';
  let ocrStreet = '';

  if (hasOcr && ocrAddress) {
    ocrDistrict = ocrAddress.districtCity
      ? findKhanhHoaDistrictPre2025(ocrAddress.districtCity)?.name || ''
      : '';
    if (ocrAddress.wardCommune) {
      const resolvedOcrWard = resolveCanonicalWardPre2025(
        ocrAddress.wardCommune,
        ocrDistrict || undefined
      );
      if (resolvedOcrWard) {
        ocrWard = resolvedOcrWard.ward;
        if (!ocrDistrict) ocrDistrict = resolvedOcrWard.district;
      }
    }
    ocrStreet = ocrAddress.streetName ? cleanStreetCandidate(ocrAddress.streetName) : '';
  }

  // Merge District & Ward: prefer GPS reverse geocode when in Khánh Hòa, fill gaps from OCR
  let finalDistrict = geoDistrict || ocrDistrict;
  let finalWard = '';

  if (geoWard && (!finalDistrict || isWardInKhanhHoaDistrictPre2025(geoWard, finalDistrict))) {
    finalWard = geoWard;
  } else if (ocrWard && (!finalDistrict || isWardInKhanhHoaDistrictPre2025(ocrWard, finalDistrict))) {
    finalWard = ocrWard;
  }

  if (finalWard && !finalDistrict) {
    finalDistrict = resolveCanonicalWardPre2025(finalWard)?.district || '';
  }

  // Match street against active dataset records (e.g., "Le Duan" -> "Đường Lê Duẩn")
  // and infer ward ONLY when all dataset matches for that street in that district belong to 1 single canonical ward.
  const rawStreetCandidates = [geoStreet, ocrStreet].filter((s) => s.trim().length >= 2);
  let finalStreet = rawStreetCandidates[0] || '';

  if (rawStreetCandidates.length > 0 && datasetRecords.length > 0) {
    const scopedByDistrict = finalDistrict
      ? datasetRecords.filter((r) =>
          doesRecordMatchKhanhHoaDistrictPre2025(r, finalDistrict)
        )
      : datasetRecords;

    const scopedByWard =
      finalWard && scopedByDistrict.length > 0
        ? scopedByDistrict.filter((r) => {
            const q = stripAdminPrefix(finalWard);
            const c = stripAdminPrefix(r.wardCommune);
            return Boolean(q && c && (c === q || c.includes(q) || q.includes(c)));
          })
        : [];

    const searchPools =
      scopedByWard.length > 0
        ? [scopedByWard, scopedByDistrict]
        : [scopedByDistrict];

    let matchedRecords: Array<{
      districtCity: string;
      wardCommune: string;
      streetName: string;
    }> = [];
    let bestDatasetStreet = '';

    for (const candidate of rawStreetCandidates) {
      const candCore = stripAdminPrefix(cleanStreetCandidate(candidate));
      if (candCore.length < 2) continue;

      for (const pool of searchPools) {
        const exactHits = pool.filter((r) => {
          const recCore = stripAdminPrefix(r.streetName);
          return Boolean(recCore && recCore === candCore);
        });

        const hits =
          exactHits.length > 0
            ? exactHits
            : pool.filter((r) => {
                const recCore = stripAdminPrefix(r.streetName);
                return Boolean(
                  recCore &&
                    candCore.length >= 4 &&
                    (recCore.includes(candCore) || candCore.includes(recCore))
                );
              });

        if (hits.length > 0) {
          matchedRecords = hits;
          // Prefer exact core match or shortest canonical street label
          const sortedNames = Array.from(
            new Set(hits.map((h) => h.streetName.trim()).filter((s) => s && s !== '-'))
          ).sort((a, b) => a.length - b.length);
          bestDatasetStreet = sortedNames[0] || '';
          break;
        }
      }

      if (bestDatasetStreet) break;
    }

    if (bestDatasetStreet) {
      finalStreet = bestDatasetStreet;

      // If district is known but ward is still empty, auto-fill ward ONLY when unambiguous in dataset
      if (finalDistrict && !finalWard && matchedRecords.length > 0) {
        const uniqueCanonicalWards = new Set<string>();
        for (const rec of matchedRecords) {
          const resolved = resolveCanonicalWardPre2025(rec.wardCommune, finalDistrict);
          if (resolved) {
            uniqueCanonicalWards.add(resolved.ward);
          }
        }
        if (uniqueCanonicalWards.size === 1) {
          finalWard = Array.from(uniqueCanonicalWards)[0];
        }
      }
    }
  }

  const displayAddress =
    (hasOcr && ocrAddress?.rawAddress) ||
    (hasGeo && reverseGeo?.displayName) ||
    [finalStreet, finalWard, finalDistrict].filter(Boolean).join(', ');

  const sourceSummary: ReconciledLocationResult['sourceSummary'] =
    hasGeo && hasOcr
      ? 'gps_and_ocr'
      : hasGeo
      ? 'gps_only'
      : hasOcr
      ? 'ocr_only'
      : 'none';

  return {
    districtCity: finalDistrict,
    wardCommune: finalWard,
    streetName: finalStreet,
    displayAddress,
    sourceSummary,
    matchedCatalog: Boolean(finalDistrict || finalWard),
  };
}

/**
 * Full deterministic OCR text parser returning validated coordinates, confidence,
 * canonical Khánh Hòa pre-01/07/2025 address, and optional statutory land type.
 */
export function parseImageOcrText(rawText: string): ParsedImageOcrResult {
  const coordResult = extractCoordinatesFromOcrText(rawText);
  const address = extractAddressFromOcrText(rawText);
  const detectedLandType = detectStatutoryLandTypeFromText(rawText);

  const best = coordResult.best;
  const latitude = best?.latitude ?? null;
  const longitude = best?.longitude ?? null;
  const hasCoordinates = isValidCoordinatePair(latitude, longitude);
  const hasAddress = Boolean(
    address.rawAddress || address.streetName || address.wardCommune || address.districtCity
  );

  const singlePassReasons = hasCoordinates && best ? [...best.downgradeReasons] : [];
  const minDecimals =
    hasCoordinates && best ? Math.min(best.latDecimals, best.lonDecimals) : null;

  return {
    rawText: (rawText || '').trim(),
    latitude,
    longitude,
    coordinateFormat: best?.format ?? null,
    coordinateMatchedText: best?.matchedText ?? null,
    coordinateConfidence: hasCoordinates ? best?.confidence ?? null : null,
    coordinateConsensus: hasCoordinates ? 'single_pass_only' : 'none',
    coordinatePassCount: hasCoordinates ? 1 : 0,
    coordinateConflictMeters: null,
    coordinateReviewReasons: hasCoordinates
      ? [...singlePassReasons, 'Chỉ mới có 1 lần quét OCR nhận diện tọa độ (chưa có đối chiếu đồng thuận nhiều pass)']
      : [],
    coordinatePassCandidates:
      hasCoordinates && best
        ? [
            {
              passName: 'single_pass',
              latitude: best.latitude,
              longitude: best.longitude,
              confidence: best.confidence,
              matchedText: best.matchedText,
              downgradeReasons: [...best.downgradeReasons],
            },
          ]
        : [],
    coordinateHadCharSubstitution: hasCoordinates ? Boolean(best?.hadCharSubstitution) : false,
    coordinateHadWhitespaceRepair: hasCoordinates ? Boolean(best?.hadWhitespaceRepair) : false,
    coordinateHadLabelVariant: hasCoordinates ? Boolean(best?.hadLabelVariant) : false,
    coordinateMinDecimals: minDecimals,
    invalidCoordinateDetected: coordResult.invalidDetected && !hasCoordinates,
    address,
    detectedLandType,
    hasAddress,
    hasCoordinates,
  };
}

/**
 * Checks whether an OCR coordinate proposal achieved clean multi-pass consensus
 * (`confirmed_multi_pass` + `coordinateConfidence === 'high'` + zero downgrade flags).
 * Used for displaying OCR diagnostic status to the user before manual confirmation.
 */
export function isHighConfidenceOcrCoordinateProposal(
  parsed: ParsedImageOcrResult | null | undefined
): boolean {
  if (!parsed || !parsed.hasCoordinates) return false;
  if (!isValidCoordinatePair(parsed.latitude, parsed.longitude)) return false;
  if (parsed.coordinateConfidence !== 'high') return false;
  if (parsed.coordinateConsensus !== 'confirmed_multi_pass') return false;
  if (
    parsed.coordinateHadCharSubstitution ||
    parsed.coordinateHadWhitespaceRepair ||
    parsed.coordinateHadLabelVariant
  ) {
    return false;
  }
  if ((parsed.coordinateReviewReasons?.length ?? 0) > 0) return false;
  return true;
}

/**
 * Gate 2.2.2 Safety Policy (HIGH-01):
 * OCR-extracted coordinates from image pixels must NEVER be auto-applied into the main
 * lookup coordinate fields without explicit user confirmation ("Xác nhận sử dụng tọa độ OCR"),
 * even when the photo has no EXIF GPS, even when `coordinateConfidence === 'high'`, and even
 * when >= 2 or 3 OCR passes agree (`confirmed_multi_pass`), because correlated pixel degradation
 * on the same image crop can cause multiple OCR passes to agree on a misread digit.
 */
export function shouldAutoApplyOcrCoordinates(
  _parsed: ParsedImageOcrResult | null | undefined,
  _hasExifCoords: boolean
): boolean {
  return false;
}

