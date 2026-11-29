import { isValidCoordinatePair, normalizeVietnameseText } from './formatters';
import {
  KHANH_HOA_GEO_BOUNDS,
  parseVietnameseAddressText,
} from './geoLookup';
import {
  findKhanhHoaDistrictPre2025,
  KHANH_HOA_ADMIN_UNITS_PRE_2025,
  resolveCanonicalWardPre2025,
} from '../constants/khanhHoaAdminUnitsPre2025';

export interface OcrCoordinateCandidate {
  latitude: number;
  longitude: number;
  format: 'labeled_decimal' | 'dms' | 'ddm' | 'pair_lat_lon' | 'pair_lon_lat';
  matchedText: string;
  confidenceScore: number;
}

export interface OcrParsedAddress {
  rawAddress: string;
  streetName: string;
  wardCommune: string;
  districtCity: string;
  province: string;
}

export interface ParsedImageOcrResult {
  rawText: string;
  latitude: number | null;
  longitude: number | null;
  coordinateFormat: OcrCoordinateCandidate['format'] | null;
  coordinateMatchedText: string | null;
  invalidCoordinateDetected: boolean;
  address: OcrParsedAddress;
  hasAddress: boolean;
  hasCoordinates: boolean;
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
    .replace(/[^\d.+-]/g, '');
}

function parseStrictCoordNumber(raw: string): number | null {
  const cleaned = sanitizeNumericToken(raw);
  if (!/^[+-]?\d{1,3}(?:\.\d+)?$/.test(cleaned)) return null;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : null;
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
 * currency amounts, IP addresses) from a text copy before scanning for
 * unlabeled coordinate pairs so they are never misread as GPS coordinates.
 */
function maskNonCoordinateNoise(text: string): string {
  return text
    // Dates like 28/11/2026, 2026-11-28, 28.11.2025, 01.07.2025
    .replace(/\b\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}\b/g, ' ')
    .replace(/\b\d{4}[\/\-.]\d{1,2}[\/\-.]\d{1,2}\b/g, ' ')
    // Times like 14:30:25 or 09:15
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, ' ')
    // IP addresses like 192.168.1.1
    .replace(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g, ' ')
    // Vietnamese phone numbers (+84..., 0905..., 0258.381.2345, 090 123 4567)
    .replace(/(?:\+84|84|0)\d(?:[\s.\-]?\d){7,9}\b/g, ' ')
    // Multi-dot thousand-separated numbers like 1.250.000 or 12.500.000
    .replace(/\b\d{1,3}(?:[.,]\d{3}){2,}\b/g, ' ');
}

