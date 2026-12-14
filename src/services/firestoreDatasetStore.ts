import {
  collection,
  deleteDoc,
  doc,
  getCountFromServer,
  getDoc,
  getDocFromCache,
  getDocFromServer,
  getDocs,
  getDocsFromCache,
  getDocsFromServer,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type DocumentData,
  type FieldValue,
  type Timestamp,
} from 'firebase/firestore';
import {
  auth,
  db,
  FIXED_ADMIN_EMAIL,
  firestoreDatabaseId,
  handleFirestoreError,
  OperationType,
} from '../firebase';
import type {
  DatasetKind,
  DatasetVersionMetadata,
  EcovisRecord,
  KFactorRuleRecord,
  MarketListingRecord,
  PdfReferenceDocument,
  StateLandPriceRecord,
} from '../types/valuation';
import {
  isValidCoordinatePair,
  normalizeVietnameseText,
  sanitizeExternalUrl,
} from '../utils/formatters';
import {
  computeSha256Hex,
  encodeGeohash,
  getGeohashNeighbors,
  normalizeAdminKey,
} from '../utils/geohash';
import {
  buildRegionalDatasetMergePlan,
  detectSupportedRegionFromText,
  doesRecordBelongToSupportedRegion,
  getRegionalConfig,
  SUPPORTED_IMPORT_REGIONS,
  type SupportedRegionId,
} from '../utils/regionalExcelImport';

export const FIRESTORE_COLLECTIONS = {
  datasetCategories: 'dataset_categories',
  activeVersions: 'active_versions',
  datasetVersions: 'dataset_versions',
  datasetRecords: 'dataset_records',
  activationHistory: 'activation_history',
  pdfDocuments: 'pdf_documents',
} as const;

export const ALL_DATASET_KINDS: readonly DatasetKind[] = [
  'state_price',
  'ecovis',
  'k_factor_rules',
  'market_survey',
] as const;

export const MAX_RECORDS_PER_VERSION = 20000;
export const FIRESTORE_WRITE_BATCH_CHUNK_SIZE = 400; // Strict margin below Firestore's 500-op hard limit
export const PUBLIC_RECORDS_QUERY_LIMIT = 500;
export const PUBLIC_PDF_QUERY_LIMIT = 100;
export const ADMIN_LIST_QUERY_LIMIT = 200;

export type DatasetCommitState = 'staging' | 'committed' | 'aborted';

export interface ActiveVersionPointerDoc {
  datasetKind: DatasetKind;
  activeVersionId: string;
  versionLabel: string;
  sourceDocumentName: string;
  sourceFileName: string;
  effectiveDate: string;
  importedAt: string;
  rowCount: number;
  spatialRecordsCount: number;
  notes: string;
  lastEventId: string;
}

export interface FirestoreDatasetVersionSummary extends DatasetVersionMetadata {
  commitState: DatasetCommitState;
  expectedRowCount: number;
  verifiedRowCount: number;
  payloadChecksum: string;
  importedByUid: string;
  committedAt: string | null;
  /** True when `/active_versions/{datasetKind}.activeVersionId === versionId` (physical Firestore active pointer). */
  isPointerActive?: boolean;
  /** Resolved locality identifier (`van_ninh`, `khanh_son`, etc.) or null for global/non-regional versions. */
  regionId?: SupportedRegionId | null;
  /** Canonical version scope key (`${datasetKind}::region::${regionId}` or `${datasetKind}::global`). */
  scopeKey?: string;
}

export interface ActivationHistoryRecord {
  eventId: string;
  datasetKind: DatasetKind;
  action: 'activate' | 'rollback' | 'delete';
  fromVersionId: string;
  toVersionId: string;
  reason: string;
  actorUid: string;
  actorEmail: string;
  createdAt: string;
}

export interface FirestoreDatasetRecordDoc {
  recordId: string;
  datasetKind: DatasetKind;
  versionId: string;
  recordCode: string;
  visibility: 'public';
  isDemo: false;
  districtKey: string;
  wardKey: string;
  streetKey: string;
  hasCoordinates: boolean;
  latitude: number | null;
  longitude: number | null;
  geohash5: string | null;
  geohash6: string | null;
  payload: Record<string, unknown>;
  createdAt?: FieldValue | Timestamp | string;
}

export type DatasetLoadSource = 'cache' | 'server' | 'empty';

export type CacheFallbackReason =
  | 'cache_empty'
  | 'cache_count_mismatch'
  | 'cache_validation_failed'
  | 'cache_query_error'
  | 'large_dataset_bounded';

export interface DatasetKindLoadDiagnostics {
  datasetKind: DatasetKind;
  versionId: string | null;
  expectedRowCount: number;
  loadedRowCount: number;
  source: DatasetLoadSource;
  fallbackReason?: CacheFallbackReason;
}

export interface FirestoreDocReadResult {
  exists: boolean;
  data: DocumentData | null;
  fromCache: boolean;
}

export interface FirestoreQueryReadResult {
  docs: DocumentData[];
  fromCache: boolean;
}

export interface FirestorePublicReadAdapter {
  getActivePointerFromServer: (kind: DatasetKind) => Promise<FirestoreDocReadResult>;
  getActivePointerFromCache: (kind: DatasetKind) => Promise<FirestoreDocReadResult>;
  getActiveRecordsFromCache: (
    kind: DatasetKind,
    versionId: string
  ) => Promise<FirestoreQueryReadResult>;
  getActiveRecordsFromServer: (
    kind: DatasetKind,
    versionId: string
  ) => Promise<FirestoreQueryReadResult>;
}

export interface PublicActiveDatasetsSnapshot {
  databaseId: string;
  activePointers: Record<DatasetKind, ActiveVersionPointerDoc | null>;
  statePriceRecords: StateLandPriceRecord[];
  ecovisRecords: EcovisRecord[];
  kFactorRules: KFactorRuleRecord[];
  marketListings: MarketListingRecord[];
  pdfDocuments: PdfReferenceDocument[];
  /** Indicates whether any active dataset has > 500 rows (requires targeted lookup queries) */
  hasLargeDatasetRequiringTargetedQuery: Record<DatasetKind, boolean>;
  /** Observability metadata describing cache vs. server resolution for each dataset */
  loadMeta?: {
    pointerSource: 'server' | 'offline_cache';
    byKind: Record<DatasetKind, DatasetKindLoadDiagnostics>;
  };
}

export interface AdminOverviewSnapshot {
  databaseId: string;
  activePointers: Record<DatasetKind, ActiveVersionPointerDoc | null>;
  versions: Record<DatasetKind, FirestoreDatasetVersionSummary[]>;
  activationHistory: ActivationHistoryRecord[];
  pdfDocuments: PdfReferenceDocument[];
  marketSurveySourceUrl: string | null;
  marketSurveySourceUrls: string[];
}

export interface ImportProgressUpdate {
  stage:
    | 'validating'
    | 'creating_staging'
    | 'writing_batches'
    | 'verifying_count'
    | 'committing'
    | 'completed'
    | 'aborted';
  writtenRows: number;
  totalRows: number;
  batchIndex: number;
  totalBatches: number;
  message: string;
}

export interface ImportDatasetVersionParams {
  datasetKind: DatasetKind;
  versionId?: string;
  versionLabel: string;
  sourceDocumentName: string;
  sourceFileName: string;
  effectiveDate: string;
  notes?: string;
  records: Array<StateLandPriceRecord | EcovisRecord | KFactorRuleRecord | MarketListingRecord>;
  activate: boolean;
}

export interface LookupFirestoreQueryParams {
  latitude: number | null;
  longitude: number | null;
  districtCity: string;
  wardCommune: string;
  streetName: string;
  activePointers: Record<DatasetKind, ActiveVersionPointerDoc | null>;
}

const DEFAULT_CATEGORY_METADATA: Record<
  DatasetKind,
  { displayName: string; description: string }
> = {
  state_price: {
    displayName: 'Bảng giá đất Nhà nước (Khánh Hòa)',
    description: 'Dữ liệu Bảng giá đất chính thức theo Nghị quyết HĐND tỉnh Khánh Hòa.',
  },
  ecovis: {
    displayName: 'Dữ liệu khảo sát ECOVIS',
    description: 'Dữ liệu khảo sát giá đất độc lập theo báo cáo ECOVIS.',
  },
  k_factor_rules: {
    displayName: 'Bảng quy định Hệ số K',
    description: 'Các quy tắc áp dụng hệ số điều chỉnh giá đất có văn bản căn cứ.',
  },
  market_survey: {
    displayName: 'Khảo sát rao bán thị trường',
    description: 'Dữ liệu tin rao bán tham khảo (không phải giá giao dịch thành công).',
  },
};

const COMPLETED_TRANSACTION_KEYWORDS = [
  'giao dich thuc te',
  'giao dich thanh cong',
  'gia giao dich',
  'da ban',
  'chot giao dich',
  'cong chung',
  'hop dong mua ban',
];

function trimTo(val: unknown, maxLen: number): string {
  if (typeof val !== 'string') return '';
  return val.trim().slice(0, maxLen);
}

function nonEmptyOrFallback(val: unknown, fallback: string, maxLen: number): string {
  const cleaned = trimTo(val, maxLen);
  return cleaned.length > 0 ? cleaned : fallback.slice(0, maxLen);
}

function timestampToIso(ts: unknown): string {
  if (!ts) return '';
  if (typeof ts === 'string') return ts;
  if (typeof ts === 'object' && ts !== null && 'toDate' in ts && typeof (ts as Timestamp).toDate === 'function') {
    return (ts as Timestamp).toDate().toISOString();
  }
  return '';
}

export function sanitizeIdToken(raw: string, fallbackPrefix: string, maxLen = 80): string {
  const normalized = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, maxLen);
  if (normalized.length >= 3) return normalized;
  return `${fallbackPrefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`.slice(0, maxLen);
}

export function generateVersionId(datasetKind: DatasetKind): string {
  const now = new Date();
  const stamp = [
    now.getUTCFullYear(),
    String(now.getUTCMonth() + 1).padStart(2, '0'),
    String(now.getUTCDate()).padStart(2, '0'),
    String(now.getUTCHours()).padStart(2, '0'),
    String(now.getUTCMinutes()).padStart(2, '0'),
    String(now.getUTCSeconds()).padStart(2, '0'),
  ].join('');
  const rand = Math.random().toString(36).slice(2, 6);
  return `${datasetKind}_${stamp}_${rand}`.slice(0, 80);
}

export function generateEventId(
  action: 'activate' | 'rollback' | 'delete',
  datasetKind: DatasetKind
): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `evt_${action}_${datasetKind}_${Date.now()}_${rand}`.slice(0, 128);
}

export function chunkArray<T>(items: readonly T[], chunkSize = FIRESTORE_WRITE_BATCH_CHUNK_SIZE): T[][] {
  const safeSize = Math.max(1, Math.min(450, Math.floor(chunkSize)));
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += safeSize) {
    chunks.push(items.slice(i, i + safeSize));
  }
  return chunks;
}

export function mapFirestoreErrorMessage(error: unknown, fallbackContext?: string): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const lower = raw.toLowerCase();

  if (lower.includes('permission-denied') || lower.includes('missing or insufficient permissions')) {
    return `Firestore từ chối quyền truy cập (permission-denied). Kiểm tra tài khoản quản trị (linhnk2013@gmail.com) hoặc xác nhận Firestore Rules đã được phát hành trên database "${firestoreDatabaseId}".`;
  }
  if (lower.includes('failed-precondition') && lower.includes('index')) {
    return 'Truy vấn Firestore yêu cầu composite index chưa được triển khai từ firestore.indexes.json.';
  }
  if (lower.includes('resource-exhausted') || lower.includes('quota')) {
    return 'Đã chạm hạn mức đọc/ghi miễn phí trong ngày của gói Cloud Firestore Spark. Vui lòng thử lại sau.';
  }
  if (
    lower.includes('unavailable') ||
    lower.includes('the client is offline') ||
    lower.includes('failed to get document because the client is offline') ||
    lower.includes('network')
  ) {
    return `Không thể kết nối máy chủ Cloud Firestore (database "${firestoreDatabaseId}"). Vui lòng kiểm tra kết nối mạng hoặc thử lại.`;
  }
  if (lower.includes('not-found') && lower.includes('database')) {
    return `Không tìm thấy Cloud Firestore database "${firestoreDatabaseId}". Vui lòng kiểm tra cấu hình Firebase.`;
  }
  return fallbackContext ? `${fallbackContext}: ${raw}` : raw || 'Lỗi không xác định khi thao tác với Cloud Firestore.';
}

/**
 * Pure deterministic builder converting a typed application record into a Firestore
 * `/dataset_records/{recordId}` document that conforms 100% to `firestore.rules` (Gate 2).
 */
export function buildFirestoreRecordDoc(
  datasetKind: DatasetKind,
  versionId: string,
  record: StateLandPriceRecord | EcovisRecord | KFactorRuleRecord | MarketListingRecord,
  index: number
): FirestoreDatasetRecordDoc {
  if ((record as { isDemo?: boolean }).isDemo === true) {
    throw new Error(`Bản ghi dòng #${index + 1} có cờ isDemo=true — bị chặn nạp vào kho dữ liệu thật.`);
  }

  const nowIso = new Date().toISOString();
  const safeVersionId = sanitizeIdToken(versionId, datasetKind, 80);
  const recordId = `${safeVersionId}_r${String(index + 1).padStart(5, '0')}`.slice(0, 128);

  if (datasetKind === 'state_price') {
    const r = record as StateLandPriceRecord;
    if (!Number.isFinite(r.unitPrice) || r.unitPrice <= 0) {
      throw new Error(`Dòng #${index + 1}: Đơn giá Nhà nước phải là số dương (> 0).`);
    }
    const lat = r.latitude ?? null;
    const lng = r.longitude ?? null;
    if ((lat !== null || lng !== null) && !isValidCoordinatePair(lat, lng)) {
      throw new Error(`Dòng #${index + 1}: Tọa độ GPS không hợp lệ (${lat}, ${lng}).`);
    }
    const hasCoords = isValidCoordinatePair(lat, lng);
    const geohash6 = hasCoords ? encodeGeohash(lat!, lng!, 6) : null;
    const geohash5 = geohash6 ? geohash6.slice(0, 5) : null;

    const payload: Record<string, unknown> = {
      legalDocumentName: nonEmptyOrFallback(r.legalDocumentName, 'Bảng giá đất tỉnh Khánh Hòa', 300),
      wardCommune: nonEmptyOrFallback(r.wardCommune, 'Toàn địa bàn', 160),
      districtCity: trimTo(r.districtCity, 160),
      streetName: nonEmptyOrFallback(r.streetName, '-', 240),
      roadSegment: trimTo(r.roadSegment, 300),
      startPoint: trimTo(r.startPoint, 200),
      endPoint: trimTo(r.endPoint, 200),
      landType: nonEmptyOrFallback(r.landType, 'Chưa phân loại', 160),
      position: nonEmptyOrFallback(r.position, 'Vị trí 1', 160),
      unitPrice: Number(r.unitPrice),
      unit: nonEmptyOrFallback(r.unit, 'đ/m²', 40),
      sourcePageOrAppendix: nonEmptyOrFallback(r.sourcePageOrAppendix, 'Đang đối chiếu nguồn', 200),
      effectiveDate: nonEmptyOrFallback(r.effectiveDate, 'Chưa ghi ngày hiệu lực', 64),
      importedAt: nonEmptyOrFallback(r.importedAt, nowIso, 64),
    };
    if (r.coordinateNote) {
      payload.coordinateNote = trimTo(r.coordinateNote, 240);
    }

    return {
      recordId,
      datasetKind: 'state_price',
      versionId: safeVersionId,
      recordCode: nonEmptyOrFallback(r.recordCode, `SP_${index + 1}`, 120),
      visibility: 'public',
      isDemo: false,
      districtKey: normalizeAdminKey(String(payload.districtCity), 80),
      wardKey: normalizeAdminKey(String(payload.wardCommune), 80),
      streetKey: normalizeAdminKey(String(payload.streetName), 160),
      hasCoordinates: hasCoords,
      latitude: hasCoords ? Number(lat) : null,
      longitude: hasCoords ? Number(lng) : null,
      geohash5,
      geohash6,
      payload,
    };
  }

  if (datasetKind === 'ecovis') {
    const r = record as EcovisRecord;
    if (!Number.isFinite(r.surveyUnitPrice) || r.surveyUnitPrice <= 0) {
      throw new Error(`Dòng #${index + 1}: Đơn giá khảo sát ECOVIS phải là số dương (> 0).`);
    }
    if (!trimTo(r.sourceDocument, 300)) {
      throw new Error(`Dòng #${index + 1}: Dữ liệu ECOVIS bắt buộc ghi rõ nguồn tài liệu.`);
    }
    const lat = r.latitude ?? null;
    const lng = r.longitude ?? null;
    if ((lat !== null || lng !== null) && !isValidCoordinatePair(lat, lng)) {
      throw new Error(`Dòng #${index + 1}: Tọa độ GPS ECOVIS không hợp lệ (${lat}, ${lng}).`);
    }
    const hasCoords = isValidCoordinatePair(lat, lng);
    const geohash6 = hasCoords ? encodeGeohash(lat!, lng!, 6) : null;
    const geohash5 = geohash6 ? geohash6.slice(0, 5) : null;

    const payload: Record<string, unknown> = {
      wardCommune: trimTo(r.wardCommune, 160),
      districtCity: trimTo(r.districtCity, 160),
      streetName: nonEmptyOrFallback(r.streetName, '-', 240),
      roadSegment: trimTo(r.roadSegment, 300),
      landType: nonEmptyOrFallback(r.landType, 'Chưa phân loại', 160),
      position: nonEmptyOrFallback(r.position, 'Chưa ghi vị trí', 160),
      surveyUnitPrice: Number(r.surveyUnitPrice),
      unit: nonEmptyOrFallback(r.unit, 'đ/m²', 40),
      sourceDocument: trimTo(r.sourceDocument, 300),
      appendixAndPage: nonEmptyOrFallback(r.appendixAndPage, 'Đang đối chiếu phụ lục', 200),
      surveyOrReportDate: nonEmptyOrFallback(r.surveyOrReportDate, 'Chưa ghi ngày khảo sát', 64),
      importedAt: nonEmptyOrFallback(r.importedAt, nowIso, 64),
    };
    if (r.coordinateNote) {
      payload.coordinateNote = trimTo(r.coordinateNote, 240);
    }

    return {
      recordId,
      datasetKind: 'ecovis',
      versionId: safeVersionId,
      recordCode: nonEmptyOrFallback(r.recordCode, `ECO_${index + 1}`, 120),
      visibility: 'public',
      isDemo: false,
      districtKey: normalizeAdminKey(String(payload.districtCity), 80),
      wardKey: normalizeAdminKey(String(payload.wardCommune), 80),
      streetKey: normalizeAdminKey(String(payload.streetName), 160),
      hasCoordinates: hasCoords,
      latitude: hasCoords ? Number(lat) : null,
      longitude: hasCoords ? Number(lng) : null,
      geohash5,
      geohash6,
      payload,
    };
  }

  if (datasetKind === 'k_factor_rules') {
    const r = record as KFactorRuleRecord;
    if (!Number.isFinite(r.factorValue) || r.factorValue <= 0) {
      throw new Error(`Dòng #${index + 1}: Giá trị Hệ số K phải là số dương (> 0).`);
    }
    const payload: Record<string, unknown> = {
      factorName: nonEmptyOrFallback(r.factorName, `Hệ số K #${index + 1}`, 240),
      factorValue: Number(r.factorValue),
      formula: nonEmptyOrFallback(r.formula, 'Đơn giá × Hệ số K', 300),
      applicableCondition: nonEmptyOrFallback(r.applicableCondition, 'Theo quy định hiện hành', 500),
      requiredInputFields: trimTo(r.requiredInputFields, 300),
      sourceDocument: nonEmptyOrFallback(r.sourceDocument, 'Văn bản quy định Hệ số K', 300),
      sourcePage: nonEmptyOrFallback(r.sourcePage, 'Đang đối chiếu trang', 200),
      effectiveDate: nonEmptyOrFallback(r.effectiveDate, 'Chưa ghi ngày hiệu lực', 64),
      importedAt: nonEmptyOrFallback(r.importedAt, nowIso, 64),
    };

    return {
      recordId,
      datasetKind: 'k_factor_rules',
      versionId: safeVersionId,
      recordCode: nonEmptyOrFallback(r.ruleCode, `K_${index + 1}`, 120),
      visibility: 'public',
      isDemo: false,
      districtKey: '',
      wardKey: '',
      streetKey: '',
      hasCoordinates: false,
      latitude: null,
      longitude: null,
      geohash5: null,
      geohash6: null,
      payload,
    };
  }

  // market_survey
  const r = record as MarketListingRecord;
  if (!trimTo(r.sourceName, 200) || !trimTo(r.postedDate, 64) || !trimTo(r.address, 360)) {
    throw new Error(`Dòng #${index + 1}: Tin rao thị trường bắt buộc có nguồn tin, ngày đăng và địa chỉ.`);
  }
  const normNote = normalizeVietnameseText(r.verificationNote || '');
  if (COMPLETED_TRANSACTION_KEYWORDS.some((kw) => normNote.includes(kw))) {
    throw new Error(
      `Dòng #${index + 1}: Không được gắn nhãn tin rao thị trường là giá giao dịch thành công.`
    );
  }
  const areaSqm = Number(r.areaSqm);
  const askingPriceVnd = Number(r.askingPriceVnd);
  const unitPricePerSqm =
    Number.isFinite(Number(r.unitPricePerSqm)) && Number(r.unitPricePerSqm) > 0
      ? Number(r.unitPricePerSqm)
      : areaSqm > 0 && askingPriceVnd > 0
      ? Math.round(askingPriceVnd / areaSqm)
      : 0;

  if (!(areaSqm > 0) || !(askingPriceVnd > 0) || !(unitPricePerSqm > 0)) {
    throw new Error(`Dòng #${index + 1}: Diện tích, giá rao bán và đơn giá/m² phải > 0.`);
  }

  const rawUrl = trimTo(r.url, 1000);
  if (rawUrl && !/^https?:\/\/.+$/i.test(rawUrl)) {
    throw new Error(`Dòng #${index + 1}: Đường dẫn tin rao chỉ chấp nhận http:// hoặc https://.`);
  }

  const lat = r.latitude ?? null;
  const lng = r.longitude ?? null;
  if ((lat !== null || lng !== null) && !isValidCoordinatePair(lat, lng)) {
    throw new Error(`Dòng #${index + 1}: Tọa độ GPS tin rao không hợp lệ (${lat}, ${lng}).`);
  }
  const hasCoords = isValidCoordinatePair(lat, lng);
  const geohash6 = hasCoords ? encodeGeohash(lat!, lng!, 6) : null;
  const geohash5 = geohash6 ? geohash6.slice(0, 5) : null;

  const verificationStatus =
    r.verificationStatus === 'da_xac_minh_so_bo' || r.verificationStatus === 'loai_tru'
      ? r.verificationStatus
      : 'chua_xac_minh';

  const payload: Record<string, unknown> = {
    sourceName: trimTo(r.sourceName, 200),
    url: rawUrl,
    postedDate: trimTo(r.postedDate, 64),
    address: trimTo(r.address, 360),
    wardCommune: trimTo(r.wardCommune, 160),
    areaSqm,
    askingPriceVnd,
    unitPricePerSqm,
    propertyType: nonEmptyOrFallback(r.propertyType, 'Đất ở / BĐS rao bán', 120),
    locationInfo: trimTo(r.locationInfo, 300),
    verificationStatus,
    verificationNote: nonEmptyOrFallback(
      r.verificationNote,
      'Giá rao bán tham khảo — chưa xác minh giao dịch thành công.',
      400
    ),
    isDuplicate: Boolean(r.isDuplicate),
    createdAtIso: nonEmptyOrFallback(r.createdAt, nowIso, 64),
  };
  if (r.coordinateNote) {
    payload.coordinateNote = trimTo(r.coordinateNote, 240);
  }

  return {
    recordId,
    datasetKind: 'market_survey',
    versionId: safeVersionId,
    recordCode: nonEmptyOrFallback(r.listingCode, `MKT_${index + 1}`, 120),
    visibility: 'public',
    isDemo: false,
    districtKey: normalizeAdminKey(String(r.address || ''), 80),
    wardKey: normalizeAdminKey(String(payload.wardCommune), 80),
    streetKey: normalizeAdminKey(String(payload.address), 160),
    hasCoordinates: hasCoords,
    latitude: hasCoords ? Number(lat) : null,
    longitude: hasCoords ? Number(lng) : null,
    geohash5,
    geohash6,
    payload,
  };
}

