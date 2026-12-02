import readXlsxFile from 'read-excel-file/browser';
import {
  doesRecordMatchKhanhHoaDistrictPre2025,
  findKhanhHoaDistrictPre2025,
  KHANH_HOA_ADMIN_UNITS_PRE_2025,
  resolveCanonicalWardPre2025,
} from '../constants/khanhHoaAdminUnitsPre2025';
import type {
  DatasetKind,
  EcovisRecord,
  StateLandPriceRecord,
  ValidationRowIssue,
} from '../types/valuation';
import { normalizeVietnameseText } from './formatters';
import { parseVietnameseNumber, type WorkbookSheetInput } from './importExport';

export type SupportedRegionId =
  | 'dien_khanh'
  | 'nha_trang'
  | 'cam_lam'
  | 'cam_ranh'
  | 'khanh_son'
  | 'van_ninh'
  | 'ninh_hoa'
  | 'khanh_vinh';

export interface RegionalImportConfig {
  id: SupportedRegionId;
  shortName: string;
  displayLabel: string;
  canonicalDistrict: string;
  expectedFileName: string;
  codePrefix: string;
  aliases: readonly string[];
}

export const SUPPORTED_IMPORT_REGIONS: readonly RegionalImportConfig[] = [
  {
    id: 'dien_khanh',
    shortName: 'Diên Khánh',
    displayLabel: 'Huyện Diên Khánh',
    canonicalDistrict: 'Huyện Diên Khánh',
    expectedFileName: 'bang_gia_dat_dien_khanh.xlsx',
    codePrefix: 'DK',
    aliases: ['dien khanh', 'huyen dien khanh', 'h dien khanh', 'dien_khanh'],
  },
  {
    id: 'nha_trang',
    shortName: 'Nha Trang',
    displayLabel: 'Thành phố Nha Trang',
    canonicalDistrict: 'Thành phố Nha Trang',
    expectedFileName: 'bang_gia_dat_nha_trang.xlsx',
    codePrefix: 'NT',
    aliases: ['nha trang', 'thanh pho nha trang', 'tp nha trang', 'nha_trang'],
  },
  {
    id: 'cam_lam',
    shortName: 'Cam Lâm',
    displayLabel: 'Huyện Cam Lâm',
    canonicalDistrict: 'Huyện Cam Lâm',
    expectedFileName: 'bang_gia_dat_cam_lam.xlsx',
    codePrefix: 'CL',
    aliases: ['cam lam', 'huyen cam lam', 'h cam lam', 'cam_lam'],
  },
  {
    id: 'cam_ranh',
    shortName: 'Cam Ranh',
    displayLabel: 'Thành phố Cam Ranh',
    canonicalDistrict: 'Thành phố Cam Ranh',
    expectedFileName: 'bang_gia_dat_cam_ranh.xlsx',
    codePrefix: 'CR',
    aliases: ['cam ranh', 'thanh pho cam ranh', 'tp cam ranh', 'cam_ranh'],
  },
  {
    id: 'khanh_son',
    shortName: 'Khánh Sơn',
    displayLabel: 'Huyện Khánh Sơn',
    canonicalDistrict: 'Huyện Khánh Sơn',
    expectedFileName: 'bang_gia_dat_khanh_son.xlsx',
    codePrefix: 'KS',
    aliases: ['khanh son', 'huyen khanh son', 'h khanh son', 'khanh_son'],
  },
  {
    id: 'van_ninh',
    shortName: 'Vạn Ninh',
    displayLabel: 'Huyện Vạn Ninh',
    canonicalDistrict: 'Huyện Vạn Ninh',
    expectedFileName: 'bang_gia_dat_van_ninh.xlsx',
    codePrefix: 'VN',
    aliases: ['van ninh', 'huyen van ninh', 'h van ninh', 'van_ninh'],
  },
  {
    id: 'ninh_hoa',
    shortName: 'Ninh Hòa',
    displayLabel: 'Thị xã Ninh Hòa',
    canonicalDistrict: 'Thị xã Ninh Hòa',
    expectedFileName: 'bang_gia_dat_ninh_hoa.xlsx',
    codePrefix: 'NH',
    aliases: ['ninh hoa', 'thi xa ninh hoa', 'tx ninh hoa', 'ninh_hoa'],
  },
  {
    id: 'khanh_vinh',
    shortName: 'Khánh Vĩnh',
    displayLabel: 'Huyện Khánh Vĩnh',
    canonicalDistrict: 'Huyện Khánh Vĩnh',
    expectedFileName: 'bang_gia_dat_khanh_vinh.xlsx',
    codePrefix: 'KV',
    aliases: ['khanh vinh', 'huyen khanh vinh', 'h khanh vinh', 'khanh_vinh'],
  },
] as const;

export type RegionalUpdateMode = 'replace_region' | 'merge_upsert';

export type ClassifiedSheetRole = 'state_price' | 'ecovis' | 'ignored';

export interface ClassifiedWorkbookSheet {
  sheetName: string;
  role: ClassifiedSheetRole;
  layout: 'long_single_position' | 'wide_multi_position' | 'n/a';
  headerRowNumber: number | null;
  dataRowCount: number;
  detectedColumns: string[];
  reason: string;
}

export interface RegionalMatchCheck {
  ok: boolean;
  selectedRegionId: SupportedRegionId;
  detectedRegionId: SupportedRegionId | null;
  detectedRegionLabel: string | null;
  conflictingRegions: SupportedRegionId[];
  evidence: string[];
  message: string;
}

export interface ParsedRegionalSheetResult<T> {
  sheetName: string | null;
  layout: 'long_single_position' | 'wide_multi_position' | 'none';
  headerRowNumber: number | null;
  sourceDataRows: number;
  validRecords: T[];
  skippedZeroOrEmptyPriceCells: number;
  duplicateCodesInSheet: string[];
  issues: ValidationRowIssue[];
}

export interface RegionalWorkbookParseResult {
  fileName: string;
  selectedRegion: RegionalImportConfig;
  sheets: ClassifiedWorkbookSheet[];
  regionCheck: RegionalMatchCheck;
  statePrice: ParsedRegionalSheetResult<StateLandPriceRecord>;
  ecovis: ParsedRegionalSheetResult<EcovisRecord>;
  hasAnyBlockingError: boolean;
  canProceedToMerge: boolean;
  blockingErrors: string[];
}

export interface RegionalMergePlan<T extends StateLandPriceRecord | EcovisRecord> {
  datasetKind: 'state_price' | 'ecovis';
  regionId: SupportedRegionId;
  regionLabel: string;
  mode: RegionalUpdateMode;
  existingTotalCount: number;
  otherRegionsPreservedCount: number;
  existingInRegionCount: number;
  incomingValidCount: number;
  newCount: number;
  updatedCount: number;
  unchangedCount: number;
  removedFromRegionCount: number;
  duplicateInFileSkippedCount: number;
  ambiguousConflicts: string[];
  finalRecords: T[];
  isExactNoOpReupload: boolean;
}

export function getRegionalConfig(regionId: SupportedRegionId): RegionalImportConfig {
  const found = SUPPORTED_IMPORT_REGIONS.find((r) => r.id === regionId);
  if (!found) {
    throw new Error(`Địa bàn không được hỗ trợ: ${String(regionId)}`);
  }
  return found;
}

