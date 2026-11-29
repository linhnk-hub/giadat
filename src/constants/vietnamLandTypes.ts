import { normalizeVietnameseText } from '../utils/formatters';

export interface VietnamLandTypeItem {
  readonly name: string;
  readonly code: string;
  readonly keywords?: string;
}

export interface VietnamLandTypeGroup {
  readonly id: 'agricultural' | 'non_agricultural' | 'unused';
  readonly label: string;
  readonly items: readonly VietnamLandTypeItem[];
}

/**
 * Danh mục phân loại đất hiện hành theo Điều 9 Luật Đất đai số 31/2024/QH15
 * và Nghị định số 102/2024/NĐ-CP (ký hiệu loại đất theo Thông tư 08/2024/TT-BTNMT).
 * Chỉ sử dụng các nhóm/loại đất có căn cứ pháp lý rõ ràng.
 */
export const VIETNAM_LAND_TYPE_GROUPS: readonly VietnamLandTypeGroup[] = [
  {
    id: 'non_agricultural',
    label: 'Nhóm đất phi nông nghiệp (Điều 9 Luật Đất đai 2024)',
    items: [
      {
        name: 'Đất ở tại đô thị',
        code: 'ODT',
        keywords: 'ODT dat o do thi tho cu',
      },
      {
        name: 'Đất ở tại nông thôn',
        code: 'ONT',
        keywords: 'ONT dat o nong thon tho cu',
      },
      {
        name: 'Đất thương mại, dịch vụ',
        code: 'TMD',
        keywords: 'TMD thuong mai dich vu tmdv',
      },
      {
        name: 'Đất sản xuất, kinh doanh phi nông nghiệp',
        code: 'CSK',
        keywords: 'CSK sxkd san xuat kinh doanh phi nong nghiep',
      },
      {
        name: 'Đất cơ sở sản xuất phi nông nghiệp',
        code: 'SKC',
        keywords: 'SKC co so san xuat phi nong nghiep',
      },
      {
        name: 'Đất khu công nghiệp, cụm công nghiệp',
        code: 'SKK',
        keywords: 'SKK SKN khu cong nghiep cum cong nghiep',
      },
      {
        name: 'Đất sử dụng cho hoạt động khoáng sản',
        code: 'SKS',
        keywords: 'SKS khoang san',
      },
      {
        name: 'Đất xây dựng trụ sở cơ quan',
        code: 'TSC',
        keywords: 'TSC tru so co quan',
      },
      {
        name: 'Đất sử dụng vào mục đích quốc phòng, an ninh',
        code: 'CQP/CAN',
        keywords: 'CQP CAN quoc phong an ninh',
      },
      {
        name: 'Đất xây dựng công trình sự nghiệp',
        code: 'DSN',
        keywords: 'DSN DGD DYT DVH DTT cong trinh su nghiep giao duc y te van hoa the thao',
      },
      {
        name: 'Đất sử dụng vào mục đích công cộng',
        code: 'DCC',
        keywords: 'DCC cong cong',
      },
      {
        name: 'Đất công trình giao thông',
        code: 'DGT',
        keywords: 'DGT giao thong',
      },
      {
        name: 'Đất công trình thủy lợi',
        code: 'DTL',
        keywords: 'DTL thuy loi',
      },
      {
        name: 'Đất khu vui chơi, giải trí công cộng, sinh hoạt cộng đồng',
        code: 'DKV',
        keywords: 'DKV DSH vui choi giai tri cong cong sinh hoat cong dong',
      },
      {
        name: 'Đất tôn giáo',
        code: 'TON',
        keywords: 'TON ton giao',
      },
      {
        name: 'Đất tín ngưỡng',
        code: 'TIN',
        keywords: 'TIN tin nguong',
      },
      {
        name: 'Đất nghĩa trang, nhà tang lễ, cơ sở hỏa táng; đất cơ sở lưu giữ tro cốt',
        code: 'NTD',
        keywords: 'NTD nghia trang nha tang le hoa tang tro cot',
      },
      {
        name: 'Đất có mặt nước chuyên dùng',
        code: 'MNC',
        keywords: 'MNC mat nuoc chuyen dung',
      },
      {
        name: 'Đất phi nông nghiệp khác',
        code: 'PNK',
        keywords: 'PNK phi nong nghiep khac',
      },
    ],
  },
  {
    id: 'agricultural',
    label: 'Nhóm đất nông nghiệp (Điều 9 Luật Đất đai 2024)',
    items: [
      {
        name: 'Đất trồng cây hằng năm',
        code: 'CHN',
        keywords: 'CHN cay hang nam cay hang nam',
      },
      {
        name: 'Đất trồng lúa',
        code: 'LUC',
        keywords: 'LUC LUK dat lua trong lua',
      },
      {
        name: 'Đất trồng cây hằng năm khác',
        code: 'HNK',
        keywords: 'HNK BHK NHK cay hang nam khac',
      },
      {
        name: 'Đất trồng cây lâu năm',
        code: 'CLN',
        keywords: 'CLN cay lau nam',
      },
      {
        name: 'Đất lâm nghiệp',
        code: 'LNP',
        keywords: 'LNP lam nghiep dat rung',
      },
      {
        name: 'Đất rừng đặc dụng',
        code: 'RDD',
        keywords: 'RDD rung dac dung',
      },
      {
        name: 'Đất rừng phòng hộ',
        code: 'RPH',
        keywords: 'RPH rung phong ho',
      },
      {
        name: 'Đất rừng sản xuất',
        code: 'RSX',
        keywords: 'RSX rung san xuat',
      },
      {
        name: 'Đất nuôi trồng thủy sản',
        code: 'NTS',
        keywords: 'NTS nuoi trong thuy san',
      },
      {
        name: 'Đất chăn nuôi tập trung',
        code: 'CNT',
        keywords: 'CNT chan nuoi tap trung',
      },
      {
        name: 'Đất làm muối',
        code: 'LMU',
        keywords: 'LMU lam muoi',
      },
      {
        name: 'Đất nông nghiệp khác',
        code: 'NKH',
        keywords: 'NKH nong nghiep khac',
      },
    ],
  },
  {
    id: 'unused',
    label: 'Nhóm đất chưa sử dụng (Điều 9 Luật Đất đai 2024)',
    items: [
      {
        name: 'Đất chưa sử dụng',
        code: 'CSD',
        keywords: 'CSD BCS DCS NCS chua su dung',
      },
    ],
  },
] as const;