/**
 * Pure deserializer converting a `/dataset_records/{recordId}` Firestore document
 * back into the typed domain record used by `geoLookup.ts` and UI components.
 */
export function deserializeFirestoreRecordDoc(
  data: DocumentData
): StateLandPriceRecord | EcovisRecord | KFactorRuleRecord | MarketListingRecord {
  const kind = data.datasetKind as DatasetKind;
  const p = (data.payload ?? {}) as Record<string, unknown>;
  const recordId = String(data.recordId ?? '');
  const recordCode = String(data.recordCode ?? '');
  const versionId = String(data.versionId ?? '');
  const latitude = typeof data.latitude === 'number' ? data.latitude : null;
  const longitude = typeof data.longitude === 'number' ? data.longitude : null;

  if (kind === 'state_price') {
    return {
      id: recordId,
      recordCode,
      legalDocumentName: String(p.legalDocumentName ?? ''),
      wardCommune: String(p.wardCommune ?? ''),
      districtCity: String(p.districtCity ?? ''),
      streetName: String(p.streetName ?? ''),
      roadSegment: String(p.roadSegment ?? ''),
      startPoint: String(p.startPoint ?? ''),
      endPoint: String(p.endPoint ?? ''),
      landType: String(p.landType ?? ''),
      position: String(p.position ?? ''),
      unitPrice: Number(p.unitPrice ?? 0),
      unit: String(p.unit ?? 'đ/m²'),
      sourcePageOrAppendix: String(p.sourcePageOrAppendix ?? ''),
      effectiveDate: String(p.effectiveDate ?? ''),
      importedAt: String(p.importedAt ?? ''),
      versionId,
      latitude,
      longitude,
      coordinateNote: typeof p.coordinateNote === 'string' ? p.coordinateNote : undefined,
      isDemo: false,
    } satisfies StateLandPriceRecord;
  }

  if (kind === 'ecovis') {
    return {
      id: recordId,
      recordCode,
      wardCommune: String(p.wardCommune ?? ''),
      districtCity: String(p.districtCity ?? ''),
      streetName: String(p.streetName ?? ''),
      roadSegment: String(p.roadSegment ?? ''),
      landType: String(p.landType ?? ''),
      position: String(p.position ?? ''),
      surveyUnitPrice: Number(p.surveyUnitPrice ?? 0),
      unit: String(p.unit ?? 'đ/m²'),
      sourceDocument: String(p.sourceDocument ?? ''),
      appendixAndPage: String(p.appendixAndPage ?? ''),
      surveyOrReportDate: String(p.surveyOrReportDate ?? ''),
      importedAt: String(p.importedAt ?? ''),
      versionId,
      latitude,
      longitude,
      coordinateNote: typeof p.coordinateNote === 'string' ? p.coordinateNote : undefined,
      isDemo: false,
    } satisfies EcovisRecord;
  }

  if (kind === 'k_factor_rules') {
    return {
      id: recordId,
      ruleCode: recordCode,
      factorName: String(p.factorName ?? ''),
      factorValue: Number(p.factorValue ?? 0),
      formula: String(p.formula ?? ''),
      applicableCondition: String(p.applicableCondition ?? ''),
      requiredInputFields: String(p.requiredInputFields ?? ''),
      sourceDocument: String(p.sourceDocument ?? ''),
      sourcePage: String(p.sourcePage ?? ''),
      effectiveDate: String(p.effectiveDate ?? ''),
      importedAt: String(p.importedAt ?? ''),
      versionId,
      isDemo: false,
    } satisfies KFactorRuleRecord;
  }

  return {
    id: recordId,
    listingCode: recordCode,
    sourceName: String(p.sourceName ?? ''),
    url: String(p.url ?? ''),
    postedDate: String(p.postedDate ?? ''),
    address: String(p.address ?? ''),
    wardCommune: String(p.wardCommune ?? ''),
    areaSqm: typeof p.areaSqm === 'number' ? p.areaSqm : null,
    askingPriceVnd: typeof p.askingPriceVnd === 'number' ? p.askingPriceVnd : null,
    unitPricePerSqm: typeof p.unitPricePerSqm === 'number' ? p.unitPricePerSqm : null,
    propertyType: String(p.propertyType ?? ''),
    locationInfo: String(p.locationInfo ?? ''),
    verificationStatus:
      p.verificationStatus === 'da_xac_minh_so_bo' || p.verificationStatus === 'loai_tru'
        ? p.verificationStatus
        : 'chua_xac_minh',
    verificationNote: String(p.verificationNote ?? ''),
    isDuplicate: Boolean(p.isDuplicate),
    duplicateOfId: null,
    createdAt: String(p.createdAtIso ?? ''),
    latitude,
    longitude,
    coordinateNote: typeof p.coordinateNote === 'string' ? p.coordinateNote : undefined,
    isDemo: false,
  } satisfies MarketListingRecord;
}

export async function buildVersionPayloadChecksum(
  datasetKind: DatasetKind,
  docs: readonly FirestoreDatasetRecordDoc[]
): Promise<string> {
  const canonical = JSON.stringify({
    datasetKind,
    count: docs.length,
    records: docs.map((d) => ({
      code: d.recordCode,
      dk: d.districtKey,
      wk: d.wardKey,
      sk: d.streetKey,
      hc: d.hasCoordinates,
      lat: d.latitude,
      lng: d.longitude,
      payload: d.payload,
    })),
  });
  return computeSha256Hex(canonical);
}

// =============================================================================
// PUBLIC READ OPERATIONS (Cache-Aware Cloud Firestore Web SDK, 0 PII, Bounded)
// =============================================================================

export function isFirestoreOfflineError(error: unknown): boolean {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code ?? '').toLowerCase()
      : '';
  const msg =
    error instanceof Error ? error.message.toLowerCase() : String(error ?? '').toLowerCase();
  if (
    code === 'permission-denied' ||
    msg.includes('permission-denied') ||
    msg.includes('missing or insufficient permissions') ||
    code === 'resource-exhausted' ||
    msg.includes('resource-exhausted') ||
    msg.includes('quota')
  ) {
    return false;
  }
  return (
    code === 'unavailable' ||
    msg.includes('client is offline') ||
    msg.includes('offline') ||
    msg.includes('unavailable') ||
    msg.includes('network')
  );
}

function parseActivePointerDoc(
  kind: DatasetKind,
  d: DocumentData | null
): ActiveVersionPointerDoc | null {
  if (!d || typeof d !== 'object') return null;
  const activeVersionId = String(d.activeVersionId ?? '').trim();
  const rowCount = Number(d.rowCount ?? 0);
  if (!activeVersionId || !Number.isInteger(rowCount) || rowCount < 0) {
    return null;
  }
  return {
    datasetKind: kind,
    activeVersionId,
    versionLabel: String(d.versionLabel ?? ''),
    sourceDocumentName: String(d.sourceDocumentName ?? ''),
    sourceFileName: String(d.sourceFileName ?? ''),
    effectiveDate: String(d.effectiveDate ?? ''),
    importedAt: String(d.importedAt ?? ''),
    rowCount,
    spatialRecordsCount: Number(d.spatialRecordsCount ?? 0),
    notes: String(d.notes ?? ''),
    lastEventId: String(d.lastEventId ?? ''),
  };
}

/**
 * Validates a single raw Firestore `/dataset_records` document against active datasetKind,
 * active versionId, public visibility, non-demo integrity, coordinate integrity, and kind schema.
 */
export function validateFirestoreRecordDoc(
  data: unknown,
  expectedKind: DatasetKind,
  expectedVersionId: string
): boolean {
  if (!data || typeof data !== 'object') return false;
  const d = data as DocumentData;

  if (d.datasetKind !== expectedKind) return false;
  if (d.versionId !== expectedVersionId) return false;
  if (d.visibility !== 'public') return false;
  if (d.isDemo !== false) return false;
  if (typeof d.recordId !== 'string' || d.recordId.trim().length === 0) return false;
  if (typeof d.recordCode !== 'string' || d.recordCode.trim().length === 0) return false;
  if (typeof d.hasCoordinates !== 'boolean') return false;

  if (d.hasCoordinates) {
    if (!isValidCoordinatePair(d.latitude, d.longitude)) return false;
  } else {
    if (d.latitude !== null || d.longitude !== null) return false;
  }

  if (!d.payload || typeof d.payload !== 'object') return false;
  const p = d.payload as Record<string, unknown>;

  if (expectedKind === 'state_price') {
    const unitPrice = Number(p.unitPrice);
    if (!Number.isFinite(unitPrice) || unitPrice <= 0) return false;
    if (typeof p.wardCommune !== 'string' || p.wardCommune.trim().length === 0) return false;
    if (typeof p.streetName !== 'string' || p.streetName.trim().length === 0) return false;
    if (typeof p.legalDocumentName !== 'string' || p.legalDocumentName.trim().length === 0) {
      return false;
    }
    return true;
  }

  if (expectedKind === 'ecovis') {
    const surveyUnitPrice = Number(p.surveyUnitPrice);
    if (!Number.isFinite(surveyUnitPrice) || surveyUnitPrice <= 0) return false;
    if (typeof p.sourceDocument !== 'string' || p.sourceDocument.trim().length === 0) return false;
    if (typeof p.streetName !== 'string' || p.streetName.trim().length === 0) return false;
    return true;
  }

  if (expectedKind === 'k_factor_rules') {
    const factorValue = Number(p.factorValue);
    if (!Number.isFinite(factorValue) || factorValue <= 0) return false;
    if (typeof p.factorName !== 'string' || p.factorName.trim().length === 0) return false;
    if (typeof p.sourceDocument !== 'string' || p.sourceDocument.trim().length === 0) return false;
    return true;
  }

  // market_survey
  if (typeof p.sourceName !== 'string' || p.sourceName.trim().length === 0) return false;
  if (typeof p.postedDate !== 'string' || p.postedDate.trim().length === 0) return false;
  if (typeof p.address !== 'string' || p.address.trim().length === 0) return false;
  const areaSqm = Number(p.areaSqm);
  const askingPriceVnd = Number(p.askingPriceVnd);
  const unitPricePerSqm = Number(p.unitPricePerSqm);
  if (!(areaSqm > 0) || !(askingPriceVnd > 0) || !(unitPricePerSqm > 0)) return false;
  if (typeof p.url === 'string' && p.url.trim().length > 0 && !/^https?:\/\/.+$/i.test(p.url.trim())) {
    return false;
  }
  const normNote = normalizeVietnameseText(String(p.verificationNote ?? ''));
  if (COMPLETED_TRANSACTION_KEYWORDS.some((kw) => normNote.includes(kw))) return false;
  return true;
}

/**
 * Validates a full cached record set for a given `(kind, activeVersionId, expectedRowCount)`.
 * Cache is accepted ONLY if:
 * - count === expectedRowCount (exact match, neither missing nor extra),
 * - every record matches `kind` and `activeVersionId`,
 * - every record passes `validateFirestoreRecordDoc`,
 * - every `recordId` is unique.
 */
export function validateCachedRecordSet(
  docs: readonly DocumentData[],
  kind: DatasetKind,
  expectedVersionId: string,
  expectedRowCount: number
):
  | {
      ok: true;
      records: Array<
        StateLandPriceRecord | EcovisRecord | KFactorRuleRecord | MarketListingRecord
      >;
    }
  | {
      ok: false;
      reason: CacheFallbackReason;
      detail: string;
    } {
  if (expectedRowCount > PUBLIC_RECORDS_QUERY_LIMIT) {
    return {
      ok: false,
      reason: 'large_dataset_bounded',
      detail: `rowCount ${expectedRowCount} vượt giới hạn truy vấn công khai ${PUBLIC_RECORDS_QUERY_LIMIT}`,
    };
  }
  if (docs.length === 0) {
    return {
      ok: false,
      reason: 'cache_empty',
      detail: `0/${expectedRowCount} bản ghi trong bộ nhớ đệm`,
    };
  }
  if (docs.length !== expectedRowCount) {
    return {
      ok: false,
      reason: 'cache_count_mismatch',
      detail: `Số bản ghi cache (${docs.length}) không khớp rowCount xác minh (${expectedRowCount})`,
    };
  }

  const seenRecordIds = new Set<string>();
  const records: Array<
    StateLandPriceRecord | EcovisRecord | KFactorRuleRecord | MarketListingRecord
  > = [];

  for (let i = 0; i < docs.length; i += 1) {
    const raw = docs[i];
    if (!validateFirestoreRecordDoc(raw, kind, expectedVersionId)) {
      return {
        ok: false,
        reason: 'cache_validation_failed',
        detail: `Bản ghi cache #${i + 1} không vượt qua kiểm tra hợp lệ cho ${kind}@${expectedVersionId}`,
      };
    }
    const rid = String(raw.recordId);
    if (seenRecordIds.has(rid)) {
      return {
        ok: false,
        reason: 'cache_validation_failed',
        detail: `Phát hiện trùng recordId "${rid}" trong bộ nhớ đệm`,
      };
    }
    seenRecordIds.add(rid);
    records.push(deserializeFirestoreRecordDoc(raw));
  }

  return { ok: true, records };
}