function normalizeToken(value: string): string {
  return normalizeVietnameseText(value)
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeHeaderCell(value: string): string {
  return normalizeVietnameseText(value)
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanPlaceholder(value: string): string {
  const trimmed = (value || '').trim();
  if (!trimmed) return '';
  if (/^[-–—]+$/.test(trimmed)) return '';
  return trimmed;
}

function normalizeRawCell(cell: unknown): string {
  if (cell === null || cell === undefined) return '';
  if (cell instanceof Date) {
    return cell.toISOString().slice(0, 10);
  }
  return String(cell).trim();
}

/**
 * Reads ALL worksheets of an Excel (.xlsx) File in the browser.
 */
export async function readRegionalExcelFileSheets(file: File): Promise<WorkbookSheetInput[]> {
  if (!file.name.toLowerCase().endsWith('.xlsx')) {
    throw new Error('Vui lòng chọn tệp Excel định dạng .xlsx theo địa bàn.');
  }
  const workbookSheets = await readXlsxFile(file);
  return workbookSheets.map((ws) => ({
    sheet: ws.sheet,
    rows: ws.data.map((row) => row.map(normalizeRawCell)),
  }));
}

/**
 * Detects which of the 8 supported Khánh Hòa regions a piece of text mentions.
 * Uses token boundary matching to avoid accidental partial-word collisions.
 */
export function detectSupportedRegionFromText(text: string): SupportedRegionId | null {
  const norm = normalizeToken(text);
  if (!norm) return null;
  const padded = ` ${norm} `;
  for (const cfg of SUPPORTED_IMPORT_REGIONS) {
    for (const alias of cfg.aliases) {
      const normalizedAlias = alias.replace(/_/g, ' ').trim();
      if (padded.includes(` ${normalizedAlias} `)) {
        return cfg.id;
      }
    }
  }
  return null;
}

/**
 * Checks whether an existing StateLandPriceRecord or EcovisRecord belongs to the selected region.
 * Uses canonical district matching + ward fallback (supports legacy Khánh Sơn records whose
 * `districtCity` stored a ward name such as "Thị trấn Tô Hạp" or "Xã Thành Sơn (cũ)").
 */
export function doesRecordBelongToSupportedRegion(
  record: Pick<StateLandPriceRecord | EcovisRecord, 'districtCity' | 'wardCommune' | 'recordCode'>,
  regionId: SupportedRegionId
): boolean {
  const cfg = getRegionalConfig(regionId);
  if (
    doesRecordMatchKhanhHoaDistrictPre2025(
      {
        districtCity: record.districtCity || '',
        wardCommune: record.wardCommune || '',
      },
      cfg.canonicalDistrict
    )
  ) {
    return true;
  }

  // Fallback check on explicit districtCity aliases (e.g. "H. Diên Khánh", "TP. Nha Trang")
  const detectedFromDistrict = detectSupportedRegionFromText(record.districtCity || '');
  if (detectedFromDistrict) {
    return detectedFromDistrict === regionId;
  }

  // Fallback check on ward name against canonical district ward list (handles "P. Nha Trang (cũ Lộc Thọ)")
  const wardNorm = normalizeToken(record.wardCommune || '');
  if (wardNorm) {
    const pre2025District = findKhanhHoaDistrictPre2025(cfg.canonicalDistrict);
    if (pre2025District) {
      for (const ward of pre2025District.wards) {
        const wardCore = normalizeToken(ward)
          .replace(/^(phuong|xa|thi tran)\s+/, '')
          .trim();
        if (wardCore.length >= 4 && wardNorm.includes(wardCore)) {
          // Ensure ward core does not belong ambiguously to another district already declared in districtCity
          if (!record.districtCity?.trim() || detectSupportedRegionFromText(record.districtCity) === null) {
            return true;
          }
        }
      }
    }
  }

  return false;
}

/**
 * Classifies every worksheet in a regional Excel workbook without hardcoding sheet names or indices.
 */
function detectHeaderRowIndexInSheet(rows: string[][]): number {
  const maxScan = Math.min(rows.length, 15);
  let bestIdx = 0;
  let bestScore = -1;

  const headerKeywords = [
    'ma du lieu',
    'ma dinh danh',
    'ma dl',
    'record id',
    'ma ban ghi',
    'ma tuyen',
    'ma doan',
    'ten duong',
    'ten tuyen duong',
    'tuyen duong',
    'xa phuong',
    'phuong xa',
    'xa thi tran',
    'dia ban',
    'doan tuyen',
    'doan duong',
    'doan tu',
    'doan den',
    'diem dau',
    'diem cuoi',
    'don gia',
    'gia dat o',
    'gia dat',
    'gia nq 15',
    'gia nq15',
    'gia ecovis',
    'gia thi truong ecovis',
    'vi tri',
    'vt1',
    'vt2',
    'vt3',
    'vt 1',
    'vt 2',
    'vt 3',
    'loai dat',
    'phan loai dat',
    'nhom dat',
    'nhom phan loai',
    'stt',
  ];

  for (let i = 0; i < maxScan; i++) {
    const row = rows[i] || [];
    const nonEmpty = row.filter((c) => c.trim().length > 0);
    if (nonEmpty.length < 4) continue;
    let score = 0;
    for (const cell of nonEmpty) {
      const norm = normalizeHeaderCell(cell);
      if (headerKeywords.some((kw) => norm.includes(kw))) {
        score += 3;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  return bestScore >= 6 ? bestIdx : 0;
}

function extractWidePositionFromHeader(
  normHeader: string
): { num: string; posCode: string; positionLabel: string } | null {
  const mNum = normHeader.match(/\bvt\s*([1-5])\b|\bvi\s*tri\s*([1-5])\b|\bv([1-5])\b/);
  if (mNum) {
    const num = mNum[1] || mNum[2] || mNum[3];
    return { num, posCode: `VT${num}`, positionLabel: `Vị trí ${num}` };
  }
  const mRoman = normHeader.match(/\bvi\s*tri\s+(i{1,3}|iv|v)\b/);
  if (mRoman) {
    const romanMap: Record<string, string> = { i: '1', ii: '2', iii: '3', iv: '4', v: '5' };
    const num = romanMap[mRoman[1]];
    if (num) {
      return { num, posCode: `VT${num}`, positionLabel: `Vị trí ${num}` };
    }
  }
  return null;
}

interface ResolvedSheetHeaderLayout {
  headerRowIdx: number;
  dataStartRowIdx: number;
  headers: string[];
  bannerTextNorm: string;
}

/**
 * Resolves single-row AND 2-row merged Excel headers cleanly:
 * - Supports a parent group-header row directly above `headerRowIdx` (e.g. "Giá đất ở NQ 15" / "Giá TMDV 80%" above "VT1 | VT2 | VT3").
 * - Supports a sub-header row directly below `headerRowIdx` (e.g. "VT1 | VT2 | VT3" below merged group headers).
 * - Preserves single-row headers identically to avoid any regression.
 */
function resolveSheetHeaderLayout(rows: string[][]): ResolvedSheetHeaderLayout {
  const headerRowIdx = detectHeaderRowIndexInSheet(rows);
  const baseRow = (rows[headerRowIdx] || []).map((c) => c.trim());
  const nextRow = (rows[headerRowIdx + 1] || []).map((c) => c.trim());
  const prevRow = headerRowIdx > 0 ? (rows[headerRowIdx - 1] || []).map((c) => c.trim()) : [];

  const bannerTextNorm = normalizeHeaderCell(
    rows
      .slice(0, Math.max(1, headerRowIdx))
      .map((r) => r.join(' '))
      .join(' ')
  );

  const isPositionSubHeaderCell = (cell: string): boolean => {
    const norm = normalizeHeaderCell(cell);
    if (!norm || norm.length > 40) return false;
    return extractWidePositionFromHeader(norm) !== null;
  };

  // Case A: `rows[headerRowIdx + 1]` is a VT1..VT5 sub-header row beneath merged group headers
  const nextRowPosCount = nextRow.filter(isPositionSubHeaderCell).length;
  const nextRowHasLargePrice = nextRow.some((cell) => {
    const parsed = parsePriceCellStrictly(cell);
    return parsed.kind === 'positive' && (parsed.value ?? 0) >= 1000;
  });
  if (nextRowPosCount >= 2 && !nextRowHasLargePrice) {
    const maxLen = Math.max(baseRow.length, nextRow.length);
    const merged: string[] = [];
    let activeParent = '';
    for (let i = 0; i < maxLen; i++) {
      const parent = baseRow[i] || '';
      const child = nextRow[i] || '';
      if (parent) {
        activeParent = parent;
      }
      if (child) {
        const effectiveParent = parent || activeParent;
        if (
          effectiveParent &&
          !normalizeHeaderCell(child).includes(normalizeHeaderCell(effectiveParent))
        ) {
          merged.push(`${effectiveParent} ${child}`.trim());
        } else {
          merged.push(child);
        }
      } else {
        merged.push(parent);
        if (parent) activeParent = parent;
      }
    }
    return {
      headerRowIdx,
      dataStartRowIdx: headerRowIdx + 2,
      headers: merged,
      bannerTextNorm,
    };
  }

  // Case B: `rows[headerRowIdx - 1]` is a merged group-header row directly above `rows[headerRowIdx]`
  const prevNonEmpty = prevRow.filter(Boolean);
  const basePosCount = baseRow.filter(isPositionSubHeaderCell).length;
  const prevJoinedNorm = normalizeHeaderCell(prevNonEmpty.join(' '));
  const prevLooksLikeGroupHeader =
    prevNonEmpty.length >= 2 &&
    basePosCount >= 2 &&
    (prevJoinedNorm.includes('gia') ||
      prevJoinedNorm.includes('nq 15') ||
      prevJoinedNorm.includes('nq15') ||
      prevJoinedNorm.includes('ecovis') ||
      prevJoinedNorm.includes('tmdv') ||
      prevJoinedNorm.includes('sxkd') ||
      prevJoinedNorm.includes('dat o'));

  if (prevLooksLikeGroupHeader) {
    const maxLen = Math.max(baseRow.length, prevRow.length);
    const merged: string[] = [];
    let activeGroup = '';
    for (let i = 0; i < maxLen; i++) {
      const group = prevRow[i] || '';
      const child = baseRow[i] || '';
      if (group) {
        activeGroup = group;
      }
      if (child && isPositionSubHeaderCell(child) && activeGroup) {
        const childNorm = normalizeHeaderCell(child);
        const groupNorm = normalizeHeaderCell(activeGroup);
        merged.push(childNorm.includes(groupNorm) ? child : `${activeGroup} ${child}`.trim());
      } else {
        merged.push(child || group);
        if (!isPositionSubHeaderCell(child) && !group) {
          activeGroup = '';
        }
      }
    }
    return {
      headerRowIdx,
      dataStartRowIdx: headerRowIdx + 1,
      headers: merged,
      bannerTextNorm,
    };
  }

  return {
    headerRowIdx,
    dataStartRowIdx: headerRowIdx + 1,
    headers: baseRow,
    bannerTextNorm,
  };
}

interface DetectedPriceColumns {
  layout: 'long_single_position' | 'wide_multi_position' | 'none';
  singlePriceCol: number;
  widePositionCols: Array<{ colIndex: number; positionLabel: string; posCode: string }>;
}

function isExcludedHistoricalOrDerivedPriceHeader(normHeader: string): boolean {
  if (!normHeader) return true;
  if (
    normHeader.includes('qd 04') ||
    normHeader.includes('qd04') ||
    normHeader.includes('qd cu') ||
    normHeader.includes('bang gia cu') ||
    (normHeader.includes('gia cu') && !normHeader.includes('gia cu the')) ||
    normHeader.includes('2020 2024') ||
    normHeader.includes('tmdv') ||
    normHeader.includes('sxkd') ||
    normHeader.includes('thuong mai dich vu') ||
    normHeader.includes('san xuat kinh doanh') ||
    normHeader.includes('chenh lech') ||
    normHeader.includes('ty le') ||
    normHeader.includes('muc tang') ||
    normHeader.includes('bien dong') ||
    normHeader.includes('so sanh')
  ) {
    return true;
  }
  if (normHeader.includes('he so')) {
    const looksLikePrimaryPriceCol =
      extractWidePositionFromHeader(normHeader) !== null &&
      (normHeader.includes('d m2') ||
        normHeader.includes('vnd') ||
        normHeader.includes('gia dat o') ||
        normHeader.includes('don gia'));
    if (!looksLikePrimaryPriceCol) {
      return true;
    }
  }
  return false;
}

function columnHasPositiveNumericValues(colIndex: number, sampleRows?: string[][]): boolean {
  if (!sampleRows || sampleRows.length === 0) return true;
  let checked = 0;
  for (const row of sampleRows) {
    const raw = (row[colIndex] || '').trim();
    if (!raw || /^[-–—]+$/.test(raw)) continue;
    checked += 1;
    const parsed = parsePriceCellStrictly(raw);
    if (parsed.kind === 'positive') {
      return true;
    }
    if (checked >= 15) break;
  }
  return checked === 0;
}

function detectPriceColumnsForKind(
  headers: string[],
  kind: 'state_price' | 'ecovis',
  sampleDataRows?: string[][]
): DetectedPriceColumns {
  const normHeaders = headers.map(normalizeHeaderCell);

  type WideCandidate = {
    colIndex: number;
    positionLabel: string;
    posCode: string;
    priority: number;
  };

  const collectWideCandidates = (allowWithoutGiaWord: boolean, allowEcovisWithoutKeyword: boolean): WideCandidate[] => {
    const bestByPos = new Map<string, WideCandidate>();
    for (let i = 0; i < normHeaders.length; i++) {
      const h = normHeaders[i];
      if (isExcludedHistoricalOrDerivedPriceHeader(h)) continue;
      if (kind === 'state_price' && h.includes('ecovis')) continue;
      if (kind === 'ecovis' && (h.includes('nq 15') || h.includes('nq15'))) continue;

      const pos = extractWidePositionFromHeader(h);
      if (!pos) continue;

      const hasGia = h.includes('gia');
      if (!allowWithoutGiaWord && !hasGia) continue;
      if (kind === 'ecovis' && !allowEcovisWithoutKeyword && !h.includes('ecovis')) continue;

      if (allowWithoutGiaWord && !hasGia && !columnHasPositiveNumericValues(i, sampleDataRows)) {
        continue;
      }

      let priority = 10;
      if (hasGia) priority += 30;
      if (kind === 'state_price') {
        if (h.includes('nq 15') || h.includes('nq15')) priority += 25;
        if (h.includes('dat o') || h.includes('don gia')) priority += 15;
        if (h.includes('d m2') || h.includes('vnd')) priority += 5;
      } else {
        if (h.includes('ecovis')) priority += 30;
        if (h.includes('dat o') || h.includes('don gia')) priority += 15;
        if (h.includes('d m2') || h.includes('vnd')) priority += 5;
      }

      const existing = bestByPos.get(pos.posCode);
      if (!existing || priority > existing.priority) {
        bestByPos.set(pos.posCode, {
          colIndex: i,
          positionLabel: pos.positionLabel,
          posCode: pos.posCode,
          priority,
        });
      }
    }
    return Array.from(bestByPos.values()).sort((a, b) => a.posCode.localeCompare(b.posCode));
  };

  // Pass 1: Strict wide columns (with 'gia', and 'ecovis' for ECOVIS sheets)
  let wideCols = collectWideCandidates(false, false);

  // Pass 2: Flexible wide columns (supports "VT1 (đ/m²)", "Vị trí 1", "NQ 15 VT1", "Đất ở VT1", or mixed "Giá đất ở VT1" + "VT2" + "VT3")
  if (wideCols.length < 2) {
    const flexibleWide = collectWideCandidates(true, true);
    if (flexibleWide.length >= 2) {
      wideCols = flexibleWide;
    }
  } else {
    // Also merge any missing VT positions (e.g., col 1 is "Giá đất ở VT1", col 2 is "VT2", col 3 is "VT3")
    const flexibleWide = collectWideCandidates(true, kind === 'ecovis' ? false : true);
    if (flexibleWide.length > wideCols.length) {
      wideCols = flexibleWide;
    }
  }

  if (wideCols.length >= 2) {
    return {
      layout: 'wide_multi_position',
      singlePriceCol: -1,
      widePositionCols: wideCols.map(({ colIndex, positionLabel, posCode }) => ({
        colIndex,
        positionLabel,
        posCode,
      })),
    };
  }

  // Long format: single price column
  let singleCol = -1;
  let bestScore = -1;
  for (let i = 0; i < normHeaders.length; i++) {
    const h = normHeaders[i];
    if (isExcludedHistoricalOrDerivedPriceHeader(h)) continue;
    if (kind === 'state_price' && h.includes('ecovis')) continue;
    if (kind === 'ecovis' && (h.includes('nq 15') || h.includes('nq15'))) continue;

    const hasGia = h.includes('gia');
    const isExplicitUnitCol =
      (h.includes('nq 15') || h.includes('nq15') || h.includes('ecovis') || h.includes('dat o')) &&
      (h.includes('d m2') || h.includes('vnd') || h.includes('dong'));
    if (!hasGia && !isExplicitUnitCol) continue;

    let score = 0;
    if (kind === 'state_price') {
      if (h.includes('don gia dat o nq 15') || h.includes('don gia nq 15') || h.includes('gia dat o nq15') || h.includes('gia dat o nq 15')) score = 100;
      else if (h === 'don gia' || h.includes('don gia dat o')) score = 90;
      else if (h.includes('gia dat o') && !h.includes('ecovis')) score = 80;
      else if (h.includes('don gia') || h.includes('gia nq 15') || h.includes('gia nq15')) score = 75;
      else if (h.includes('gia dat') || isExplicitUnitCol) score = 60;
    } else {
      if (h.includes('gia dat o ecovis') || h.includes('don gia ecovis') || h.includes('gia ecovis')) {
        score = 100;
      } else if (h === 'don gia' || h.includes('don gia khao sat')) {
        score = 90;
      } else if (h.includes('don gia') || isExplicitUnitCol) {
        score = 70;
      }
    }

    if (score > bestScore) {
      bestScore = score;
      singleCol = i;
    }
  }

  if (singleCol !== -1) {
    return {
      layout: 'long_single_position',
      singlePriceCol: singleCol,
      widePositionCols: [],
    };
  }

  return { layout: 'none', singlePriceCol: -1, widePositionCols: [] };
}

export function classifyRegionalWorkbookSheets(
  sheets: WorkbookSheetInput[]
): {
  classified: ClassifiedWorkbookSheet[];
  stateSheet: WorkbookSheetInput | null;
  ecovisSheet: WorkbookSheetInput | null;
} {
  const classified: ClassifiedWorkbookSheet[] = [];
  const best: {
    state: { sheet: WorkbookSheetInput; score: number } | null;
    ecovis: { sheet: WorkbookSheetInput; score: number } | null;
  } = { state: null, ecovis: null };

  for (const ws of sheets) {
    const nonEmptyRows = ws.rows.filter((r) => r.some((c) => c.trim().length > 0));
    const nameNorm = normalizeHeaderCell(ws.sheet);
    const firstRowNorm = normalizeHeaderCell((ws.rows[0] || []).join(' '));

    if (nonEmptyRows.length <= 1) {
      classified.push({
        sheetName: ws.sheet,
        role: 'ignored',
        layout: 'n/a',
        headerRowNumber: null,
        dataRowCount: 0,
        detectedColumns: [],
        reason: 'Sheet trống hoặc không có dòng dữ liệu.',
      });
      continue;
    }

    // Explicitly skip overview, comparison, construction prices, and flat web table sheets
    if (nameNorm.includes('tong quan') || nameNorm.includes('gioi thieu') || nameNorm.includes('huong dan')) {
      classified.push({
        sheetName: ws.sheet,
        role: 'ignored',
        layout: 'n/a',
        headerRowNumber: null,
        dataRowCount: nonEmptyRows.length,
        detectedColumns: [],
        reason: 'Sheet tổng quan / thông tin chung (dùng kiểm tra địa bàn, không import thành dòng giá).',
      });
      continue;
    }

    if (
      nameNorm.includes('doi chieu') ||
      nameNorm.includes('so sanh') ||
      firstRowNorm.includes('bang doi chieu')
    ) {
      classified.push({
        sheetName: ws.sheet,
        role: 'ignored',
        layout: 'n/a',
        headerRowNumber: null,
        dataRowCount: nonEmptyRows.length - 1,
        detectedColumns: [],
        reason: 'Sheet đối chiếu hai nguồn (bỏ qua để không trộn lẫn hay trùng lặp Giá Nhà nước và ECOVIS).',
      });
      continue;
    }

    if (nameNorm.includes('xay dung') || nameNorm.includes('don gia xd') || nameNorm.includes('cong trinh')) {
      classified.push({
        sheetName: ws.sheet,
        role: 'ignored',
        layout: 'n/a',
        headerRowNumber: null,
        dataRowCount: nonEmptyRows.length - 1,
        detectedColumns: [],
        reason: 'Sheet đơn giá xây dựng công trình (nằm ngoài phạm vi Bảng giá đất).',
      });
      continue;
    }

    if (
      nameNorm.includes('flat table') ||
      nameNorm.includes('web tra cuu') ||
      firstRowNorm.includes('gia dat o nq15') && firstRowNorm.includes('gia dat o ecovis')
    ) {
      classified.push({
        sheetName: ws.sheet,
        role: 'ignored',
        layout: 'n/a',
        headerRowNumber: 1,
        dataRowCount: nonEmptyRows.length - 1,
        detectedColumns: [],
        reason: 'Sheet bảng phẳng tổng hợp 2 nguồn (hệ thống đọc trực tiếp từ 2 sheet gốc NQ 15 và ECOVIS để bảo toàn đủ vị trí VT1–VT5).',
      });
      continue;
    }

    const headerLayout = resolveSheetHeaderLayout(ws.rows);
    const headerIdx = headerLayout.headerRowIdx;
    const headers = headerLayout.headers;
    const headersJoined = normalizeHeaderCell(headers.join(' '));
    const bannerNorm = headerLayout.bannerTextNorm || firstRowNorm;
    const dataRows = ws.rows
      .slice(headerLayout.dataStartRowIdx)
      .filter((r) => {
        const nonEmptyCount = r.reduce((acc, c) => (c.trim().length > 0 ? acc + 1 : acc), 0);
        return nonEmptyCount >= 2;
      });
    const sampleDataRows = dataRows.slice(0, 30);

    let stateScore = 0;
    let ecovisScore = 0;

    if (
      (nameNorm.includes('nq 15') || nameNorm.includes('nq15') || nameNorm.includes('nha nuoc')) &&
      !nameNorm.includes('ecovis')
    ) {
      stateScore += 70;
    } else if (nameNorm.includes('nq 15') || nameNorm.includes('nq15') || nameNorm.includes('nha nuoc')) {
      stateScore += 50;
    }
    if (
      bannerNorm.includes('nghi quyet 15') ||
      bannerNorm.includes('nghi quyet so 15') ||
      bannerNorm.includes('nq 15') ||
      bannerNorm.includes('nq15') ||
      bannerNorm.includes('bang gia dat nha nuoc')
    ) {
      stateScore += 30;
    }
    if (
      headersJoined.includes('gia dat o nq 15') ||
      headersJoined.includes('gia dat o nq15') ||
      headersJoined.includes('gia nq 15') ||
      headersJoined.includes('gia nq15') ||
      headersJoined.includes('trang nq 15') ||
      headersJoined.includes('so trang nq 15') ||
      headersJoined.includes('so trang nq15') ||
      headersJoined.includes('nq 15') ||
      headersJoined.includes('nq15')
    ) {
      stateScore += 35;
    }
    if (
      (headersJoined.includes('gia dat o vt1') ||
        headersJoined.includes('gia dat vt1') ||
        headersJoined.includes('vi tri 1')) &&
      !headersJoined.includes('ecovis')
    ) {
      stateScore += 30;
    }

    if (nameNorm.includes('ecovis') && !nameNorm.includes('nq 15') && !nameNorm.includes('nq15')) {
      ecovisScore += 70;
    } else if (nameNorm.includes('ecovis')) {
      ecovisScore += 60;
    }
    if (bannerNorm.includes('ecovis') || bannerNorm.includes('khao sat thi truong')) {
      ecovisScore += 30;
    }
    if (
      headersJoined.includes('gia ecovis') ||
      headersJoined.includes('gia dat o ecovis') ||
      headersJoined.includes('don gia ecovis') ||
      headersJoined.includes('gia thi truong ecovis') ||
      headersJoined.includes('phu luc ecovis')
    ) {
      ecovisScore += 40;
    }

    // Disambiguate cleanly; try preferred role first and allow fallback if preferred layout is none
    const tryClassifyAsEcovis = (): boolean => {
      const priceInfo = detectPriceColumnsForKind(headers, 'ecovis', sampleDataRows);
      if (priceInfo.layout === 'none') return false;
      classified.push({
        sheetName: ws.sheet,
        role: 'ecovis',
        layout: priceInfo.layout,
        headerRowNumber: headerIdx + 1,
        dataRowCount: dataRows.length,
        detectedColumns: headers.filter(Boolean),
        reason:
          priceInfo.layout === 'wide_multi_position'
            ? `Nhận diện sheet Giá ECOVIS dạng bảng nhiều vị trí (${priceInfo.widePositionCols.map((c) => c.posCode).join(', ')}).`
            : 'Nhận diện sheet Giá ECOVIS dạng từng dòng theo vị trí.',
      });
      if (!best.ecovis || ecovisScore > best.ecovis.score) {
        best.ecovis = { sheet: ws, score: ecovisScore };
      }
      return true;
    };

    const tryClassifyAsState = (): boolean => {
      const priceInfo = detectPriceColumnsForKind(headers, 'state_price', sampleDataRows);
      if (priceInfo.layout === 'none') return false;
      classified.push({
        sheetName: ws.sheet,
        role: 'state_price',
        layout: priceInfo.layout,
        headerRowNumber: headerIdx + 1,
        dataRowCount: dataRows.length,
        detectedColumns: headers.filter(Boolean),
        reason:
          priceInfo.layout === 'wide_multi_position'
            ? `Nhận diện sheet Giá Nhà nước (NQ 15) dạng bảng nhiều vị trí (${priceInfo.widePositionCols.map((c) => c.posCode).join(', ')}).`
            : 'Nhận diện sheet Giá Nhà nước (NQ 15) dạng từng dòng theo vị trí.',
      });
      if (!best.state || stateScore > best.state.score) {
        best.state = { sheet: ws, score: stateScore };
      }
      return true;
    };

    if (ecovisScore > stateScore && ecovisScore >= 40) {
      if (tryClassifyAsEcovis()) continue;
      if (stateScore >= 40 && tryClassifyAsState()) continue;
    } else if (stateScore >= ecovisScore && stateScore >= 40) {
      if (tryClassifyAsState()) continue;
      if (ecovisScore >= 40 && tryClassifyAsEcovis()) continue;
    }

    classified.push({
      sheetName: ws.sheet,
      role: 'ignored',
      layout: 'n/a',
      headerRowNumber: headerIdx + 1,
      dataRowCount: dataRows.length,
      detectedColumns: headers.filter(Boolean),
      reason: 'Không khớp cấu trúc bảng giá đất Nhà nước hoặc ECOVIS.',
    });
  }

  return {
    classified,
    stateSheet: best.state?.sheet ?? null,
    ecovisSheet: best.ecovis?.sheet ?? null,
  };
}

function findFlexibleColumn(headers: string[], candidateMatchers: Array<(norm: string) => boolean>): number {
  const normHeaders = headers.map(normalizeHeaderCell);
  for (const matcher of candidateMatchers) {
    const idx = normHeaders.findIndex((h) => h.length > 0 && matcher(h));
    if (idx !== -1) return idx;
  }
  return -1;
}

function normalizePositionLabel(rawPos: string): string {
  const cleaned = cleanPlaceholder(rawPos);
  if (!cleaned) return 'Vị trí 1';
  const vtMatch = cleaned.match(/^vt\s*([1-5])$/i);
  if (vtMatch) return `Vị trí ${vtMatch[1]}`;
  return cleaned;
}

function splitCombinedSegment(rawSegment: string): {
  roadSegment: string;
  startPoint: string;
  endPoint: string;
} {
  const cleaned = cleanPlaceholder(rawSegment);
  if (!cleaned) {
    return { roadSegment: '', startPoint: '', endPoint: '' };
  }
  // Split cleanly on " - " or " – " only when it looks like a 2-point range
  const parts = cleaned.split(/\s+[–—-]\s+/);
  if (parts.length === 2 && parts[0].trim() && parts[1].trim()) {
    return {
      roadSegment: cleaned,
      startPoint: parts[0].trim(),
      endPoint: parts[1].trim(),
    };
  }
  return {
    roadSegment: cleaned,
    startPoint: '',
    endPoint: '',
  };
}

/**
 * Detects interleaved Roman-numeral / section group banner rows inside regional sheets
 * (e.g. "I. ĐẤT Ở ĐÔ THỊ THỊ TRẤN KHÁNH VĨNH (PHỤ LỤC 9.1)" with all other columns empty).
 */
function isInterleavedSectionDividerRow(
  row: string[],
  priceColIndices: number[],
  colCode: number,
  colStreet: number
): boolean {
  const nonEmptyIndices: number[] = [];
  for (let i = 0; i < row.length; i++) {
    if ((row[i] || '').trim().length > 0) {
      nonEmptyIndices.push(i);
    }
  }
  if (nonEmptyIndices.length !== 1) return false;
  const hasAnyPrice = priceColIndices.some((idx) => idx >= 0 && cleanPlaceholder(row[idx] || '').length > 0);
  if (hasAnyPrice) return false;
  const hasCode = colCode >= 0 && nonEmptyIndices[0] === colCode;
  const hasStreet = colStreet >= 0 && nonEmptyIndices[0] === colStreet;
  if (hasCode || hasStreet) return false;
  return true;
}

function inferLandTypeFromCodeAppendixOrName(
  recordCode: string,
  appendix: string,
  streetOrLandName: string,
  fallback: string
): string {
  const codeUpper = (recordCode || '').trim().toUpperCase();
  const appNorm = normalizeHeaderCell(appendix);
  const nameNorm = normalizeHeaderCell(streetOrLandName);

  if (
    nameNorm.includes('dat trong cay') ||
    nameNorm.includes('dat rung') ||
    nameNorm.includes('dat nuoi trong') ||
    nameNorm.includes('dat nong nghiep') ||
    codeUpper.includes('_NN_') ||
    appNorm.includes('pl 8 4') ||
    appNorm.includes('phu luc 8 4') ||
    appNorm.includes('pl 9 4') ||
    appNorm.includes('phu luc 9 4')
  ) {
    return 'Đất nông nghiệp';
  }
  if (
    codeUpper.includes('_KCN_') ||
    codeUpper.includes('_CCN_') ||
    nameNorm.includes('khu cong nghiep') ||
    nameNorm.includes('cum cong nghiep') ||
    appNorm.includes('dieu 8')
  ) {
    return 'Đất SXKD phi nông nghiệp';
  }
  if (codeUpper.includes('_KDT_') || appNorm.includes('pl 7 4') || appNorm.includes('phu luc 7 4')) {
    return 'Đất ở khu quy hoạch dân cư';
  }
  if (
    codeUpper.includes('_DT_') ||
    /\b(?:pl|phu luc)\s*\d+\s*1\b/.test(appNorm)
  ) {
    return 'Đất ở tại đô thị';
  }
  if (
    codeUpper.includes('_TC_') ||
    codeUpper.includes('_VT_') ||
    /\b(?:pl|phu luc)\s*\d+\s*2\b/.test(appNorm)
  ) {
    return 'Đất ở ven trục chính giao thông nông thôn';
  }
  if (
    codeUpper.includes('_NT_') ||
    /\b(?:pl|phu luc)\s*\d+\s*3\b/.test(appNorm)
  ) {
    return 'Đất ở tại nông thôn';
  }
  return fallback;
}

function parsePriceCellStrictly(rawValue: string): {
  kind: 'positive' | 'empty_or_zero' | 'invalid';
  value: number | null;
  error?: string;
} {
  const trimmed = (rawValue || '').trim();
  if (!trimmed || /^[-–—]+$/.test(trimmed)) {
    return { kind: 'empty_or_zero', value: null };
  }
  if (/^0+(?:[.,]0+)?$/.test(trimmed)) {
    return { kind: 'empty_or_zero', value: null };
  }
  const parsed = parseVietnameseNumber(trimmed, 'currency_integer');
  if (parsed.value === null) {
    return { kind: 'invalid', value: null, error: parsed.error || `Giá trị đơn giá "${trimmed}" không hợp lệ.` };
  }
  if (parsed.value <= 0) {
    return { kind: 'empty_or_zero', value: null };
  }
  return { kind: 'positive', value: Math.round(parsed.value) };
}

function parseStatePriceSheet(
  sheet: WorkbookSheetInput | null,
  regionCfg: RegionalImportConfig,
  meta: {
    defaultSourceDocument: string;
    effectiveDate: string;
    versionId: string;
  }
): ParsedRegionalSheetResult<StateLandPriceRecord> {
  if (!sheet) {
    return {
      sheetName: null,
      layout: 'none',
      headerRowNumber: null,
      sourceDataRows: 0,
      validRecords: [],
      skippedZeroOrEmptyPriceCells: 0,
      duplicateCodesInSheet: [],
      issues: [],
    };
  }

  const headerLayout = resolveSheetHeaderLayout(sheet.rows);
  const headerIdx = headerLayout.headerRowIdx;
  const headers = headerLayout.headers;
  const sampleDataRows = sheet.rows.slice(headerLayout.dataStartRowIdx, headerLayout.dataStartRowIdx + 30);
  const priceInfo = detectPriceColumnsForKind(headers, 'state_price', sampleDataRows);
  const issues: ValidationRowIssue[] = [];
  const validRecords: StateLandPriceRecord[] = [];
  const seenCodes = new Set<string>();
  const duplicateCodes: string[] = [];
  let skippedZeroOrEmpty = 0;

  if (priceInfo.layout === 'none') {
    issues.push({
      rowNumber: headerIdx + 1,
      severity: 'error',
      field: 'Đơn giá Nhà nước',
      message: `Không tìm thấy cột đơn giá Nhà nước hợp lệ trong sheet "${sheet.sheet}".`,
    });
    return {
      sheetName: sheet.sheet,
      layout: 'none',
      headerRowNumber: headerIdx + 1,
      sourceDataRows: 0,
      validRecords: [],
      skippedZeroOrEmptyPriceCells: 0,
      duplicateCodesInSheet: [],
      issues,
    };
  }

  const colCode = findFlexibleColumn(headers, [
    (h) => h === 'ma du lieu' || h === 'ma dinh danh' || h === 'ma dl' || h === 'record id',
    (h) => h.includes('ma du lieu') || h.includes('ma dinh danh') || h === 'ma ban ghi' || h === 'ma tuyen' || h === 'ma doan',
  ]);
  const colDistrict = findFlexibleColumn(headers, [
    (h) => h === 'dia ban' || h === 'huyen tp' || h === 'dia ban tai lieu',
    (h) => h === 'huyen thi' || h === 'quan huyen',
  ]);
  const colWard = findFlexibleColumn(headers, [
    (h) => h === 'phuong xa' || h === 'xa phuong' || h === 'xa thi tran',
    (h) => h === 'dia ban cu',
    (h) => (h.includes('phuong xa') || h.includes('xa thi tran') || h.includes('xa phuong')) && !h.includes('moi'),
    (h) => h === 'xa' || h === 'phuong' || h === 'thi tran' || h === 'don vi hanh chinh',
  ]);
  const colWardNew = findFlexibleColumn(headers, [
    (h) => h === 'dia ban moi' || h === 'dia gioi moi' || h.includes('phuong xa moi'),
  ]);
  const colStreet = findFlexibleColumn(headers, [
    (h) => h.includes('ten tuyen duong') || h.includes('ten duong'),
    (h) => h === 'tuyen duong' || h.includes('duong pho') || h === 'duong',
  ]);
  const colStart = findFlexibleColumn(headers, [
    (h) =>
      h.includes('diem dau') ||
      h === 'doan tu' ||
      (h.includes('doan tu') && !h.includes('den')) ||
      (h.includes('doan tuyen tu') && !h.includes('den')) ||
      (h.includes('doan duong tu') && !h.includes('den')) ||
      h === 'tu diem' ||
      h === 'tu',
  ]);
  const colEnd = findFlexibleColumn(headers, [
    (h) =>
      h.includes('diem cuoi') ||
      h === 'doan den' ||
      (h.includes('doan den') && !h.includes('tu')) ||
      (h.includes('doan tuyen den') && !h.includes('tu')) ||
      (h.includes('doan duong den') && !h.includes('tu')) ||
      h === 'den diem' ||
      h === 'den',
  ]);
  const colSegmentCombined = findFlexibleColumn(headers, [
    (h) =>
      (h.includes('doan tuyen') || h.includes('doan duong')) &&
      !h.includes('tu') &&
      !h.includes('den'),
    (h) =>
      h.includes('doan tuyen tu den') ||
      h.includes('doan duong tu den') ||
      ((h.includes('doan tuyen') || h.includes('doan duong')) &&
        h.includes('tu') &&
        h.includes('den')),
  ]);
  const colLandDetail = findFlexibleColumn(headers, [
    (h) => h === 'loai dat chi tiet' || h === 'loai dat',
    (h) => h.includes('loai dat'),
  ]);
  const colLandGroup = findFlexibleColumn(headers, [
    (h) => h === 'nhom phan loai' || h === 'phan nhom dat' || h === 'phan loai dat' || h === 'nhom dat',
  ]);
  const colPos = findFlexibleColumn(headers, [(h) => h === 'vi tri' || (h.includes('vi tri') && !extractWidePositionFromHeader(h))]);
  const colUnit = findFlexibleColumn(headers, [(h) => h === 'don vi tinh' || h === 'dvt goc' || h === 'don vi']);
  const colDoc = findFlexibleColumn(headers, [
    (h) =>
      h.includes('can cu van ban') ||
      h.includes('can cu phap ly') ||
      h.includes('van ban can cu') ||
      h.includes('tai lieu nguon') ||
      h.includes('van ban phap ly'),
  ]);
  const colPage = findFlexibleColumn(headers, [
    (h) =>
      h.includes('trang nq 15') ||
      h.includes('trang nq15') ||
      h.includes('so trang nq 15') ||
      h.includes('so trang nq15') ||
      h.includes('trang pdf') ||
      h.includes('so trang pdf') ||
      h.includes('trang phu luc'),
  ]);
  const colEff = findFlexibleColumn(headers, [(h) => h.includes('thoi diem') || h.includes('ngay hieu luc')]);
  const colSxkdFallback = findFlexibleColumn(headers, [
    (h) => h.includes('gia') && h.includes('sxkd') && !h.includes('ecovis'),
  ]);
  const colTmdvFallback = findFlexibleColumn(headers, [
    (h) => h.includes('gia') && h.includes('tmdv') && !h.includes('ecovis'),
  ]);

  const priceColIndices =
    priceInfo.layout === 'long_single_position'
      ? [priceInfo.singlePriceCol, colSxkdFallback, colTmdvFallback].filter((i) => i >= 0)
      : priceInfo.widePositionCols.map((c) => c.colIndex);

  const nowIso = new Date().toISOString();
  const indexedRows = sheet.rows
    .map((row, idx) => ({ row, excelRowNumber: idx + 1 }))
    .slice(headerLayout.dataStartRowIdx)
    .filter(
      ({ row }) =>
        row.some((c) => c.trim().length > 0) &&
        !isInterleavedSectionDividerRow(row, priceColIndices, colCode, colStreet)
    );

  for (const { row, excelRowNumber } of indexedRows) {
    const rawCode = colCode !== -1 ? cleanPlaceholder(row[colCode] || '') : '';
    const rawWard = colWard !== -1 ? cleanPlaceholder(row[colWard] || '') : '';
    const rawWardNew = colWardNew !== -1 ? cleanPlaceholder(row[colWardNew] || '') : '';
    const rawDistrictCell = colDistrict !== -1 ? cleanPlaceholder(row[colDistrict] || '') : '';
    const rawStreet = colStreet !== -1 ? cleanPlaceholder(row[colStreet] || '') : '';
    const rawLandDetail = colLandDetail !== -1 ? cleanPlaceholder(row[colLandDetail] || '') : '';
    const rawLandGroup = colLandGroup !== -1 ? cleanPlaceholder(row[colLandGroup] || '') : '';
    const landType =
      rawLandDetail && rawLandGroup && normalizeToken(rawLandDetail) !== normalizeToken(rawLandGroup)
        ? rawLandDetail.length >= 6 && rawLandDetail.toLowerCase() !== 'đất ở'
          ? rawLandDetail
          : `${rawLandGroup}`
        : rawLandDetail ||
          rawLandGroup ||
          inferLandTypeFromCodeAppendixOrName(rawCode, '', rawStreet, 'Chưa phân loại');

    // Keep ward descriptive without losing old/new administrative names
    let wardCommune = rawWard || rawWardNew || 'Toàn địa bàn';
    if (
      rawWard &&
      rawWardNew &&
      normalizeToken(rawWard) !== normalizeToken(rawWardNew) &&
      !rawWard.includes('(') &&
      !normalizeToken(rawWard).includes('toan huyen') &&
      !normalizeToken(rawWard).includes('toan tp')
    ) {
      wardCommune = `${rawWard} (${rawWardNew})`;
    }

    // Always normalize districtCity to the canonical regional district name
    const detectedRowRegion = detectSupportedRegionFromText(rawDistrictCell);
    const districtCity =
      detectedRowRegion && detectedRowRegion !== regionCfg.id
        ? getRegionalConfig(detectedRowRegion).canonicalDistrict
        : regionCfg.canonicalDistrict;

    const streetName = rawStreet || landType || '-';

    let startPoint = colStart !== -1 ? cleanPlaceholder(row[colStart] || '') : '';
    let endPoint = colEnd !== -1 ? cleanPlaceholder(row[colEnd] || '') : '';
    let roadSegment = '';
    if (startPoint || endPoint) {
      roadSegment = startPoint && endPoint ? `${startPoint} – ${endPoint}` : startPoint || endPoint;
    } else if (colSegmentCombined !== -1) {
      const split = splitCombinedSegment(row[colSegmentCombined] || '');
      roadSegment = split.roadSegment;
      startPoint = split.startPoint;
      endPoint = split.endPoint;
    }

    const legalDocumentName =
      (colDoc !== -1 ? cleanPlaceholder(row[colDoc] || '') : '') || meta.defaultSourceDocument;
    const rawPage = colPage !== -1 ? cleanPlaceholder(row[colPage] || '') : '';
    const sourcePageOrAppendix = rawPage
      ? /^\d/.test(rawPage)
        ? `Trang ${rawPage}`
        : rawPage
      : `Sheet ${sheet.sheet}`;
    const unit = (colUnit !== -1 ? cleanPlaceholder(row[colUnit] || '') : '') || 'đ/m²';
    const effectiveDate =
      (colEff !== -1 ? cleanPlaceholder(row[colEff] || '') : '') || meta.effectiveDate;

    const emitRecord = (code: string, position: string, unitPrice: number) => {
      if (seenCodes.has(code)) {
        duplicateCodes.push(code);
        issues.push({
          rowNumber: excelRowNumber,
          severity: 'warning',
          field: 'Mã dữ liệu',
          message: `Trùng mã dữ liệu Nhà nước "${code}" trong sheet "${sheet.sheet}" — bỏ qua bản ghi trùng.`,
        });
        return;
      }
      seenCodes.add(code);
      validRecords.push({
        id: `sp-${meta.versionId}-${validRecords.length + 1}`,
        recordCode: code,
        legalDocumentName,
        wardCommune,
        districtCity,
        streetName,
        roadSegment,
        startPoint,
        endPoint,
        landType,
        position,
        unitPrice,
        unit,
        sourcePageOrAppendix,
        effectiveDate,
        importedAt: nowIso,
        versionId: meta.versionId,
        latitude: null,
        longitude: null,
        isDemo: false,
      });
    };

    if (priceInfo.layout === 'long_single_position') {
      let priceRes = parsePriceCellStrictly(row[priceInfo.singlePriceCol] || '');
      // For explicit industrial/SXKD or TMDV rows (e.g. Cụm công nghiệp Sông Cầu in Khánh Vĩnh)
      // whose residential price column is 0 and official NQ 15 price is stored in the SXKD/TMDV column:
      if (priceRes.kind === 'empty_or_zero') {
        const landContextNorm = normalizeHeaderCell(`${landType} ${streetName} ${rawCode}`);
        if (
          colSxkdFallback !== -1 &&
          (landContextNorm.includes('sxkd') ||
            landContextNorm.includes('cum cong nghiep') ||
            landContextNorm.includes('khu cong nghiep') ||
            landContextNorm.includes('ccn') ||
            landContextNorm.includes('kcn'))
        ) {
          const sxkdRes = parsePriceCellStrictly(row[colSxkdFallback] || '');
          if (sxkdRes.kind === 'positive') {
            priceRes = sxkdRes;
          }
        } else if (
          colTmdvFallback !== -1 &&
          (landContextNorm.includes('tmdv') || landContextNorm.includes('thuong mai dich vu'))
        ) {
          const tmdvRes = parsePriceCellStrictly(row[colTmdvFallback] || '');
          if (tmdvRes.kind === 'positive') {
            priceRes = tmdvRes;
          }
        }
      }
      if (priceRes.kind === 'empty_or_zero') {
        skippedZeroOrEmpty += 1;
        continue;
      }
      if (priceRes.kind === 'invalid' || priceRes.value === null) {
        issues.push({
          rowNumber: excelRowNumber,
          severity: 'error',
          field: 'Đơn giá Nhà nước',
          message: priceRes.error || 'Đơn giá Nhà nước không hợp lệ.',
        });
        continue;
      }
      const position = normalizePositionLabel(colPos !== -1 ? row[colPos] || '' : 'Vị trí 1');
      const code = rawCode || `NQ15_${regionCfg.codePrefix}_R${excelRowNumber}`;
      emitRecord(code, position, priceRes.value);
    } else {
      let rowHadPositive = false;
      for (const posCol of priceInfo.widePositionCols) {
        const priceRes = parsePriceCellStrictly(row[posCol.colIndex] || '');
        if (priceRes.kind === 'empty_or_zero') {
          skippedZeroOrEmpty += 1;
          continue;
        }
        if (priceRes.kind === 'invalid' || priceRes.value === null) {
          issues.push({
            rowNumber: excelRowNumber,
            severity: 'error',
            field: `Đơn giá Nhà nước (${posCol.posCode})`,
            message: priceRes.error || `Đơn giá ${posCol.posCode} không hợp lệ.`,
          });
          continue;
        }
        rowHadPositive = true;
        const baseCode = rawCode || `NQ15_${regionCfg.codePrefix}_R${excelRowNumber}`;
        const code = baseCode.toUpperCase().endsWith(`_${posCol.posCode}`)
          ? baseCode
          : `${baseCode}_${posCol.posCode}`;
        emitRecord(code, posCol.positionLabel, priceRes.value);
      }
      if (!rowHadPositive) {
        issues.push({
          rowNumber: excelRowNumber,
          severity: 'warning',
          field: 'Đơn giá Nhà nước',
          message: `Dòng ${excelRowNumber} ("${streetName}") không có đơn giá dương ở bất kỳ vị trí VT nào — đã bỏ qua.`,
        });
      }
    }
  }

  return {
    sheetName: sheet.sheet,
    layout: priceInfo.layout,
    headerRowNumber: headerIdx + 1,
    sourceDataRows: indexedRows.length,
    validRecords,
    skippedZeroOrEmptyPriceCells: skippedZeroOrEmpty,
    duplicateCodesInSheet: Array.from(new Set(duplicateCodes)),
    issues,
  };
}

function parseEcovisSheet(
  sheet: WorkbookSheetInput | null,
  regionCfg: RegionalImportConfig,
  meta: {
    defaultSourceDocument: string;
    effectiveDate: string;
    versionId: string;
  }
): ParsedRegionalSheetResult<EcovisRecord> {
  if (!sheet) {
    return {
      sheetName: null,
      layout: 'none',
      headerRowNumber: null,
      sourceDataRows: 0,
      validRecords: [],
      skippedZeroOrEmptyPriceCells: 0,
      duplicateCodesInSheet: [],
      issues: [],
    };
  }

  const headerLayout = resolveSheetHeaderLayout(sheet.rows);
  const headerIdx = headerLayout.headerRowIdx;
  const headers = headerLayout.headers;
  const sampleDataRows = sheet.rows.slice(headerLayout.dataStartRowIdx, headerLayout.dataStartRowIdx + 30);
  const priceInfo = detectPriceColumnsForKind(headers, 'ecovis', sampleDataRows);
  const issues: ValidationRowIssue[] = [];
  const validRecords: EcovisRecord[] = [];
  const seenCodes = new Set<string>();
  const duplicateCodes: string[] = [];
  let skippedZeroOrEmpty = 0;

  if (priceInfo.layout === 'none') {
    issues.push({
      rowNumber: headerIdx + 1,
      severity: 'error',
      field: 'Đơn giá ECOVIS',
      message: `Không tìm thấy cột đơn giá ECOVIS hợp lệ trong sheet "${sheet.sheet}".`,
    });
    return {
      sheetName: sheet.sheet,
      layout: 'none',
      headerRowNumber: headerIdx + 1,
      sourceDataRows: 0,
      validRecords: [],
      skippedZeroOrEmptyPriceCells: 0,
      duplicateCodesInSheet: [],
      issues,
    };
  }

  const colCode = findFlexibleColumn(headers, [
    (h) => h === 'ma du lieu' || h === 'ma dinh danh' || h === 'ma dl' || h === 'record id',
    (h) => h.includes('ma du lieu') || h.includes('ma dinh danh') || h === 'ma ban ghi' || h === 'ma tuyen' || h === 'ma doan',
  ]);
  const colDistrict = findFlexibleColumn(headers, [
    (h) => h === 'dia ban' || h === 'huyen tp' || h === 'dia ban tai lieu',
    (h) => h === 'huyen thi' || h === 'quan huyen',
  ]);
  const colWard = findFlexibleColumn(headers, [
    (h) => h === 'phuong xa' || h === 'xa phuong' || h === 'xa thi tran',
    (h) => h === 'dia ban phan bo' || h === 'dia ban cu',
    (h) =>
      (h.includes('phuong xa') || h.includes('xa thi tran') || h.includes('xa phuong')) &&
      !h.includes('moi'),
    (h) => h === 'xa' || h === 'phuong' || h === 'thi tran' || h === 'don vi hanh chinh',
  ]);
  const colWardNew = findFlexibleColumn(headers, [
    (h) =>
      h === 'dia gioi moi' ||
      h === 'dia gioi hanh chinh moi' ||
      h === 'ten phuong xa moi' ||
      h === 'dia ban moi',
  ]);
  const colStreet = findFlexibleColumn(headers, [
    (h) => h.includes('ten tuyen duong') || h.includes('ten duong'),
    (h) => h === 'tuyen duong' || h.includes('duong pho') || h === 'duong',
  ]);
  const colStart = findFlexibleColumn(headers, [
    (h) =>
      h.includes('diem dau') ||
      h === 'doan tu' ||
      (h.includes('doan tu') && !h.includes('den')) ||
      (h.includes('doan tuyen tu') && !h.includes('den')) ||
      (h.includes('doan duong tu') && !h.includes('den')) ||
      h === 'tu diem' ||
      h === 'tu',
  ]);
  const colEnd = findFlexibleColumn(headers, [
    (h) =>
      h.includes('diem cuoi') ||
      h === 'doan den' ||
      (h.includes('doan den') && !h.includes('tu')) ||
      (h.includes('doan tuyen den') && !h.includes('tu')) ||
      (h.includes('doan duong den') && !h.includes('tu')) ||
      h === 'den diem' ||
      h === 'den',
  ]);
  const colSegmentCombined = findFlexibleColumn(headers, [
    (h) =>
      (h.includes('doan tuyen') || h.includes('doan duong')) &&
      !h.includes('tu') &&
      !h.includes('den'),
    (h) =>
      h.includes('doan tuyen tu den') ||
      h.includes('doan duong tu den') ||
      ((h.includes('doan tuyen') || h.includes('doan duong')) &&
        h.includes('tu') &&
        h.includes('den')),
  ]);
  const colLandType = findFlexibleColumn(headers, [
    (h) => h === 'loai dat' || h === 'loai dat chi tiet',
    (h) =>
      h === 'nhom phan loai' ||
      h === 'phan khoi nhom dat' ||
      h === 'phan khu quy hoach' ||
      h === 'phan loai dat' ||
      h === 'nhom dat',
  ]);
  const colPos = findFlexibleColumn(headers, [(h) => h === 'vi tri' || (h.includes('vi tri') && !extractWidePositionFromHeader(h))]);
  const colUnit = findFlexibleColumn(headers, [(h) => h === 'don vi tinh' || h === 'dvt goc' || h === 'don vi']);
  const colDoc = findFlexibleColumn(headers, [
    (h) => h.includes('tai lieu nguon') || h.includes('nguon tai lieu'),
  ]);
  const colAppendix = findFlexibleColumn(headers, [
    (h) =>
      h.includes('phu luc ecovis') ||
      h.includes('can cu phu luc') ||
      h.includes('can cu ho so ecovis') ||
      h.includes('dieu khoan muc'),
  ]);
  const colPage = findFlexibleColumn(headers, [(h) => h === 'trang pdf' || h === 'so trang']);
  const colDate = findFlexibleColumn(headers, [(h) => h.includes('thoi diem') || h.includes('ngay khao sat')]);

  const priceColIndices =
    priceInfo.layout === 'long_single_position'
      ? [priceInfo.singlePriceCol]
      : priceInfo.widePositionCols.map((c) => c.colIndex);

  const nowIso = new Date().toISOString();
  const indexedRows = sheet.rows
    .map((row, idx) => ({ row, excelRowNumber: idx + 1 }))
    .slice(headerLayout.dataStartRowIdx)
    .filter(
      ({ row }) =>
        row.some((c) => c.trim().length > 0) &&
        !isInterleavedSectionDividerRow(row, priceColIndices, colCode, colStreet)
    );

  for (const { row, excelRowNumber } of indexedRows) {
    const rawCode = colCode !== -1 ? cleanPlaceholder(row[colCode] || '') : '';
    const rawWard = colWard !== -1 ? cleanPlaceholder(row[colWard] || '') : '';
    const rawWardNew = colWardNew !== -1 ? cleanPlaceholder(row[colWardNew] || '') : '';
    const rawDistrictCell = colDistrict !== -1 ? cleanPlaceholder(row[colDistrict] || '') : '';
    const rawStreet = colStreet !== -1 ? cleanPlaceholder(row[colStreet] || '') : '';
    const rawAppendix = colAppendix !== -1 ? cleanPlaceholder(row[colAppendix] || '') : '';
    const rawPage = colPage !== -1 ? cleanPlaceholder(row[colPage] || '') : '';
    const rawLandType = colLandType !== -1 ? cleanPlaceholder(row[colLandType] || '') : '';

    const landType =
      rawLandType || inferLandTypeFromCodeAppendixOrName(rawCode, rawAppendix, rawStreet, 'Đất ở');

    let wardCommune = rawWard || rawWardNew || 'Toàn địa bàn';
    if (
      rawWard &&
      rawWardNew &&
      normalizeToken(rawWard) !== normalizeToken(rawWardNew) &&
      !rawWard.includes('(') &&
      !normalizeToken(rawWard).includes('toan huyen') &&
      !normalizeToken(rawWard).includes('toan tp')
    ) {
      wardCommune = `${rawWard} (${rawWardNew})`;
    }

    const detectedRowRegion = detectSupportedRegionFromText(rawDistrictCell);
    const districtCity =
      detectedRowRegion && detectedRowRegion !== regionCfg.id
        ? getRegionalConfig(detectedRowRegion).canonicalDistrict
        : regionCfg.canonicalDistrict;

    const streetName = rawStreet || landType || '-';

    let roadSegment = '';
    const startPoint = colStart !== -1 ? cleanPlaceholder(row[colStart] || '') : '';
    const endPoint = colEnd !== -1 ? cleanPlaceholder(row[colEnd] || '') : '';
    if (startPoint || endPoint) {
      roadSegment = startPoint && endPoint ? `${startPoint} – ${endPoint}` : startPoint || endPoint;
    } else if (colSegmentCombined !== -1) {
      roadSegment = cleanPlaceholder(row[colSegmentCombined] || '');
    }

    const sourceDocument =
      (colDoc !== -1 ? cleanPlaceholder(row[colDoc] || '') : '') || meta.defaultSourceDocument;
    const appendixAndPage =
      [rawAppendix, rawPage ? `Trang ${rawPage}` : ''].filter(Boolean).join(' · ') ||
      `Sheet ${sheet.sheet}`;
    const unit = (colUnit !== -1 ? cleanPlaceholder(row[colUnit] || '') : '') || 'đ/m²';
    const surveyOrReportDate =
      (colDate !== -1 ? cleanPlaceholder(row[colDate] || '') : '') || meta.effectiveDate;

    const emitRecord = (code: string, position: string, surveyUnitPrice: number) => {
      if (seenCodes.has(code)) {
        duplicateCodes.push(code);
        issues.push({
          rowNumber: excelRowNumber,
          severity: 'warning',
          field: 'Mã dữ liệu',
          message: `Trùng mã dữ liệu ECOVIS "${code}" trong sheet "${sheet.sheet}" — bỏ qua bản ghi trùng.`,
        });
        return;
      }
      seenCodes.add(code);
      validRecords.push({
        id: `eco-${meta.versionId}-${validRecords.length + 1}`,
        recordCode: code,
        wardCommune,
        districtCity,
        streetName,
        roadSegment,
        landType,
        position,
        surveyUnitPrice,
        unit,
        sourceDocument,
        appendixAndPage,
        surveyOrReportDate,
        importedAt: nowIso,
        versionId: meta.versionId,
        latitude: null,
        longitude: null,
        isDemo: false,
      });
    };

    if (priceInfo.layout === 'long_single_position') {
      const priceRes = parsePriceCellStrictly(row[priceInfo.singlePriceCol] || '');
      if (priceRes.kind === 'empty_or_zero') {
        skippedZeroOrEmpty += 1;
        continue;
      }
      if (priceRes.kind === 'invalid' || priceRes.value === null) {
        issues.push({
          rowNumber: excelRowNumber,
          severity: 'error',
          field: 'Đơn giá ECOVIS',
          message: priceRes.error || 'Đơn giá ECOVIS không hợp lệ.',
        });
        continue;
      }
      const position = normalizePositionLabel(colPos !== -1 ? row[colPos] || '' : 'Vị trí 1');
      const code = rawCode || `ECO_${regionCfg.codePrefix}_R${excelRowNumber}`;
      emitRecord(code, position, priceRes.value);
    } else {
      let rowHadPositive = false;
      for (const posCol of priceInfo.widePositionCols) {
        const priceRes = parsePriceCellStrictly(row[posCol.colIndex] || '');
        if (priceRes.kind === 'empty_or_zero') {
          skippedZeroOrEmpty += 1;
          continue;
        }
        if (priceRes.kind === 'invalid' || priceRes.value === null) {
          issues.push({
            rowNumber: excelRowNumber,
            severity: 'error',
            field: `Đơn giá ECOVIS (${posCol.posCode})`,
            message: priceRes.error || `Đơn giá ECOVIS ${posCol.posCode} không hợp lệ.`,
          });
          continue;
        }
        rowHadPositive = true;
        const baseCode = rawCode || `ECO_${regionCfg.codePrefix}_R${excelRowNumber}`;
        const code = baseCode.toUpperCase().endsWith(`_${posCol.posCode}`)
          ? baseCode
          : `${baseCode}_${posCol.posCode}`;
        emitRecord(code, posCol.positionLabel, priceRes.value);
      }
      if (!rowHadPositive) {
        issues.push({
          rowNumber: excelRowNumber,
          severity: 'warning',
          field: 'Đơn giá ECOVIS',
          message: `Dòng ${excelRowNumber} ("${streetName}") không có đơn giá ECOVIS dương ở bất kỳ vị trí VT nào — đã bỏ qua.`,
        });
      }
    }
  }

  return {
    sheetName: sheet.sheet,
    layout: priceInfo.layout,
    headerRowNumber: headerIdx + 1,
    sourceDataRows: indexedRows.length,
    validRecords,
    skippedZeroOrEmptyPriceCells: skippedZeroOrEmpty,
    duplicateCodesInSheet: Array.from(new Set(duplicateCodes)),
    issues,
  };
}

/**
 * Verifies that the actual workbook content genuinely matches the Admin-selected region.
 * Evaluates workbook content (sheet names, banner rows, Tong Quan metadata, district columns,
 * record code prefixes, and ward names) independently from the filename, and rejects the import
 * if the filename contradicts the actual workbook content or if no region can be identified.
 */
export function verifyWorkbookRegionMatch(
  sheets: WorkbookSheetInput[],
  fileName: string,
  selectedRegionId: SupportedRegionId
): RegionalMatchCheck {
  const selectedCfg = getRegionalConfig(selectedRegionId);
  const contentScores = new Map<SupportedRegionId, number>();
  const evidenceMap = new Map<SupportedRegionId, string[]>();

  const addContentEvidence = (regionId: SupportedRegionId, weight: number, note: string) => {
    contentScores.set(regionId, (contentScores.get(regionId) ?? 0) + weight);
    const list = evidenceMap.get(regionId) ?? [];
    if (list.length < 5 && !list.includes(note)) {
      list.push(note);
      evidenceMap.set(regionId, list);
    }
  };

  // 1. Filename signal (tracked separately to detect filename-vs-content contradictions)
  const fileNameRegion = detectSupportedRegionFromText(fileName);

  // 2. Actual workbook content signals: sheet names, banners, overview, district/code/ward columns
  for (const ws of sheets) {
    const fromSheetName = detectSupportedRegionFromText(ws.sheet);
    if (fromSheetName) {
      addContentEvidence(fromSheetName, 30, `Tên sheet "${ws.sheet}"`);
    }

    const nameNorm = normalizeHeaderCell(ws.sheet);
    if (nameNorm.includes('tong quan')) {
      const topText = ws.rows
        .slice(0, 12)
        .map((r) => r.join(' '))
        .join(' ');
      const fromOverview = detectSupportedRegionFromText(topText);
      if (fromOverview) {
        addContentEvidence(fromOverview, 25, `Sheet "${ws.sheet}"`);
      }
    }

    const headerLayout = resolveSheetHeaderLayout(ws.rows);
    const headerIdx = headerLayout.headerRowIdx;

    // Check banner row(s) above the header if present (e.g. Ninh Hòa, Khánh Vĩnh, PROMPT04)
    if (headerIdx > 0) {
      const bannerText = ws.rows
        .slice(0, headerIdx)
        .map((r) => r.join(' '))
        .join(' ');
      const fromBanner = detectSupportedRegionFromText(bannerText);
      if (fromBanner) {
        addContentEvidence(fromBanner, 25, `Tiêu đề sheet "${ws.sheet}"`);
      }
    }

    const headers = headerLayout.headers;
    const colDistrict = findFlexibleColumn(headers, [
      (h) => h === 'dia ban' || h === 'huyen thi' || h === 'huyen tp' || h === 'dia ban tai lieu',
    ]);
    const colCode = findFlexibleColumn(headers, [
      (h) => h === 'ma du lieu' || h === 'ma dinh danh' || h === 'ma dl' || h === 'record id' || h === 'ma ban ghi' || h === 'ma tuyen',
    ]);
    const colWard = findFlexibleColumn(headers, [
      (h) => h === 'phuong xa' || h === 'xa phuong' || h === 'xa thi tran' || h === 'dia ban cu',
      (h) =>
        (h.includes('phuong xa') || h.includes('xa thi tran') || h.includes('xa phuong')) &&
        !h.includes('moi'),
      (h) => h === 'xa' || h === 'phuong' || h === 'thi tran',
    ]);

    const sampleRows = ws.rows.slice(headerLayout.dataStartRowIdx, headerLayout.dataStartRowIdx + 35);
    const districtHits = new Map<SupportedRegionId, number>();
    const codePrefixHits = new Map<SupportedRegionId, number>();
    const wardHits = new Map<SupportedRegionId, number>();

    for (const r of sampleRows) {
      if (colDistrict !== -1 && r[colDistrict]) {
        const reg = detectSupportedRegionFromText(r[colDistrict]);
        if (reg) districtHits.set(reg, (districtHits.get(reg) ?? 0) + 1);
      }
      if (colCode !== -1 && r[colCode]) {
        const codeUpper = r[colCode].trim().toUpperCase();
        for (const cfg of SUPPORTED_IMPORT_REGIONS) {
          if (
            codeUpper.startsWith(`${cfg.codePrefix}_`) ||
            codeUpper.includes(`_${cfg.codePrefix}_`)
          ) {
            codePrefixHits.set(cfg.id, (codePrefixHits.get(cfg.id) ?? 0) + 1);
          }
        }
      }
      if (colWard !== -1 && r[colWard]) {
        const wNorm = normalizeToken(r[colWard]);
        const directWardRegion = detectSupportedRegionFromText(r[colWard]);
        if (directWardRegion) {
          wardHits.set(directWardRegion, (wardHits.get(directWardRegion) ?? 0) + 1);
        }
        for (const cfg of SUPPORTED_IMPORT_REGIONS) {
          if (cfg.id === directWardRegion) continue;
          const pre2025 = KHANH_HOA_ADMIN_UNITS_PRE_2025.find((d) => d.name === cfg.canonicalDistrict);
          if (!pre2025) continue;
          const matched = pre2025.wards.some((w) => {
            const core = normalizeToken(w).replace(/^(phuong|xa|thi tran)\s+/, '');
            return core.length >= 4 && wNorm.includes(core);
          });
          if (matched) {
            wardHits.set(cfg.id, (wardHits.get(cfg.id) ?? 0) + 1);
          }
        }
      }
    }

    districtHits.forEach((cnt, reg) => {
      if (cnt >= 2) addContentEvidence(reg, 25, `Cột địa bàn trong "${ws.sheet}" (${cnt} dòng mẫu)`);
    });
    codePrefixHits.forEach((cnt, reg) => {
      if (cnt >= 3) {
        addContentEvidence(
          reg,
          15,
          `Tiền tố mã dữ liệu "${getRegionalConfig(reg).codePrefix}" trong "${ws.sheet}"`
        );
      }
    });
    wardHits.forEach((cnt, reg) => {
      if (cnt >= 3) addContentEvidence(reg, 15, `Danh mục xã/phường trong "${ws.sheet}"`);
    });
  }

  const ranked = Array.from(contentScores.entries()).sort((a, b) => b[1] - a[1]);
  if (ranked.length === 0) {
    return {
      ok: false,
      selectedRegionId,
      detectedRegionId: null,
      detectedRegionLabel: null,
      conflictingRegions: [],
      evidence: fileNameRegion ? [`Tên file "${fileName}" (chưa đủ bằng chứng nội dung)`] : [],
      message: `Không nhận diện được địa bàn từ nội dung thực tế trong tệp "${fileName}". Hệ thống không chỉ dựa vào tên file; vui lòng kiểm tra lại đúng tệp dữ liệu của ${selectedCfg.displayLabel}.`,
    };
  }

  const [topRegionId, topScore] = ranked[0];
  const topCfg = getRegionalConfig(topRegionId);

  // Explicit filename vs actual workbook content contradiction check
  if (fileNameRegion !== null && fileNameRegion !== topRegionId) {
    const fileRegionCfg = getRegionalConfig(fileNameRegion);
    return {
      ok: false,
      selectedRegionId,
      detectedRegionId: topRegionId,
      detectedRegionLabel: topCfg.displayLabel,
      conflictingRegions: [fileNameRegion, topRegionId].filter((id) => id !== selectedRegionId),
      evidence: [
        `Tên file "${fileName}" gợi ý ${fileRegionCfg.displayLabel}`,
        ...(evidenceMap.get(topRegionId) ?? []),
      ],
      message: `Mâu thuẫn giữa tên file và nội dung workbook! Tên file "${fileName}" ghi ${fileRegionCfg.displayLabel}, nhưng nội dung thực tế bên trong thuộc ${topCfg.displayLabel}. Hệ thống đã từ chối import để tránh ghi nhầm dữ liệu.`,
    };
  }

  const conflictingRegions = ranked
    .filter(([regId, sc]) => regId !== selectedRegionId && sc >= 25)
    .map(([regId]) => regId);

  if (topRegionId !== selectedRegionId) {
    return {
      ok: false,
      selectedRegionId,
      detectedRegionId: topRegionId,
      detectedRegionLabel: topCfg.displayLabel,
      conflictingRegions,
      evidence: evidenceMap.get(topRegionId) ?? [],
      message: `Sai địa bàn! Nội dung tệp "${fileName}" được nhận diện thuộc ${topCfg.displayLabel} (không khớp địa bàn đang chọn: ${selectedCfg.displayLabel}). Hệ thống đã chặn import để tránh ghi nhầm dữ liệu.`,
    };
  }

  if (conflictingRegions.length > 0 && (contentScores.get(conflictingRegions[0]) ?? 0) >= topScore * 0.6) {
    const conflictLabels = conflictingRegions.map((id) => getRegionalConfig(id).displayLabel).join(', ');
    return {
      ok: false,
      selectedRegionId,
      detectedRegionId: topRegionId,
      detectedRegionLabel: topCfg.displayLabel,
      conflictingRegions,
      evidence: evidenceMap.get(topRegionId) ?? [],
      message: `Tệp "${fileName}" chứa dấu hiệu trộn lẫn nhiều địa bàn (${topCfg.displayLabel} và ${conflictLabels}). Vui lòng tách riêng tệp theo từng địa bàn trước khi import.`,
    };
  }

  const finalEvidence = [...(evidenceMap.get(topRegionId) ?? [])];
  if (fileNameRegion === topRegionId && finalEvidence.length < 5) {
    finalEvidence.push(`Tên file "${fileName}" khớp địa bàn`);
  }

  return {
    ok: true,
    selectedRegionId,
    detectedRegionId: topRegionId,
    detectedRegionLabel: topCfg.displayLabel,
    conflictingRegions: [],
    evidence: finalEvidence,
    message: `Khớp địa bàn ${selectedCfg.displayLabel} (đối chiếu từ nội dung workbook).`,
  };
}

/**
 * Full pure parser for any regional Khánh Hòa Excel workbook (State Price + ECOVIS in one file).
 */
export function parseRegionalExcelWorkbook(
  sheets: WorkbookSheetInput[],
  fileName: string,
  selectedRegionId: SupportedRegionId,
  options?: {
    stateSourceDocument?: string;
    ecovisSourceDocument?: string;
    effectiveDate?: string;
    stateVersionId?: string;
    ecovisVersionId?: string;
  }
): RegionalWorkbookParseResult {
  const selectedRegion = getRegionalConfig(selectedRegionId);
  const effectiveDate = options?.effectiveDate?.trim() || '2026-01-01';
  const stateSourceDocument =
    options?.stateSourceDocument?.trim() || 'Nghị quyết 15/2025/NQ-HĐND tỉnh Khánh Hòa';
  const ecovisSourceDocument =
    options?.ecovisSourceDocument?.trim() || 'Báo cáo khảo sát giá đất ECOVIS (187/2025/39/BC-E.AFA)';

  const regionCheck = verifyWorkbookRegionMatch(sheets, fileName, selectedRegionId);
  const { classified, stateSheet, ecovisSheet } = classifyRegionalWorkbookSheets(sheets);

  const statePrice = parseStatePriceSheet(stateSheet, selectedRegion, {
    defaultSourceDocument: stateSourceDocument,
    effectiveDate,
    versionId: options?.stateVersionId || `state_${selectedRegionId}_preview`,
  });

  const ecovis = parseEcovisSheet(ecovisSheet, selectedRegion, {
    defaultSourceDocument: ecovisSourceDocument,
    effectiveDate,
    versionId: options?.ecovisVersionId || `ecovis_${selectedRegionId}_preview`,
  });

  const blockingErrors: string[] = [];
  if (!regionCheck.ok) {
    blockingErrors.push(regionCheck.message);
  }
  if (!stateSheet && !ecovisSheet) {
    blockingErrors.push(
      `Không phát hiện sheet Giá Nhà nước (NQ 15) hoặc sheet Giá ECOVIS hợp lệ trong tệp "${fileName}".`
    );
  }
  const stateErrors = statePrice.issues.filter((i) => i.severity === 'error');
  const ecovisErrors = ecovis.issues.filter((i) => i.severity === 'error');
  if (stateErrors.length > 0) {
    blockingErrors.push(`Sheet Giá Nhà nước có ${stateErrors.length} lỗi định dạng cần xử lý trước khi nạp.`);
  }
  if (ecovisErrors.length > 0) {
    blockingErrors.push(`Sheet Giá ECOVIS có ${ecovisErrors.length} lỗi định dạng cần xử lý trước khi nạp.`);
  }
  if (statePrice.validRecords.length === 0 && ecovis.validRecords.length === 0) {
    blockingErrors.push('Không trích xuất được bản ghi giá đất hợp lệ nào từ tệp Excel.');
  }

  return {
    fileName,
    selectedRegion,
    sheets: classified,
    regionCheck,
    statePrice,
    ecovis,
    hasAnyBlockingError: blockingErrors.length > 0,
    canProceedToMerge: blockingErrors.length === 0,
    blockingErrors,
  };
}

function canonicalizeLandTypeForMerge(rawLandType: string): string {
  const norm = normalizeToken(rawLandType);
  if (norm === 'dat o do thi' || norm === 'dat o tai do thi' || norm === 'odt') {
    return 'dat o do thi';
  }
  if (norm === 'dat o nong thon' || norm === 'dat o tai nong thon' || norm === 'ont') {
    return 'dat o nong thon';
  }
  if (
    norm === 'dat o ven truc chinh' ||
    norm === 'dat o ven truc chinh giao thong' ||
    norm === 'dat o ven truc chinh giao thong nong thon'
  ) {
    return 'dat o ven truc chinh';
  }
  return norm;
}

function normalizeWardForMerge(rawWard: string, rawDistrict?: string): string {
  const resolved = rawWard ? resolveCanonicalWardPre2025(rawWard, rawDistrict) : null;
  const baseWard = resolved
    ? resolved.ward
    : (rawWard || '').replace(/\s*\([^)]*\)\s*$/, '').trim() || rawWard || '';
  return normalizeToken(baseWard)
    .replace(/\b(phuong|xa|thi tran|tt|p)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeCompositeSegmentKey(
  record: Pick<
    StateLandPriceRecord | EcovisRecord,
    'wardCommune' | 'streetName' | 'roadSegment' | 'landType' | 'position'
  > & { districtCity?: string }
): string {
  const ward = normalizeWardForMerge(record.wardCommune || '', record.districtCity);
  const street = normalizeToken(record.streetName || '')
    .replace(/^duong\s+/, '')
    .trim();
  const seg = normalizeToken(record.roadSegment || '');
  const land = canonicalizeLandTypeForMerge(record.landType || '');
  const pos = normalizeToken(normalizePositionLabel(record.position || ''));
  return [ward, street, seg, land, pos].join('|');
}

function getRecordPrice(
  datasetKind: 'state_price' | 'ecovis',
  rec: StateLandPriceRecord | EcovisRecord
): number {
  return datasetKind === 'state_price'
    ? (rec as StateLandPriceRecord).unitPrice
    : (rec as EcovisRecord).surveyUnitPrice;
}

function isSameRecordContent(
  datasetKind: 'state_price' | 'ecovis',
  existing: StateLandPriceRecord | EcovisRecord,
  incoming: StateLandPriceRecord | EcovisRecord
): boolean {
  if (getRecordPrice(datasetKind, existing) !== getRecordPrice(datasetKind, incoming)) {
    return false;
  }
  if (
    normalizeWardForMerge(existing.wardCommune, existing.districtCity) !==
    normalizeWardForMerge(incoming.wardCommune, incoming.districtCity)
  ) {
    return false;
  }
  if (
    normalizeToken(existing.streetName).replace(/^duong\s+/, '').trim() !==
    normalizeToken(incoming.streetName).replace(/^duong\s+/, '').trim()
  ) {
    return false;
  }
  if (normalizeToken(existing.roadSegment) !== normalizeToken(incoming.roadSegment)) return false;
  if (canonicalizeLandTypeForMerge(existing.landType) !== canonicalizeLandTypeForMerge(incoming.landType)) {
    return false;
  }
  if (
    normalizeToken(normalizePositionLabel(existing.position)) !==
    normalizeToken(normalizePositionLabel(incoming.position))
  ) {
    return false;
  }
  return true;
}

/**
 * Computes a safe, deterministic regional merge plan for either `state_price` or `ecovis`.
 * Guarantees:
 * - Other regions' records are NEVER modified or removed (100% preserved).
 * - Re-uploading the exact same file produces ZERO duplicates (`isExactNoOpReupload === true`).
 * - Matched existing road/segment recordCodes are preserved where semantic identity matches.
 * - Ambiguous composite matches are explicitly surfaced for Admin review.
 */
export function buildRegionalDatasetMergePlan<T extends StateLandPriceRecord | EcovisRecord>(params: {
  datasetKind: 'state_price' | 'ecovis';
  regionId: SupportedRegionId;
  mode: RegionalUpdateMode;
  existingRecords: readonly T[];
  incomingRecords: readonly T[];
}): RegionalMergePlan<T> {
  const { datasetKind, regionId, mode, existingRecords, incomingRecords } = params;
  const regionCfg = getRegionalConfig(regionId);

  const otherRegionsRecords: T[] = [];
  const existingInRegion: T[] = [];

  for (const rec of existingRecords) {
    if (doesRecordBelongToSupportedRegion(rec, regionId)) {
      existingInRegion.push(rec);
    } else {
      otherRegionsRecords.push(rec);
    }
  }

  // Index existing regional records by recordCode and by composite semantic key
  const existingByCode = new Map<string, T>();
  const existingByComposite = new Map<string, T[]>();
  for (const rec of existingInRegion) {
    const codeKey = rec.recordCode.trim().toUpperCase();
    if (codeKey) existingByCode.set(codeKey, rec);
    const compKey = normalizeCompositeSegmentKey(rec);
    const bucket = existingByComposite.get(compKey) ?? [];
    bucket.push(rec);
    existingByComposite.set(compKey, bucket);
  }

  // Deduplicate incoming records within the uploaded file itself
  const dedupedIncoming: T[] = [];
  const seenIncomingCode = new Set<string>();
  const seenIncomingComposite = new Set<string>();
  let duplicateInFileSkippedCount = 0;

  for (const rec of incomingRecords) {
    const codeKey = rec.recordCode.trim().toUpperCase();
    const compKey = normalizeCompositeSegmentKey(rec);
    if (seenIncomingCode.has(codeKey)) {
      duplicateInFileSkippedCount += 1;
      continue;
    }
    // Same semantic key + same price inside same file = duplicate
    const exactSig = `${compKey}|${getRecordPrice(datasetKind, rec)}`;
    if (seenIncomingComposite.has(exactSig)) {
      duplicateInFileSkippedCount += 1;
      continue;
    }
    seenIncomingCode.add(codeKey);
    seenIncomingComposite.add(exactSig);
    dedupedIncoming.push(rec);
  }

  // Match incoming against existingInRegion
  let newCount = 0;
  let updatedCount = 0;
  let unchangedCount = 0;
  const ambiguousConflicts: string[] = [];
  const matchedExistingCodes = new Set<string>();
  const resolvedIncoming: T[] = [];
  const usedFinalCodes = new Set<string>(
    otherRegionsRecords.map((r) => r.recordCode.trim().toUpperCase())
  );

  const ensureUniqueCode = (preferredCode: string): string => {
    let candidate = preferredCode.trim();
    if (!usedFinalCodes.has(candidate.toUpperCase())) {
      usedFinalCodes.add(candidate.toUpperCase());
      return candidate;
    }
    let suffix = 2;
    while (usedFinalCodes.has(`${candidate}_${suffix}`.toUpperCase())) {
      suffix += 1;
    }
    const unique = `${candidate}_${suffix}`;
    usedFinalCodes.add(unique.toUpperCase());
    return unique;
  };

  for (const inc of dedupedIncoming) {
    const codeKey = inc.recordCode.trim().toUpperCase();
    let matchedExisting: T | null = existingByCode.get(codeKey) ?? null;

    if (!matchedExisting) {
      const compKey = normalizeCompositeSegmentKey(inc);
      const candidates = (existingByComposite.get(compKey) ?? []).filter(
        (c) => !matchedExistingCodes.has(c.recordCode.trim().toUpperCase())
      );
      if (candidates.length === 1) {
        matchedExisting = candidates[0];
      } else if (candidates.length > 1) {
        ambiguousConflicts.push(
          `Trùng nhiều bản ghi cùng tuyến/đoạn/vị trí tại ${inc.wardCommune} – ${inc.streetName} (${inc.position}) nhưng khác mã dữ liệu (${candidates.map((c) => c.recordCode).join(', ')}).`
        );
      }
    }

    if (matchedExisting) {
      matchedExistingCodes.add(matchedExisting.recordCode.trim().toUpperCase());
      // Preserve existing recordCode and GPS coordinates if incoming lacks GPS
      const mergedRecord: T = {
        ...inc,
        recordCode: ensureUniqueCode(matchedExisting.recordCode),
        latitude: inc.latitude ?? matchedExisting.latitude ?? null,
        longitude: inc.longitude ?? matchedExisting.longitude ?? null,
        coordinateNote: inc.coordinateNote || matchedExisting.coordinateNote,
      };
      if (isSameRecordContent(datasetKind, matchedExisting, mergedRecord)) {
        unchangedCount += 1;
      } else {
        updatedCount += 1;
      }
      resolvedIncoming.push(mergedRecord);
    } else {
      newCount += 1;
      resolvedIncoming.push({
        ...inc,
        recordCode: ensureUniqueCode(inc.recordCode),
      });
    }
  }

  let finalRegionRecords: T[];
  let removedFromRegionCount = 0;

  if (mode === 'replace_region') {
    finalRegionRecords = resolvedIncoming;
    removedFromRegionCount = Math.max(0, existingInRegion.length - matchedExistingCodes.size);
  } else {
    // merge_upsert: keep unmatched existing records in the same region + resolved incoming
    const keptExistingUnmatched: T[] = [];
    for (const ex of existingInRegion) {
      if (!matchedExistingCodes.has(ex.recordCode.trim().toUpperCase())) {
        keptExistingUnmatched.push({
          ...ex,
          recordCode: ensureUniqueCode(ex.recordCode),
        });
      }
    }
    finalRegionRecords = [...keptExistingUnmatched, ...resolvedIncoming];
    removedFromRegionCount = 0;
  }

  const finalRecords = [...otherRegionsRecords, ...finalRegionRecords];
  const isExactNoOpReupload =
    newCount === 0 &&
    updatedCount === 0 &&
    removedFromRegionCount === 0 &&
    existingInRegion.length === finalRegionRecords.length;

  return {
    datasetKind,
    regionId,
    regionLabel: regionCfg.displayLabel,
    mode,
    existingTotalCount: existingRecords.length,
    otherRegionsPreservedCount: otherRegionsRecords.length,
    existingInRegionCount: existingInRegion.length,
    incomingValidCount: dedupedIncoming.length,
    newCount,
    updatedCount,
    unchangedCount,
    removedFromRegionCount,
    duplicateInFileSkippedCount,
    ambiguousConflicts,
    finalRecords,
    isExactNoOpReupload,
  };
}
