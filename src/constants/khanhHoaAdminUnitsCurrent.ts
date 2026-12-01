import { normalizeVietnameseText } from '../utils/formatters';
import {
  findKhanhHoaDistrictPre2025,
  resolveCanonicalWardPre2025,
} from './khanhHoaAdminUnitsPre2025';

export type KhanhHoaCurrentUnitType = 'Phường' | 'Xã' | 'Đặc khu';
export type KhanhHoaOriginProvince = 'Khánh Hòa (cũ)' | 'Ninh Thuận (cũ)';

export interface KhanhHoaCurrentAdminUnit {
  /** Số thứ tự khoản trong Điều 1 Nghị quyết 1667/NQ-UBTVQH15 */
  readonly clause: number;
  readonly name: string;
  readonly type: KhanhHoaCurrentUnitType;
  readonly province: 'Tỉnh Khánh Hòa';
  readonly originProvince: KhanhHoaOriginProvince;
  /**
   * Huyện / Thị xã / Thành phố trước 01/07/2025 thuộc tỉnh Khánh Hòa (cũ).
   * null đối với 24 đơn vị hình thành từ địa bàn tỉnh Ninh Thuận (cũ) vì bộ dữ liệu
   * bảng giá đất 423 dòng hiện tại chỉ thuộc địa bàn tỉnh Khánh Hòa (cũ).
   */
  readonly legacyKhanhHoaDistrict: string | null;
  /**
   * Danh sách xã / phường / thị trấn trước 01/07/2025 thuộc Khánh Hòa (cũ)
   * dùng để ánh xạ tra cứu sang bảng giá gốc mà không làm thay đổi dữ liệu gốc.
   */
  readonly legacyKhanhHoaWards: readonly string[];
  /**
   * Mô tả các đơn vị hành chính cũ (trước 01/07/2025) hình thành nên đơn vị hiện hành
   * (bao gồm cả trường hợp thuộc Ninh Thuận cũ hoặc điều chỉnh một phần địa giới).
   */
  readonly legacyFormationSummary: string;
  /**
   * true khi đơn vị hiện hành được hình thành từ việc chia tách một phần địa giới
   * của một số xã cũ (ví dụ khu vực huyện Cam Lâm cũ), cần nhắc người dùng xác nhận
   * lại xã/thị trấn cũ tương ứng nếu kết quả bảng giá giao thoa.
   */
  readonly hasPartialBoundarySplit?: boolean;
}

export const KHANH_HOA_CURRENT_PROVINCE_NAME = 'Tỉnh Khánh Hòa' as const;

export const KHANH_HOA_CURRENT_LEGAL_BASIS = {
  provinceMergeAct: 'Nghị quyết số 202/2025/QH15 (12/06/2025)',
  communeArrangementAct: 'Nghị quyết số 1667/NQ-UBTVQH15 (16/06/2025)',
  effectiveFrom: '01/07/2025',
  verifiedAsOf: '30/11/2026',
  totalUnits: 65,
  wardCount: 16,
  communeCount: 48,
  specialZoneCount: 1,
} as const;

/**
 * Danh mục chính thức 65 đơn vị hành chính cấp xã thuộc Tỉnh Khánh Hòa
 * (16 phường, 48 xã, 01 đặc khu) có hiệu lực pháp lý chính thức theo:
 * - Nghị quyết số 202/2025/QH15 ngày 12/06/2025 của Quốc hội;
 * - Nghị quyết số 1667/NQ-UBTVQH15 ngày 16/06/2025 của Ủy ban Thường vụ Quốc hội
 *   (hoạt động chính thức từ 01/07/2025, rà soát hiệu lực đến 30/11/2026).
 *
 * Lưu ý pháp lý: Không đưa các phương án/đề án/chủ trương chưa có Nghị quyết
 * chính thức của Ủy ban Thường vụ Quốc hội (ví dụ chủ trương đề án sáp nhập
 * thành lập "Phường Vân Phong" đang lập hồ sơ trình cấp có thẩm quyền).
 */
