import { normalizeVietnameseText } from '../utils/formatters';

export type KhanhHoaDistrictType = 'Thành phố' | 'Thị xã' | 'Huyện';

export interface KhanhHoaDistrictPre2025 {
  readonly name: string;
  readonly type: KhanhHoaDistrictType;
  readonly wards: readonly string[];
}

/**
 * Danh mục đơn vị hành chính tỉnh Khánh Hòa trước thời điểm 01/07/2025
 * (cập nhật đầy đủ theo Nghị quyết số 1196/NQ-UBTVQH15 ngày 28/09/2024 của
 * Ủy ban Thường vụ Quốc hội, có hiệu lực từ 01/11/2024 đến hết 30/06/2025).
 *
 * Tổng cộng: 09 đơn vị hành chính cấp huyện (02 thành phố, 01 thị xã, 06 huyện)
 * và 132 đơn vị hành chính cấp xã (30 phường, 06 thị trấn, 96 xã).
 * Giữ nguyên tên địa danh và cấp hành chính lịch sử trước 01/07/2025.
 */
export const KHANH_HOA_ADMIN_UNITS_PRE_2025: readonly KhanhHoaDistrictPre2025[] = [
  {
    name: 'Thành phố Nha Trang',
    type: 'Thành phố',
    // 22 ĐVHC cấp xã: 14 phường, 08 xã
    wards: [
      'Phường Lộc Thọ',
      'Phường Ngọc Hiệp',
      'Phường Phước Hải',
      'Phường Phước Hòa',
      'Phường Phước Long',
      'Phường Phương Sài',
      'Phường Tân Tiến',
      'Phường Vạn Thạnh',
      'Phường Vĩnh Hải',
      'Phường Vĩnh Hòa',
      'Phường Vĩnh Nguyên',
      'Phường Vĩnh Phước',
      'Phường Vĩnh Thọ',
      'Phường Vĩnh Trường',
      'Xã Phước Đồng',
      'Xã Vĩnh Hiệp',
      'Xã Vĩnh Lương',
      'Xã Vĩnh Ngọc',
      'Xã Vĩnh Phương',
      'Xã Vĩnh Thái',
      'Xã Vĩnh Thạnh',
      'Xã Vĩnh Trung',
    ],
  },
  {
    name: 'Thành phố Cam Ranh',
    type: 'Thành phố',
    // 15 ĐVHC cấp xã: 09 phường, 06 xã
    wards: [
      'Phường Ba Ngòi',
      'Phường Cam Linh',
      'Phường Cam Lộc',
      'Phường Cam Lợi',
      'Phường Cam Nghĩa',
      'Phường Cam Phú',
      'Phường Cam Phúc Bắc',
      'Phường Cam Phúc Nam',
      'Phường Cam Thuận',
      'Xã Cam Bình',
      'Xã Cam Lập',
      'Xã Cam Phước Đông',
      'Xã Cam Thành Nam',
      'Xã Cam Thịnh Đông',
      'Xã Cam Thịnh Tây',
    ],
  },
  {
    name: 'Thị xã Ninh Hòa',
    type: 'Thị xã',
    // 26 ĐVHC cấp xã: 07 phường, 19 xã
    wards: [
      'Phường Ninh Đa',
      'Phường Ninh Diêm',
      'Phường Ninh Giang',
      'Phường Ninh Hà',
      'Phường Ninh Hải',
      'Phường Ninh Hiệp',
      'Phường Ninh Thủy',
      'Xã Ninh An',
      'Xã Ninh Bình',
      'Xã Ninh Đông',
      'Xã Ninh Hưng',
      'Xã Ninh Ích',
      'Xã Ninh Lộc',
      'Xã Ninh Phú',
      'Xã Ninh Phụng',
      'Xã Ninh Phước',
      'Xã Ninh Quang',
      'Xã Ninh Sim',
      'Xã Ninh Sơn',
      'Xã Ninh Tân',
      'Xã Ninh Tây',
      'Xã Ninh Thân',
      'Xã Ninh Thọ',
      'Xã Ninh Thượng',
      'Xã Ninh Trung',
      'Xã Ninh Xuân',
    ],
  },
  {
    name: 'Huyện Cam Lâm',
    type: 'Huyện',
    // 14 ĐVHC cấp xã: 01 thị trấn, 13 xã
    wards: [
      'Thị trấn Cam Đức',
      'Xã Cam An Bắc',
      'Xã Cam An Nam',
      'Xã Cam Hải Đông',
      'Xã Cam Hải Tây',
      'Xã Cam Hiệp Bắc',
      'Xã Cam Hiệp Nam',
      'Xã Cam Hòa',
      'Xã Cam Phước Tây',
      'Xã Cam Tân',
      'Xã Cam Thành Bắc',
      'Xã Sơn Tân',
      'Xã Suối Cát',
      'Xã Suối Tân',
    ],
  },
  {
    name: 'Huyện Diên Khánh',
    type: 'Huyện',
    // 17 ĐVHC cấp xã: 01 thị trấn, 16 xã
    wards: [
      'Thị trấn Diên Khánh',
      'Xã Bình Lộc',
      'Xã Diên An',
      'Xã Diên Điền',
      'Xã Diên Hòa',
      'Xã Diên Lạc',
      'Xã Diên Lâm',
      'Xã Diên Phú',
      'Xã Diên Phước',
      'Xã Diên Sơn',
      'Xã Diên Tân',
      'Xã Diên Thạnh',
      'Xã Diên Thọ',
      'Xã Diên Toàn',
      'Xã Suối Hiệp',
      'Xã Suối Tiên',
      'Xã Xuân Đồng',
    ],
  },
  {
    name: 'Huyện Khánh Sơn',
    type: 'Huyện',
    // 08 ĐVHC cấp xã: 01 thị trấn, 07 xã
    wards: [
      'Thị trấn Tô Hạp',
      'Xã Ba Cụm Bắc',
      'Xã Ba Cụm Nam',
      'Xã Sơn Bình',
      'Xã Sơn Hiệp',
      'Xã Sơn Lâm',
      'Xã Sơn Trung',
      'Xã Thành Sơn',
    ],
  },
  {
    name: 'Huyện Khánh Vĩnh',
    type: 'Huyện',
    // 14 ĐVHC cấp xã: 01 thị trấn, 13 xã
    wards: [
      'Thị trấn Khánh Vĩnh',
      'Xã Cầu Bà',
      'Xã Giang Ly',
      'Xã Khánh Bình',
      'Xã Khánh Đông',
      'Xã Khánh Hiệp',
      'Xã Khánh Nam',
      'Xã Khánh Phú',
      'Xã Khánh Thành',
      'Xã Khánh Thượng',
      'Xã Khánh Trung',
      'Xã Liên Sang',
      'Xã Sơn Thái',
      'Xã Sông Cầu',
    ],
  },
  {
    name: 'Huyện Trường Sa',
    type: 'Huyện',
    // 03 ĐVHC cấp xã: 01 thị trấn, 02 xã
    wards: [
      'Thị trấn Trường Sa',
      'Xã Sinh Tồn',
      'Xã Song Tử Tây',
    ],
  },
  {
    name: 'Huyện Vạn Ninh',
    type: 'Huyện',
    // 13 ĐVHC cấp xã: 01 thị trấn, 12 xã
    wards: [
      'Thị trấn Vạn Giã',
      'Xã Đại Lãnh',
      'Xã Vạn Bình',
      'Xã Vạn Hưng',
      'Xã Vạn Khánh',
      'Xã Vạn Long',
      'Xã Vạn Lương',
      'Xã Vạn Phú',
      'Xã Vạn Phước',
      'Xã Vạn Thạnh',
      'Xã Vạn Thắng',
      'Xã Vạn Thọ',
      'Xã Xuân Sơn',
    ],
  },
] as const;

