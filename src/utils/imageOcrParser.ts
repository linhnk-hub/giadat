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

/**
 * Fix common OCR character confusions inside numeric coordinate tokens
 * (e.g., O/o -> 0, l/I -> 1, decimal comma -> dot).
 */
function sanitizeNumericToken(raw: string): string {
  return raw
    .trim()
    .replace(/[OoQq]/g, '0')
    .replace(/[lI|]/g, '1')
    .replace(/,/g, '.')
    .replace(/\s+/g, '')
    .replace(/[^\d.+-]/g, '');
}

function parseStrictCoordNumber(raw: string): number | null {
  const cleaned = sanitizeNumericToken(raw);
  if (!/^[+-]?\d{1,3}(?:\.\d+)?$/.test(cleaned)) return null;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : null;
}

function countDecimalDigits(raw: string): number {
  const cleaned = sanitizeNumericToken(raw);
  const dotIdx = cleaned.indexOf('.');
  if (dotIdx < 0) return 0;
  return cleaned.length - dotIdx - 1;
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
): number | null {
  const deg = parseStrictCoordNumber(degRaw);
  const min = parseStrictCoordNumber(minRaw);
  const sec = secRaw !== undefined && secRaw.trim() !== '' ? parseStrictCoordNumber(secRaw) : 0;

  if (deg === null || min === null || sec === null) return null;
  if (min < 0 || min >= 60 || sec < 0 || sec >= 60) return null;

  const sign = deg < 0 ? -1 : 1;
  const absDeg = Math.abs(deg);
  const dec = sign * (absDeg + min / 60 + sec / 3600);
  return Number(applyHemisphere(dec, hemisphere).toFixed(6));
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
 * validation, GeoSnapCam formatting tolerance, confidence grading, and
 * false-positive rejection (phone numbers, dates, postal codes, telemetry).
 */
export function extractCoordinatesFromOcrText(rawText: string): {
  best: OcrCoordinateCandidate | null;
  invalidDetected: boolean;
} {
  if (!rawText || typeof rawText !== 'string') {
    return { best: null, invalidDetected: false };
  }

  const normalized = rawText
    .replace(/\r\n/g, '\n')
    .replace(/[–—]/g, '-')
    .replace(/[º˚◦]/g, '°')
    .replace(/[’′`´]/g, "'")
    .replace(/[”″]/g, '"')
    .replace(/''/g, '"')
    // Repair OCR space right after decimal dot inside long coordinate decimals (e.g. "12. 025678")
    .replace(/\b(\d{1,3})\.\s(\d{3,8})\b/g, '$1.$2');

  const candidates: OcrCoordinateCandidate[] = [];
  let invalidDetected = false;

  // 1. DMS / DDM coordinates — supports paired OR individually labeled (e.g. "Lat: 12°01'32"N Long: 108°55'05"E")
  // Also tolerates OCR reading degree symbol as 'o' or '*' ONLY when followed by minutes (')
  const dmsTokenCore =
    `(?:(?<![A-Za-z])([NSEW])\\s*)?(\\d{1,3})\\s*(?:°|(?=[\\d\\s]{1,4}')[o*])\\s*(\\d{1,2}(?:[.,]\\d+)?)\\s*'?(?:\\s*(\\d{1,2}(?:[.,]\\d+)?)\\s*"?)?\\s*(?:([NSEW])(?![A-Za-z]))?`;

  const dmsPairRegex = new RegExp(
    `(?:(?:\\blat(?:itude)?\\b|v[ĩi]\\s*[đd][ộo]|\\bgps\\b)\\s*[.:=\\-]?\\s*)?` +
      dmsTokenCore.replace(/\[NSEW\]/g, '[NS]') +
      `[\\s,;/|]+` +
      `(?:(?:\\b(?:lon(?:g(?:itude)?)?|lng)\\b|kinh\\s*[đd][ộo])\\s*[.:=\\-]?\\s*)?` +
      dmsTokenCore.replace(/\[NSEW\]/g, '[EW]'),
    'gi'
  );

  let m: RegExpExecArray | null;
  while ((m = dmsPairRegex.exec(normalized)) !== null) {
    const hemi1 = m[5] || m[1];
    const hemi2 = m[10] || m[6];
    const hasSeconds = Boolean(m[4] || m[9]);
    const val1 = dmsToDecimal(m[2], m[3], m[4], hemi1);
    const val2 = dmsToDecimal(m[7], m[8], m[9], hemi2);

    if (val1 !== null && val2 !== null) {
      if (isValidLatLon(val1, val2)) {
        const region = isInKhanhHoaOrVietnam(val1, val2);
        candidates.push({
          latitude: val1,
          longitude: val2,
          format: hasSeconds ? 'dms' : 'ddm',
          matchedText: m[0].trim(),
          confidenceScore: 98 + scoreCoordRegion(val1, val2),
          confidence: region !== 'world' || (Boolean(hemi1) && Boolean(hemi2)) ? 'high' : 'medium',
        });
      } else {
        invalidDetected = true;
      }
    } else {
      invalidDetected = true;
    }
  }

  // 2. Explicitly labeled LAT and LON (on same line or adjacent lines)
  // Supports: Lat / Lat. / Lat: / Latitude / Vĩ độ and Lon / Long / Long. / Lng / Longitude / Kinh độ
  const numPattern = '([+-]?[\\dOoQqIl|]{1,3}[.,][\\dOoQqIl|]{2,9})';
  const latLabelRegex = new RegExp(
    `(?:\\b(?:lat(?:itude)?|l[ạaâ]t)\\b|v[ĩi]\\s*[đd][ộo])\\s*[.:=\\-]?\\s*(?:(?<![A-Za-z])([NS])\\s*)?${numPattern}\\s*[°*]?\\s*(?:([NS])(?![A-Za-z]))?`,
    'gi'
  );
  const lonLabelRegex = new RegExp(
    `(?:\\b(?:lon(?:g(?:itude)?)?|lng)\\b|kinh\\s*[đd][ộo])\\s*[.:=\\-]?\\s*(?:(?<![A-Za-z])([EW])\\s*)?${numPattern}\\s*[°*]?\\s*(?:([EW])(?![A-Za-z]))?`,
    'gi'
  );

  const latMatches: Array<{
    value: number;
    decimals: number;
    index: number;
    raw: string;
    valid: boolean;
  }> = [];
  const lonMatches: Array<{
    value: number;
    decimals: number;
    index: number;
    raw: string;
    valid: boolean;
  }> = [];

  while ((m = latLabelRegex.exec(normalized)) !== null) {
    const parsed = parseStrictCoordNumber(m[2]);
    if (parsed !== null) {
      const val = Number(applyHemisphere(parsed, m[3] || m[1]).toFixed(6));
      const valid = Math.abs(val) <= 90 && val !== 0;
      latMatches.push({
        value: val,
        decimals: countDecimalDigits(m[2]),
        index: m.index,
        raw: m[0].trim(),
        valid,
      });
      if (!valid) invalidDetected = true;
    } else {
      invalidDetected = true;
    }
  }

  while ((m = lonLabelRegex.exec(normalized)) !== null) {
    const parsed = parseStrictCoordNumber(m[2]);
    if (parsed !== null) {
      const val = Number(applyHemisphere(parsed, m[3] || m[1]).toFixed(6));
      const valid = Math.abs(val) <= 180 && val !== 0;
      lonMatches.push({
        value: val,
        decimals: countDecimalDigits(m[2]),
        index: m.index,
        raw: m[0].trim(),
        valid,
      });
      if (!valid) invalidDetected = true;
    } else {
      invalidDetected = true;
    }
  }

  for (const latItem of latMatches) {
    if (!latItem.valid) continue;
    let bestLon: (typeof lonMatches)[number] | null = null;
    let bestDist = Infinity;
    for (const lonItem of lonMatches) {
      if (!lonItem.valid) continue;
      const dist = Math.abs(lonItem.index - latItem.index);
      if (dist <= 180 && dist < bestDist) {
        bestDist = dist;
        bestLon = lonItem;
      }
    }
    if (bestLon && isValidLatLon(latItem.value, bestLon.value)) {
      const region = isInKhanhHoaOrVietnam(latItem.value, bestLon.value);
      const highPrecision = latItem.decimals >= 4 && bestLon.decimals >= 4;
      candidates.push({
        latitude: latItem.value,
        longitude: bestLon.value,
        format: 'labeled_decimal',
        matchedText: `${latItem.raw} · ${bestLon.raw}`,
        confidenceScore: 102 + scoreCoordRegion(latItem.value, bestLon.value),
        confidence: region !== 'world' || highPrecision ? 'high' : 'medium',
      });
    }
  }

  // 2b. Explicitly labeled "GPS ..." / "Coordinates ..." decimal pair
  const gpsPairRegex = new RegExp(
    `(?:\\bgps\\b|\\bcoord(?:inate)?s?\\b|t[ọo]a\\s*[đd][ộo])\\s*[.:=\\-]?\\s*(?:(?<![A-Za-z])([NS])\\s*)?${numPattern}\\s*[°*]?\\s*(?:([NS])(?![A-Za-z]))?\\s*(?:[,;/|]|\\s+)\\s*(?:(?<![A-Za-z])([EW])\\s*)?${numPattern}\\s*[°*]?\\s*(?:([EW])(?![A-Za-z]))?`,
    'gi'
  );

  while ((m = gpsPairRegex.exec(normalized)) !== null) {
    const v1 = parseStrictCoordNumber(m[2]);
    const v2 = parseStrictCoordNumber(m[5]);
    if (v1 === null || v2 === null) continue;
    const hemi1 = m[3] || m[1];
    const hemi2 = m[6] || m[4];

    let lat = Number(applyHemisphere(v1, hemi1).toFixed(6));
    let lon = Number(applyHemisphere(v2, hemi2).toFixed(6));
    if (!hemi1 && !hemi2 && Math.abs(v1) > 90 && Math.abs(v1) <= 180 && Math.abs(v2) <= 90) {
      lat = Number(v2.toFixed(6));
      lon = Number(v1.toFixed(6));
    }

    if (isValidLatLon(lat, lon)) {
      const region = isInKhanhHoaOrVietnam(lat, lon);
      candidates.push({
        latitude: lat,
        longitude: lon,
        format: 'gps_labeled',
        matchedText: m[0].trim(),
        confidenceScore: 96 + scoreCoordRegion(lat, lon),
        confidence: region !== 'world' ? 'high' : 'medium',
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

    const v1 = parseStrictCoordNumber(m[2]);
    const v2 = parseStrictCoordNumber(m[5]);
    if (v1 === null || v2 === null) continue;

    const lat = Number(applyHemisphere(v1, hemi1).toFixed(6));
    const lon = Number(applyHemisphere(v2, hemi2).toFixed(6));
    if (isValidLatLon(lat, lon)) {
      const region = isInKhanhHoaOrVietnam(lat, lon);
      candidates.push({
        latitude: lat,
        longitude: lon,
        format: 'labeled_decimal',
        matchedText: m[0].trim(),
        confidenceScore: 92 + scoreCoordRegion(lat, lon),
        confidence: region !== 'world' || (Boolean(hemi1) && Boolean(hemi2)) ? 'high' : 'medium',
      });
    } else {
      invalidDetected = true;
    }
  }

  // 4. Unlabeled coordinate pairs: "12.345678, 108.123456" or swapped "108.123456, 12.345678"
  // Require at least 3 decimal digits on BOTH numbers to prevent false positives on areas/prices/dates.
  const pairRegex =
    /(?:^|[^\d.])([+-]?[\dOoQqIl|]{1,3}[.,][\dOoQqIl|]{3,9})\s*[°*]?\s*(?:[,;/|]|\s+)\s*([+-]?[\dOoQqIl|]{1,3}[.,][\dOoQqIl|]{3,9})\s*[°*]?(?=$|[^\d.])/gm;

  while ((m = pairRegex.exec(masked)) !== null) {
    const tail = masked.slice(m.index + m[0].length, m.index + m[0].length + 10).toLowerCase();
    if (/^\s*(m2|m²|ha|km|cm|mm|m\b|vnd|đ|%|kg|°[cf])/.test(tail)) continue;

    const v1 = parseStrictCoordNumber(m[1]);
    const v2 = parseStrictCoordNumber(m[2]);
    if (v1 === null || v2 === null) continue;

    const d1 = countDecimalDigits(m[1]);
    const d2 = countDecimalDigits(m[2]);

    // Case A: Standard LAT, LON
    if (Math.abs(v1) <= 90 && Math.abs(v2) <= 180) {
      const lat = Number(v1.toFixed(6));
      const lon = Number(v2.toFixed(6));
      if (isValidLatLon(lat, lon)) {
        const region = isInKhanhHoaOrVietnam(lat, lon);
        const confidence: OcrCoordinateConfidence =
          region !== 'world' && d1 >= 4 && d2 >= 4 ? 'medium' : 'low';
        candidates.push({
          latitude: lat,
          longitude: lon,
          format: 'pair_lat_lon',
          matchedText: m[0].trim(),
          confidenceScore: 80 + scoreCoordRegion(lat, lon) + (d1 >= 4 && d2 >= 4 ? 5 : 0),
          confidence,
        });
        continue;
      }
    }

    // Case B: Clearly swapped LON, LAT (first number is > 90 and <= 180, second is <= 90)
    if (Math.abs(v1) > 90 && Math.abs(v1) <= 180 && Math.abs(v2) <= 90) {
      const lat = Number(v2.toFixed(6));
      const lon = Number(v1.toFixed(6));
      if (isValidLatLon(lat, lon)) {
        const region = isInKhanhHoaOrVietnam(lat, lon);
        const confidence: OcrCoordinateConfidence =
          region !== 'world' && d1 >= 4 && d2 >= 4 ? 'medium' : 'low';
        candidates.push({
          latitude: lat,
          longitude: lon,
          format: 'pair_lon_lat',
          matchedText: m[0].trim(),
          confidenceScore: 76 + scoreCoordRegion(lat, lon) + (d1 >= 4 && d2 >= 4 ? 5 : 0),
          confidence,
        });
        continue;
      }
    }

    if (Math.abs(v1) > 90 || Math.abs(v2) > 180) {
      invalidDetected = true;
    }
  }

  if (candidates.length === 0) {
    return { best: null, invalidDetected };
  }

  candidates.sort((a, b) => b.confidenceScore - a.confidenceScore);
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
    // Remove inline labeled lat/lon/gps fragments
    .replace(
      /(?:\b(?:lat(?:itude)?|lon(?:g(?:itude)?)?|lng|gps)\b|v[ĩi]\s*[đd][ộo]|kinh\s*[đd][ộo])\s*[.:=\-]?\s*[+-]?[\dOoQqIl|]{1,3}[.,°][\d\s°'"NSEW.,+-]*/gi,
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

  const hasStructured = Boolean(
    resolved.streetName || resolved.wardCommune || resolved.districtCity || resolved.province
  );
  if (!hasStructured) return empty;

  return resolved;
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

  const latitude = coordResult.best?.latitude ?? null;
  const longitude = coordResult.best?.longitude ?? null;
  const hasCoordinates = isValidCoordinatePair(latitude, longitude);
  const hasAddress = Boolean(
    address.rawAddress || address.streetName || address.wardCommune || address.districtCity
  );

  return {
    rawText: (rawText || '').trim(),
    latitude,
    longitude,
    coordinateFormat: coordResult.best?.format ?? null,
    coordinateMatchedText: coordResult.best?.matchedText ?? null,
    coordinateConfidence: hasCoordinates ? coordResult.best?.confidence ?? null : null,
    invalidCoordinateDetected: coordResult.invalidDetected && !hasCoordinates,
    address,
    detectedLandType,
    hasAddress,
    hasCoordinates,
  };
}