export const KHANH_HOA_CURRENT_ADMIN_UNITS: readonly KhanhHoaCurrentAdminUnit[] = [
  // ===================== 16 PHƯỜNG (Khoản 49–64 Điều 1) =====================
  {
    clause: 49,
    name: 'Phường Nha Trang',
    type: 'Phường',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Thành phố Nha Trang',
    legacyKhanhHoaWards: [
      'Phường Vạn Thạnh',
      'Phường Lộc Thọ',
      'Phường Vĩnh Nguyên',
      'Phường Tân Tiến',
      'Phường Phước Hòa',
    ],
    legacyFormationSummary: 'Phường Vạn Thạnh, Lộc Thọ, Vĩnh Nguyên, Tân Tiến, Phước Hòa (TP. Nha Trang cũ)',
  },
  {
    clause: 50,
    name: 'Phường Bắc Nha Trang',
    type: 'Phường',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Thành phố Nha Trang',
    legacyKhanhHoaWards: [
      'Phường Vĩnh Hòa',
      'Phường Vĩnh Hải',
      'Phường Vĩnh Phước',
      'Phường Vĩnh Thọ',
      'Xã Vĩnh Lương',
      'Xã Vĩnh Phương',
    ],
    legacyFormationSummary: 'Phường Vĩnh Hòa, Vĩnh Hải, Vĩnh Phước, Vĩnh Thọ và Xã Vĩnh Lương, Vĩnh Phương (TP. Nha Trang cũ)',
  },
  {
    clause: 51,
    name: 'Phường Tây Nha Trang',
    type: 'Phường',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Thành phố Nha Trang',
    legacyKhanhHoaWards: [
      'Phường Ngọc Hiệp',
      'Phường Phương Sài',
      'Xã Vĩnh Ngọc',
      'Xã Vĩnh Thạnh',
      'Xã Vĩnh Hiệp',
      'Xã Vĩnh Trung',
    ],
    legacyFormationSummary: 'Phường Ngọc Hiệp, Phương Sài và Xã Vĩnh Ngọc, Vĩnh Thạnh, Vĩnh Hiệp, Vĩnh Trung (TP. Nha Trang cũ)',
  },
  {
    clause: 52,
    name: 'Phường Nam Nha Trang',
    type: 'Phường',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Thành phố Nha Trang',
    legacyKhanhHoaWards: [
      'Phường Phước Hải',
      'Phường Phước Long',
      'Phường Vĩnh Trường',
      'Xã Vĩnh Thái',
      'Xã Phước Đồng',
    ],
    legacyFormationSummary: 'Phường Phước Hải, Phước Long, Vĩnh Trường và Xã Vĩnh Thái, Phước Đồng (TP. Nha Trang cũ)',
  },
  {
    clause: 53,
    name: 'Phường Bắc Cam Ranh',
    type: 'Phường',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Thành phố Cam Ranh',
    legacyKhanhHoaWards: [
      'Phường Cam Nghĩa',
      'Phường Cam Phúc Bắc',
      'Xã Cam Thành Nam',
    ],
    legacyFormationSummary: 'Phường Cam Nghĩa, Cam Phúc Bắc và Xã Cam Thành Nam (TP. Cam Ranh cũ)',
  },
  {
    clause: 54,
    name: 'Phường Cam Ranh',
    type: 'Phường',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Thành phố Cam Ranh',
    legacyKhanhHoaWards: [
      'Phường Cam Phú',
      'Phường Cam Lộc',
      'Phường Cam Phúc Nam',
    ],
    legacyFormationSummary: 'Phường Cam Phú, Cam Lộc, Cam Phúc Nam (TP. Cam Ranh cũ)',
  },
  {
    clause: 55,
    name: 'Phường Cam Linh',
    type: 'Phường',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Thành phố Cam Ranh',
    legacyKhanhHoaWards: [
      'Phường Cam Thuận',
      'Phường Cam Lợi',
      'Phường Cam Linh',
    ],
    legacyFormationSummary: 'Phường Cam Thuận, Cam Lợi, Cam Linh (TP. Cam Ranh cũ)',
  },
  {
    clause: 56,
    name: 'Phường Ba Ngòi',
    type: 'Phường',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Thành phố Cam Ranh',
    legacyKhanhHoaWards: [
      'Phường Ba Ngòi',
      'Xã Cam Phước Đông',
    ],
    legacyFormationSummary: 'Phường Ba Ngòi và Xã Cam Phước Đông (TP. Cam Ranh cũ)',
  },
  {
    clause: 57,
    name: 'Phường Ninh Hòa',
    type: 'Phường',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Thị xã Ninh Hòa',
    legacyKhanhHoaWards: [
      'Phường Ninh Hiệp',
      'Phường Ninh Đa',
      'Xã Ninh Đông',
      'Xã Ninh Phụng',
    ],
    legacyFormationSummary: 'Phường Ninh Hiệp, Ninh Đa và Xã Ninh Đông, Ninh Phụng (TX. Ninh Hòa cũ)',
  },
  {
    clause: 58,
    name: 'Phường Đông Ninh Hòa',
    type: 'Phường',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Thị xã Ninh Hòa',
    legacyKhanhHoaWards: [
      'Phường Ninh Diêm',
      'Phường Ninh Hải',
      'Phường Ninh Thủy',
      'Xã Ninh Phước',
    ],
    legacyFormationSummary: 'Phường Ninh Diêm, Ninh Hải, Ninh Thủy và Xã Ninh Phước (TX. Ninh Hòa cũ)',
  },
  {
    clause: 59,
    name: 'Phường Hòa Thắng',
    type: 'Phường',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Thị xã Ninh Hòa',
    legacyKhanhHoaWards: [
      'Phường Ninh Giang',
      'Phường Ninh Hà',
      'Xã Ninh Phú',
    ],
    legacyFormationSummary: 'Phường Ninh Giang, Ninh Hà và Xã Ninh Phú (TX. Ninh Hòa cũ)',
  },
  {
    clause: 60,
    name: 'Phường Phan Rang',
    type: 'Phường',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Ninh Thuận (cũ)',
    legacyKhanhHoaDistrict: null,
    legacyKhanhHoaWards: [],
    legacyFormationSummary: 'Phường Kinh Dinh, Phủ Hà, Đài Sơn, Đạo Long (TP. Phan Rang - Tháp Chàm, Ninh Thuận cũ)',
  },
  {
    clause: 61,
    name: 'Phường Đông Hải',
    type: 'Phường',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Ninh Thuận (cũ)',
    legacyKhanhHoaDistrict: null,
    legacyKhanhHoaWards: [],
    legacyFormationSummary: 'Phường Mỹ Bình, Mỹ Đông, Mỹ Hải và phần còn lại Phường Đông Hải (TP. Phan Rang - Tháp Chàm, Ninh Thuận cũ)',
  },
  {
    clause: 62,
    name: 'Phường Ninh Chử',
    type: 'Phường',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Ninh Thuận (cũ)',
    legacyKhanhHoaDistrict: null,
    legacyKhanhHoaWards: [],
    legacyFormationSummary: 'Phường Văn Hải (TP. Phan Rang - Tháp Chàm cũ) và Thị trấn Khánh Hải (H. Ninh Hải, Ninh Thuận cũ)',
  },
  {
    clause: 63,
    name: 'Phường Bảo An',
    type: 'Phường',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Ninh Thuận (cũ)',
    legacyKhanhHoaDistrict: null,
    legacyKhanhHoaWards: [],
    legacyFormationSummary: 'Phường Phước Mỹ, Bảo An và Xã Thành Hải (TP. Phan Rang - Tháp Chàm, Ninh Thuận cũ)',
  },
  {
    clause: 64,
    name: 'Phường Đô Vinh',
    type: 'Phường',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Ninh Thuận (cũ)',
    legacyKhanhHoaDistrict: null,
    legacyKhanhHoaWards: [],
    legacyFormationSummary: 'Phường Đô Vinh (TP. Phan Rang - Tháp Chàm cũ) và Xã Nhơn Sơn (H. Ninh Sơn, Ninh Thuận cũ)',
  },

  // ===================== 48 XÃ (Khoản 1–48 Điều 1) =====================
  {
    clause: 1,
    name: 'Xã Nam Cam Ranh',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Thành phố Cam Ranh',
    legacyKhanhHoaWards: [
      'Xã Cam Lập',
      'Xã Cam Bình',
      'Xã Cam Thịnh Đông',
      'Xã Cam Thịnh Tây',
    ],
    legacyFormationSummary: 'Xã Cam Lập, Cam Bình, Cam Thịnh Đông, Cam Thịnh Tây (TP. Cam Ranh cũ)',
  },
  {
    clause: 2,
    name: 'Xã Bắc Ninh Hòa',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Thị xã Ninh Hòa',
    legacyKhanhHoaWards: [
      'Xã Ninh An',
      'Xã Ninh Sơn',
      'Xã Ninh Thọ',
    ],
    legacyFormationSummary: 'Xã Ninh An, Ninh Sơn, Ninh Thọ (TX. Ninh Hòa cũ)',
  },
  {
    clause: 3,
    name: 'Xã Tân Định',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Thị xã Ninh Hòa',
    legacyKhanhHoaWards: [
      'Xã Ninh Xuân',
      'Xã Ninh Quang',
      'Xã Ninh Bình',
    ],
    legacyFormationSummary: 'Xã Ninh Xuân, Ninh Quang, Ninh Bình (TX. Ninh Hòa cũ)',
  },
  {
    clause: 4,
    name: 'Xã Nam Ninh Hòa',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Thị xã Ninh Hòa',
    legacyKhanhHoaWards: [
      'Xã Ninh Lộc',
      'Xã Ninh Ích',
      'Xã Ninh Hưng',
      'Xã Ninh Tân',
    ],
    legacyFormationSummary: 'Xã Ninh Lộc, Ninh Ích, Ninh Hưng, Ninh Tân (TX. Ninh Hòa cũ)',
  },
  {
    clause: 5,
    name: 'Xã Tây Ninh Hòa',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Thị xã Ninh Hòa',
    legacyKhanhHoaWards: [
      'Xã Ninh Tây',
      'Xã Ninh Sim',
    ],
    legacyFormationSummary: 'Xã Ninh Tây, Ninh Sim (TX. Ninh Hòa cũ)',
  },
  {
    clause: 6,
    name: 'Xã Hòa Trí',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Thị xã Ninh Hòa',
    legacyKhanhHoaWards: [
      'Xã Ninh Thượng',
      'Xã Ninh Trung',
      'Xã Ninh Thân',
    ],
    legacyFormationSummary: 'Xã Ninh Thượng, Ninh Trung, Ninh Thân (TX. Ninh Hòa cũ)',
  },
  {
    clause: 7,
    name: 'Xã Đại Lãnh',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Huyện Vạn Ninh',
    legacyKhanhHoaWards: [
      'Xã Vạn Thạnh',
      'Xã Vạn Thọ',
      'Xã Đại Lãnh',
    ],
    legacyFormationSummary: 'Xã Vạn Thạnh, Vạn Thọ, Đại Lãnh (H. Vạn Ninh cũ)',
  },
  {
    clause: 8,
    name: 'Xã Tu Bông',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Huyện Vạn Ninh',
    legacyKhanhHoaWards: [
      'Xã Vạn Khánh',
      'Xã Vạn Long',
      'Xã Vạn Phước',
    ],
    legacyFormationSummary: 'Xã Vạn Khánh, Vạn Long, Vạn Phước (H. Vạn Ninh cũ)',
  },
  {
    clause: 9,
    name: 'Xã Vạn Thắng',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Huyện Vạn Ninh',
    legacyKhanhHoaWards: [
      'Xã Vạn Bình',
      'Xã Vạn Thắng',
    ],
    legacyFormationSummary: 'Xã Vạn Bình, Vạn Thắng (H. Vạn Ninh cũ)',
  },
  {
    clause: 10,
    name: 'Xã Vạn Ninh',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Huyện Vạn Ninh',
    legacyKhanhHoaWards: [
      'Thị trấn Vạn Giã',
      'Xã Vạn Phú',
      'Xã Vạn Lương',
    ],
    legacyFormationSummary: 'Thị trấn Vạn Giã và Xã Vạn Phú, Vạn Lương (H. Vạn Ninh cũ)',
  },
  {
    clause: 11,
    name: 'Xã Vạn Hưng',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Huyện Vạn Ninh',
    legacyKhanhHoaWards: [
      'Xã Xuân Sơn',
      'Xã Vạn Hưng',
    ],
    legacyFormationSummary: 'Xã Xuân Sơn, Vạn Hưng (H. Vạn Ninh cũ)',
  },
  {
    clause: 12,
    name: 'Xã Diên Khánh',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Huyện Diên Khánh',
    legacyKhanhHoaWards: [
      'Thị trấn Diên Khánh',
      'Xã Diên An',
      'Xã Diên Toàn',
    ],
    legacyFormationSummary: 'Thị trấn Diên Khánh và Xã Diên An, Diên Toàn (H. Diên Khánh cũ)',
  },
  {
    clause: 13,
    name: 'Xã Diên Lạc',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Huyện Diên Khánh',
    legacyKhanhHoaWards: [
      'Xã Diên Thạnh',
      'Xã Diên Lạc',
      'Xã Diên Hòa',
    ],
    legacyFormationSummary: 'Xã Diên Thạnh, Diên Lạc, Diên Hòa (H. Diên Khánh cũ)',
  },
  {
    clause: 14,
    name: 'Xã Diên Điền',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Huyện Diên Khánh',
    legacyKhanhHoaWards: [
      'Xã Diên Sơn',
      'Xã Diên Phú',
      'Xã Diên Điền',
    ],
    legacyFormationSummary: 'Xã Diên Sơn, Diên Phú, Diên Điền (H. Diên Khánh cũ)',
  },
  {
    clause: 15,
    name: 'Xã Diên Lâm',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Huyện Diên Khánh',
    legacyKhanhHoaWards: [
      'Xã Xuân Đồng',
      'Xã Diên Lâm',
    ],
    legacyFormationSummary: 'Xã Xuân Đồng, Diên Lâm (H. Diên Khánh cũ)',
  },
  {
    clause: 16,
    name: 'Xã Diên Thọ',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Huyện Diên Khánh',
    legacyKhanhHoaWards: [
      'Xã Diên Tân',
      'Xã Diên Phước',
      'Xã Diên Thọ',
    ],
    legacyFormationSummary: 'Xã Diên Tân, Diên Phước, Diên Thọ (H. Diên Khánh cũ)',
  },
  {
    clause: 17,
    name: 'Xã Suối Hiệp',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Huyện Diên Khánh',
    legacyKhanhHoaWards: [
      'Xã Suối Tiên',
      'Xã Bình Lộc',
      'Xã Suối Hiệp',
    ],
    legacyFormationSummary: 'Xã Suối Tiên, Bình Lộc, Suối Hiệp (H. Diên Khánh cũ)',
  },
  {
    clause: 18,
    name: 'Xã Cam Lâm',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Huyện Cam Lâm',
    legacyKhanhHoaWards: [
      'Thị trấn Cam Đức',
      'Xã Cam Hải Đông',
      'Xã Cam Hải Tây',
      'Xã Cam Thành Bắc',
      'Xã Cam Hiệp Bắc',
      'Xã Cam Hiệp Nam',
      'Xã Cam Hòa',
      'Xã Cam Tân',
      'Xã Cam An Bắc',
      'Xã Cam An Nam',
      'Xã Suối Tân',
    ],
    legacyFormationSummary:
      'TT. Cam Đức, Cam Hải Đông, Cam Hải Tây, Cam Thành Bắc và một phần các xã Cam Hiệp Bắc, Cam Hiệp Nam, Cam Hòa, Cam Tân, Cam An Bắc, Cam An Nam, Suối Tân (H. Cam Lâm cũ)',
    hasPartialBoundarySplit: true,
  },
  {
    clause: 19,
    name: 'Xã Suối Dầu',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Huyện Cam Lâm',
    legacyKhanhHoaWards: [
      'Xã Suối Cát',
      'Xã Cam Hòa',
      'Xã Cam Tân',
      'Xã Suối Tân',
    ],
    legacyFormationSummary:
      'Xã Suối Cát và một phần các xã Cam Hòa, Cam Tân, Suối Tân (H. Cam Lâm cũ)',
    hasPartialBoundarySplit: true,
  },
  {
    clause: 20,
    name: 'Xã Cam Hiệp',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Huyện Cam Lâm',
    legacyKhanhHoaWards: [
      'Xã Sơn Tân',
      'Xã Cam Hiệp Bắc',
      'Xã Cam Hiệp Nam',
      'Xã Cam Hòa',
      'Xã Cam Tân',
      'Xã Suối Tân',
    ],
    legacyFormationSummary:
      'Xã Sơn Tân và phần còn lại các xã Cam Hiệp Bắc, Cam Hiệp Nam, Cam Hòa, Cam Tân, Suối Tân (H. Cam Lâm cũ)',
    hasPartialBoundarySplit: true,
  },
  {
    clause: 21,
    name: 'Xã Cam An',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Huyện Cam Lâm',
    legacyKhanhHoaWards: [
      'Xã Cam Phước Tây',
      'Xã Cam An Bắc',
      'Xã Cam An Nam',
    ],
    legacyFormationSummary:
      'Xã Cam Phước Tây và phần còn lại các xã Cam An Bắc, Cam An Nam (H. Cam Lâm cũ)',
    hasPartialBoundarySplit: true,
  },
  {
    clause: 22,
    name: 'Xã Bắc Khánh Vĩnh',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Huyện Khánh Vĩnh',
    legacyKhanhHoaWards: [
      'Xã Khánh Bình',
      'Xã Khánh Đông',
    ],
    legacyFormationSummary: 'Xã Khánh Bình, Khánh Đông (H. Khánh Vĩnh cũ)',
  },
  {
    clause: 23,
    name: 'Xã Trung Khánh Vĩnh',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Huyện Khánh Vĩnh',
    legacyKhanhHoaWards: [
      'Xã Khánh Trung',
      'Xã Khánh Hiệp',
    ],
    legacyFormationSummary: 'Xã Khánh Trung, Khánh Hiệp (H. Khánh Vĩnh cũ)',
  },
  {
    clause: 24,
    name: 'Xã Tây Khánh Vĩnh',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Huyện Khánh Vĩnh',
    legacyKhanhHoaWards: [
      'Xã Giang Ly',
      'Xã Khánh Thượng',
      'Xã Khánh Nam',
    ],
    legacyFormationSummary: 'Xã Giang Ly, Khánh Thượng, Khánh Nam (H. Khánh Vĩnh cũ)',
  },
  {
    clause: 25,
    name: 'Xã Nam Khánh Vĩnh',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Huyện Khánh Vĩnh',
    legacyKhanhHoaWards: [
      'Xã Cầu Bà',
      'Xã Khánh Thành',
      'Xã Liên Sang',
      'Xã Sơn Thái',
    ],
    legacyFormationSummary: 'Xã Cầu Bà, Khánh Thành, Liên Sang, Sơn Thái (H. Khánh Vĩnh cũ)',
  },
  {
    clause: 26,
    name: 'Xã Khánh Vĩnh',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Huyện Khánh Vĩnh',
    legacyKhanhHoaWards: [
      'Thị trấn Khánh Vĩnh',
      'Xã Sông Cầu',
      'Xã Khánh Phú',
    ],
    legacyFormationSummary: 'Thị trấn Khánh Vĩnh và Xã Sông Cầu, Khánh Phú (H. Khánh Vĩnh cũ)',
  },
  {
    clause: 27,
    name: 'Xã Khánh Sơn',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Huyện Khánh Sơn',
    legacyKhanhHoaWards: [
      'Thị trấn Tô Hạp',
      'Xã Sơn Hiệp',
      'Xã Sơn Bình',
    ],
    legacyFormationSummary: 'Thị trấn Tô Hạp và Xã Sơn Hiệp, Sơn Bình (H. Khánh Sơn cũ)',
  },
  {
    clause: 28,
    name: 'Xã Tây Khánh Sơn',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Huyện Khánh Sơn',
    legacyKhanhHoaWards: [
      'Xã Sơn Lâm',
      'Xã Thành Sơn',
    ],
    legacyFormationSummary: 'Xã Sơn Lâm, Thành Sơn (H. Khánh Sơn cũ)',
  },
  {
    clause: 29,
    name: 'Xã Đông Khánh Sơn',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Huyện Khánh Sơn',
    legacyKhanhHoaWards: [
      'Xã Sơn Trung',
      'Xã Ba Cụm Bắc',
      'Xã Ba Cụm Nam',
    ],
    legacyFormationSummary: 'Xã Sơn Trung, Ba Cụm Bắc, Ba Cụm Nam (H. Khánh Sơn cũ)',
  },
  // 19 xã hình thành từ tỉnh Ninh Thuận (cũ)
  {
    clause: 30,
    name: 'Xã Ninh Phước',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Ninh Thuận (cũ)',
    legacyKhanhHoaDistrict: null,
    legacyKhanhHoaWards: [],
    legacyFormationSummary: 'Thị trấn Phước Dân và Xã Phước Thuận, Phước Hải (H. Ninh Phước, Ninh Thuận cũ)',
  },
  {
    clause: 31,
    name: 'Xã Phước Hữu',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Ninh Thuận (cũ)',
    legacyKhanhHoaDistrict: null,
    legacyKhanhHoaWards: [],
    legacyFormationSummary: 'Xã Phước Thái, Phước Hữu (H. Ninh Phước, Ninh Thuận cũ)',
  },
  {
    clause: 32,
    name: 'Xã Phước Hậu',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Ninh Thuận (cũ)',
    legacyKhanhHoaDistrict: null,
    legacyKhanhHoaWards: [],
    legacyFormationSummary: 'Xã Phước Vinh, Phước Sơn, Phước Hậu (H. Ninh Phước, Ninh Thuận cũ)',
  },
  {
    clause: 33,
    name: 'Xã Thuận Nam',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Ninh Thuận (cũ)',
    legacyKhanhHoaDistrict: null,
    legacyKhanhHoaWards: [],
    legacyFormationSummary: 'Xã Phước Nam, Phước Ninh, Phước Minh (H. Thuận Nam, Ninh Thuận cũ)',
  },
  {
    clause: 34,
    name: 'Xã Cà Ná',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Ninh Thuận (cũ)',
    legacyKhanhHoaDistrict: null,
    legacyKhanhHoaWards: [],
    legacyFormationSummary: 'Xã Phước Diêm, Cà Ná (H. Thuận Nam, Ninh Thuận cũ)',
  },
  {
    clause: 35,
    name: 'Xã Phước Hà',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Ninh Thuận (cũ)',
    legacyKhanhHoaDistrict: null,
    legacyKhanhHoaWards: [],
    legacyFormationSummary: 'Xã Nhị Hà, Phước Hà (H. Thuận Nam, Ninh Thuận cũ)',
  },
  {
    clause: 36,
    name: 'Xã Phước Dinh',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Ninh Thuận (cũ)',
    legacyKhanhHoaDistrict: null,
    legacyKhanhHoaWards: [],
    legacyFormationSummary: 'Xã An Hải, Phước Dinh (H. Ninh Phước & Thuận Nam cũ) và một phần Phường Đông Hải (Ninh Thuận cũ)',
  },
  {
    clause: 37,
    name: 'Xã Ninh Hải',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Ninh Thuận (cũ)',
    legacyKhanhHoaDistrict: null,
    legacyKhanhHoaWards: [],
    legacyFormationSummary: 'Xã Phương Hải, Tri Hải, Bắc Sơn (H. Ninh Hải & Thuận Bắc, Ninh Thuận cũ)',
  },
  {
    clause: 38,
    name: 'Xã Xuân Hải',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Ninh Thuận (cũ)',
    legacyKhanhHoaDistrict: null,
    legacyKhanhHoaWards: [],
    legacyFormationSummary: 'Xã Hộ Hải, Tân Hải, Xuân Hải (H. Ninh Hải, Ninh Thuận cũ)',
  },
  {
    clause: 39,
    name: 'Xã Vĩnh Hải',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Ninh Thuận (cũ)',
    legacyKhanhHoaDistrict: null,
    legacyKhanhHoaWards: [],
    legacyFormationSummary: 'Xã Nhơn Hải, Thanh Hải, Vĩnh Hải (H. Ninh Hải, Ninh Thuận cũ)',
  },
  {
    clause: 40,
    name: 'Xã Thuận Bắc',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Ninh Thuận (cũ)',
    legacyKhanhHoaDistrict: null,
    legacyKhanhHoaWards: [],
    legacyFormationSummary: 'Xã Bắc Phong, Phước Kháng, Lợi Hải (H. Thuận Bắc, Ninh Thuận cũ)',
  },
  {
    clause: 41,
    name: 'Xã Công Hải',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Ninh Thuận (cũ)',
    legacyKhanhHoaDistrict: null,
    legacyKhanhHoaWards: [],
    legacyFormationSummary: 'Xã Phước Chiến, Công Hải (H. Thuận Bắc, Ninh Thuận cũ)',
  },
  {
    clause: 42,
    name: 'Xã Ninh Sơn',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Ninh Thuận (cũ)',
    legacyKhanhHoaDistrict: null,
    legacyKhanhHoaWards: [],
    legacyFormationSummary: 'Thị trấn Tân Sơn và Xã Quảng Sơn (H. Ninh Sơn, Ninh Thuận cũ)',
  },
  {
    clause: 43,
    name: 'Xã Lâm Sơn',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Ninh Thuận (cũ)',
    legacyKhanhHoaDistrict: null,
    legacyKhanhHoaWards: [],
    legacyFormationSummary: 'Xã Lương Sơn, Lâm Sơn (H. Ninh Sơn, Ninh Thuận cũ)',
  },
  {
    clause: 44,
    name: 'Xã Anh Dũng',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Ninh Thuận (cũ)',
    legacyKhanhHoaDistrict: null,
    legacyKhanhHoaWards: [],
    legacyFormationSummary: 'Xã Ma Nới, Hòa Sơn (H. Ninh Sơn, Ninh Thuận cũ)',
  },
  {
    clause: 45,
    name: 'Xã Mỹ Sơn',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Ninh Thuận (cũ)',
    legacyKhanhHoaDistrict: null,
    legacyKhanhHoaWards: [],
    legacyFormationSummary: 'Xã Phước Trung, Mỹ Sơn (H. Bác Ái & Ninh Sơn, Ninh Thuận cũ)',
  },
  {
    clause: 46,
    name: 'Xã Bác Ái Đông',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Ninh Thuận (cũ)',
    legacyKhanhHoaDistrict: null,
    legacyKhanhHoaWards: [],
    legacyFormationSummary: 'Xã Phước Đại, Phước Thành (H. Bác Ái, Ninh Thuận cũ)',
  },
  {
    clause: 47,
    name: 'Xã Bác Ái',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Ninh Thuận (cũ)',
    legacyKhanhHoaDistrict: null,
    legacyKhanhHoaWards: [],
    legacyFormationSummary: 'Xã Phước Tiến, Phước Thắng, Phước Chính (H. Bác Ái, Ninh Thuận cũ)',
  },
  {
    clause: 48,
    name: 'Xã Bác Ái Tây',
    type: 'Xã',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Ninh Thuận (cũ)',
    legacyKhanhHoaDistrict: null,
    legacyKhanhHoaWards: [],
    legacyFormationSummary: 'Xã Phước Hòa, Phước Tân, Phước Bình (H. Bác Ái, Ninh Thuận cũ)',
  },

  // ===================== 01 ĐẶC KHU (Khoản 65 Điều 1) =====================
  {
    clause: 65,
    name: 'Đặc khu Trường Sa',
    type: 'Đặc khu',
    province: 'Tỉnh Khánh Hòa',
    originProvince: 'Khánh Hòa (cũ)',
    legacyKhanhHoaDistrict: 'Huyện Trường Sa',
    legacyKhanhHoaWards: [
      'Thị trấn Trường Sa',
      'Xã Song Tử Tây',
      'Xã Sinh Tồn',
    ],
    legacyFormationSummary: 'Thị trấn Trường Sa và Xã Song Tử Tây, Sinh Tồn (H. Trường Sa cũ)',
  },
] as const;