export const KHANH_HOA_DISTRICT_OPTIONS_PRE_2025: readonly string[] =
  KHANH_HOA_ADMIN_UNITS_PRE_2025.map((d) => d.name);

export const KHANH_HOA_ALL_WARD_OPTIONS_PRE_2025: readonly string[] =
  KHANH_HOA_ADMIN_UNITS_PRE_2025.flatMap((d) => [...d.wards]).sort((a, b) =>
    a.localeCompare(b, 'vi')
  );

function normalizeExactAdmin(value: string): string {
  return normalizeVietnameseText(value)
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeDistrictCore(value: string): string {
  return normalizeExactAdmin(value)
    .replace(/\b(thanh pho|thi xa|huyen|quan|tinh|tp|tx)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeWardCore(value: string): string {
  return normalizeExactAdmin(value)
    .replace(/\b(phuong|xa|thi tran|tt|p)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Find the canonical pre-01/07/2025 district entry matching an input string
 * (handles full names like "Thành phố Nha Trang" and variants like "TP. Nha Trang", "Nha Trang").
 */
export function findKhanhHoaDistrictPre2025(
  districtInput: string
): KhanhHoaDistrictPre2025 | null {
  const exact = normalizeExactAdmin(districtInput);
  if (!exact) return null;

  for (const district of KHANH_HOA_ADMIN_UNITS_PRE_2025) {
    if (normalizeExactAdmin(district.name) === exact) {
      return district;
    }
  }

  const core = normalizeDistrictCore(districtInput);
  if (!core) return null;

  for (const district of KHANH_HOA_ADMIN_UNITS_PRE_2025) {
    const distCore = normalizeDistrictCore(district.name);
    if (distCore === core) {
      return district;
    }
  }

  return null;
}

/**
 * Return the full official pre-01/07/2025 ward/commune/township list for a selected district.
 * When no district is selected, returns all 132 commune-level units of Khánh Hòa.
 */
export function getKhanhHoaWardsForDistrictPre2025(districtInput: string): string[] {
  const trimmed = districtInput.trim();
  if (!trimmed) {
    return [...KHANH_HOA_ALL_WARD_OPTIONS_PRE_2025];
  }
  const matched = findKhanhHoaDistrictPre2025(trimmed);
  if (!matched) {
    return [];
  }
  return [...matched.wards];
}

/**
 * Resolve a ward/commune/township string to its canonical pre-01/07/2025 name
 * (optionally constrained to a selected district).
 * Supports compound parenthetical ward strings from Excel sheets such as:
 * - "TT. Tô Hạp (Xã Khánh Sơn)" -> "Thị trấn Tô Hạp"
 * - "P. Lộc Thọ (Phường Nha Trang)" -> "Phường Lộc Thọ"
 * - "P. Nha Trang (cũ Lộc Thọ)" -> "Phường Lộc Thọ"
 */
export function resolveCanonicalWardPre2025(
  wardInput: string,
  districtInput?: string
): { district: string; ward: string } | null {
  const exactWard = normalizeExactAdmin(wardInput);
  if (!exactWard) return null;

  const scopedDistricts = districtInput?.trim()
    ? (() => {
        const d = findKhanhHoaDistrictPre2025(districtInput);
        return d ? [d] : KHANH_HOA_ADMIN_UNITS_PRE_2025;
      })()
    : KHANH_HOA_ADMIN_UNITS_PRE_2025;

  const matchSingleCandidate = (candidateRaw: string): { district: string; ward: string } | null => {
    const exactCand = normalizeExactAdmin(candidateRaw);
    if (!exactCand) return null;

    // 1. Exact full normalized match (preserves Phường vs Xã vs Thị trấn distinction,
    // e.g. "Phường Vạn Thạnh" in Nha Trang vs "Xã Vạn Thạnh" in Vạn Ninh).
    for (const d of scopedDistricts) {
      for (const w of d.wards) {
        if (normalizeExactAdmin(w) === exactCand) {
          return { district: d.name, ward: w };
        }
      }
    }

    // 2. Core name match only when unambiguous within the scoped districts.
    const coreCand = normalizeWardCore(candidateRaw);
    if (!coreCand) return null;

    const matches: Array<{ district: string; ward: string }> = [];
    for (const d of scopedDistricts) {
      for (const w of d.wards) {
        if (normalizeWardCore(w) === coreCand) {
          matches.push({ district: d.name, ward: w });
        }
      }
    }

    if (matches.length === 1) {
      return matches[0];
    }
    return null;
  };

  const direct = matchSingleCandidate(wardInput);
  if (direct) return direct;

  // 3. If input has parenthetical annotation like "TT. Tô Hạp (Xã Khánh Sơn)" or "P. Nha Trang (cũ Lộc Thọ)",
  // try matching the outer part first, then the inner part stripped of legacy qualifiers ("cũ", "mới", "địa bàn cũ").
  const parenMatch = wardInput.match(/^([^(]+)\(([^)]+)\)/);
  if (parenMatch) {
    const outerPart = parenMatch[1].trim();
    const innerPart = parenMatch[2]
      .replace(/^(?:cũ|cu|mới|moi|địa bàn cũ|dia ban cu|địa giới mới|dia gioi moi)\s*[:.-]?\s*/i, '')
      .trim();

    if (outerPart) {
      const outerMatch = matchSingleCandidate(outerPart);
      if (outerMatch) return outerMatch;
    }
    if (innerPart) {
      const innerMatch = matchSingleCandidate(innerPart);
      if (innerMatch) return innerMatch;
    }
  }

  return null;
}

/**
 * Check if a ward/commune belongs to a given canonical district (pre-01/07/2025).
 */
export function isWardInKhanhHoaDistrictPre2025(
  wardInput: string,
  districtInput: string
): boolean {
  const district = findKhanhHoaDistrictPre2025(districtInput);
  if (!district) return false;

  const exactWard = normalizeExactAdmin(wardInput);
  if (!exactWard) return false;

  if (district.wards.some((w) => normalizeExactAdmin(w) === exactWard)) {
    return true;
  }

  const resolved = resolveCanonicalWardPre2025(wardInput, district.name);
  if (resolved && resolved.district === district.name) {
    return true;
  }

  // Support compound ward labels in source tables like "TT Tô Hạp / Ba Cụm Bắc" or "Xã Vĩnh Hiệp / Vĩnh Ngọc (Phường Nam Nha Trang)"
  const strippedParen = wardInput.replace(/\s*\([^)]*\)\s*/g, ' ').trim();
  const segments = strippedParen
    .split(/[\/,;]+/)
    .map((s) => normalizeWardCore(s))
    .filter((s) => s.length >= 3);

  if (segments.length === 0) return false;

  const districtWardCores = new Set(district.wards.map((w) => normalizeWardCore(w)));
  return segments.some((seg) => districtWardCores.has(seg));
}

/**
 * Determine whether a land price record belongs to a selected Khánh Hòa district.
 * Checks direct districtCity match first, then falls back to matching the record's
 * wardCommune against the canonical wards of that district (handling sub-area labels
 * such as "Địa bàn Tô Hạp (cũ)" or "Đường liên xã").
 */
export function doesRecordMatchKhanhHoaDistrictPre2025(
  record: { districtCity: string; wardCommune: string },
  districtInput: string
): boolean {
  const selectedDistrict = findKhanhHoaDistrictPre2025(districtInput);
  if (!selectedDistrict) {
    const qCore = normalizeDistrictCore(districtInput);
    const rCore = normalizeDistrictCore(record.districtCity);
    return Boolean(qCore && rCore && (rCore === qCore || rCore.includes(qCore) || qCore.includes(rCore)));
  }

  const selectedCore = normalizeDistrictCore(selectedDistrict.name);
  const recDistCore = normalizeDistrictCore(record.districtCity);

  // Direct district match (e.g. "Huyện Khánh Sơn" === "Huyện Khánh Sơn" or "TP. Nha Trang" === "Thành phố Nha Trang")
  if (recDistCore && (recDistCore === selectedCore || recDistCore.includes(selectedCore))) {
    return true;
  }

  // If record.districtCity clearly names a DIFFERENT canonical Khánh Hòa district, do not match
  const recCanonicalDistrict = findKhanhHoaDistrictPre2025(record.districtCity);
  if (recCanonicalDistrict && recCanonicalDistrict.name !== selectedDistrict.name) {
    return false;
  }

  // Sub-area / ward-based district attribution (e.g. recDistrict = "Địa bàn Tô Hạp (cũ)", recWard = "Thị trấn Tô Hạp")
  if (record.wardCommune.trim()) {
    return isWardInKhanhHoaDistrictPre2025(record.wardCommune, selectedDistrict.name);
  }

  return false;
}