function buildActiveRecordsQuery(kind: DatasetKind, activeVersionId: string) {
  return query(
    collection(db, FIRESTORE_COLLECTIONS.datasetRecords),
    where('datasetKind', '==', kind),
    where('versionId', '==', activeVersionId),
    where('visibility', '==', 'public'),
    where('isDemo', '==', false),
    limit(PUBLIC_RECORDS_QUERY_LIMIT)
  );
}

export const defaultFirestorePublicReadAdapter: FirestorePublicReadAdapter = {
  async getActivePointerFromServer(kind) {
    const ref = doc(db, FIRESTORE_COLLECTIONS.activeVersions, kind);
    const snap = await getDocFromServer(ref);
    return {
      exists: snap.exists(),
      data: snap.exists() ? snap.data() : null,
      fromCache: snap.metadata.fromCache,
    };
  },
  async getActivePointerFromCache(kind) {
    const ref = doc(db, FIRESTORE_COLLECTIONS.activeVersions, kind);
    const snap = await getDocFromCache(ref);
    return {
      exists: snap.exists(),
      data: snap.exists() ? snap.data() : null,
      fromCache: true,
    };
  },
  async getActiveRecordsFromCache(kind, versionId) {
    const snap = await getDocsFromCache(buildActiveRecordsQuery(kind, versionId));
    return {
      docs: snap.docs.map((docSnap) => docSnap.data()),
      fromCache: true,
    };
  },
  async getActiveRecordsFromServer(kind, versionId) {
    const snap = await getDocsFromServer(buildActiveRecordsQuery(kind, versionId));
    return {
      docs: snap.docs.map((docSnap) => docSnap.data()),
      fromCache: snap.metadata.fromCache,
    };
  },
};

async function fetchActiveVersionPointersWithMode(
  adapter: FirestorePublicReadAdapter
): Promise<{
  pointers: Record<DatasetKind, ActiveVersionPointerDoc | null>;
  pointerSource: 'server' | 'offline_cache';
}> {
  let serverSucceeded = false;
  let sawOfflineError = false;
  let cachedPointersFound = 0;

  const results = await Promise.all(
    ALL_DATASET_KINDS.map(async (kind) => {
      try {
        const res = await adapter.getActivePointerFromServer(kind);
        serverSucceeded = true;
        return [kind, res.exists ? parseActivePointerDoc(kind, res.data) : null] as const;
      } catch (err) {
        if (!isFirestoreOfflineError(err)) {
          throw err;
        }
        sawOfflineError = true;
        try {
          const cached = await adapter.getActivePointerFromCache(kind);
          const parsed = cached.exists ? parseActivePointerDoc(kind, cached.data) : null;
          if (parsed) {
            cachedPointersFound += 1;
          }
          return [kind, parsed] as const;
        } catch {
          return [kind, null] as const;
        }
      }
    })
  );

  if (sawOfflineError && serverSucceeded) {
    throw new Error(
      'Kết nối Cloud Firestore bị gián đoạn trong lúc xác minh phiên bản dữ liệu. Vui lòng thử lại khi mạng ổn định.'
    );
  }

  if (sawOfflineError && cachedPointersFound === 0) {
    throw new Error(
      'Đang ngoại tuyến và bộ nhớ đệm cục bộ chưa có dữ liệu giá đất để tra cứu. Vui lòng kết nối mạng để tải dữ liệu chính thức.'
    );
  }

  return {
    pointerSource: sawOfflineError ? 'offline_cache' : 'server',
    pointers: {
      state_price: results.find(([k]) => k === 'state_price')?.[1] ?? null,
      ecovis: results.find(([k]) => k === 'ecovis')?.[1] ?? null,
      k_factor_rules: results.find(([k]) => k === 'k_factor_rules')?.[1] ?? null,
      market_survey: results.find(([k]) => k === 'market_survey')?.[1] ?? null,
    },
  };
}

export async function fetchActiveVersionPointers(): Promise<
  Record<DatasetKind, ActiveVersionPointerDoc | null>
> {
  const results = await Promise.all(
    ALL_DATASET_KINDS.map(async (kind) => {
      const ref = doc(db, FIRESTORE_COLLECTIONS.activeVersions, kind);
      const snap = await getDoc(ref);
      if (!snap.exists()) return [kind, null] as const;
      return [kind, parseActivePointerDoc(kind, snap.data())] as const;
    })
  );

  return {
    state_price: results.find(([k]) => k === 'state_price')?.[1] ?? null,
    ecovis: results.find(([k]) => k === 'ecovis')?.[1] ?? null,
    k_factor_rules: results.find(([k]) => k === 'k_factor_rules')?.[1] ?? null,
    market_survey: results.find(([k]) => k === 'market_survey')?.[1] ?? null,
  };
}

export async function fetchPublicPdfDocuments(): Promise<PdfReferenceDocument[]> {
  const isUserPdf = (docItem: PdfReferenceDocument) =>
    !docItem.id.startsWith('seg_anchor_v1_');
  try {
    const q = query(
      collection(db, FIRESTORE_COLLECTIONS.pdfDocuments),
      where('visibility', '==', 'public'),
      orderBy('createdAt', 'desc'),
      limit(PUBLIC_PDF_QUERY_LIMIT)
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => mapPdfDoc(d.data())).filter(isUserPdf);
  } catch (err) {
    // Fallback without orderBy if composite index is not yet deployed
    const msg = err instanceof Error ? err.message.toLowerCase() : '';
    if (msg.includes('index') || msg.includes('failed-precondition')) {
      const fallbackQ = query(
        collection(db, FIRESTORE_COLLECTIONS.pdfDocuments),
        where('visibility', '==', 'public'),
        limit(PUBLIC_PDF_QUERY_LIMIT)
      );
      const snap = await getDocs(fallbackQ);
      return snap.docs
        .map((d) => mapPdfDoc(d.data()))
        .filter(isUserPdf)
        .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
    }
    throw err;
  }
}

function mapPdfDoc(d: DocumentData): PdfReferenceDocument {
  return {
    id: String(d.id ?? ''),
    fileName: String(d.fileName ?? ''),
    documentTitle: String(d.documentTitle ?? ''),
    documentCategory:
      d.documentCategory === 'bang_gia_nha_nuoc' ||
      d.documentCategory === 'bao_cao_ecovis' ||
      d.documentCategory === 'quy_dinh_he_so_k'
        ? d.documentCategory
        : 'khac',
    pageCount: typeof d.pageCount === 'number' ? d.pageCount : null,
    effectiveDate: String(d.effectiveDate ?? ''),
    appendixNote: String(d.appendixNote ?? ''),
    fileSizeBytes: Number(d.fileSizeBytes ?? 0),
    uploadedAt: String(d.uploadedAt ?? ''),
  };
}

/**
 * Cache-aware loader for a single active dataset version:
 * 1. Checks Firestore IndexedDB cache for `(datasetKind, activeVersionId)`.
 * 2. Reuses cache ONLY when `docs.length === pointer.rowCount`, `versionId` matches,
 *    and every record passes `validateFirestoreRecordDoc`.
 * 3. On cache miss / count mismatch / validation error / cache query error:
 *    - When offline: fails closed with an explicit error (never returns incomplete data).
 *    - When online: executes ONE server query (`getDocsFromServer`), which also refreshes
 *      the SDK's IndexedDB cache for subsequent visits.
 */
export async function fetchCacheAwareActiveRecordsForKind(
  kind: DatasetKind,
  pointer: ActiveVersionPointerDoc | null,
  pointerSource: 'server' | 'offline_cache' = 'server',
  adapter: FirestorePublicReadAdapter = defaultFirestorePublicReadAdapter
): Promise<{
  records: Array<StateLandPriceRecord | EcovisRecord | KFactorRuleRecord | MarketListingRecord>;
  diagnostics: DatasetKindLoadDiagnostics;
}> {
  if (!pointer || !pointer.activeVersionId || pointer.rowCount <= 0) {
    return {
      records: [],
      diagnostics: {
        datasetKind: kind,
        versionId: pointer?.activeVersionId ?? null,
        expectedRowCount: pointer?.rowCount ?? 0,
        loadedRowCount: 0,
        source: 'empty',
      },
    };
  }

  const versionId = pointer.activeVersionId;
  const expectedRowCount = pointer.rowCount;
  const kindLabel = DEFAULT_CATEGORY_METADATA[kind].displayName;

  let fallbackReason: CacheFallbackReason | undefined;
  let cachedCountFound = 0;

  if (expectedRowCount > PUBLIC_RECORDS_QUERY_LIMIT) {
    fallbackReason = 'large_dataset_bounded';
  } else {
    try {
      const cacheSnap = await adapter.getActiveRecordsFromCache(kind, versionId);
      cachedCountFound = cacheSnap.docs.length;
      const cacheCheck = validateCachedRecordSet(cacheSnap.docs, kind, versionId, expectedRowCount);
      if (cacheCheck.ok) {
        return {
          records: cacheCheck.records,
          diagnostics: {
            datasetKind: kind,
            versionId,
            expectedRowCount,
            loadedRowCount: cacheCheck.records.length,
            source: 'cache',
          },
        };
      }
      fallbackReason = cacheCheck.reason;
    } catch {
      fallbackReason = 'cache_query_error';
    }
  }

  // Offline fail-closed guard: never serve partial/unverified cache as an accurate result
  if (pointerSource === 'offline_cache') {
    if (expectedRowCount > PUBLIC_RECORDS_QUERY_LIMIT) {
      throw new Error(
        `Đang ngoại tuyến: Bộ dữ liệu "${kindLabel}" có ${expectedRowCount.toLocaleString('vi-VN')} bản ghi (vượt ngưỡng bộ nhớ đệm đầy đủ ${PUBLIC_RECORDS_QUERY_LIMIT}). Không thể tra cứu đầy đủ và chính xác khi ngoại tuyến.`
      );
    }
    throw new Error(
      `Đang ngoại tuyến và bộ nhớ đệm cục bộ không đầy đủ hoặc không hợp lệ cho "${kindLabel}" (${cachedCountFound}/${expectedRowCount} bản ghi, phiên bản ${versionId}). Không thể tra cứu đầy đủ và chính xác khi chưa kết nối lại máy chủ.`
    );
  }

  // Online single-query server fallback (Firestore SDK automatically persists result to IndexedDB)
  let serverSnap: FirestoreQueryReadResult;
  try {
    serverSnap = await adapter.getActiveRecordsFromServer(kind, versionId);
  } catch (err) {
    if (isFirestoreOfflineError(err)) {
      throw new Error(
        `Mất kết nối máy chủ Cloud Firestore khi tải "${kindLabel}" và bộ nhớ đệm cục bộ không đầy đủ (${cachedCountFound}/${expectedRowCount} bản ghi). Không thể tra cứu đầy đủ và chính xác khi chưa kết nối lại máy chủ.`
      );
    }
    throw err;
  }

  const seenIds = new Set<string>();
  const validRecords: Array<
    StateLandPriceRecord | EcovisRecord | KFactorRuleRecord | MarketListingRecord
  > = [];

  for (const rawDoc of serverSnap.docs) {
    if (!validateFirestoreRecordDoc(rawDoc, kind, versionId)) {
      continue;
    }
    const rid = String(rawDoc.recordId);
    if (seenIds.has(rid)) continue;
    seenIds.add(rid);
    validRecords.push(deserializeFirestoreRecordDoc(rawDoc));
  }

  if (expectedRowCount <= PUBLIC_RECORDS_QUERY_LIMIT && validRecords.length !== expectedRowCount) {
    throw new Error(
      `Dữ liệu máy chủ cho "${kindLabel}" không khớp số bản ghi đã xác minh (${validRecords.length}/${expectedRowCount}, phiên bản ${versionId}). Không thể dùng tập dữ liệu thiếu để tra cứu.`
    );
  }

  return {
    records: validRecords,
    diagnostics: {
      datasetKind: kind,
      versionId,
      expectedRowCount,
      loadedRowCount: validRecords.length,
      source: 'server',
      fallbackReason,
    },
  };
}

/**
 * Loads active version pointers + cache-aware active records (up to 500 per kind).
 * Only ever reads versions referenced by `/active_versions/{kind}` (staging versions are NEVER exposed).
 * Reuses Firestore IndexedDB cache when versionId, rowCount, and record validation all pass.
 */
export async function fetchPublicActiveDatasetsSnapshot(options?: {
  adapter?: FirestorePublicReadAdapter;
  includePdfDocuments?: boolean;
}): Promise<PublicActiveDatasetsSnapshot> {
  const adapter = options?.adapter ?? defaultFirestorePublicReadAdapter;
  const includePdfDocuments = options?.includePdfDocuments === true;

  try {
    const { pointers: activePointers, pointerSource } =
      await fetchActiveVersionPointersWithMode(adapter);

    const pdfPromise =
      includePdfDocuments && pointerSource === 'server'
        ? fetchPublicPdfDocuments().catch(() => [])
        : Promise.resolve<PdfReferenceDocument[]>([]);

    const [stateRes, ecovisRes, kFactorRes, marketRes, pdfDocuments] = await Promise.all([
      fetchCacheAwareActiveRecordsForKind(
        'state_price',
        activePointers.state_price,
        pointerSource,
        adapter
      ),
      fetchCacheAwareActiveRecordsForKind(
        'ecovis',
        activePointers.ecovis,
        pointerSource,
        adapter
      ),
      fetchCacheAwareActiveRecordsForKind(
        'k_factor_rules',
        activePointers.k_factor_rules,
        pointerSource,
        adapter
      ),
      fetchCacheAwareActiveRecordsForKind(
        'market_survey',
        activePointers.market_survey,
        pointerSource,
        adapter
      ),
      pdfPromise,
    ]);

    return {
      databaseId: firestoreDatabaseId,
      activePointers,
      statePriceRecords: stateRes.records as StateLandPriceRecord[],
      ecovisRecords: ecovisRes.records as EcovisRecord[],
      kFactorRules: kFactorRes.records as KFactorRuleRecord[],
      marketListings: marketRes.records as MarketListingRecord[],
      pdfDocuments,
      hasLargeDatasetRequiringTargetedQuery: {
        state_price: (activePointers.state_price?.rowCount ?? 0) > PUBLIC_RECORDS_QUERY_LIMIT,
        ecovis: (activePointers.ecovis?.rowCount ?? 0) > PUBLIC_RECORDS_QUERY_LIMIT,
        k_factor_rules: (activePointers.k_factor_rules?.rowCount ?? 0) > PUBLIC_RECORDS_QUERY_LIMIT,
        market_survey: (activePointers.market_survey?.rowCount ?? 0) > PUBLIC_RECORDS_QUERY_LIMIT,
      },
      loadMeta: {
        pointerSource,
        byKind: {
          state_price: stateRes.diagnostics,
          ecovis: ecovisRes.diagnostics,
          k_factor_rules: kFactorRes.diagnostics,
          market_survey: marketRes.diagnostics,
        },
      },
    };
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message.includes('Đang ngoại tuyến') ||
        error.message.includes('Mất kết nối máy chủ') ||
        error.message.includes('Kết nối Cloud Firestore bị gián đoạn') ||
        error.message.includes('không khớp số bản ghi đã xác minh'))
    ) {
      throw error;
    }
    throw new Error(mapFirestoreErrorMessage(error, 'Không thể tải dữ liệu giá đất từ Cloud Firestore'));
  }
}

/**
 * Targeted Firestore lookup for large datasets (> 500 rows) supporting BOTH:
 * 1) GPS Spatial lookup via `geohash5 in [center + 8 neighbors]`
 * 2) Non-GPS Administrative lookup via `districtKey` / `wardKey`
 */
export async function queryTargetedRecordsFromFirestore(params: LookupFirestoreQueryParams): Promise<{
  statePriceRecords: StateLandPriceRecord[];
  ecovisRecords: EcovisRecord[];
  marketListings: MarketListingRecord[];
}> {
  const { latitude, longitude, districtCity, wardCommune, activePointers } = params;
  const hasCoords = isValidCoordinatePair(latitude, longitude);
  const geohashNeighbors = hasCoords ? getGeohashNeighbors(encodeGeohash(latitude!, longitude!, 5)) : [];
  const districtKey = normalizeAdminKey(districtCity, 80);
  const wardKey = normalizeAdminKey(wardCommune, 80);

  const queryKind = async (kind: 'state_price' | 'ecovis' | 'market_survey') => {
    const pointer = activePointers[kind];
    if (!pointer?.activeVersionId) return [];

    // Fast path: if active version fits within a single bounded query (<= 500 rows),
    // reuse cache-aware loader so both street-level and "Toàn huyện" rows match accurately.
    if (pointer.rowCount <= PUBLIC_RECORDS_QUERY_LIMIT) {
      const loaded = await fetchCacheAwareActiveRecordsForKind(
        kind,
        pointer,
        'server',
        defaultFirestorePublicReadAdapter
      );
      return loaded.records;
    }

    const dedupMap = new Map<string, DocumentData>();
    const queriesToRun: Promise<void>[] = [];

    // Branch A: Spatial Geohash query when dataset has GPS records and user provided GPS
    if (hasCoords && pointer.spatialRecordsCount > 0 && geohashNeighbors.length > 0) {
      const spatialQ = query(
        collection(db, FIRESTORE_COLLECTIONS.datasetRecords),
        where('datasetKind', '==', kind),
        where('versionId', '==', pointer.activeVersionId),
        where('visibility', '==', 'public'),
        where('isDemo', '==', false),
        where('geohash5', 'in', geohashNeighbors),
        limit(PUBLIC_RECORDS_QUERY_LIMIT)
      );
      queriesToRun.push(
        getDocs(spatialQ).then((snap) => {
          snap.docs.forEach((d) => dedupMap.set(d.id, d.data()));
        })
      );
    }

    // Branch B: Non-GPS normalized administrative key query (wardKey AND districtKey)
    // Running both in parallel (deduplicated via dedupMap) ensures >500-row multi-region
    // datasets still match "Toàn huyện" rows and composite old/new ward labels (e.g. "P. Nha Trang (cũ Lộc Thọ)").
    if (wardKey) {
      const wardQ = query(
        collection(db, FIRESTORE_COLLECTIONS.datasetRecords),
        where('datasetKind', '==', kind),
        where('versionId', '==', pointer.activeVersionId),
        where('visibility', '==', 'public'),
        where('isDemo', '==', false),
        where('wardKey', '==', wardKey),
        limit(PUBLIC_RECORDS_QUERY_LIMIT)
      );
      queriesToRun.push(
        getDocs(wardQ).then((snap) => {
          snap.docs.forEach((d) => dedupMap.set(d.id, d.data()));
        })
      );
    }
    if (districtKey) {
      const distQ = query(
        collection(db, FIRESTORE_COLLECTIONS.datasetRecords),
        where('datasetKind', '==', kind),
        where('versionId', '==', pointer.activeVersionId),
        where('visibility', '==', 'public'),
        where('isDemo', '==', false),
        where('districtKey', '==', districtKey),
        limit(PUBLIC_RECORDS_QUERY_LIMIT)
      );
      queriesToRun.push(
        getDocs(distQ).then((snap) => {
          snap.docs.forEach((d) => dedupMap.set(d.id, d.data()));
        })
      );
    }

    if (queriesToRun.length === 0) {
      const loaded = await fetchCacheAwareActiveRecordsForKind(
        kind,
        pointer,
        'server',
        defaultFirestorePublicReadAdapter
      );
      return loaded.records;
    }

    await Promise.all(queriesToRun);
    return Array.from(dedupMap.values()).map((d) => deserializeFirestoreRecordDoc(d));
  };

  const [stateRaw, ecovisRaw, marketRaw] = await Promise.all([
    queryKind('state_price'),
    queryKind('ecovis'),
    queryKind('market_survey'),
  ]);

  return {
    statePriceRecords: stateRaw as StateLandPriceRecord[],
    ecovisRecords: ecovisRaw as EcovisRecord[],
    marketListings: marketRaw as MarketListingRecord[],
  };
}