export const KHANH_HOA_CURRENT_UNIT_OPTIONS: readonly string[] =
  KHANH_HOA_CURRENT_ADMIN_UNITS.map((u) => u.name);

export const KHANH_HOA_CURRENT_UNIT_GROUPS: readonly {
  readonly label: string;
  readonly options: readonly string[];
}[] = [
  {
    label: 'Phường (16)',
    options: KHANH_HOA_CURRENT_ADMIN_UNITS.filter((u) => u.type === 'Phường').map((u) => u.name),
  },
  {
    label: 'Xã (48)',
    options: KHANH_HOA_CURRENT_ADMIN_UNITS.filter((u) => u.type === 'Xã').map((u) => u.name),
  },
  {
    label: 'Đặc khu (01)',
    options: KHANH_HOA_CURRENT_ADMIN_UNITS.filter((u) => u.type === 'Đặc khu').map((u) => u.name),
  },
];

/**
 * Bản đồ từ khóa tìm kiếm cho dropdown Xã / Phường / Đặc khu hiện hành:
 * cho phép người dùng gõ tên đơn vị mới hoặc tên xã/phường/huyện cũ (ví dụ gõ "Tô Hạp" -> hiện "Xã Khánh Sơn").
 */
export const KHANH_HOA_CURRENT_UNIT_SEARCH_KEYWORDS: Readonly<Record<string, string>> =
  Object.fromEntries(
    KHANH_HOA_CURRENT_ADMIN_UNITS.map((unit) => [
      unit.name,
      [
        unit.name,
        unit.province,
        unit.legacyKhanhHoaDistrict || '',
        ...unit.legacyKhanhHoaWards,
        unit.legacyFormationSummary,
      ]
        .filter(Boolean)
        .join(' '),
    ])
  );