/**
 * Extract GPS coordinates (LAT, LON) from OCR text with strict WGS84 range
 * validation and false-positive rejection (phone numbers, dates, prices, etc.).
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
    .replace(/[º˚]/g, '°')
    .replace(/[’′`´]/g, "'")
    .replace(/[”″]/g, '"')
    .replace(/''/g, '"');

  const candidates: OcrCoordinateCandidate[] = [];
  let invalidDetected = false;

  // 1. DMS / DDM coordinates: e.g. 12°20'45.6"N, 108°55'12.3"E or N 12°20'45" E 108°55'12"
  const dmsRegex =
    /(?:(?<![A-Za-z])([NS])\s+)?(\d{1,3})\s*[°]\s*(\d{1,2}(?:[.,]\d+)?)\s*[']?(?:\s*(\d{1,2}(?:[.,]\d+)?)\s*["]?)?\s*(?:([NS])(?![A-Za-z]))?[\s,;/]+(?:(?<![A-Za-z])([EW])\s+)?(\d{1,3})\s*[°]\s*(\d{1,2}(?:[.,]\d+)?)\s*[']?(?:\s*(\d{1,2}(?:[.,]\d+)?)\s*["]?)?\s*(?:([EW])(?![A-Za-z]))?/gi;

  let m: RegExpExecArray | null;
  while ((m = dmsRegex.exec(normalized)) !== null) {
    const hemi1 = m[5] || m[1];
    const hemi2 = m[10] || m[6];
    const hasSeconds = Boolean(m[4] || m[9]);
    const val1 = dmsToDecimal(m[2], m[3], m[4], hemi1);
    const val2 = dmsToDecimal(m[7], m[8], m[9], hemi2);

    if (val1 !== null && val2 !== null) {
      if (isValidLatLon(val1, val2)) {
        candidates.push({
          latitude: val1,
          longitude: val2,
          format: hasSeconds ? 'dms' : 'ddm',
          matchedText: m[0].trim(),
          confidenceScore: 95 + scoreCoordRegion(val1, val2),
        });
      } else {
        invalidDetected = true;
      }
    } else {
      invalidDetected = true;
    }
  }

  // 2. Explicitly labeled LAT and LON (on same line or adjacent lines)
  // Supports: Lat / Latitude / Vĩ độ and Lon / Long / Lng / Longitude / Kinh độ
  const numPattern = '([+-]?[\\dOoQqIl|]{1,3}[.,][\\dOoQqIl|]{2,9})';
  const latLabelRegex = new RegExp(
    `(?:\\blat(?:itude)?\\b|v[ĩi]\\s*[đd][ộo])\\s*[:=\\-]?\\s*(?:(?<![A-Za-z])([NS])\\s+)?${numPattern}\\s*°?\\s*(?:([NS])(?![A-Za-z]))?`,
    'gi'
  );
  const lonLabelRegex = new RegExp(
    `(?:\\b(?:lon(?:g(?:itude)?)?|lng)\\b|kinh\\s*[đd][ộo])\\s*[:=\\-]?\\s*(?:(?<![A-Za-z])([EW])\\s+)?${numPattern}\\s*°?\\s*(?:([EW])(?![A-Za-z]))?`,
    'gi'
  );

  const latMatches: Array<{ value: number; index: number; raw: string; valid: boolean }> = [];
  const lonMatches: Array<{ value: number; index: number; raw: string; valid: boolean }> = [];

  while ((m = latLabelRegex.exec(normalized)) !== null) {
    const parsed = parseStrictCoordNumber(m[2]);
    if (parsed !== null) {
      const val = Number(applyHemisphere(parsed, m[3] || m[1]).toFixed(6));
      const valid = Math.abs(val) <= 90 && val !== 0;
      latMatches.push({ value: val, index: m.index, raw: m[0].trim(), valid });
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
      lonMatches.push({ value: val, index: m.index, raw: m[0].trim(), valid });
      if (!valid) invalidDetected = true;
    } else {
      invalidDetected = true;
    }
  }

  for (const latItem of latMatches) {
    if (!latItem.valid) continue;
    // Pair with the closest valid lon within 160 characters
    let bestLon: (typeof lonMatches)[number] | null = null;
    let bestDist = Infinity;
    for (const lonItem of lonMatches) {
      if (!lonItem.valid) continue;
      const dist = Math.abs(lonItem.index - latItem.index);
      if (dist <= 160 && dist < bestDist) {
        bestDist = dist;
        bestLon = lonItem;
      }
    }
    if (bestLon && isValidLatLon(latItem.value, bestLon.value)) {
      candidates.push({
        latitude: latItem.value,
        longitude: bestLon.value,
        format: 'labeled_decimal',
        matchedText: `${latItem.raw} · ${bestLon.raw}`,
        confidenceScore: 100 + scoreCoordRegion(latItem.value, bestLon.value),
      });
    }
  }

  // 3. Decimal coordinates with N/S and E/W indicators without Lat/Lon keyword
  // e.g. "12.238791° N, 109.196749° E" or "12.238791N 109.196749E"
  const hemiDecimalRegex = new RegExp(
    `(?:(?<![A-Za-z])([NS])\\s+)?${numPattern}\\s*°?\\s*(?:([NS])(?![A-Za-z]))?[\\s,;/]+(?:(?<![A-Za-z])([EW])\\s+)?${numPattern}\\s*°?\\s*(?:([EW])(?![A-Za-z]))?`,
    'gi'
  );
  const masked = maskNonCoordinateNoise(normalized);
  while ((m = hemiDecimalRegex.exec(masked)) !== null) {
    const hemi1 = m[3] || m[1];
    const hemi2 = m[6] || m[4];
    if (!hemi1 && !hemi2) continue; // Handled in unlabeled pair pass with stricter decimal guard

    const v1 = parseStrictCoordNumber(m[2]);
    const v2 = parseStrictCoordNumber(m[5]);
    if (v1 === null || v2 === null) continue;

    const lat = Number(applyHemisphere(v1, hemi1).toFixed(6));
    const lon = Number(applyHemisphere(v2, hemi2).toFixed(6));
    if (isValidLatLon(lat, lon)) {
      candidates.push({
        latitude: lat,
        longitude: lon,
        format: 'labeled_decimal',
        matchedText: m[0].trim(),
        confidenceScore: 92 + scoreCoordRegion(lat, lon),
      });
    } else {
      invalidDetected = true;
    }
  }

  // 4. Unlabeled coordinate pairs: "12.345678, 108.123456" or swapped "108.123456, 12.345678"
  // Require at least 3 decimal digits on BOTH numbers to prevent false positives on areas/prices/versions.
  const pairRegex =
    /(?:^|[^\d.])([+-]?[\dOoQqIl|]{1,3}[.,][\dOoQqIl|]{3,9})\s*°?\s*(?:[,;/]|\s+)\s*([+-]?[\dOoQqIl|]{1,3}[.,][\dOoQqIl|]{3,9})\s*°?(?=$|[^\d.])/gm;

  while ((m = pairRegex.exec(masked)) !== null) {
    // Reject if immediately followed by unit markers like m2, km, vnd, %
    const tail = masked.slice(m.index + m[0].length, m.index + m[0].length + 8).toLowerCase();
    if (/^\s*(m2|m²|ha|km|cm|mm|vnd|đ|%|kg)/.test(tail)) continue;

    const v1 = parseStrictCoordNumber(m[1]);
    const v2 = parseStrictCoordNumber(m[2]);
    if (v1 === null || v2 === null) continue;

    // Case A: Standard LAT, LON
    if (Math.abs(v1) <= 90 && Math.abs(v2) <= 180) {
      // Check if it looks like swapped Vietnam LON, LAT (e.g., 108.918234, 12.025123 won't enter here because |108.9| > 90)
      const lat = Number(v1.toFixed(6));
      const lon = Number(v2.toFixed(6));
      if (isValidLatLon(lat, lon)) {
        candidates.push({
          latitude: lat,
          longitude: lon,
          format: 'pair_lat_lon',
          matchedText: m[0].trim(),
          confidenceScore: 80 + scoreCoordRegion(lat, lon),
        });
        continue;
      }
    }

    // Case B: Clearly swapped LON, LAT (first number is > 90 and <= 180, second is <= 90)
    if (Math.abs(v1) > 90 && Math.abs(v1) <= 180 && Math.abs(v2) <= 90) {
      const lat = Number(v2.toFixed(6));
      const lon = Number(v1.toFixed(6));
      if (isValidLatLon(lat, lon)) {
        candidates.push({
          latitude: lat,
          longitude: lon,
          format: 'pair_lon_lat',
          matchedText: m[0].trim(),
          confidenceScore: 76 + scoreCoordRegion(lat, lon),
        });
        continue;
      }
    }

    // Clearly out-of-range coordinate-like pair (e.g. "120.45678, 210.98765")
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

function isTelemetryOrNoiseLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length < 3) return true;

  const norm = normalizeVietnameseText(trimmed);

  // Purely numeric / punctuation / coordinate / date / time lines
  if (/^[\d\s.,:;\/\-+°'"()NSEW]+$/i.test(trimmed)) return true;

  // Common camera watermark metadata lines
  if (
    /^(lat|latitude|lon|long|longitude|lng|gps|vi do|kinh do|altitude|alt|do cao|accuracy|sai so|speed|toc do|heading|azimuth|bearing|compass|time|date|ngay|gio|gmt|utc|weather|nhiet do|humidity|wind)\b/.test(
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
    // Remove inline labeled lat/lon fragments
    .replace(
      /(?:\b(?:lat(?:itude)?|lon(?:g(?:itude)?)?|lng|gps)\b|v[ĩi]\s*[đd][ộo]|kinh\s*[đd][ộo])\s*[:=\-]?\s*[+-]?[\dOoQqIl|]{1,3}[.,°][\d\s°'"NSEW.,+-]*/gi,
      ' '
    )
    // Remove inline decimal coordinate pairs
    .replace(
      /[+-]?\d{1,3}\.\d{3,9}\s*°?\s*[NS]?\s*[,;/\s]+\s*[+-]?\d{1,3}\.\d{3,9}\s*°?\s*[EW]?/gi,
      ' '
    )
    // Remove trailing timestamps
    .replace(/\b\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?\b/g, ' ')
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
  if (/\b(duong|pho|dai lo|quoc lo|tinh lo|ql\s*\d|tl\s*\d|hem|ngo|thon|to\s+\d|khu pho)\b/.test(norm)) {
    score += 3;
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

  // Comma-separated address structure bonus
  if (line.includes(',')) score += 1;

  return score;
}