// =============================================================================
// ADMIN AUTH VERIFICATION & MANAGEMENT OPERATIONS (A1 + FIRESTORE RULES)
// =============================================================================

function assertAuthenticatedAdmin(): { uid: string; email: string } {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Phiên đăng nhập quản trị chưa sẵn sàng. Vui lòng đăng nhập bằng Google.');
  }
  const email = (user.email ?? '').trim().toLowerCase();
  if (email !== FIXED_ADMIN_EMAIL || user.emailVerified !== true) {
    throw new Error(
      `Quyền quản trị bị từ chối. Chỉ tài khoản Google đã xác minh email ${FIXED_ADMIN_EMAIL} được phép thao tác.`
    );
  }
  return { uid: user.uid, email: FIXED_ADMIN_EMAIL };
}

/**
 * Verifies live Firestore Security Rules authorization for the signed-in Admin user
 * by performing a bounded read against the Admin-only `/activation_history` collection.
 * Fails closed on permission-denied or offline errors.
 */
export async function verifyAdminFirestoreAccess(): Promise<{
  ok: boolean;
  reason?: 'permission_denied' | 'offline' | 'error';
  message?: string;
}> {
  try {
    assertAuthenticatedAdmin();
    const probeQ = query(collection(db, FIRESTORE_COLLECTIONS.activationHistory), limit(1));
    await getDocs(probeQ);
    return { ok: true };
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    const lower = raw.toLowerCase();
    if (lower.includes('permission-denied') || lower.includes('missing or insufficient permissions')) {
      return {
        ok: false,
        reason: 'permission_denied',
        message:
          'Cloud Firestore Security Rules từ chối quyền quản trị (kiểm tra email quản trị hoặc xác nhận firestore.rules đã được triển khai trên database "giadat").',
      };
    }
    if (lower.includes('offline') || lower.includes('unavailable')) {
      return {
        ok: false,
        reason: 'offline',
        message: 'Không thể kết nối Cloud Firestore (database "giadat") để xác thực quyền quản trị.',
      };
    }
    return {
      ok: false,
      reason: 'error',
      message: mapFirestoreErrorMessage(error, 'Lỗi xác thực quyền quản trị Firestore'),
    };
  }
}

export async function ensureDatasetCategoriesSeeded(): Promise<void> {
  assertAuthenticatedAdmin();
  for (const kind of ALL_DATASET_KINDS) {
    const ref = doc(db, FIRESTORE_COLLECTIONS.datasetCategories, kind);
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      const meta = DEFAULT_CATEGORY_METADATA[kind];
      await setDoc(ref, {
        datasetKind: kind,
        displayName: meta.displayName,
        description: meta.description,
        enabled: true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  }
}

const MARKET_SOURCE_URL_SINGLE_PREFIX = 'URL nguồn khảo sát: ';
const MARKET_SOURCE_URL_MULTI_PREFIX = 'URL nguồn khảo sát:\n';
const MAX_CATEGORY_DESCRIPTION_LENGTH = 500;

/**
 * Normalizes and validates an Admin-entered Market Survey website URL.
 * Accepts full http(s) URLs as well as bare domains (auto-prepends https://),
 * while strictly rejecting unsafe schemes (javascript:, data:, ftp:, etc.) and malformed hosts.
 */
export function normalizeMarketSurveyUrlInput(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;

  let candidate = trimmed;
  if (!/^https?:\/\//i.test(candidate)) {
    // Reject any other explicit protocol scheme (e.g. javascript:, data:, mailto:, ftp:)
    if (/^[a-z][a-z0-9+.-]*:/i.test(candidate)) {
      return null;
    }
    candidate = `https://${candidate}`;
  }

  const safe = sanitizeExternalUrl(candidate);
  if (!safe) return null;

  try {
    const parsed = new URL(safe);
    const host = parsed.hostname.toLowerCase();
    if (!host || !host.includes('.') || host.startsWith('.') || host.endsWith('.')) {
      return null;
    }
    return safe;
  } catch {
    return null;
  }
}

/**
 * Extracts all validated, deduplicated http(s) URLs stored inside
 * `/dataset_categories/market_survey.description`.
 * Backwards-compatible with both single-URL and multi-line URL formats.
 * Never invents or defaults to a fake URL when none has been configured by Admin.
 */
export function extractMarketSurveySourceUrls(description: unknown): string[] {
  if (typeof description !== 'string' || !description.trim()) return [];
  const matches = description.match(/https?:\/\/[^\s,;]+/gi);
  if (!matches) return [];

  const seen = new Set<string>();
  const urls: string[] = [];
  for (const raw of matches) {
    const safe = sanitizeExternalUrl(raw);
    if (safe && !seen.has(safe)) {
      seen.add(safe);
      urls.push(safe);
    }
  }
  return urls;
}

/**
 * Extracts the primary (first) validated http(s) URL stored inside
 * `/dataset_categories/market_survey.description`.
 */
export function extractMarketSurveySourceUrl(description: unknown): string | null {
  return extractMarketSurveySourceUrls(description)[0] ?? null;
}

export function formatMarketSurveySourceUrlsDescription(urls: string[]): string {
  if (urls.length === 0) {
    return DEFAULT_CATEGORY_METADATA.market_survey.description;
  }
  if (urls.length === 1) {
    return `${MARKET_SOURCE_URL_SINGLE_PREFIX}${urls[0]}`;
  }
  return `${MARKET_SOURCE_URL_MULTI_PREFIX}${urls.join('\n')}`;
}

async function readMarketSurveyCategoryDoc() {
  const ref = doc(db, FIRESTORE_COLLECTIONS.datasetCategories, 'market_survey');
  try {
    return await getDocFromServer(ref);
  } catch {
    return await getDoc(ref);
  }
}

export const MARKET_SOURCES_UPDATED_EVENT = 'giadat:market-sources-updated';
export const MARKET_SOURCES_LOCAL_CACHE_KEY = 'khanh_hoa_market_source_urls_cache_v1';

/**
 * Reads any locally cached Admin-configured Market Survey source URLs for immediate
 * initial rendering before async Firestore read completes (never returns fabricated URLs).
 */
export function readCachedMarketSurveySourceUrls(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(MARKET_SOURCES_LOCAL_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const urls: string[] = [];
    for (const item of parsed) {
      if (typeof item !== 'string') continue;
      const safe = sanitizeExternalUrl(item);
      if (safe && !seen.has(safe)) {
        seen.add(safe);
        urls.push(safe);
      }
    }
    return urls;
  } catch {
    return [];
  }
}

export function writeCachedMarketSurveySourceUrls(urls: readonly string[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(MARKET_SOURCES_LOCAL_CACHE_KEY, JSON.stringify(urls));
  } catch {
    // ignore storage quota errors
  }
}

/**
 * Public read-only fetch of all Admin-configured Market Survey source website URLs
 * stored in the existing `/dataset_categories/market_survey` document (no schema/rules change).
 */
export async function fetchMarketSurveySourceUrls(): Promise<string[]> {
  try {
    const snap = await readMarketSurveyCategoryDoc();
    if (!snap.exists()) {
      return readCachedMarketSurveySourceUrls();
    }
    const urls = extractMarketSurveySourceUrls(snap.data()?.description);
    writeCachedMarketSurveySourceUrls(urls);
    return urls;
  } catch {
    return readCachedMarketSurveySourceUrls();
  }
}

/**
 * Public read-only fetch of the primary Admin-configured Market Survey source website URL.
 */
export async function fetchMarketSurveySourceUrl(): Promise<string | null> {
  const urls = await fetchMarketSurveySourceUrls();
  return urls[0] ?? null;
}

/**
 * Admin-only persistence of the full list of Market Survey source website URLs in
 * `/dataset_categories/market_survey.description` (strictly <= 500 chars to satisfy firestore.rules).
 */
export async function saveMarketSurveySourceUrls(rawUrls: string[]): Promise<string[]> {
  assertAuthenticatedAdmin();

  const seen = new Set<string>();
  const normalizedUrls: string[] = [];
  for (const raw of rawUrls) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const safe = normalizeMarketSurveyUrlInput(trimmed);
    if (!safe) {
      throw new Error(
        `Đường dẫn website nguồn không hợp lệ ("${trimmed}"). Vui lòng nhập URL hợp lệ (ví dụ: https://batdongsan.com.vn/...).`
      );
    }
    if (!seen.has(safe)) {
      seen.add(safe);
      normalizedUrls.push(safe);
    }
  }

  const nextDescription = formatMarketSurveySourceUrlsDescription(normalizedUrls);
  if (nextDescription.length > MAX_CATEGORY_DESCRIPTION_LENGTH) {
    const overflow = nextDescription.length - MAX_CATEGORY_DESCRIPTION_LENGTH;
    throw new Error(
      `Danh sách đường dẫn vượt quá giới hạn lưu trữ ${MAX_CATEGORY_DESCRIPTION_LENGTH} ký tự (dư ${overflow} ký tự). Vui lòng rút gọn đường dẫn hoặc xóa bớt link cũ trước khi thêm mới.`
    );
  }

  const ref = doc(db, FIRESTORE_COLLECTIONS.datasetCategories, 'market_survey');
  try {
    const snap = await readMarketSurveyCategoryDoc();
    if (!snap.exists()) {
      const meta = DEFAULT_CATEGORY_METADATA.market_survey;
      await setDoc(ref, {
        datasetKind: 'market_survey',
        displayName: meta.displayName,
        description: nextDescription,
        enabled: true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        description: nextDescription,
        updatedAt: serverTimestamp(),
      });
    }
    writeCachedMarketSurveySourceUrls(normalizedUrls);
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(
        new CustomEvent<string[]>(MARKET_SOURCES_UPDATED_EVENT, { detail: normalizedUrls })
      );
    }
    return normalizedUrls;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, 'dataset_categories/market_survey');
  }
}

/**
 * Admin-only helper that validates and appends a Market Survey source URL to the saved list.
 */
export async function addMarketSurveySourceUrl(rawUrl: string): Promise<{
  urls: string[];
  addedUrl: string;
  alreadyExisted: boolean;
}> {
  assertAuthenticatedAdmin();
  const normalized = normalizeMarketSurveyUrlInput(rawUrl);
  if (!normalized) {
    throw new Error(
      'Đường dẫn website nguồn không hợp lệ. Vui lòng nhập địa chỉ đầy đủ (ví dụ: https://www.facebook.com/groups/... hoặc batdongsan.com.vn).'
    );
  }

  const currentUrls = await fetchMarketSurveySourceUrls();
  if (currentUrls.includes(normalized)) {
    return {
      urls: currentUrls,
      addedUrl: normalized,
      alreadyExisted: true,
    };
  }

  const savedUrls = await saveMarketSurveySourceUrls([...currentUrls, normalized]);
  return {
    urls: savedUrls,
    addedUrl: normalized,
    alreadyExisted: false,
  };
}

/**
 * Admin-only helper that removes a saved Market Survey source URL from the list.
 */
export async function removeMarketSurveySourceUrl(urlToRemove: string): Promise<string[]> {
  assertAuthenticatedAdmin();
  const normalizedTarget = normalizeMarketSurveyUrlInput(urlToRemove) ?? urlToRemove.trim();
  const currentUrls = await fetchMarketSurveySourceUrls();
  const nextUrls = currentUrls.filter((u) => u !== urlToRemove && u !== normalizedTarget);
  return saveMarketSurveySourceUrls(nextUrls);
}

/**
 * Backwards-compatible single-URL setter.
 * Passing a non-empty URL saves it; passing empty clears the list.
 */
export async function saveMarketSurveySourceUrl(rawUrl: string): Promise<string | null> {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    await saveMarketSurveySourceUrls([]);
    return null;
  }
  const saved = await saveMarketSurveySourceUrls([trimmed]);
  return saved[0] ?? null;
}