export const ALL_VIETNAM_LAND_TYPES: readonly VietnamLandTypeItem[] =
  VIETNAM_LAND_TYPE_GROUPS.flatMap((g) => [...g.items]);

export interface GroupedSelectOptionsResult {
  flatOptions: string[];
  groups: Array<{ label: string; options: string[] }>;
  searchKeywords: Record<string, string>;
}

/**
 * Builds grouped land-type dropdown options combining the full official Vietnamese
 * statutory catalog with any additional unique land-type labels present in the
 * currently active dataset (without altering any dataset records).
 */
export function buildGroupedLandTypeOptions(
  datasetLandTypes: readonly string[] = []
): GroupedSelectOptionsResult {
  const seenNormalized = new Set<string>();
  const groups: Array<{ label: string; options: string[] }> = [];
  const flatOptions: string[] = [];
  const searchKeywords: Record<string, string> = {};

  for (const group of VIETNAM_LAND_TYPE_GROUPS) {
    const opts: string[] = [];
    for (const item of group.items) {
      const norm = normalizeVietnameseText(item.name);
      if (seenNormalized.has(norm)) continue;
      seenNormalized.add(norm);
      opts.push(item.name);
      flatOptions.push(item.name);
      searchKeywords[item.name] = [item.code, item.keywords || ''].filter(Boolean).join(' ');
    }
    if (opts.length > 0) {
      groups.push({ label: group.label, options: opts });
    }
  }

  const extraDatasetTypes: string[] = [];
  for (const raw of datasetLandTypes) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const norm = normalizeVietnameseText(trimmed);
    if (!norm || seenNormalized.has(norm)) continue;
    seenNormalized.add(norm);
    extraDatasetTypes.push(trimmed);
    flatOptions.push(trimmed);
  }

  if (extraDatasetTypes.length > 0) {
    extraDatasetTypes.sort((a, b) => a.localeCompare(b, 'vi'));
    groups.push({
      label: 'Phân loại bổ sung theo bảng giá hiện hành',
      options: extraDatasetTypes,
    });
  }

  return { flatOptions, groups, searchKeywords };
}

/**
 * Conservatively detect an explicitly printed statutory Vietnamese land type
 * from OCR text (only returns a value when an unambiguous statutory phrase appears).
 */
export function detectStatutoryLandTypeFromText(rawText: string): string {
  if (!rawText || typeof rawText !== 'string') return '';
  const norm = normalizeVietnameseText(rawText);
  if (!norm) return '';

  // Match longer / more specific official phrases first
  const sorted = [...ALL_VIETNAM_LAND_TYPES].sort((a, b) => b.name.length - a.name.length);
  for (const item of sorted) {
    const itemNorm = normalizeVietnameseText(item.name);
    if (itemNorm.length >= 10 && norm.includes(itemNorm)) {
      return item.name;
    }
  }

  // Common short legal phrases appearing on Vietnamese land documents/watermarks
  if (/\bdat o do thi\b/.test(norm)) return 'Đất ở tại đô thị';
  if (/\bdat o nong thon\b/.test(norm)) return 'Đất ở tại nông thôn';
  if (/\bdat thuong mai dich vu\b/.test(norm)) return 'Đất thương mại, dịch vụ';
  if (/\bdat trong cay hang nam\b/.test(norm)) return 'Đất trồng cây hằng năm';

  return '';
}