/**
 * Extract Vietnamese address components from raw OCR text, mapping detected
 * Khánh Hòa districts and wards to their canonical pre-01/07/2025 names.
 */
export function extractAddressFromOcrText(rawText: string): OcrParsedAddress {
  const empty: OcrParsedAddress = {
    rawAddress: '',
    streetName: '',
    wardCommune: '',
    districtCity: '',
    province: '',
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

  // Keep up to 3 contiguous/top address lines in original reading order
  const bestIdx = scoredLines.reduce((best, cur) => (cur.score > best.score ? cur : best), scoredLines[0]).idx;
  const selectedLines = scoredLines
    .filter((item) => Math.abs(item.idx - bestIdx) <= 2)
    .sort((a, b) => a.idx - b.idx)
    .map((item) => item.line);

  const combinedAddress = selectedLines.join(', ');
  const parsed = parseVietnameseAddressText(combinedAddress);

  // Enhance district/ward detection by scanning full combinedAddress against canonical pre-01/07/2025 Khánh Hòa list
  let canonicalDistrict = parsed.districtCity
    ? findKhanhHoaDistrictPre2025(parsed.districtCity)?.name || ''
    : '';
  let canonicalWard = '';

  const combinedNorm = normalizeVietnameseText(combinedAddress);

  if (!canonicalDistrict) {
    for (const dist of KHANH_HOA_ADMIN_UNITS_PRE_2025) {
      const distNorm = normalizeVietnameseText(dist.name);
      const distCore = distNorm.replace(/\b(thanh pho|thi xa|huyen)\b/g, '').trim();
      if (combinedNorm.includes(distNorm) || (distCore && combinedNorm.includes(distCore))) {
        canonicalDistrict = dist.name;
        break;
      }
    }
  }

  if (parsed.wardCommune) {
    const resolvedWard = resolveCanonicalWardPre2025(parsed.wardCommune, canonicalDistrict);
    if (resolvedWard) {
      canonicalWard = resolvedWard.ward;
      if (!canonicalDistrict) canonicalDistrict = resolvedWard.district;
    }
  }

  if (!canonicalWard) {
    const searchDistricts = canonicalDistrict
      ? KHANH_HOA_ADMIN_UNITS_PRE_2025.filter((d) => d.name === canonicalDistrict)
      : KHANH_HOA_ADMIN_UNITS_PRE_2025;

    // 1. Exact full ward name match (e.g. "phuong loc tho", "thi tran to hap", "xa son binh")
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

    // 2. Fallback: core ward name match when district is already known
    if (!canonicalWard && canonicalDistrict) {
      for (const dist of searchDistricts) {
        for (const ward of dist.wards) {
          const core = normalizeVietnameseText(ward)
            .replace(/\b(phuong|xa|thi tran)\b/g, '')
            .trim();
          if (core.length >= 4 && combinedNorm.includes(core)) {
            canonicalWard = ward;
            break;
          }
        }
        if (canonicalWard) break;
      }
    }
  }

  const finalDistrict = canonicalDistrict || parsed.districtCity;
  const finalWard = canonicalWard || parsed.wardCommune;

  // Avoid putting a district/ward name into streetName if it was picked up as fallback
  let finalStreet = parsed.streetName;
  if (finalStreet) {
    const streetNorm = normalizeVietnameseText(finalStreet);
    const matchesDistrict =
      finalDistrict &&
      normalizeVietnameseText(finalDistrict).includes(streetNorm);
    const matchesWard =
      finalWard &&
      normalizeVietnameseText(finalWard).includes(streetNorm);
    if (matchesDistrict || matchesWard) {
      finalStreet = '';
    }
  }

  const hasStructured = Boolean(finalStreet || finalWard || finalDistrict);
  if (!hasStructured) return empty;

  return {
    rawAddress: combinedAddress,
    streetName: finalStreet,
    wardCommune: finalWard,
    districtCity: finalDistrict,
    province: parsed.province || (combinedNorm.includes('khanh hoa') ? 'Khánh Hòa' : ''),
  };
}

/**
 * Full deterministic OCR text parser returning validated coordinates and Vietnamese address.
 */
export function parseImageOcrText(rawText: string): ParsedImageOcrResult {
  const coordResult = extractCoordinatesFromOcrText(rawText);
  const address = extractAddressFromOcrText(rawText);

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
    invalidCoordinateDetected: coordResult.invalidDetected && !hasCoordinates,
    address,
    hasAddress,
    hasCoordinates,
  };
}