export async function fetchAdminOverview(): Promise<AdminOverviewSnapshot> {
  assertAuthenticatedAdmin();
  try {
    const [activePointers, versionsSnap, historySnap, pdfDocuments, marketSurveySourceUrls] =
      await Promise.all([
        fetchActiveVersionPointers(),
        getDocs(
          query(collection(db, FIRESTORE_COLLECTIONS.datasetVersions), limit(ADMIN_LIST_QUERY_LIMIT))
        ),
        getDocs(
          query(
            collection(db, FIRESTORE_COLLECTIONS.activationHistory),
            limit(ADMIN_LIST_QUERY_LIMIT)
          )
        ),
        fetchPublicPdfDocuments(),
        fetchMarketSurveySourceUrls(),
      ]);

    const versions: Record<DatasetKind, FirestoreDatasetVersionSummary[]> = {
      state_price: [],
      ecovis: [],
      k_factor_rules: [],
      market_survey: [],
    };

    versionsSnap.docs.forEach((docSnap) => {
      const d = docSnap.data();
      const kind = d.datasetKind as DatasetKind;
      if (!ALL_DATASET_KINDS.includes(kind)) return;
      const versionId = String(d.versionId ?? docSnap.id);
      const isActive = activePointers[kind]?.activeVersionId === versionId;
      const commitState: DatasetCommitState =
        d.commitState === 'committed' || d.commitState === 'aborted' ? d.commitState : 'staging';

      versions[kind].push({
        versionId,
        datasetKind: kind,
        versionLabel: String(d.versionLabel ?? versionId),
        sourceDocumentName: String(d.sourceDocumentName ?? ''),
        sourceFileName: String(d.sourceFileName ?? ''),
        effectiveDate: String(d.effectiveDate ?? ''),
        importedAt: String(d.importedAt ?? timestampToIso(d.createdAt)),
        rowCount: Number(d.verifiedRowCount ?? d.expectedRowCount ?? 0),
        expectedRowCount: Number(d.expectedRowCount ?? 0),
        verifiedRowCount: Number(d.verifiedRowCount ?? 0),
        spatialRecordsCount: Number(d.spatialRecordsCount ?? 0),
        notes: String(d.notes ?? ''),
        isActive,
        importedByEmail: String(d.importedByEmail ?? FIXED_ADMIN_EMAIL),
        importedByUid: String(d.importedByUid ?? ''),
        commitState,
        payloadChecksum: String(d.payloadChecksum ?? ''),
        committedAt: d.committedAt ? timestampToIso(d.committedAt) : null,
        isPointerActive: isActive,
      });
    });

    const activationHistory: ActivationHistoryRecord[] = historySnap.docs
      .map((docSnap) => {
        const d = docSnap.data();
        return {
          eventId: String(d.eventId ?? docSnap.id),
          datasetKind: (d.datasetKind as DatasetKind) ?? 'state_price',
          action:
            d.action === 'rollback'
              ? ('rollback' as const)
              : d.action === 'delete'
              ? ('delete' as const)
              : ('activate' as const),
          fromVersionId: String(d.fromVersionId ?? ''),
          toVersionId: String(d.toVersionId ?? ''),
          reason: String(d.reason ?? ''),
          actorUid: String(d.actorUid ?? ''),
          actorEmail: String(d.actorEmail ?? ''),
          createdAt: timestampToIso(d.createdAt),
        };
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    for (const kind of ALL_DATASET_KINDS) {
      versions[kind] = resolveScopedVersionStatuses({
        datasetKind: kind,
        versions: versions[kind],
        activePointer: activePointers[kind],
        activationHistory,
      });
    }

    return {
      databaseId: firestoreDatabaseId,
      activePointers,
      versions,
      activationHistory,
      pdfDocuments,
      marketSurveySourceUrl: marketSurveySourceUrls[0] ?? null,
      marketSurveySourceUrls,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, 'admin_overview');
  }
}

/**
 * Staging-First Versioned Import directly into Cloud Firestore:
 * 1. Validate all records & compute SHA-256 payloadChecksum
 * 2. Create `/dataset_versions/{versionId}` in `commitState: 'staging'`
 * 3. Write `/dataset_records/{recordId}` in sequential batches <= 400 docs
 * 4. Verify persisted count via `getCountFromServer()` === `expectedRowCount`
 *    (if mismatch -> mark `aborted` and throw; never activate partial staging!)
 * 5. Commit version (`commitState: 'committed'`); if `activate === true`, atomically
 *    update `/active_versions/{datasetKind}` + append `/activation_history/{eventId}` in ONE batch.
 */
export async function importAndStageDatasetVersion(
  params: ImportDatasetVersionParams,
  onProgress?: (update: ImportProgressUpdate) => void
): Promise<{
  versionId: string;
  rowCount: number;
  spatialRecordsCount: number;
  payloadChecksum: string;
  activated: boolean;
}> {
  const admin = assertAuthenticatedAdmin();
  const { datasetKind, records, activate } = params;

  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('Danh sách bản ghi nạp vào không được rỗng.');
  }
  if (records.length > MAX_RECORDS_PER_VERSION) {
    throw new Error(
      `Số bản ghi (${records.length}) vượt giới hạn tối đa ${MAX_RECORDS_PER_VERSION.toLocaleString('vi-VN')} bản ghi/phiên bản.`
    );
  }

  const versionId = params.versionId
    ? sanitizeIdToken(params.versionId, datasetKind, 80)
    : generateVersionId(datasetKind);
  const importedAt = new Date().toISOString();
  const versionLabel = nonEmptyOrFallback(
    params.versionLabel,
    `${DEFAULT_CATEGORY_METADATA[datasetKind].displayName} (${importedAt.slice(0, 10)})`,
    240
  );
  const sourceDocumentName = nonEmptyOrFallback(
    params.sourceDocumentName,
    DEFAULT_CATEGORY_METADATA[datasetKind].displayName,
    300
  );
  const sourceFileName = nonEmptyOrFallback(params.sourceFileName, `${versionId}.xlsx`, 260);
  const effectiveDate = nonEmptyOrFallback(params.effectiveDate, importedAt.slice(0, 10), 64);
  const notes = trimTo(params.notes ?? '', 600);

  onProgress?.({
    stage: 'validating',
    writtenRows: 0,
    totalRows: records.length,
    batchIndex: 0,
    totalBatches: Math.ceil(records.length / FIRESTORE_WRITE_BATCH_CHUNK_SIZE),
    message: `Đang kiểm tra tính toàn vẹn ${records.length} bản ghi và tính mã kiểm SHA-256...`,
  });

  // 1. Validate & serialize every record against Gate 2 firestore.rules schema
  const builtDocs = records.map((rec, idx) =>
    buildFirestoreRecordDoc(datasetKind, versionId, rec, idx)
  );
  const spatialRecordsCount = builtDocs.filter((d) => d.hasCoordinates).length;
  const payloadChecksum = await buildVersionPayloadChecksum(datasetKind, builtDocs);
  const chunks = chunkArray(builtDocs, FIRESTORE_WRITE_BATCH_CHUNK_SIZE);

  // Ensure Firebase Auth ID token is fresh before multi-step Firestore writes
  if (auth.currentUser) {
    try {
      await auth.currentUser.getIdToken(false);
    } catch {
      // Proceed; Firestore SDK will still attach active auth session if available
    }
  }

  const versionRef = doc(db, FIRESTORE_COLLECTIONS.datasetVersions, versionId);
  let createdStagingDoc = false;
  let currentStepLabel = 'khởi tạo danh mục dữ liệu (dataset_categories)';
  let writtenRows = 0;

  try {
    // Ensure parent category doc exists
    await ensureDatasetCategoriesSeeded();

    // 2. Create staging version ledger doc (NO committedAt field allowed on create)
    currentStepLabel = `tạo phiên bản staging (${versionId})`;
    onProgress?.({
      stage: 'creating_staging',
      writtenRows: 0,
      totalRows: builtDocs.length,
      batchIndex: 0,
      totalBatches: chunks.length,
      message: `Đang khởi tạo phiên bản staging "${versionId}" trên Cloud Firestore...`,
    });

    await setDoc(versionRef, {
      versionId,
      datasetKind,
      commitState: 'staging',
      versionLabel,
      sourceDocumentName,
      sourceFileName,
      effectiveDate,
      importedAt,
      expectedRowCount: builtDocs.length,
      verifiedRowCount: 0,
      spatialRecordsCount,
      payloadChecksum,
      notes,
      importedByUid: admin.uid,
      importedByEmail: admin.email,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    createdStagingDoc = true;

    // 3. Write dataset_records in bounded sequential batches (<= 400 docs/batch)
    for (let i = 0; i < chunks.length; i++) {
      currentStepLabel = `ghi lô bản ghi ${i + 1}/${chunks.length} (dataset_records)`;
      const chunk = chunks[i];
      const batch = writeBatch(db);
      for (const item of chunk) {
        const recRef = doc(db, FIRESTORE_COLLECTIONS.datasetRecords, item.recordId);
        batch.set(recRef, {
          ...item,
          createdAt: serverTimestamp(),
        });
      }
      await batch.commit();
      writtenRows += chunk.length;
      onProgress?.({
        stage: 'writing_batches',
        writtenRows,
        totalRows: builtDocs.length,
        batchIndex: i + 1,
        totalBatches: chunks.length,
        message: `Đã ghi ${writtenRows}/${builtDocs.length} bản ghi (lô ${i + 1}/${chunks.length})...`,
      });
    }

    // 4. Verify exact persisted count on Firestore server before committing
    currentStepLabel = 'đối chiếu số lượng bản ghi trên máy chủ (getCountFromServer)';
    onProgress?.({
      stage: 'verifying_count',
      writtenRows,
      totalRows: builtDocs.length,
      batchIndex: chunks.length,
      totalBatches: chunks.length,
      message: 'Đang đối chiếu số lượng bản ghi thực tế trên Cloud Firestore...',
    });

    const countQuery = query(
      collection(db, FIRESTORE_COLLECTIONS.datasetRecords),
      where('datasetKind', '==', datasetKind),
      where('versionId', '==', versionId)
    );
    const countSnap = await getCountFromServer(countQuery);
    const serverCount = countSnap.data().count;

    if (serverCount !== builtDocs.length) {
      await updateDoc(versionRef, {
        commitState: 'aborted',
        updatedAt: serverTimestamp(),
      });
      onProgress?.({
        stage: 'aborted',
        writtenRows: serverCount,
        totalRows: builtDocs.length,
        batchIndex: chunks.length,
        totalBatches: chunks.length,
        message: `Đối chiếu thất bại: kỳ vọng ${builtDocs.length} bản ghi nhưng máy chủ ghi nhận ${serverCount}. Đã đánh dấu phiên bản là aborted và KHÔNG kích hoạt.`,
      });
      throw new Error(
        `Sai lệch số lượng bản ghi sau khi tải lên (${serverCount}/${builtDocs.length}). Phiên bản staging đã được hủy (aborted) để bảo vệ dữ liệu đang hoạt động.`
      );
    }

    // 5. Commit version (and atomically activate if requested)
    currentStepLabel = activate
      ? 'kích hoạt nguyên tử phiên bản (dataset_versions + active_versions + activation_history)'
      : 'xác nhận lưu phiên bản (dataset_versions)';
    onProgress?.({
      stage: 'committing',
      writtenRows: builtDocs.length,
      totalRows: builtDocs.length,
      batchIndex: chunks.length,
      totalBatches: chunks.length,
      message: activate
        ? 'Đang xác nhận phiên bản và kích hoạt nguyên tử (kèm nhật ký kiểm toán)...'
        : 'Đang xác nhận lưu phiên bản (chưa kích hoạt)...',
    });

    if (!activate) {
      await updateDoc(versionRef, {
        commitState: 'committed',
        verifiedRowCount: builtDocs.length,
        committedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      const activeRef = doc(db, FIRESTORE_COLLECTIONS.activeVersions, datasetKind);
      // Always read live server pointer so fromVersionId strictly matches existing().activeVersionId in firestore.rules
      const existingActiveSnap = await getDocFromServer(activeRef);
      const fromVersionId = existingActiveSnap.exists()
        ? String(existingActiveSnap.data().activeVersionId ?? '')
        : '';
      const eventId = generateEventId('activate', datasetKind);
      const historyRef = doc(db, FIRESTORE_COLLECTIONS.activationHistory, eventId);
      // firestore.rules enforces activation_history.reason <= 400 chars (while notes may be up to 600 chars)
      const activationReason = buildActivationEventReason(
        notes,
        `Nạp và kích hoạt phiên bản ${versionLabel}`
      );

      const finalBatch = writeBatch(db);
      // 5a. Commit staging -> committed
      finalBatch.update(versionRef, {
        commitState: 'committed',
        verifiedRowCount: builtDocs.length,
        committedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      // 5b. Create or update active_versions/{datasetKind} strictly obeying affectedKeys rules
      if (!existingActiveSnap.exists()) {
        finalBatch.set(activeRef, {
          datasetKind,
          activeVersionId: versionId,
          versionLabel,
          sourceDocumentName,
          sourceFileName,
          effectiveDate,
          importedAt,
          rowCount: builtDocs.length,
          spatialRecordsCount,
          notes,
          lastEventId: eventId,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else {
        finalBatch.update(activeRef, {
          activeVersionId: versionId,
          versionLabel,
          sourceDocumentName,
          sourceFileName,
          effectiveDate,
          importedAt,
          rowCount: builtDocs.length,
          spatialRecordsCount,
          notes,
          lastEventId: eventId,
          updatedAt: serverTimestamp(),
        });
      }

      // 5c. Append immutable audit log in /activation_history/{eventId}
      finalBatch.set(historyRef, {
        eventId,
        datasetKind,
        action: 'activate',
        fromVersionId,
        toVersionId: versionId,
        reason: activationReason,
        actorUid: admin.uid,
        actorEmail: admin.email,
        createdAt: serverTimestamp(),
      });

      await finalBatch.commit();
    }

    onProgress?.({
      stage: 'completed',
      writtenRows: builtDocs.length,
      totalRows: builtDocs.length,
      batchIndex: chunks.length,
      totalBatches: chunks.length,
      message: activate
        ? `Hoàn tất nạp và kích hoạt ${builtDocs.length} bản ghi cho phiên bản "${versionLabel}".`
        : `Hoàn tất lưu phiên bản "${versionLabel}" (${builtDocs.length} bản ghi, chưa kích hoạt).`,
    });

    return {
      versionId,
      rowCount: builtDocs.length,
      spatialRecordsCount,
      payloadChecksum,
      activated: activate,
    };
  } catch (error) {
    console.error(`[Firestore Import] Failed at step "${currentStepLabel}":`, error);
    // Best-effort abort staging doc if failure happened after staging doc was created
    if (createdStagingDoc) {
      try {
        const snap = await getDocFromServer(versionRef);
        if (snap.exists() && snap.data().commitState === 'staging') {
          await updateDoc(versionRef, {
            commitState: 'aborted',
            updatedAt: serverTimestamp(),
          });
        }
      } catch {
        // Ignore secondary cleanup error so primary error surfaces cleanly
      }
    }
    const baseMsg = mapFirestoreErrorMessage(
      error,
      `Nạp dữ liệu vào Cloud Firestore thất bại ở bước ${currentStepLabel}`
    );
    const lowerRaw = (error instanceof Error ? error.message : String(error ?? '')).toLowerCase();
    if (lowerRaw.includes('permission-denied') || lowerRaw.includes('missing or insufficient permissions')) {
      throw new Error(`${baseMsg} (Bước lỗi: ${currentStepLabel}).`);
    }
    throw new Error(baseMsg);
  }
}

/**
 * Atomically switches `/active_versions/{datasetKind}` to a previously committed version
 * (activation or rollback) paired with an immutable `/activation_history/{eventId}` entry.
 */
export async function activateOrRollbackDatasetVersion(params: {
  datasetKind: DatasetKind;
  targetVersionId: string;
  action: 'activate' | 'rollback';
  reason?: string;
}): Promise<{ eventId: string; fromVersionId: string; toVersionId: string }> {
  const admin = assertAuthenticatedAdmin();
  const { datasetKind, targetVersionId, action, reason } = params;

  try {
    const targetRef = doc(db, FIRESTORE_COLLECTIONS.datasetVersions, targetVersionId);
    const targetSnap = await getDoc(targetRef);
    if (!targetSnap.exists()) {
      throw new Error(`Không tìm thấy phiên bản "${targetVersionId}" trong hệ thống.`);
    }
    const target = targetSnap.data();
    if (target.datasetKind !== datasetKind) {
      throw new Error(`Phiên bản "${targetVersionId}" không thuộc nhóm dữ liệu "${datasetKind}".`);
    }
    if (target.commitState !== 'committed') {
      throw new Error(
        `Không thể kích hoạt phiên bản đang ở trạng thái "${String(target.commitState)}" (chỉ cho phép phiên bản đã commit đầy đủ).`
      );
    }

    const activeRef = doc(db, FIRESTORE_COLLECTIONS.activeVersions, datasetKind);
    const activeSnap = await getDocFromServer(activeRef);
    const fromVersionId = activeSnap.exists()
      ? String(activeSnap.data().activeVersionId ?? '')
      : '';

    if (fromVersionId === targetVersionId) {
      throw new Error(`Phiên bản "${targetVersionId}" hiện đã là phiên bản đang hoạt động.`);
    }
    if (action === 'rollback' && !fromVersionId) {
      throw new Error('Chưa có phiên bản đang hoạt động để thực hiện khôi phục (rollback).');
    }

    const effectiveAction: 'activate' | 'rollback' =
      action === 'rollback' && fromVersionId ? 'rollback' : 'activate';
    const eventId = generateEventId(effectiveAction, datasetKind);
    const historyRef = doc(db, FIRESTORE_COLLECTIONS.activationHistory, eventId);

    const batch = writeBatch(db);
    if (!activeSnap.exists()) {
      batch.set(activeRef, {
        datasetKind,
        activeVersionId: targetVersionId,
        versionLabel: String(target.versionLabel ?? targetVersionId),
        sourceDocumentName: String(target.sourceDocumentName ?? ''),
        sourceFileName: String(target.sourceFileName ?? ''),
        effectiveDate: String(target.effectiveDate ?? ''),
        importedAt: String(target.importedAt ?? ''),
        rowCount: Number(target.verifiedRowCount ?? 0),
        spatialRecordsCount: Number(target.spatialRecordsCount ?? 0),
        notes: String(target.notes ?? ''),
        lastEventId: eventId,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      batch.update(activeRef, {
        activeVersionId: targetVersionId,
        versionLabel: String(target.versionLabel ?? targetVersionId),
        sourceDocumentName: String(target.sourceDocumentName ?? ''),
        sourceFileName: String(target.sourceFileName ?? ''),
        effectiveDate: String(target.effectiveDate ?? ''),
        importedAt: String(target.importedAt ?? ''),
        rowCount: Number(target.verifiedRowCount ?? 0),
        spatialRecordsCount: Number(target.spatialRecordsCount ?? 0),
        notes: String(target.notes ?? ''),
        lastEventId: eventId,
        updatedAt: serverTimestamp(),
      });
    }

    batch.set(historyRef, {
      eventId,
      datasetKind,
      action: effectiveAction,
      fromVersionId,
      toVersionId: targetVersionId,
      reason: trimTo(
        reason ||
          (effectiveAction === 'rollback'
            ? `Khôi phục phiên bản ${String(target.versionLabel ?? targetVersionId)}`
            : `Kích hoạt phiên bản ${String(target.versionLabel ?? targetVersionId)}`),
        400
      ),
      actorUid: admin.uid,
      actorEmail: admin.email,
      createdAt: serverTimestamp(),
    });

    await batch.commit();
    return { eventId, fromVersionId, toVersionId: targetVersionId };
  } catch (error) {
    throw new Error(mapFirestoreErrorMessage(error, 'Chuyển đổi phiên bản dữ liệu thất bại'));
  }
}

export async function exportDatasetVersionBackupJson(
  datasetKind: DatasetKind,
  versionId: string
): Promise<{
  exportedAt: string;
  databaseId: string;
  datasetKind: DatasetKind;
  version: Record<string, unknown>;
  records: Array<StateLandPriceRecord | EcovisRecord | KFactorRuleRecord | MarketListingRecord>;
}> {
  assertAuthenticatedAdmin();
  try {
    const [versionSnap, recordsSnap] = await Promise.all([
      getDoc(doc(db, FIRESTORE_COLLECTIONS.datasetVersions, versionId)),
      getDocs(
        query(
          collection(db, FIRESTORE_COLLECTIONS.datasetRecords),
          where('datasetKind', '==', datasetKind),
          where('versionId', '==', versionId)
        )
      ),
    ]);

    if (!versionSnap.exists()) {
      throw new Error(`Không tìm thấy phiên bản "${versionId}" để xuất sao lưu.`);
    }

    const vData = versionSnap.data();
    return {
      exportedAt: new Date().toISOString(),
      databaseId: firestoreDatabaseId,
      datasetKind,
      version: {
        versionId: String(vData.versionId ?? versionId),
        versionLabel: String(vData.versionLabel ?? ''),
        commitState: String(vData.commitState ?? ''),
        sourceDocumentName: String(vData.sourceDocumentName ?? ''),
        sourceFileName: String(vData.sourceFileName ?? ''),
        effectiveDate: String(vData.effectiveDate ?? ''),
        importedAt: String(vData.importedAt ?? ''),
        expectedRowCount: Number(vData.expectedRowCount ?? 0),
        verifiedRowCount: Number(vData.verifiedRowCount ?? 0),
        spatialRecordsCount: Number(vData.spatialRecordsCount ?? 0),
        payloadChecksum: String(vData.payloadChecksum ?? ''),
        notes: String(vData.notes ?? ''),
        importedByEmail: String(vData.importedByEmail ?? ''),
      },
      records: recordsSnap.docs.map((d) => deserializeFirestoreRecordDoc(d.data())),
    };
  } catch (error) {
    throw new Error(mapFirestoreErrorMessage(error, 'Xuất bản sao lưu JSON thất bại'));
  }
}

/**
 * Admin-only loader returning ALL records belonging to a specific `(datasetKind, versionId)`
 * without the 500-row public query ceiling (used for safe multi-region merge/diff before import).
 */
export async function fetchAdminVersionRecords(
  datasetKind: DatasetKind,
  versionId: string
): Promise<Array<StateLandPriceRecord | EcovisRecord | KFactorRuleRecord | MarketListingRecord>> {
  assertAuthenticatedAdmin();
  if (!versionId.trim()) return [];
  try {
    const snap = await getDocs(
      query(
        collection(db, FIRESTORE_COLLECTIONS.datasetRecords),
        where('datasetKind', '==', datasetKind),
        where('versionId', '==', versionId)
      )
    );
    return snap.docs.map((d) => deserializeFirestoreRecordDoc(d.data()));
  } catch (error) {
    throw new Error(
      mapFirestoreErrorMessage(
        error,
        `Không thể tải danh sách bản ghi hiện hành của phiên bản ${versionId}`
      )
    );
  }
}

// =============================================================================
// REGIONAL VERSION METADATA HELPERS (Compatible with strict firestore.rules schema)
// =============================================================================

export interface RegionalImportNoteSummary {
  regionLabel: string;
  modeLabel: string;
  newCount: number;
  updatedCount: number;
  unchangedCount: number;
  preservedOtherRegionsCount: number;
  stateCount?: number;
  ecovisCount?: number;
  activeRegionVersionMap?: Partial<Record<SupportedRegionId, string>>;
}

export interface ParsedVersionMetadataDetails {
  regionId: SupportedRegionId | null;
  regionLabel: string;
  scopeKey: string;
  modeLabel: string | null;
  summaryBadge: string | null;
  customNotes: string;
  activeRegionVersionMap: Partial<Record<SupportedRegionId, string>>;
}

/**
 * Encodes a compact per-locality active version map tag `[ActiveMap: vn=ver1,ks=ver2]`
 * so `/active_versions/{datasetKind}.notes` and `/dataset_versions/{versionId}.notes`
 * can track which specific versionId is active for each locality without altering Firestore schema.
 */
export function encodeActiveRegionMapTag(
  map: Partial<Record<SupportedRegionId, string>> | undefined
): string {
  if (!map) return '';
  const entries: string[] = [];
  for (const cfg of SUPPORTED_IMPORT_REGIONS) {
    const verId = map[cfg.id]?.trim();
    if (verId && /^[a-zA-Z0-9_-]{3,80}$/.test(verId)) {
      entries.push(`${cfg.id}=${verId}`);
    }
  }
  if (entries.length === 0) return '';
  return `[ActiveMap: ${entries.join(',')}]`;
}

/**
 * Parses an embedded `[ActiveMap: ...]` tag from a `notes` string.
 */
export function parseActiveRegionMapFromNotes(
  notes: string | null | undefined
): Partial<Record<SupportedRegionId, string>> {
  const result: Partial<Record<SupportedRegionId, string>> = {};
  if (!notes) return result;
  const match = notes.match(/\[ActiveMap:\s*([^\]]+)\]/i);
  if (!match) return result;
  const pairs = match[1].split(',').map((s) => s.trim());
  const validRegionIds = new Set<string>(SUPPORTED_IMPORT_REGIONS.map((r) => r.id));
  for (const pair of pairs) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) continue;
    const regKey = pair.slice(0, eqIdx).trim();
    const verId = pair.slice(eqIdx + 1).trim();
    if (validRegionIds.has(regKey) && /^[a-zA-Z0-9_-]{3,80}$/.test(verId)) {
      result[regKey as SupportedRegionId] = verId;
    }
  }
  return result;
}

/**
 * Builds a clean, human-readable reason string for `/activation_history/{eventId}`
 * that strips machine `[ActiveMap: ...]` metadata and strictly enforces the
 * 400-character ceiling required by `firestore.rules` (`isValidActivationEvent`).
 */
export function buildActivationEventReason(
  notes: string | null | undefined,
  fallbackLabel: string
): string {
  const withoutActiveMap = (notes || '')
    .replace(/\[ActiveMap:\s*[^\]]+\]/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  const base = withoutActiveMap || (notes || '').trim() || fallbackLabel.trim();
  return trimTo(base, 400);
}

export function formatRegionalImportNotes(
  summary: RegionalImportNoteSummary,
  customNotes?: string
): string {
  const parts: string[] = [
    `Địa bàn: ${summary.regionLabel}`,
    `Chế độ: ${summary.modeLabel}`,
    `Mới: ${summary.newCount}, Cập nhật: ${summary.updatedCount}, Giữ/Trùng: ${summary.unchangedCount}`,
  ];
  if (summary.preservedOtherRegionsCount > 0) {
    parts.push(`Địa bàn khác giữ nguyên: ${summary.preservedOtherRegionsCount}`);
  }
  if (typeof summary.stateCount === 'number' && typeof summary.ecovisCount === 'number') {
    parts.push(`File: NN ${summary.stateCount} / ECOVIS ${summary.ecovisCount}`);
  }
  const tag = `[${parts.join(' | ')}]`;
  const activeMapTag = encodeActiveRegionMapTag(summary.activeRegionVersionMap);
  const cleanCustom = (customNotes || '').replace(/\[ActiveMap:\s*[^\]]+\]/gi, '').trim();

  // Preserve both the summary tag and [ActiveMap: ...] intact inside the 600-char firestore.rules ceiling
  const maxTotal = 600;
  if (activeMapTag) {
    const reserved = tag.length + 1 + activeMapTag.length;
    if (reserved <= maxTotal) {
      const budgetForCustom = maxTotal - reserved - (cleanCustom ? 1 : 0);
      const safeCustom =
        cleanCustom && budgetForCustom > 0 ? cleanCustom.slice(0, budgetForCustom).trim() : '';
      return safeCustom ? `${tag} ${safeCustom} ${activeMapTag}` : `${tag} ${activeMapTag}`;
    }
  }

  const suffixParts = [cleanCustom, activeMapTag].filter(Boolean);
  const combined = suffixParts.length > 0 ? `${tag} ${suffixParts.join(' ')}` : tag;
  return trimTo(combined, maxTotal);
}

export function parseVersionMetadataDetails(
  ver: Pick<FirestoreDatasetVersionSummary, 'versionLabel' | 'sourceFileName' | 'notes'> & {
    datasetKind?: DatasetKind;
    sourceDocumentName?: string;
    rowCount?: number;
  }
): ParsedVersionMetadataDetails {
  const rawNotes = (ver.notes || '').trim();
  const activeRegionVersionMap = parseActiveRegionMapFromNotes(rawNotes);
  const notesWithoutActiveMap = rawNotes.replace(/\[ActiveMap:\s*[^\]]+\]/gi, '').trim();

  const tagMatch = notesWithoutActiveMap.match(/^\[([^\]]+)\]\s*(.*)$/);
  let regionLabel = '';
  let modeLabel: string | null = null;
  let summaryBadge: string | null = null;
  let customNotes = notesWithoutActiveMap;

  if (tagMatch) {
    const inside = tagMatch[1];
    customNotes = (tagMatch[2] || '').trim();
    const segments = inside.split('|').map((s) => s.trim());
    const diffParts: string[] = [];
    for (const seg of segments) {
      if (seg.startsWith('Địa bàn:')) {
        regionLabel = seg.replace(/^Địa bàn:\s*/, '').trim();
      } else if (seg.startsWith('Chế độ:')) {
        modeLabel = seg.replace(/^Chế độ:\s*/, '').trim();
      } else {
        diffParts.push(seg);
      }
    }
    if (diffParts.length > 0) {
      summaryBadge = diffParts.join(' · ');
    }
  }

  let regionId: SupportedRegionId | null = regionLabel
    ? detectSupportedRegionFromText(regionLabel)
    : null;

  if (!regionId) {
    regionId = detectSupportedRegionFromText(
      `${ver.versionLabel || ''} ${ver.sourceFileName || ''} ${notesWithoutActiveMap} ${ver.sourceDocumentName || ''}`
    );
  }

  // Fallback for canonical Khánh Sơn baseline (214 State / 209 ECOVIS / Tô Hạp) when no other region is named
  if (!regionId) {
    const haystack = normalizeVietnameseText(
      `${ver.versionLabel || ''} ${ver.sourceFileName || ''} ${notesWithoutActiveMap} ${ver.sourceDocumentName || ''}`
    );
    if (
      haystack.includes('to hap') ||
      haystack.includes('son binh') ||
      haystack.includes('son hiep') ||
      haystack.includes('thanh son')
    ) {
      regionId = 'khanh_son';
    }
  }

  if (regionId) {
    const cfg = getRegionalConfig(regionId);
    if (!regionLabel) {
      regionLabel = cfg.displayLabel;
    }
  } else if (!regionLabel) {
    regionLabel = 'Toàn tỉnh / Đa địa bàn';
  }

  const kindPrefix = ver.datasetKind || 'state_price';
  const scopeKey = regionId ? `${kindPrefix}::region::${regionId}` : `${kindPrefix}::global`;

  return {
    regionId,
    regionLabel,
    scopeKey,
    modeLabel,
    summaryBadge,
    customNotes,
    activeRegionVersionMap,
  };
}

/**
 * Resolves the canonical `(datasetKind, regionId, regionLabel, scopeKey)` scope for any dataset version.
 */
export function resolveVersionLocalityScope(
  ver: Pick<
    FirestoreDatasetVersionSummary,
    'datasetKind' | 'versionId' | 'versionLabel' | 'sourceFileName' | 'notes'
  > & {
    sourceDocumentName?: string;
    rowCount?: number;
  }
): {
  datasetKind: DatasetKind;
  versionId: string;
  regionId: SupportedRegionId | null;
  regionLabel: string;
  scopeKey: string;
} {
  const details = parseVersionMetadataDetails(ver);
  return {
    datasetKind: ver.datasetKind,
    versionId: ver.versionId,
    regionId: details.regionId,
    regionLabel: details.regionLabel,
    scopeKey: details.scopeKey,
  };
}

/**
 * Pure, deterministic resolver for version active status (`isActive`) and restore eligibility
 * scoped strictly by `(datasetKind, locality)` (Gate 2.2.7 Task 1.3):
 * 1. `state_price` and `ecovis` have completely independent version states.
 * 2. Each locality (`van_ninh`, `khanh_son`, `nha_trang`, `dien_khanh`, `cam_lam`, `cam_ranh`,
 *    `ninh_hoa`, `khanh_vinh`) has its own independent active version within its `datasetKind`.
 * 3. Updating or activating `van_ninh` (e.g. `2026-11-30`) never deactivates or alters the active
 *    status of other localities.
 * 4. Does NOT rely on a global timestamp across the system: honors explicit `activePointer.activeVersionId`,
 *    embedded `[ActiveMap: ...]`, and scoped `activationHistory` rollback/activate events first.
 * 5. Within each `(datasetKind, locality)` scope:
 *    - The active version has `isActive = true` (displays "Đang kích hoạt", no self-restore button).
 *    - Any other committed version in that scope has `isActive = false` (displays "Khôi phục phiên bản này",
 *      including non-active Vạn Ninh versions).
 */
export function resolveScopedVersionStatuses(params: {
  datasetKind: DatasetKind;
  versions: readonly FirestoreDatasetVersionSummary[];
  activePointer: ActiveVersionPointerDoc | null;
  activationHistory?: readonly ActivationHistoryRecord[];
}): FirestoreDatasetVersionSummary[] {
  const { datasetKind, versions, activePointer, activationHistory = [] } = params;

  // Keep only versions matching this datasetKind and sort newest-first for consistent display
  const kindVersions = versions
    .filter((v) => v.datasetKind === datasetKind)
    .map((v) => {
      const details = parseVersionMetadataDetails(v);
      const isPointerActive = Boolean(
        activePointer && activePointer.activeVersionId === v.versionId
      );
      return {
        ...v,
        isPointerActive,
        regionId: details.regionId,
        scopeKey: details.scopeKey,
      };
    })
    .sort((a, b) => (b.importedAt || '').localeCompare(a.importedAt || ''));

  if (!activePointer) {
    return kindVersions.map((v) => ({
      ...v,
      isActive: false,
      isPointerActive: false,
    }));
  }

  // Group committed versions by their independent scopeKey (`${datasetKind}::region::${regionId}` or `${datasetKind}::global`)
  const committedByScope = new Map<string, FirestoreDatasetVersionSummary[]>();
  const versionById = new Map<string, FirestoreDatasetVersionSummary>();
  for (const ver of kindVersions) {
    versionById.set(ver.versionId, ver);
    if (ver.commitState !== 'committed') continue;
    const key = ver.scopeKey || `${datasetKind}::global`;
    const bucket = committedByScope.get(key) ?? [];
    bucket.push(ver);
    committedByScope.set(key, bucket);
  }

  // Extract explicit ActiveMap from activePointer.notes AND from the pointer's version doc notes
  const pointerVer = versionById.get(activePointer.activeVersionId);
  const explicitActiveMap: Partial<Record<SupportedRegionId, string>> = {
    ...parseActiveRegionMapFromNotes(pointerVer?.notes),
    ...parseActiveRegionMapFromNotes(activePointer.notes),
  };

  // Determine the single active versionId for each independent scopeKey
  const activeVersionIdByScope = new Map<string, string>();

  // Priority 1: Explicit per-locality mapping in `[ActiveMap: ...]` (records exact active versionId per locality across regional imports & locality-scoped rollbacks)
  for (const [regId, mappedVerId] of Object.entries(explicitActiveMap) as Array<
    [SupportedRegionId, string | undefined]
  >) {
    if (!mappedVerId) continue;
    const scopeKey = `${datasetKind}::region::${regId}`;
    const candidate = versionById.get(mappedVerId);
    if (
      candidate &&
      candidate.commitState === 'committed' &&
      candidate.scopeKey === scopeKey
    ) {
      activeVersionIdByScope.set(scopeKey, candidate.versionId);
    }
  }

  // Priority 2: The version explicitly pointed to by `/active_versions/{datasetKind}.activeVersionId`
  // is active for its own locality scope unless `[ActiveMap: ...]` explicitly mapped that locality to a restored versionId.
  if (pointerVer && pointerVer.commitState === 'committed') {
    const ptrScope = pointerVer.scopeKey || `${datasetKind}::global`;
    if (!activeVersionIdByScope.has(ptrScope)) {
      activeVersionIdByScope.set(ptrScope, pointerVer.versionId);
    }
  }

  // Priority 3: Scoped activation / rollback audit history (honors rollbacks to older versions within a locality)
  const sortedKindHistory = activationHistory
    .filter((h) => h.datasetKind === datasetKind)
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

  for (const evt of sortedKindHistory) {
    const targetCandidate = versionById.get(evt.toVersionId);
    if (!targetCandidate || targetCandidate.commitState !== 'committed') continue;
    const targetScope = targetCandidate.scopeKey || `${datasetKind}::global`;
    if (!activeVersionIdByScope.has(targetScope)) {
      activeVersionIdByScope.set(targetScope, targetCandidate.versionId);
    }
  }

  // Priority 4: For each remaining independent regional scope that has committed versions merged in the active dataset,
  // its active version is its latest committed version in that locality scope (never deactivated by another locality's update).
  for (const [scopeKey, bucket] of committedByScope.entries()) {
    if (activeVersionIdByScope.has(scopeKey)) continue;
    if (scopeKey.includes('::region::') && bucket.length > 0) {
      activeVersionIdByScope.set(scopeKey, bucket[0].versionId);
    } else if (
      scopeKey === `${datasetKind}::global` &&
      committedByScope.size === 1 &&
      bucket.length > 0
    ) {
      activeVersionIdByScope.set(scopeKey, bucket[0].versionId);
    }
  }

  return kindVersions.map((ver) => {
    const scopeKey = ver.scopeKey || `${datasetKind}::global`;
    const isScopedActive =
      ver.commitState === 'committed' &&
      activeVersionIdByScope.get(scopeKey) === ver.versionId;
    return {
      ...ver,
      isActive: isScopedActive,
    };
  });
}

/**
 * Extracts the current map of `{ [regionId]: activeVersionId }` from a resolved list of scoped versions.
 */
export function buildActiveRegionVersionMap(
  scopedVersions: readonly FirestoreDatasetVersionSummary[]
): Partial<Record<SupportedRegionId, string>> {
  const map: Partial<Record<SupportedRegionId, string>> = {};
  for (const ver of scopedVersions) {
    if (ver.isActive && ver.commitState === 'committed' && ver.regionId) {
      map[ver.regionId] = ver.versionId;
    }
  }
  return map;
}

export interface ScopedRestoreResult {
  datasetKind: DatasetKind;
  restoredVersionId: string;
  effectivePointerVersionId: string;
  regionId: SupportedRegionId | null;
  regionLabel: string;
  scopeKey: string;
  mode: 'direct_pointer_switch' | 'locality_isolated_merge';
  restoredLocalityRecordCount: number;
  preservedOtherLocalitiesRecordCount: number;
  totalActiveRecordCount: number;
  activeRegionVersionMap: Partial<Record<SupportedRegionId, string>>;
  eventId: string;
}

export interface FirestoreScopedRestoreAdapter {
  assertAdmin: () => { uid: string; email: string };
  listKindVersions: (datasetKind: DatasetKind) => Promise<FirestoreDatasetVersionSummary[]>;
  getActivePointer: (datasetKind: DatasetKind) => Promise<ActiveVersionPointerDoc | null>;
  listActivationHistory: (datasetKind: DatasetKind) => Promise<ActivationHistoryRecord[]>;
  loadVersionRecords: <
    T extends StateLandPriceRecord | EcovisRecord | KFactorRuleRecord | MarketListingRecord,
  >(
    datasetKind: DatasetKind,
    versionId: string
  ) => Promise<T[]>;
  switchPointerWithNotes: (params: {
    datasetKind: DatasetKind;
    targetVersion: FirestoreDatasetVersionSummary;
    notes: string;
    action: 'activate' | 'rollback';
    reason: string;
  }) => Promise<{ eventId: string; fromVersionId: string; toVersionId: string }>;
  commitMergedLocalityRestore: (params: {
    datasetKind: 'state_price' | 'ecovis';
    targetVersion: FirestoreDatasetVersionSummary;
    mergedRecords: Array<StateLandPriceRecord | EcovisRecord>;
    notes: string;
    reason: string;
  }) => Promise<{ eventId: string; newPointerVersionId: string }>;
}

function serializeRecordSignature(
  datasetKind: 'state_price' | 'ecovis',
  rec: StateLandPriceRecord | EcovisRecord
): string {
  const price =
    datasetKind === 'state_price'
      ? (rec as StateLandPriceRecord).unitPrice
      : (rec as EcovisRecord).surveyUnitPrice;
  return [
    (rec.recordCode || '').trim().toUpperCase(),
    normalizeVietnameseText(rec.districtCity || ''),
    normalizeVietnameseText(rec.wardCommune || ''),
    normalizeVietnameseText(rec.streetName || ''),
    normalizeVietnameseText(rec.roadSegment || ''),
    normalizeVietnameseText(rec.position || ''),
    String(price),
  ].join('|');
}

function areOtherLocalityRecordsIdentical(
  datasetKind: 'state_price' | 'ecovis',
  currentOther: ReadonlyArray<StateLandPriceRecord | EcovisRecord>,
  targetOther: ReadonlyArray<StateLandPriceRecord | EcovisRecord>
): boolean {
  if (currentOther.length !== targetOther.length) return false;
  if (currentOther.length === 0) return true;
  const currentSigs = new Set(currentOther.map((r) => serializeRecordSignature(datasetKind, r)));
  if (currentSigs.size !== currentOther.length) return false;
  for (const rec of targetOther) {
    if (!currentSigs.has(serializeRecordSignature(datasetKind, rec))) {
      return false;
    }
  }
  return true;
}

export const defaultFirestoreScopedRestoreAdapter: FirestoreScopedRestoreAdapter = {
  assertAdmin: assertAuthenticatedAdmin,
  async listKindVersions(datasetKind) {
    const snap = await getDocs(
      query(
        collection(db, FIRESTORE_COLLECTIONS.datasetVersions),
        where('datasetKind', '==', datasetKind),
        limit(ADMIN_LIST_QUERY_LIMIT)
      )
    );
    return snap.docs.map((docSnap) => {
      const d = docSnap.data();
      const versionId = String(d.versionId ?? docSnap.id);
      const commitState: DatasetCommitState =
        d.commitState === 'committed' || d.commitState === 'aborted' ? d.commitState : 'staging';
      return {
        versionId,
        datasetKind,
        versionLabel: String(d.versionLabel ?? versionId),
        sourceDocumentName: String(d.sourceDocumentName ?? ''),
        sourceFileName: String(d.sourceFileName ?? ''),
        effectiveDate: String(d.effectiveDate ?? ''),
        importedAt: String(d.importedAt ?? timestampToIso(d.createdAt)),
        rowCount: Number(d.verifiedRowCount ?? d.expectedRowCount ?? 0),
        expectedRowCount: Number(d.expectedRowCount ?? 0),
        verifiedRowCount: Number(d.verifiedRowCount ?? 0),
        spatialRecordsCount: Number(d.spatialRecordsCount ?? 0),
        notes: String(d.notes ?? ''),
        isActive: false,
        importedByEmail: String(d.importedByEmail ?? FIXED_ADMIN_EMAIL),
        importedByUid: String(d.importedByUid ?? ''),
        commitState,
        payloadChecksum: String(d.payloadChecksum ?? ''),
        committedAt: d.committedAt ? timestampToIso(d.committedAt) : null,
      };
    });
  },
  async getActivePointer(datasetKind) {
    const pointers = await fetchActiveVersionPointers();
    return pointers[datasetKind] ?? null;
  },
  async listActivationHistory(datasetKind) {
    const snap = await getDocs(
      query(
        collection(db, FIRESTORE_COLLECTIONS.activationHistory),
        where('datasetKind', '==', datasetKind),
        limit(ADMIN_LIST_QUERY_LIMIT)
      )
    );
    return snap.docs.map((docSnap) => {
      const d = docSnap.data();
      return {
        eventId: String(d.eventId ?? docSnap.id),
        datasetKind,
        action:
          d.action === 'rollback'
            ? ('rollback' as const)
            : d.action === 'delete'
            ? ('delete' as const)
            : ('activate' as const),
        fromVersionId: String(d.fromVersionId ?? ''),
        toVersionId: String(d.toVersionId ?? ''),
        reason: String(d.reason ?? ''),
        actorUid: String(d.actorUid ?? ''),
        actorEmail: String(d.actorEmail ?? ''),
        createdAt: timestampToIso(d.createdAt),
      };
    });
  },
  async loadVersionRecords<
    T extends StateLandPriceRecord | EcovisRecord | KFactorRuleRecord | MarketListingRecord,
  >(datasetKind: DatasetKind, versionId: string): Promise<T[]> {
    const records = await fetchAdminVersionRecords(datasetKind, versionId);
    return records as unknown as T[];
  },
  async switchPointerWithNotes({ datasetKind, targetVersion, notes, action, reason }) {
    const admin = assertAuthenticatedAdmin();
    const activeRef = doc(db, FIRESTORE_COLLECTIONS.activeVersions, datasetKind);
    const activeSnap = await getDocFromServer(activeRef);
    const fromVersionId = activeSnap.exists()
      ? String(activeSnap.data().activeVersionId ?? '')
      : '';
    const effectiveAction: 'activate' | 'rollback' =
      action === 'rollback' && fromVersionId ? 'rollback' : 'activate';
    const eventId = generateEventId(effectiveAction, datasetKind);
    const historyRef = doc(db, FIRESTORE_COLLECTIONS.activationHistory, eventId);
    const safeNotes = trimTo(notes, 600);

    const batch = writeBatch(db);
    if (!activeSnap.exists()) {
      batch.set(activeRef, {
        datasetKind,
        activeVersionId: targetVersion.versionId,
        versionLabel: targetVersion.versionLabel,
        sourceDocumentName: targetVersion.sourceDocumentName,
        sourceFileName: targetVersion.sourceFileName,
        effectiveDate: targetVersion.effectiveDate,
        importedAt: targetVersion.importedAt,
        rowCount: targetVersion.verifiedRowCount,
        spatialRecordsCount: targetVersion.spatialRecordsCount,
        notes: safeNotes,
        lastEventId: eventId,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      batch.update(activeRef, {
        activeVersionId: targetVersion.versionId,
        versionLabel: targetVersion.versionLabel,
        sourceDocumentName: targetVersion.sourceDocumentName,
        sourceFileName: targetVersion.sourceFileName,
        effectiveDate: targetVersion.effectiveDate,
        importedAt: targetVersion.importedAt,
        rowCount: targetVersion.verifiedRowCount,
        spatialRecordsCount: targetVersion.spatialRecordsCount,
        notes: safeNotes,
        lastEventId: eventId,
        updatedAt: serverTimestamp(),
      });
    }

    batch.set(historyRef, {
      eventId,
      datasetKind,
      action: effectiveAction,
      fromVersionId,
      toVersionId: targetVersion.versionId,
      reason: trimTo(reason, 400),
      actorUid: admin.uid,
      actorEmail: admin.email,
      createdAt: serverTimestamp(),
    });

    await batch.commit();
    return { eventId, fromVersionId, toVersionId: targetVersion.versionId };
  },
  async commitMergedLocalityRestore({ datasetKind, targetVersion, mergedRecords, notes }) {
    const res = await importAndStageDatasetVersion({
      datasetKind,
      versionLabel: targetVersion.versionLabel,
      sourceDocumentName: targetVersion.sourceDocumentName,
      sourceFileName: targetVersion.sourceFileName,
      effectiveDate: targetVersion.effectiveDate,
      notes: trimTo(notes, 600),
      records: mergedRecords,
      activate: true,
    });
    return {
      eventId: `evt_${res.versionId}`,
      newPointerVersionId: res.versionId,
    };
  },
};

/**
 * Restores or activates a dataset version strictly within its `(datasetKind, locality, versionId)` scope
 * (Gate 2.2.7 Task 1.3):
 * - Validates `datasetKind` and `targetVersionId` belong together and `commitState === 'committed'`.
 * - Never touches or modifies records/versions of another `datasetKind` (`state_price` vs `ecovis`).
 * - For regional versions (`regionId !== null`), loads the currently active records and the target
 *   version's records:
 *   - Replaces ONLY the target locality's records with `targetVersion`'s records for that locality.
 *   - Preserves 100% of all other localities' active records untouched.
 *   - Updates the per-locality `[ActiveMap: ...]` so only the target locality's active version changes
 *     to `targetVersionId`, while all other localities keep their existing active version statuses.
 */
export async function restoreDatasetVersionByScope(
  params: {
    datasetKind: DatasetKind;
    targetVersionId: string;
    action: 'activate' | 'rollback';
    reason?: string;
  },
  options?: { adapter?: FirestoreScopedRestoreAdapter }
): Promise<ScopedRestoreResult> {
  const adapter = options?.adapter ?? defaultFirestoreScopedRestoreAdapter;
  adapter.assertAdmin();

  const { datasetKind, targetVersionId, action, reason } = params;
  if (!ALL_DATASET_KINDS.includes(datasetKind)) {
    throw new Error(`Nhóm dữ liệu không hợp lệ: "${String(datasetKind)}".`);
  }

  const [rawVersions, activePointer, activationHistory] = await Promise.all([
    adapter.listKindVersions(datasetKind),
    adapter.getActivePointer(datasetKind),
    adapter.listActivationHistory(datasetKind),
  ]);

  const targetRaw = rawVersions.find((v) => v.versionId === targetVersionId);
  if (!targetRaw) {
    throw new Error(
      `Không tìm thấy phiên bản "${targetVersionId}" trong nhóm dữ liệu "${datasetKind}".`
    );
  }
  if (targetRaw.datasetKind !== datasetKind) {
    throw new Error(
      `Phiên bản "${targetVersionId}" không thuộc nhóm dữ liệu "${datasetKind}". Đã chặn thao tác để bảo vệ dữ liệu.`
    );
  }
  if (targetRaw.commitState !== 'committed') {
    throw new Error(
      `Không thể khôi phục phiên bản đang ở trạng thái "${targetRaw.commitState}" (chỉ cho phép phiên bản đã commit đầy đủ).`
    );
  }

  const scopedVersions = resolveScopedVersionStatuses({
    datasetKind,
    versions: rawVersions,
    activePointer,
    activationHistory,
  });

  const targetScoped = scopedVersions.find((v) => v.versionId === targetVersionId)!;
  const targetDetails = parseVersionMetadataDetails(targetScoped);

  if (targetScoped.isActive) {
    throw new Error(
      `Phiên bản "${targetVersionId}" hiện đã là phiên bản đang kích hoạt cho phạm vi ${targetDetails.regionLabel}.`
    );
  }

  const currentActiveMap: Partial<Record<SupportedRegionId, string>> = {
    ...parseActiveRegionMapFromNotes(activePointer?.notes),
    ...buildActiveRegionVersionMap(scopedVersions),
  };
  const nextActiveMap: Partial<Record<SupportedRegionId, string>> = {
    ...currentActiveMap,
  };
  if (targetDetails.regionId) {
    nextActiveMap[targetDetails.regionId] = targetVersionId;
  }

  const baseTargetNotes = (targetScoped.notes || '')
    .replace(/\[ActiveMap:\s*[^\]]+\]/gi, '')
    .trim();
  const activeMapTag = encodeActiveRegionMapTag(nextActiveMap);
  const nextNotesWithMap = trimTo(
    [baseTargetNotes, activeMapTag].filter(Boolean).join(' '),
    600
  );

  const auditReason =
    reason ||
    `Khôi phục phiên bản ${targetScoped.versionLabel} (${targetVersionId}) cho phạm vi ${targetDetails.regionLabel}`;

  // Case 1: Regional version (`state_price` or `ecovis`) when an active dataset already exists
  if (
    (datasetKind === 'state_price' || datasetKind === 'ecovis') &&
    targetDetails.regionId !== null &&
    activePointer !== null
  ) {
    const regionId = targetDetails.regionId;
    const [currentActiveRecords, targetVersionRecords] = await Promise.all([
      adapter.loadVersionRecords<StateLandPriceRecord | EcovisRecord>(
        datasetKind,
        activePointer.activeVersionId
      ),
      adapter.loadVersionRecords<StateLandPriceRecord | EcovisRecord>(
        datasetKind,
        targetVersionId
      ),
    ]);

    const targetLocalityRecords = targetVersionRecords.filter((r) =>
      doesRecordBelongToSupportedRegion(r, regionId)
    );
    const otherLocalitiesInTarget = targetVersionRecords.filter(
      (r) => !doesRecordBelongToSupportedRegion(r, regionId)
    );
    const otherLocalitiesInCurrent = currentActiveRecords.filter(
      (r) => !doesRecordBelongToSupportedRegion(r, regionId)
    );

    if (targetLocalityRecords.length === 0) {
      throw new Error(
        `Phiên bản "${targetVersionId}" không chứa bản ghi hợp lệ nào thuộc địa bàn ${targetDetails.regionLabel}. Đã chặn khôi phục để bảo toàn dữ liệu.`
      );
    }

    const canDirectSwitchWithoutAffectingOtherRegions = areOtherLocalityRecordsIdentical(
      datasetKind,
      otherLocalitiesInCurrent,
      otherLocalitiesInTarget
    );

    if (
      canDirectSwitchWithoutAffectingOtherRegions &&
      activePointer.activeVersionId !== targetVersionId
    ) {
      const sw = await adapter.switchPointerWithNotes({
        datasetKind,
        targetVersion: targetScoped,
        notes: nextNotesWithMap,
        action,
        reason: auditReason,
      });
      return {
        datasetKind,
        restoredVersionId: targetVersionId,
        effectivePointerVersionId: sw.toVersionId,
        regionId,
        regionLabel: targetDetails.regionLabel,
        scopeKey: targetDetails.scopeKey,
        mode: 'direct_pointer_switch',
        restoredLocalityRecordCount: targetLocalityRecords.length,
        preservedOtherLocalitiesRecordCount: otherLocalitiesInCurrent.length,
        totalActiveRecordCount: targetLocalityRecords.length + otherLocalitiesInCurrent.length,
        activeRegionVersionMap: nextActiveMap,
        eventId: sw.eventId,
      };
    }

    // Other localities have records in the active dataset that differ from (or are absent in) targetVersionId:
    // Perform a locality-isolated merge so 100% of other localities' active records are preserved untouched!
    const mergePlan =
      datasetKind === 'state_price'
        ? buildRegionalDatasetMergePlan<StateLandPriceRecord>({
            datasetKind: 'state_price',
            regionId,
            mode: 'replace_region',
            existingRecords: currentActiveRecords as StateLandPriceRecord[],
            incomingRecords: targetLocalityRecords as StateLandPriceRecord[],
          })
        : buildRegionalDatasetMergePlan<EcovisRecord>({
            datasetKind: 'ecovis',
            regionId,
            mode: 'replace_region',
            existingRecords: currentActiveRecords as EcovisRecord[],
            incomingRecords: targetLocalityRecords as EcovisRecord[],
          });

    const mergedNotes = formatRegionalImportNotes(
      {
        regionLabel: targetDetails.regionLabel,
        modeLabel: 'Khôi phục địa bàn',
        newCount: mergePlan.newCount,
        updatedCount: mergePlan.updatedCount,
        unchangedCount: mergePlan.unchangedCount,
        preservedOtherRegionsCount: mergePlan.otherRegionsPreservedCount,
        activeRegionVersionMap: nextActiveMap,
      },
      `Khôi phục từ ${targetVersionId}`
    );

    const committed = await adapter.commitMergedLocalityRestore({
      datasetKind,
      targetVersion: targetScoped,
      mergedRecords: mergePlan.finalRecords,
      notes: mergedNotes,
      reason: auditReason,
    });

    return {
      datasetKind,
      restoredVersionId: targetVersionId,
      effectivePointerVersionId: committed.newPointerVersionId,
      regionId,
      regionLabel: targetDetails.regionLabel,
      scopeKey: targetDetails.scopeKey,
      mode: 'locality_isolated_merge',
      restoredLocalityRecordCount: targetLocalityRecords.length,
      preservedOtherLocalitiesRecordCount: mergePlan.otherRegionsPreservedCount,
      totalActiveRecordCount: mergePlan.finalRecords.length,
      activeRegionVersionMap: nextActiveMap,
      eventId: committed.eventId,
    };
  }

  // Case 2: Global / non-regional version (`k_factor_rules`, `market_survey`, or initial activation with no active pointer)
  const sw = await adapter.switchPointerWithNotes({
    datasetKind,
    targetVersion: targetScoped,
    notes: nextNotesWithMap,
    action,
    reason: auditReason,
  });

  return {
    datasetKind,
    restoredVersionId: targetVersionId,
    effectivePointerVersionId: sw.toVersionId,
    regionId: targetDetails.regionId,
    regionLabel: targetDetails.regionLabel,
    scopeKey: targetDetails.scopeKey,
    mode: 'direct_pointer_switch',
    restoredLocalityRecordCount: targetScoped.verifiedRowCount,
    preservedOtherLocalitiesRecordCount: 0,
    totalActiveRecordCount: targetScoped.verifiedRowCount,
    activeRegionVersionMap: nextActiveMap,
    eventId: sw.eventId,
  };
}

// =============================================================================
// SAFE SINGLE-VERSION DELETION (GATE 2.2.9 — TASK 1 & TASK 8 RULES AWARENESS)
// =============================================================================

/**
 * Documented Firestore Security Rules policy for physical version deletion (Gate 2.2.10).
 */
export const FIRESTORE_RULES_DELETE_PROPOSAL = {
  protectedCollections: ['active_versions', 'activation_history', 'dataset_categories'] as const,
  adminInactiveDeletableCollections: ['dataset_records', 'dataset_versions'] as const,
  currentPolicySummary:
    'firestore.rules (Gate 2.2.10) cho phép Admin (isAdmin()) xóa dataset_records và dataset_versions CHỈ KHI phiên bản đó không còn kích hoạt trong active_versions/{datasetKind}; tiếp tục khóa allow delete: if false đối với active_versions, activation_history và dataset_categories.',
  proposedRuleChangeSummary:
    'Cần Admin duyệt và Publish firestore.rules lên Firebase để quyền xóa phiên bản không active có hiệu lực thực tế.',
} as const;

const VERSION_ID_REGEX = /^[a-zA-Z0-9_-]{3,80}$/;

export interface FirestoreVersionDeleteAdapter {
  assertAdmin: () => { uid: string; email: string };
  getVersionDoc: (versionId: string) => Promise<{ exists: boolean; data: DocumentData | null }>;
  getActivePointerDoc: (kind: DatasetKind) => Promise<{ exists: boolean; data: DocumentData | null }>;
  deleteActivePointerDoc?: (kind: DatasetKind) => Promise<void>;
  switchActivePointerToFallback: (params: {
    datasetKind: DatasetKind;
    fallbackVersionId: string;
    reason: string;
  }) => Promise<{ eventId: string; fromVersionId: string; toVersionId: string }>;
  listRecordIdsForVersion: (datasetKind: DatasetKind, versionId: string) => Promise<string[]>;
  deleteRecordBatch: (recordIds: string[]) => Promise<void>;
  countRemainingRecordsForVersion: (datasetKind: DatasetKind, versionId: string) => Promise<number>;
  deleteVersionDoc: (versionId: string) => Promise<void>;
  appendDeleteHistoryEvent?: (params: {
    datasetKind: DatasetKind;
    deletedVersionId: string;
    toVersionId: string;
    reason: string;
  }) => Promise<string>;
}

export const defaultFirestoreVersionDeleteAdapter: FirestoreVersionDeleteAdapter = {
  assertAdmin: assertAuthenticatedAdmin,
  async getVersionDoc(versionId) {
    // Always read directly from server to avoid stale IndexedDB cache during destructive operations
    const snap = await getDocFromServer(doc(db, FIRESTORE_COLLECTIONS.datasetVersions, versionId));
    return { exists: snap.exists(), data: snap.exists() ? snap.data() : null };
  },
  async getActivePointerDoc(kind) {
    // Always read directly from server to verify live activeVersionId before deletion
    const snap = await getDocFromServer(doc(db, FIRESTORE_COLLECTIONS.activeVersions, kind));
    return { exists: snap.exists(), data: snap.exists() ? snap.data() : null };
  },
  async deleteActivePointerDoc(kind) {
    await deleteDoc(doc(db, FIRESTORE_COLLECTIONS.activeVersions, kind));
  },
  async switchActivePointerToFallback({ datasetKind, fallbackVersionId, reason }) {
    return activateOrRollbackDatasetVersion({
      datasetKind,
      targetVersionId: fallbackVersionId,
      action: 'rollback',
      reason,
    });
  },
  async listRecordIdsForVersion(datasetKind, versionId) {
    const snap = await getDocsFromServer(
      query(
        collection(db, FIRESTORE_COLLECTIONS.datasetRecords),
        where('datasetKind', '==', datasetKind),
        where('versionId', '==', versionId)
      )
    );
    // Defensive client-side scope filter: never include a doc whose stored datasetKind/versionId disagrees
    return snap.docs
      .filter((d) => {
        const data = d.data();
        return data.datasetKind === datasetKind && data.versionId === versionId;
      })
      .map((d) => d.id);
  },
  async deleteRecordBatch(recordIds) {
    if (recordIds.length === 0) return;
    if (recordIds.length > FIRESTORE_WRITE_BATCH_CHUNK_SIZE) {
      throw new Error(
        `Kích thước batch xóa (${recordIds.length}) vượt ngưỡng an toàn ${FIRESTORE_WRITE_BATCH_CHUNK_SIZE} thao tác/batch.`
      );
    }
    const batch = writeBatch(db);
    for (const id of recordIds) {
      batch.delete(doc(db, FIRESTORE_COLLECTIONS.datasetRecords, id));
    }
    await batch.commit();
  },
  async countRemainingRecordsForVersion(datasetKind, versionId) {
    const countSnap = await getCountFromServer(
      query(
        collection(db, FIRESTORE_COLLECTIONS.datasetRecords),
        where('datasetKind', '==', datasetKind),
        where('versionId', '==', versionId)
      )
    );
    return countSnap.data().count;
  },
  async deleteVersionDoc(versionId) {
    await deleteDoc(doc(db, FIRESTORE_COLLECTIONS.datasetVersions, versionId));
  },
  async appendDeleteHistoryEvent({ datasetKind, deletedVersionId, toVersionId, reason }) {
    const admin = assertAuthenticatedAdmin();
    const eventId = generateEventId('delete', datasetKind);
    const historyRef = doc(db, FIRESTORE_COLLECTIONS.activationHistory, eventId);
    await setDoc(historyRef, {
      eventId,
      datasetKind,
      action: 'delete',
      fromVersionId: trimTo(deletedVersionId, 80),
      toVersionId: trimTo(toVersionId, 80),
      reason: trimTo(reason, 400),
      actorUid: admin.uid,
      actorEmail: admin.email,
      createdAt: serverTimestamp(),
    });
    return eventId;
  },
};

export interface DeleteDatasetVersionParams {
  datasetKind: DatasetKind;
  versionId: string;
  /** Optional fallback version when deleting the currently active version. */
  fallbackVersionId?: string | null;
  /**
   * When true, allows deleting the currently active version even without a fallback
   * by first removing `/active_versions/{datasetKind}` so the dataset group becomes empty.
   */
  allowDeactivateIfNoFallback?: boolean;
}

export interface DeleteDatasetVersionResult {
  versionId: string;
  datasetKind: DatasetKind;
  deletedRecordCount: number;
  switchedActiveToVersionId: string | null;
  activationEventId: string | null;
  deleteEventId?: string | null;
  deactivatedActivePointer?: boolean;
}

/**
 * Safely deletes ONE specific dataset version and all of its associated `/dataset_records`.
 * Safety guarantees (Gate 2.2.9 + Gate 2.2.10 audit):
 * 1. Admin authentication verified first.
 * 2. Strictly validates `datasetKind` and `versionId` format before any Firestore read/write.
 * 3. Scoped strictly to ONE `(datasetKind, versionId)` — never bulk deletes or touches other versions.
 * 4. If the target version is currently active:
 *    - If `fallbackVersionId` is provided, atomically switches `/active_versions/{datasetKind}` to `fallbackVersionId` BEFORE deleting.
 *    - Else if `allowDeactivateIfNoFallback === true`, deletes `/active_versions/{datasetKind}` BEFORE deleting records & metadata.
 *    - Else blocks deletion (prevents accidental dangling active pointer).
 * 5. Strict ordered deletion preventing orphan records or orphan metadata:
 *    - Deletes `/dataset_records` in chunks (<= 400 ops/batch); stops immediately if any batch fails.
 *    - Verifies remaining count == 0 AND re-checks active pointer BEFORE deleting `/dataset_versions/{versionId}`.
 *    - On partial batch failure, preserves metadata and reports exact progress so Admin can safely retry.
 */
export async function deleteDatasetVersionSafely(
  params: DeleteDatasetVersionParams,
  options?: { adapter?: FirestoreVersionDeleteAdapter }
): Promise<DeleteDatasetVersionResult> {
  const adapter = options?.adapter ?? defaultFirestoreVersionDeleteAdapter;
  adapter.assertAdmin();

  const { datasetKind, versionId, fallbackVersionId, allowDeactivateIfNoFallback } = params;
  if (!ALL_DATASET_KINDS.includes(datasetKind)) {
    throw new Error(`Nhóm dữ liệu không hợp lệ: "${String(datasetKind)}". Đã hủy thao tác xóa.`);
  }

  const trimmedId = (versionId || '').trim();
  if (!trimmedId || !VERSION_ID_REGEX.test(trimmedId)) {
    throw new Error('Mã phiên bản cần xóa không hợp lệ.');
  }

  const versionSnap = await adapter.getVersionDoc(trimmedId);
  if (!versionSnap.exists || !versionSnap.data) {
    throw new Error(`Không tìm thấy phiên bản "${trimmedId}" trong Cloud Firestore.`);
  }
  if (versionSnap.data.datasetKind !== datasetKind) {
    throw new Error(
      `Phiên bản "${trimmedId}" không thuộc nhóm dữ liệu "${datasetKind}". Đã hủy để tránh xóa nhầm.`
    );
  }
  if (
    typeof versionSnap.data.versionId === 'string' &&
    versionSnap.data.versionId.trim() !== trimmedId
  ) {
    throw new Error(
      `Metadata phiên bản "${trimmedId}" có trường versionId không khớp ("${versionSnap.data.versionId}"). Đã hủy để đảm bảo toàn vẹn dữ liệu.`
    );
  }

  const activeSnap = await adapter.getActivePointerDoc(datasetKind);
  const currentActiveId = activeSnap.exists ? String(activeSnap.data?.activeVersionId ?? '') : '';
  const isTargetActive = currentActiveId === trimmedId;

  let switchedActiveToVersionId: string | null = null;
  let activationEventId: string | null = null;
  let deactivatedActivePointer = false;

  if (isTargetActive) {
    const cleanFallback = (fallbackVersionId || '').trim();
    if (cleanFallback && cleanFallback !== trimmedId && VERSION_ID_REGEX.test(cleanFallback)) {
      const fbSnap = await adapter.getVersionDoc(cleanFallback);
      if (!fbSnap.exists || !fbSnap.data) {
        throw new Error(`Không tìm thấy phiên bản thay thế "${cleanFallback}".`);
      }
      if (fbSnap.data.datasetKind !== datasetKind || fbSnap.data.commitState !== 'committed') {
        throw new Error(
          `Phiên bản thay thế "${cleanFallback}" phải cùng nhóm "${datasetKind}" và ở trạng thái đã xác nhận (committed).`
        );
      }

      const switchRes = await adapter.switchActivePointerToFallback({
        datasetKind,
        fallbackVersionId: cleanFallback,
        reason: `Chuyển dữ liệu hiện hành sang ${cleanFallback} trước khi xóa phiên bản ${trimmedId}`,
      });
      switchedActiveToVersionId = cleanFallback;
      activationEventId = switchRes.eventId;
    } else if (allowDeactivateIfNoFallback === true) {
      if (adapter.deleteActivePointerDoc) {
        await adapter.deleteActivePointerDoc(datasetKind);
      }
      deactivatedActivePointer = true;
    } else {
      throw new Error(
        `Phiên bản "${trimmedId}" đang được kích hoạt làm dữ liệu tra cứu công khai. Vui lòng chọn một phiên bản đã xác nhận khác để chuyển đổi thay thế trước khi xóa (không được xóa phiên bản đang kích hoạt duy nhất).`
      );
    }
  }

  let deletedRecordCount = 0;
  let currentBatchNumber = 0;
  let totalBatches = 0;

  try {
    const recordIds = await adapter.listRecordIdsForVersion(datasetKind, trimmedId);
    const batches = chunkArray(recordIds, FIRESTORE_WRITE_BATCH_CHUNK_SIZE);
    totalBatches = batches.length;

    for (let i = 0; i < batches.length; i += 1) {
      currentBatchNumber = i + 1;
      // Re-verify active pointer before subsequent batches to narrow cross-tab activation race window
      if (i > 0) {
        const midActiveSnap = await adapter.getActivePointerDoc(datasetKind);
        const midActiveId = midActiveSnap.exists
          ? String(midActiveSnap.data?.activeVersionId ?? '')
          : '';
        if (midActiveId === trimmedId) {
          throw new Error(
            `Phiên bản "${trimmedId}" vừa được kích hoạt lại trong lúc đang xóa (đã xóa ${deletedRecordCount} bản ghi trước batch ${currentBatchNumber}/${totalBatches}). Hệ thống đã dừng ngay và giữ lại metadata phiên bản — vui lòng kiểm tra lại dữ liệu.`
          );
        }
      }
      await adapter.deleteRecordBatch(batches[i]);
      deletedRecordCount += batches[i].length;
    }

    const remaining = await adapter.countRemainingRecordsForVersion(datasetKind, trimmedId);
    if (remaining > 0) {
      throw new Error(
        `Chưa xóa hết bản ghi dữ liệu của phiên bản "${trimmedId}" (đã xóa ${deletedRecordCount}, còn ${remaining} bản ghi). Hệ thống giữ lại metadata phiên bản để tránh dữ liệu mồ côi — vui lòng thử lại.`
      );
    }

    // Final server-side check before deleting metadata document
    const preMetaActiveSnap = await adapter.getActivePointerDoc(datasetKind);
    const preMetaActiveId = preMetaActiveSnap.exists
      ? String(preMetaActiveSnap.data?.activeVersionId ?? '')
      : '';
    if (preMetaActiveId === trimmedId) {
      throw new Error(
        `Phiên bản "${trimmedId}" đang ở trạng thái kích hoạt (active) nên không được phép xóa metadata. Hệ thống đã dừng thao tác.`
      );
    }

    const versionLabel = String(versionSnap.data.versionLabel ?? trimmedId);
    const versionDetails = parseVersionMetadataDetails({
      datasetKind,
      versionLabel,
      sourceFileName: String(versionSnap.data.sourceFileName ?? ''),
      sourceDocumentName: String(versionSnap.data.sourceDocumentName ?? ''),
      notes: String(versionSnap.data.notes ?? ''),
      rowCount: Number(versionSnap.data.verifiedRowCount ?? versionSnap.data.expectedRowCount ?? 0),
    });

    await adapter.deleteVersionDoc(trimmedId);

    let deleteEventId: string | null = null;
    if (adapter.appendDeleteHistoryEvent) {
      try {
        const recordSummaryCount =
          deletedRecordCount ||
          Number(versionSnap.data.verifiedRowCount ?? versionSnap.data.expectedRowCount ?? 0);
        const deleteReason = `Xóa dữ liệu địa bàn ${versionDetails.regionLabel} — ${versionLabel} (${trimmedId} · ${recordSummaryCount} dòng)`;
        deleteEventId = await adapter.appendDeleteHistoryEvent({
          datasetKind,
          deletedVersionId: trimmedId,
          toVersionId: switchedActiveToVersionId ?? '',
          reason: deleteReason,
        });
      } catch {
        // Non-fatal if audit history append fails after version deletion
      }
    }

    return {
      versionId: trimmedId,
      datasetKind,
      deletedRecordCount,
      switchedActiveToVersionId,
      activationEventId,
      deleteEventId,
      deactivatedActivePointer,
    };
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error ?? '');
    const lower = raw.toLowerCase();

    if (
      raw.includes('Chưa xóa hết bản ghi dữ liệu') ||
      raw.includes('vừa được kích hoạt lại trong lúc đang xóa') ||
      raw.includes('đang ở trạng thái kích hoạt (active)')
    ) {
      throw error;
    }

    if (lower.includes('permission-denied') || lower.includes('missing or insufficient permissions')) {
      if (deletedRecordCount > 0) {
        throw new Error(
          `Quá trình xóa phiên bản "${trimmedId}" dừng tại batch ${currentBatchNumber}/${Math.max(1, totalBatches)} sau khi đã xóa ${deletedRecordCount} bản ghi do Cloud Firestore Rules từ chối (có thể phiên bản vừa trở thành active ở phiên khác hoặc phiên đăng nhập Admin hết hạn). Metadata phiên bản ĐƯỢC GIỮ NGUYÊN để tránh dữ liệu mồ côi — vui lòng kiểm tra và thử lại an toàn.`
        );
      }
      throw new Error(
        `Cloud Firestore Rules từ chối thao tác xóa vật lý phiên bản "${trimmedId}" (chưa có bản ghi hay metadata nào bị xóa). Nguyên nhân có thể do Rules chưa được Publish lên Firebase (còn allow delete: if false), phiên bản đang kích hoạt, hoặc tài khoản chưa đủ quyền Admin xác thực.`
      );
    }

    if (deletedRecordCount > 0) {
      const detail = mapFirestoreErrorMessage(error, `Gián đoạn tại batch ${currentBatchNumber}/${Math.max(1, totalBatches)}`);
      throw new Error(
        `Xóa phiên bản "${trimmedId}" bị gián đoạn sau khi đã xóa ${deletedRecordCount} bản ghi (${detail}). Metadata phiên bản ĐƯỢC GIỮ NGUYÊN để tránh dữ liệu mồ côi — bạn có thể bấm Xóa lại (retry) an toàn để xóa nốt các bản ghi còn lại.`
      );
    }

    throw new Error(mapFirestoreErrorMessage(error, `Xóa phiên bản "${trimmedId}" thất bại`));
  }
}

export interface PurgeDatasetVersionsResult {
  purgedKinds: DatasetKind[];
  deletedVersionsCount: number;
  deletedRecordsCount: number;
}

/**
 * Completely wipes all versions, active pointers, and dataset records for a given datasetKind
 * (or all 4 dataset kinds when `datasetKind` is omitted or `'all'`).
 * Also clears any remaining orphan records in `/dataset_records` for the purged kinds.
 */
export async function purgeAllDatasetVersionsSafely(params?: {
  datasetKind?: DatasetKind | 'all';
  onProgress?: (message: string) => void;
}): Promise<PurgeDatasetVersionsResult> {
  assertAuthenticatedAdmin();
  const targetKinds: DatasetKind[] =
    !params?.datasetKind || params.datasetKind === 'all'
      ? [...ALL_DATASET_KINDS]
      : [params.datasetKind];

  let deletedVersionsCount = 0;
  let deletedRecordsCount = 0;

  for (const kind of targetKinds) {
    params?.onProgress?.(`Đang kiểm tra và gỡ kích hoạt nhóm ${kind}...`);
    const activeRef = doc(db, FIRESTORE_COLLECTIONS.activeVersions, kind);
    const activeSnap = await getDocFromServer(activeRef);
    if (activeSnap.exists()) {
      await deleteDoc(activeRef);
    }

    // Fetch all version docs for this datasetKind
    const versionsSnap = await getDocsFromServer(
      query(
        collection(db, FIRESTORE_COLLECTIONS.datasetVersions),
        where('datasetKind', '==', kind),
        limit(200)
      )
    );

    for (const vDoc of versionsSnap.docs) {
      const vId = vDoc.id;
      params?.onProgress?.(`Đang xóa phiên bản ${vId} (${kind})...`);
      const res = await deleteDatasetVersionSafely({
        datasetKind: kind,
        versionId: vId,
        allowDeactivateIfNoFallback: true,
      });
      deletedVersionsCount += 1;
      deletedRecordsCount += res.deletedRecordCount;
    }

    // Clean up any remaining orphan records for this datasetKind in /dataset_records
    const orphanSnap = await getDocsFromServer(
      query(
        collection(db, FIRESTORE_COLLECTIONS.datasetRecords),
        where('datasetKind', '==', kind)
      )
    );
    if (!orphanSnap.empty) {
      const orphanIds = orphanSnap.docs
        .filter((d) => d.data().datasetKind === kind)
        .map((d) => d.id);
      const batches = chunkArray(orphanIds, FIRESTORE_WRITE_BATCH_CHUNK_SIZE);
      for (let i = 0; i < batches.length; i += 1) {
        params?.onProgress?.(
          `Đang dọn bản ghi tồn đọng nhóm ${kind} (batch ${i + 1}/${batches.length})...`
        );
        await defaultFirestoreVersionDeleteAdapter.deleteRecordBatch(batches[i]);
        deletedRecordsCount += batches[i].length;
      }
    }
  }

  return {
    purgedKinds: targetKinds,
    deletedVersionsCount,
    deletedRecordsCount,
  };
}

/**
 * Transitions an incomplete `staging` version to `aborted` (already allowed under current firestore.rules).
 */
export async function abortStagingDatasetVersion(versionId: string): Promise<void> {
  assertAuthenticatedAdmin();
  const trimmedId = versionId.trim();
  const ref = doc(db, FIRESTORE_COLLECTIONS.datasetVersions, trimmedId);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      throw new Error(`Không tìm thấy phiên bản "${trimmedId}".`);
    }
    if (snap.data().commitState !== 'staging') {
      throw new Error(
        `Chỉ có thể hủy (abort) phiên bản đang ở trạng thái staging. Phiên bản "${trimmedId}" hiện là "${String(snap.data().commitState)}".`
      );
    }
    await updateDoc(ref, {
      commitState: 'aborted',
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    throw new Error(mapFirestoreErrorMessage(error, `Hủy phiên bản staging "${trimmedId}" thất bại`));
  }
}



export async function createPdfReferenceDocument(
  pdf: Omit<PdfReferenceDocument, 'id' | 'uploadedAt'> & { id?: string }
): Promise<PdfReferenceDocument> {
  assertAuthenticatedAdmin();
  const id = sanitizeIdToken(pdf.id || `pdf_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, 'pdf', 80);
  const uploadedAt = new Date().toISOString();
  const fileName = nonEmptyOrFallback(pdf.fileName, `${id}.pdf`, 260);
  const documentTitle = nonEmptyOrFallback(pdf.documentTitle, fileName, 300);
  const effectiveDate = trimTo(pdf.effectiveDate, 64);
  const appendixNote = trimTo(pdf.appendixNote, 500);
  const fileSizeBytes = Math.max(0, Math.min(524288000, Math.floor(Number(pdf.fileSizeBytes) || 0)));
  const pageCount =
    pdf.pageCount !== null && Number.isInteger(pdf.pageCount) && pdf.pageCount >= 1 && pdf.pageCount <= 50000
      ? pdf.pageCount
      : null;

  try {
    await setDoc(doc(db, FIRESTORE_COLLECTIONS.pdfDocuments, id), {
      id,
      fileName,
      documentTitle,
      documentCategory: pdf.documentCategory,
      pageCount,
      effectiveDate,
      appendixNote,
      fileSizeBytes,
      uploadedAt,
      visibility: 'public',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    return {
      id,
      fileName,
      documentTitle,
      documentCategory: pdf.documentCategory,
      pageCount,
      effectiveDate,
      appendixNote,
      fileSizeBytes,
      uploadedAt,
    };
  } catch (error) {
    throw new Error(mapFirestoreErrorMessage(error, 'Lưu danh mục tài liệu PDF thất bại'));
  }
}

export async function deletePdfReferenceDocument(docId: string): Promise<void> {
  assertAuthenticatedAdmin();
  try {
    await deleteDoc(doc(db, FIRESTORE_COLLECTIONS.pdfDocuments, docId));
  } catch (error) {
    throw new Error(mapFirestoreErrorMessage(error, 'Xóa tài liệu PDF thất bại'));
  }
}