function normalizeAdminUnitKey(value: string): string {
  return normalizeVietnameseText(value)
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeAdminUnitCore(value: string): string {
  return normalizeAdminUnitKey(value)
    .replace(/\b(phuong|xa|dac khu|thi tran|thanh pho|thi xa|huyen|tp|tx|tt|p)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Tìm đơn vị hành chính cấp xã hiện hành (trong 65 đơn vị hợp pháp của Tỉnh Khánh Hòa).
 * Trả về null nếu không trùng khớp rõ ràng — không tự suy đoán.
 */
export function findCurrentKhanhHoaUnit(
  input: string
): KhanhHoaCurrentAdminUnit | null {
  const exact = normalizeAdminUnitKey(input);
  if (!exact) return null;

  for (const unit of KHANH_HOA_CURRENT_ADMIN_UNITS) {
    if (normalizeAdminUnitKey(unit.name) === exact) {
      return unit;
    }
  }

  const core = normalizeAdminUnitCore(input);
  if (!core) return null;

  const coreMatches = KHANH_HOA_CURRENT_ADMIN_UNITS.filter(
    (unit) => normalizeAdminUnitCore(unit.name) === core
  );

  if (coreMatches.length === 1) {
    return coreMatches[0];
  }

  return null;
}

/**
 * Từ địa chỉ cũ trước 01/07/2025 (Huyện/TX/TP + Xã/Phường/Thị trấn),
 * xác định đơn vị hành chính hiện hành tương ứng.
 * - Nếu 1 xã cũ được tách vào nhiều xã mới (ví dụ một số xã ở H. Cam Lâm cũ),
 *   trả về toàn bộ danh sách ứng viên để hiển thị minh bạch cho người dùng xác nhận.
 */
export function mapLegacyKhanhHoaToCurrentUnits(
  legacyDistrictInput?: string,
  legacyWardInput?: string
): KhanhHoaCurrentAdminUnit[] {
  const wardText = (legacyWardInput || '').trim();
  const districtText = (legacyDistrictInput || '').trim();

  if (wardText) {
    const resolved = resolveCanonicalWardPre2025(wardText, districtText || undefined);
    const targetWard = resolved?.ward || wardText;
    const targetDistrict = resolved?.district || (districtText ? findKhanhHoaDistrictPre2025(districtText)?.name : undefined);

    const exactMatches = KHANH_HOA_CURRENT_ADMIN_UNITS.filter((unit) => {
      if (targetDistrict && unit.legacyKhanhHoaDistrict && unit.legacyKhanhHoaDistrict !== targetDistrict) {
        return false;
      }
      return unit.legacyKhanhHoaWards.some(
        (w) => normalizeAdminUnitKey(w) === normalizeAdminUnitKey(targetWard)
      );
    });

    if (exactMatches.length > 0) {
      return exactMatches;
    }
  }

  if (districtText) {
    const canonicalDistrict = findKhanhHoaDistrictPre2025(districtText);
    if (canonicalDistrict) {
      return KHANH_HOA_CURRENT_ADMIN_UNITS.filter(
        (unit) => unit.legacyKhanhHoaDistrict === canonicalDistrict.name
      );
    }
  }

  return [];
}

export interface CurrentToLegacyBridgeResult {
  unit: KhanhHoaCurrentAdminUnit;
  /** Huyện/TX/TP cũ thuộc Khánh Hòa để đối chiếu bộ 423 dòng bảng giá gốc */
  legacyDistrict: string | null;
  /** Danh sách Xã/Phường/TT cũ tương ứng để mở rộng bộ lọc mà không sửa bản ghi gốc */
  legacyWards: string[];
  /** Có khớp được sang địa bàn tỉnh Khánh Hòa cũ trong bộ 423 dòng hay không */
  hasKhanhHoaLegacyMapping: boolean;
  /** Cần nhắc người dùng xác nhận lại địa chỉ cũ (đơn vị từ Ninh Thuận cũ hoặc chia tách địa giới) */
  needsUserConfirmation: boolean;
  notice?: string;
}

/**
 * Cầu nối ánh xạ đơn vị hành chính mới -> địa bàn trước 01/07/2025
 * để đối chiếu chính xác với 423 dòng dữ liệu Nhà nước & ECOVIS hiện lưu trên Firestore
 * mà KHÔNG làm thay đổi bất kỳ dòng dữ liệu gốc nào.
 */
export function resolveCurrentUnitToLegacyBridge(
  currentUnitInput: string
): CurrentToLegacyBridgeResult | null {
  const unit = findCurrentKhanhHoaUnit(currentUnitInput);
  if (!unit) return null;

  if (!unit.legacyKhanhHoaDistrict || unit.legacyKhanhHoaWards.length === 0) {
    return {
      unit,
      legacyDistrict: null,
      legacyWards: [],
      hasKhanhHoaLegacyMapping: false,
      needsUserConfirmation: true,
      notice: `${unit.name} hình thành từ địa bàn ${unit.originProvince} (${unit.legacyFormationSummary}). Bộ dữ liệu bảng giá hiện hành trên hệ thống mới có địa bàn tỉnh Khánh Hòa cũ — vui lòng xác nhận lại địa chỉ hoặc chọn địa bàn trước 01/07/2025 tương ứng.`,
    };
  }

  if (unit.hasPartialBoundarySplit) {
    return {
      unit,
      legacyDistrict: unit.legacyKhanhHoaDistrict,
      legacyWards: [...unit.legacyKhanhHoaWards],
      hasKhanhHoaLegacyMapping: true,
      needsUserConfirmation: true,
      notice: `${unit.name} có điều chỉnh chia tách một phần địa giới từ các xã cũ thuộc ${unit.legacyKhanhHoaDistrict}. Hệ thống đang đối chiếu trên các xã cũ liên quan; bạn có thể chọn cụ thể Xã/Thị trấn cũ bên dưới để thu hẹp kết quả chính xác nhất.`,
    };
  }

  return {
    unit,
    legacyDistrict: unit.legacyKhanhHoaDistrict,
    legacyWards: [...unit.legacyKhanhHoaWards],
    hasKhanhHoaLegacyMapping: true,
    needsUserConfirmation: false,
  };
}

export interface LegacyAutoFillRecordHint {
  districtCity: string;
  wardCommune: string;
  streetName: string;
}

export interface LegacyAutoFillFromCurrentInput {
  currentAdminUnit: string;
  existingLegacyDistrict: string;
  existingLegacyWard: string;
  userConfirmedLegacyDistrict: boolean;
  userConfirmedLegacyWard: boolean;
  streetName?: string;
  hintLegacyWard?: string;
  datasetRecords?: readonly LegacyAutoFillRecordHint[];
  /** Optional custom bridge override (used in unit tests for 1-to-1 legacy mapping scenarios) */
  bridgeOverride?: CurrentToLegacyBridgeResult | null;
}

export interface LegacyAutoFillFromCurrentResult {
  nextDistrictCity: string;
  nextWardCommune: string;
  autoFilledDistrict: boolean;
  autoFilledWard: boolean;
  preservedUserDistrict: boolean;
  preservedUserWard: boolean;
  ambiguousLegacyWards: string[];
  reason: string;
}

function looseMatchWardOrStreet(a: string, b: string): boolean {
  const ka = normalizeAdminUnitCore(a);
  const kb = normalizeAdminUnitCore(b);
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  return ka.length >= 3 && kb.length >= 3 && (ka.includes(kb) || kb.includes(ka));
}

function findMatchingLegacyWardInList(
  candidate: string | undefined,
  legacyWards: readonly string[]
): string | null {
  const trimmed = (candidate || '').trim();
  if (!trimmed || legacyWards.length === 0) return null;

  const exactKey = normalizeAdminUnitKey(trimmed);
  for (const w of legacyWards) {
    if (normalizeAdminUnitKey(w) === exactKey) return w;
  }

  const coreMatches = legacyWards.filter((w) => looseMatchWardOrStreet(w, trimmed));
  if (coreMatches.length === 1) {
    return coreMatches[0];
  }

  return null;
}

/**
 * Gate 2.2.8 — Task 3:
 * Pure deterministic auto-fill resolver from Current Admin Unit (`Xã/Phường/Đặc khu hiện hành`)
 * to Legacy Address (`Huyện/TX/TP cũ` + `Xã/Phường/TT cũ`):
 * 1. Auto-fills `districtCity` and `wardCommune` when there is a valid grounded mapping basis:
 *    - 1-to-1 legacy ward mapping (`bridge.legacyWards.length === 1`), OR
 *    - `hintLegacyWard` (from reverse geocode / OCR) uniquely matches a ward in `bridge.legacyWards`, OR
 *    - `streetName` + `datasetRecords` uniquely disambiguates to 1 single canonical legacy ward in `bridge.legacyWards`.
 * 2. NEVER overwrites `districtCity` or `wardCommune` already entered/confirmed by the user.
 * 3. NEVER guesses a legacy ward when `bridge.hasKhanhHoaLegacyMapping` is false (e.g., Ninh Thuận cũ)
 *    or when a merged current unit has multiple legacy wards without a unique disambiguating basis.
 */
export function resolveLegacyAutoFillFromCurrentUnit(
  input: LegacyAutoFillFromCurrentInput
): LegacyAutoFillFromCurrentResult {
  const existingDistrict = (input.existingLegacyDistrict || '').trim();
  const existingWard = (input.existingLegacyWard || '').trim();
  const trimmedUnit = (input.currentAdminUnit || '').trim();

  if (!trimmedUnit) {
    return {
      nextDistrictCity: existingDistrict,
      nextWardCommune: existingWard,
      autoFilledDistrict: false,
      autoFilledWard: false,
      preservedUserDistrict: Boolean(input.userConfirmedLegacyDistrict && existingDistrict),
      preservedUserWard: Boolean(input.userConfirmedLegacyWard && existingWard),
      ambiguousLegacyWards: [],
      reason: 'Chưa chọn đơn vị hành chính hiện hành.',
    };
  }

  const bridge =
    input.bridgeOverride !== undefined
      ? input.bridgeOverride
      : resolveCurrentUnitToLegacyBridge(trimmedUnit);

  if (!bridge) {
    return {
      nextDistrictCity: existingDistrict,
      nextWardCommune: existingWard,
      autoFilledDistrict: false,
      autoFilledWard: false,
      preservedUserDistrict: Boolean(input.userConfirmedLegacyDistrict && existingDistrict),
      preservedUserWard: Boolean(input.userConfirmedLegacyWard && existingWard),
      ambiguousLegacyWards: [],
      reason: 'Không tìm thấy đơn vị hành chính hiện hành trong danh mục 65 đơn vị tỉnh Khánh Hòa.',
    };
  }

  if (!bridge.hasKhanhHoaLegacyMapping || !bridge.legacyDistrict) {
    const preserveDist = Boolean(input.userConfirmedLegacyDistrict && existingDistrict);
    const preserveWard = Boolean(input.userConfirmedLegacyWard && existingWard);
    return {
      nextDistrictCity: preserveDist ? existingDistrict : '',
      nextWardCommune: preserveWard ? existingWard : '',
      autoFilledDistrict: false,
      autoFilledWard: false,
      preservedUserDistrict: preserveDist,
      preservedUserWard: preserveWard,
      ambiguousLegacyWards: [],
      reason:
        'Đơn vị hiện hành không thuộc địa giới tỉnh Khánh Hòa cũ — không suy đoán địa chỉ cũ.',
    };
  }

  // 1. Legacy District resolution
  let nextDistrictCity = existingDistrict;
  let autoFilledDistrict = false;
  let preservedUserDistrict = false;

  if (input.userConfirmedLegacyDistrict && existingDistrict) {
    nextDistrictCity = existingDistrict;
    preservedUserDistrict = true;
  } else {
    nextDistrictCity = bridge.legacyDistrict;
    autoFilledDistrict = normalizeAdminUnitKey(existingDistrict) !== normalizeAdminUnitKey(bridge.legacyDistrict);
  }

  // 2. Legacy Ward resolution
  let nextWardCommune = existingWard;
  let autoFilledWard = false;
  let preservedUserWard = false;
  let ambiguousLegacyWards: string[] = [];
  let reason = '';

  if (input.userConfirmedLegacyWard && existingWard) {
    nextWardCommune = existingWard;
    preservedUserWard = true;
    reason = 'Giữ nguyên Xã/Phường/Thị trấn cũ do người dùng đã nhập hoặc xác nhận.';
  } else {
    // Keep existing ward if it already belongs to this current unit's legacy wards
    const existingMatchedInBridge = findMatchingLegacyWardInList(existingWard, bridge.legacyWards);
    if (existingMatchedInBridge) {
      nextWardCommune = existingMatchedInBridge;
      reason = 'Giữ Xã/Phường/Thị trấn cũ hợp lệ thuộc phạm vi đơn vị hiện hành.';
    } else if (bridge.legacyWards.length === 1) {
      // Grounded Case A: 1-to-1 legacy mapping
      nextWardCommune = bridge.legacyWards[0];
      autoFilledWard = true;
      reason = `Ánh xạ 1-1 chính xác sang ${bridge.legacyWards[0]}.`;
    } else {
      // Grounded Case B: Hint from reverse geocode / OCR matches a unique ward in bridge
      const hintMatched = findMatchingLegacyWardInList(input.hintLegacyWard, bridge.legacyWards);
      if (hintMatched) {
        nextWardCommune = hintMatched;
        autoFilledWard = true;
        reason = `Xác định ${hintMatched} theo dữ liệu vị trí/địa chỉ định danh.`;
      } else {
        // Grounded Case C: Street name uniquely disambiguates to 1 legacy ward in active dataset
        const trimmedStreet = (input.streetName || '').trim();
        let disambiguatedWard: string | null = null;
        if (trimmedStreet && input.datasetRecords && input.datasetRecords.length > 0) {
          const matchedWards = new Set<string>();
          for (const rec of input.datasetRecords) {
            const recDist = rec.districtCity ? findKhanhHoaDistrictPre2025(rec.districtCity)?.name : '';
            if (recDist && recDist !== bridge.legacyDistrict) continue;
            if (!looseMatchWardOrStreet(rec.streetName, trimmedStreet)) continue;
            const resolvedRecWard = resolveCanonicalWardPre2025(
              rec.wardCommune,
              bridge.legacyDistrict
            )?.ward;
            const mappedBridgeWard = findMatchingLegacyWardInList(
              resolvedRecWard || rec.wardCommune,
              bridge.legacyWards
            );
            if (mappedBridgeWard) {
              matchedWards.add(mappedBridgeWard);
            }
          }
          if (matchedWards.size === 1) {
            disambiguatedWard = Array.from(matchedWards)[0];
          }
        }

        if (disambiguatedWard) {
          nextWardCommune = disambiguatedWard;
          autoFilledWard = true;
          reason = `Tự động điền ${disambiguatedWard} vì tuyến đường "${trimmedStreet}" thuộc duy nhất xã/phường cũ này trong phạm vi ${bridge.unit.name}.`;
        } else {
          // Grounded Case D: Multiple legacy wards with no unique basis -> NEVER guess
          nextWardCommune = '';
          ambiguousLegacyWards = [...bridge.legacyWards];
          reason = `${bridge.unit.name} được hình thành từ ${bridge.legacyWards.length} xã/phường/thị trấn cũ — chưa đủ căn cứ thu hẹp duy nhất nên hệ thống không tự suy đoán.`;
        }
      }
    }
  }

  return {
    nextDistrictCity,
    nextWardCommune,
    autoFilledDistrict,
    autoFilledWard,
    preservedUserDistrict,
    preservedUserWard,
    ambiguousLegacyWards,
    reason,
  };
}

