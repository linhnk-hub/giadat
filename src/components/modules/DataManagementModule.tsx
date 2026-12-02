import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Database,
  Download,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  History,
  Layers,
  Link2,
  Loader2,
  MapPin,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { firestoreDatabaseId } from '../../firebase';
import {
  abortStagingDatasetVersion,
  addMarketSurveySourceUrl,
  ALL_DATASET_KINDS,
  buildActiveRegionVersionMap,
  createPdfReferenceDocument,
  deleteDatasetVersionSafely,
  deletePdfReferenceDocument,
  exportDatasetVersionBackupJson,
  fetchAdminOverview,
  fetchAdminVersionRecords,
  formatRegionalImportNotes,
  importAndStageDatasetVersion,
  MAX_RECORDS_PER_VERSION,
  normalizeMarketSurveyUrlInput,
  parseVersionMetadataDetails,
  purgeAllDatasetVersionsSafely,
  removeMarketSurveySourceUrl,
  restoreDatasetVersionByScope,
  type AdminOverviewSnapshot,
  type FirestoreDatasetVersionSummary,
  type ImportProgressUpdate,
  type ParsedVersionMetadataDetails,
} from '../../services/firestoreDatasetStore';
import type {
  DatasetKind,
  EcovisRecord,
  PdfReferenceDocument,
  StateLandPriceRecord,
} from '../../types/valuation';
import { formatCurrencyVnd, formatDateTimeVi } from '../../utils/formatters';
import { downloadJsonPayload } from '../../utils/importExport';
import {
  buildRegionalDatasetMergePlan,
  getRegionalConfig,
  parseRegionalExcelWorkbook,
  readRegionalExcelFileSheets,
  SUPPORTED_IMPORT_REGIONS,
  type RegionalMergePlan,
  type RegionalUpdateMode,
  type RegionalWorkbookParseResult,
  type SupportedRegionId,
} from '../../utils/regionalExcelImport';

const DATASET_KIND_OPTIONS: Array<{
  kind: DatasetKind;
  label: string;
  shortLabel: string;
  defaultSourceDoc: string;
}> = [
  {
    kind: 'state_price',
    label: 'Bảng giá đất Nhà nước (Khánh Hòa)',
    shortLabel: 'Giá Nhà nước',
    defaultSourceDoc: 'Nghị quyết 15/2025/NQ-HĐND tỉnh Khánh Hòa',
  },
  {
    kind: 'ecovis',
    label: 'Dữ liệu khảo sát ECOVIS',
    shortLabel: 'ECOVIS',
    defaultSourceDoc: 'Báo cáo khảo sát giá đất ECOVIS (187/2025/39/BC-E.AFA)',
  },
  {
    kind: 'market_survey',
    label: 'Khảo sát rao bán thị trường',
    shortLabel: 'Thị trường',
    defaultSourceDoc: 'Khảo sát tin rao bán tham khảo (không phải giá giao dịch)',
  },
  {
    kind: 'k_factor_rules',
    label: 'Bảng quy định Hệ số K',
    shortLabel: 'Hệ số K',
    defaultSourceDoc: 'Quy định hệ số điều chỉnh giá đất',
  },
];

function getKindLabel(kind: DatasetKind): string {
  return DATASET_KIND_OPTIONS.find((d) => d.kind === kind)?.shortLabel ?? kind;
}

/**
 * GATE 2.2.8 — TASK 7:
 * Pure UI-only helper that strips administrative unit prefixes (`Thành phố`, `Thị xã`, `Huyện`, `Xã`, `TP.`, `TX.`)
 * before known Khánh Hòa locality names in display labels and audit log sentences,
 * without mutating any stored Firestore data, version IDs, ActiveMap keys, or region keys.
 */
const SHORT_LOCALITY_PATTERNS: Array<{ pattern: RegExp; shortName: string }> = [
  { pattern: /\b(?:Thành phố|TP\.?)\s+Nha\s+Trang\b/gi, shortName: 'Nha Trang' },
  { pattern: /\b(?:Thành phố|TP\.?)\s+Cam\s+Ranh\b/gi, shortName: 'Cam Ranh' },
  { pattern: /\b(?:Thị xã|TX\.?|Huyện|Xã|Phường)\s+Ninh\s+Hòa\b/gi, shortName: 'Ninh Hòa' },
  { pattern: /\b(?:Huyện|Xã|Thị trấn)\s+Vạn\s+Ninh\b/gi, shortName: 'Vạn Ninh' },
  { pattern: /\b(?:Huyện|Xã|Thị trấn)\s+Diên\s+Khánh\b/gi, shortName: 'Diên Khánh' },
  { pattern: /\b(?:Huyện|Xã|Thị trấn)\s+Cam\s+Lâm\b/gi, shortName: 'Cam Lâm' },
  { pattern: /\b(?:Huyện|Xã|Thị trấn)\s+Khánh\s+Vĩnh\b/gi, shortName: 'Khánh Vĩnh' },
  { pattern: /\b(?:Huyện|Xã|Thị trấn)\s+Khánh\s+Sơn\b/gi, shortName: 'Khánh Sơn' },
];

export function formatShortLocalityText(text: string | null | undefined): string {
  if (!text) return '';
  let result = String(text);
  for (const { pattern, shortName } of SHORT_LOCALITY_PATTERNS) {
    result = result.replace(pattern, shortName);
  }
  return result;
}

export function formatShortLocalityLabel(label: string | null | undefined): string {
  if (!label) return '';
  const trimmed = String(label).trim();
  if (!trimmed || trimmed === 'Toàn tỉnh Khánh Hòa') return trimmed;
  const shortened = formatShortLocalityText(trimmed);
  if (shortened !== trimmed) return shortened;
  return trimmed.replace(/^(?:Thành phố|Thị xã|Huyện|Xã|Phường|Thị trấn|TP\.|TX\.)\s+/i, '').trim();
}

export interface CombinedLocalityVersionBundle {
  bundleId: string;
  regionId: SupportedRegionId | null;
  regionLabel: string;
  shortRegionLabel: string;
  effectiveDate: string;
  importedAt: string;
  sourceFileName: string;
  importedByEmail: string;
  isActive: boolean;
  commitState: FirestoreDatasetVersionSummary['commitState'];
  stateVersion: FirestoreDatasetVersionSummary | null;
  ecovisVersion: FirestoreDatasetVersionSummary | null;
  metaDetails: ParsedVersionMetadataDetails;
}

export interface LocalityVersionGroup {
  groupKey: string;
  regionId: SupportedRegionId | null;
  regionLabel: string;
  shortRegionLabel: string;
  bundles: CombinedLocalityVersionBundle[];
}

function parseTimestampMsSafe(isoString: string | null | undefined): number {
  if (!isoString) return 0;
  const ms = Date.parse(isoString);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Groups and merges `state_price` (Giá Nhà nước) and `ecovis` (ECOVIS) versions
 * together by each locality (`theo từng địa bàn`), pairing versions from the same
 * locality import batch into a single combined version entry instead of separating
 * them into a separate Giá Nhà nước table and a separate ECOVIS table.
 */
export function groupRegionalVersionsByLocality(
  stateVersions: readonly FirestoreDatasetVersionSummary[],
  ecovisVersions: readonly FirestoreDatasetVersionSummary[]
): LocalityVersionGroup[] {
  const byLocalityMap = new Map<
    string,
    {
      regionId: SupportedRegionId | null;
      regionLabel: string;
      shortRegionLabel: string;
      stateList: Array<{
        ver: FirestoreDatasetVersionSummary;
        meta: ParsedVersionMetadataDetails;
      }>;
      ecovisList: Array<{
        ver: FirestoreDatasetVersionSummary;
        meta: ParsedVersionMetadataDetails;
      }>;
    }
  >();

  const ensureGroup = (meta: ParsedVersionMetadataDetails) => {
    const key = meta.regionId ?? 'global';
    let group = byLocalityMap.get(key);
    if (!group) {
      const regionCfg = meta.regionId ? getRegionalConfig(meta.regionId) : null;
      const regionLabel = regionCfg?.displayLabel ?? meta.regionLabel ?? 'Toàn tỉnh Khánh Hòa';
      const shortRegionLabel =
        regionCfg?.shortName ?? formatShortLocalityLabel(regionLabel) ?? 'Toàn tỉnh Khánh Hòa';
      group = {
        regionId: meta.regionId,
        regionLabel,
        shortRegionLabel,
        stateList: [],
        ecovisList: [],
      };
      byLocalityMap.set(key, group);
    }
    return group;
  };

  for (const ver of stateVersions) {
    const meta = parseVersionMetadataDetails(ver);
    ensureGroup(meta).stateList.push({ ver, meta });
  }

  for (const ver of ecovisVersions) {
    const meta = parseVersionMetadataDetails(ver);
    ensureGroup(meta).ecovisList.push({ ver, meta });
  }

  const MAX_PAIR_DIFF_MS = 30 * 60 * 1000; // 30 minutes window for same import batch
  const groups: LocalityVersionGroup[] = [];

  const orderedKeys: string[] = [
    ...SUPPORTED_IMPORT_REGIONS.map((r) => r.id),
    'global',
  ];

  for (const key of orderedKeys) {
    const group = byLocalityMap.get(key);
    if (!group) continue;

    const usedEcovisIds = new Set<string>();
    const bundles: CombinedLocalityVersionBundle[] = [];

    for (const sItem of group.stateList) {
      const sv = sItem.ver;
      const svMs = parseTimestampMsSafe(sv.importedAt);
      let matchedEcovis: {
        ver: FirestoreDatasetVersionSummary;
        meta: ParsedVersionMetadataDetails;
      } | null = null;

      // Pass 1: Same commitState, effectiveDate, sourceFileName, and close importedAt timestamp
      let bestDiff = Number.POSITIVE_INFINITY;
      for (const eItem of group.ecovisList) {
        if (usedEcovisIds.has(eItem.ver.versionId)) continue;
        const ev = eItem.ver;
        if (sv.commitState !== ev.commitState) continue;
        const sameFile =
          (sv.sourceFileName || '').trim().toLowerCase() ===
          (ev.sourceFileName || '').trim().toLowerCase();
        const sameEffDate = (sv.effectiveDate || '').trim() === (ev.effectiveDate || '').trim();
        const diff = Math.abs(svMs - parseTimestampMsSafe(ev.importedAt));
        if (sameFile && sameEffDate && diff <= MAX_PAIR_DIFF_MS && diff < bestDiff) {
          bestDiff = diff;
          matchedEcovis = eItem;
        }
      }

      // Pass 2: Same commitState, isActive status, and effectiveDate within the same locality
      if (!matchedEcovis) {
        for (const eItem of group.ecovisList) {
          if (usedEcovisIds.has(eItem.ver.versionId)) continue;
          const ev = eItem.ver;
          if (
            sv.commitState === ev.commitState &&
            Boolean(sv.isActive) === Boolean(ev.isActive) &&
            (sv.effectiveDate || '').trim() === (ev.effectiveDate || '').trim()
          ) {
            matchedEcovis = eItem;
            break;
          }
        }
      }

      // Pass 3: Same commitState and isActive status within the same locality
      if (!matchedEcovis) {
        for (const eItem of group.ecovisList) {
          if (usedEcovisIds.has(eItem.ver.versionId)) continue;
          const ev = eItem.ver;
          if (
            sv.commitState === ev.commitState &&
            Boolean(sv.isActive) === Boolean(ev.isActive)
          ) {
            matchedEcovis = eItem;
            break;
          }
        }
      }

      if (matchedEcovis) {
        usedEcovisIds.add(matchedEcovis.ver.versionId);
      }

      const ev = matchedEcovis?.ver ?? null;
      const latestImportedAt =
        ev && parseTimestampMsSafe(ev.importedAt) > svMs ? ev.importedAt : sv.importedAt;

      bundles.push({
        bundleId: ev ? `${sv.versionId}__${ev.versionId}` : sv.versionId,
        regionId: group.regionId,
        regionLabel: group.regionLabel,
        shortRegionLabel: group.shortRegionLabel,
        effectiveDate: sv.effectiveDate || ev?.effectiveDate || '',
        importedAt: latestImportedAt,
        sourceFileName: sv.sourceFileName || ev?.sourceFileName || '',
        importedByEmail: sv.importedByEmail || ev?.importedByEmail || 'Admin',
        isActive: Boolean(sv.isActive || ev?.isActive),
        commitState: sv.commitState,
        stateVersion: sv,
        ecovisVersion: ev,
        metaDetails: sItem.meta,
      });
    }

    // Any remaining unmatched ECOVIS versions in this locality
    for (const eItem of group.ecovisList) {
      if (usedEcovisIds.has(eItem.ver.versionId)) continue;
      const ev = eItem.ver;
      bundles.push({
        bundleId: ev.versionId,
        regionId: group.regionId,
        regionLabel: group.regionLabel,
        shortRegionLabel: group.shortRegionLabel,
        effectiveDate: ev.effectiveDate || '',
        importedAt: ev.importedAt,
        sourceFileName: ev.sourceFileName || '',
        importedByEmail: ev.importedByEmail || 'Admin',
        isActive: Boolean(ev.isActive),
        commitState: ev.commitState,
        stateVersion: null,
        ecovisVersion: ev,
        metaDetails: eItem.meta,
      });
    }

    bundles.sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      return parseTimestampMsSafe(b.importedAt) - parseTimestampMsSafe(a.importedAt);
    });

    if (bundles.length > 0) {
      groups.push({
        groupKey: key,
        regionId: group.regionId,
        regionLabel: group.regionLabel,
        shortRegionLabel: group.shortRegionLabel,
        bundles,
      });
    }
  }

  return groups;
}

type ImportPanelTab = 'regional_excel' | 'single_dataset';

const DEACTIVATE_NO_FALLBACK_VALUE = '__DEACTIVATE_NO_FALLBACK__';

export const DataManagementModule: React.FC = () => {
  // Firestore Admin Overview State
  const [overview, setOverview] = useState<AdminOverviewSnapshot | null>(null);
  const [loadingOverview, setLoadingOverview] = useState(true);
  const [overviewError, setOverviewError] = useState<string | null>(null);

  // Import Mode Tab
  const [importTab, setImportTab] = useState<ImportPanelTab>('regional_excel');

  // === REGIONAL EXCEL IMPORT STATE (GATE 2.2.9 — TASKS 3–6) ===
  const [selectedRegionId, setSelectedRegionId] = useState<SupportedRegionId>('dien_khanh');
  const [regionalUpdateMode, setRegionalUpdateMode] =
    useState<RegionalUpdateMode>('replace_region');
  const [regionalEffectiveDate, setRegionalEffectiveDate] = useState(
    new Date().toISOString().slice(0, 10)
  );
  const [regionalCustomNotes, setRegionalCustomNotes] = useState('');
  const [regionalActivateNow, setRegionalActivateNow] = useState(true);
  const [includeRegionalState, setIncludeRegionalState] = useState(true);
  const [includeRegionalEcovis, setIncludeRegionalEcovis] = useState(true);

  const [parsingRegional, setParsingRegional] = useState(false);
  const [regionalParseError, setRegionalParseError] = useState<string | null>(null);
  const [regionalParsed, setRegionalParsed] = useState<RegionalWorkbookParseResult | null>(null);
  const [regionalExistingState, setRegionalExistingState] = useState<StateLandPriceRecord[]>([]);
  const [regionalExistingEcovis, setRegionalExistingEcovis] = useState<EcovisRecord[]>([]);
  const [committingRegional, setCommittingRegional] = useState(false);
  const [regionalProgressLabel, setRegionalProgressLabel] = useState<string | null>(null);

  // Staging Upload / Progress State
  const [progress, setProgress] = useState<ImportProgressUpdate | null>(null);
  const [actionBanner, setActionBanner] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  // Version action busy tracking & Delete Confirmation Modal (TASK 1)
  const [busyVersionId, setBusyVersionId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<FirestoreDatasetVersionSummary | null>(null);
  const [deleteBundleTarget, setDeleteBundleTarget] =
    useState<CombinedLocalityVersionBundle | null>(null);
  const [deleteFallbackVersionId, setDeleteFallbackVersionId] = useState<string>('');
  const [deleteEcovisFallbackVersionId, setDeleteEcovisFallbackVersionId] = useState<string>('');
  const [deletingVersion, setDeletingVersion] = useState(false);

  // Purge all versions state
  const [purgeTargetKind, setPurgeTargetKind] = useState<DatasetKind | 'all' | null>(null);
  const [purgingAll, setPurgingAll] = useState(false);
  const [purgeProgressMsg, setPurgeProgressMsg] = useState<string | null>(null);

  // PDF Archive Form State
  const [pdfTitle, setPdfTitle] = useState('');
  const [pdfFileName, setPdfFileName] = useState('');
  const [pdfCategory, setPdfCategory] =
    useState<PdfReferenceDocument['documentCategory']>('bang_gia_nha_nuoc');
  const [pdfEffectiveDate, setPdfEffectiveDate] = useState('');
  const [pdfPageCount, setPdfPageCount] = useState('');
  const [pdfAppendixNote, setPdfAppendixNote] = useState('');
  const [pdfFileSizeBytes, setPdfFileSizeBytes] = useState(0);
  const [savingPdf, setSavingPdf] = useState(false);

  // Market Survey Source Website URLs State (persisted in dataset_categories/market_survey)
  const [savedMarketSourceUrls, setSavedMarketSourceUrls] = useState<string[]>([]);
  const [marketSourceUrlInput, setMarketSourceUrlInput] = useState('');
  const [savingMarketUrl, setSavingMarketUrl] = useState(false);
  const [removingMarketUrl, setRemovingMarketUrl] = useState<string | null>(null);
  const [marketUrlFeedback, setMarketUrlFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  const loadOverview = useCallback(async () => {
    setLoadingOverview(true);
    setOverviewError(null);
    try {
      const data = await fetchAdminOverview();
      setOverview(data);
      setSavedMarketSourceUrls(data.marketSurveySourceUrls ?? []);
    } catch (err) {
      setOverviewError(
        err instanceof Error
          ? err.message
          : 'Không thể tải danh sách phiên bản từ Cloud Firestore.'
      );
    } finally {
      setLoadingOverview(false);
    }
  }, []);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  // Compute live merge plans whenever parsed workbook, existing active data, or update mode changes
  const regionalStateMergePlan: RegionalMergePlan<StateLandPriceRecord> | null = useMemo(() => {
    if (!regionalParsed || !regionalParsed.canProceedToMerge) return null;
    if (regionalParsed.statePrice.validRecords.length === 0) return null;
    return buildRegionalDatasetMergePlan<StateLandPriceRecord>({
      datasetKind: 'state_price',
      regionId: regionalParsed.selectedRegion.id,
      mode: regionalUpdateMode,
      existingRecords: regionalExistingState,
      incomingRecords: regionalParsed.statePrice.validRecords,
    });
  }, [regionalParsed, regionalExistingState, regionalUpdateMode]);

  const regionalEcovisMergePlan: RegionalMergePlan<EcovisRecord> | null = useMemo(() => {
    if (!regionalParsed || !regionalParsed.canProceedToMerge) return null;
    if (regionalParsed.ecovis.validRecords.length === 0) return null;
    return buildRegionalDatasetMergePlan<EcovisRecord>({
      datasetKind: 'ecovis',
      regionId: regionalParsed.selectedRegion.id,
      mode: regionalUpdateMode,
      existingRecords: regionalExistingEcovis,
      incomingRecords: regionalParsed.ecovis.validRecords,
    });
  }, [regionalParsed, regionalExistingEcovis, regionalUpdateMode]);

  const localityVersionGroups = useMemo(() => {
    return groupRegionalVersionsByLocality(
      overview?.versions.state_price ?? [],
      overview?.versions.ecovis ?? []
    );
  }, [overview]);

  const handleSelectRegion = (regionId: SupportedRegionId) => {
    setSelectedRegionId(regionId);
    setRegionalParsed(null);
    setRegionalParseError(null);
    setProgress(null);
    setRegionalProgressLabel(null);
  };

  const handleRegionalExcelUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;

    setParsingRegional(true);
    setRegionalParseError(null);
    setRegionalParsed(null);
    setProgress(null);
    setRegionalProgressLabel(null);
    setActionBanner(null);

    try {
      const sheets = await readRegionalExcelFileSheets(file);
      const parsed = parseRegionalExcelWorkbook(sheets, file.name, selectedRegionId, {
        effectiveDate: regionalEffectiveDate,
      });

      // Load ALL existing active records for state_price & ecovis so merge preserves every other region 100%
      const activeStateId = overview?.activePointers.state_price?.activeVersionId ?? '';
      const activeEcovisId = overview?.activePointers.ecovis?.activeVersionId ?? '';

      const [existingStateRaw, existingEcovisRaw] = await Promise.all([
        activeStateId ? fetchAdminVersionRecords('state_price', activeStateId) : Promise.resolve([]),
        activeEcovisId ? fetchAdminVersionRecords('ecovis', activeEcovisId) : Promise.resolve([]),
      ]);

      setRegionalExistingState(existingStateRaw as StateLandPriceRecord[]);
      setRegionalExistingEcovis(existingEcovisRaw as EcovisRecord[]);
      setRegionalParsed(parsed);
      setIncludeRegionalState(parsed.statePrice.validRecords.length > 0);
      setIncludeRegionalEcovis(parsed.ecovis.validRecords.length > 0);
    } catch (err) {
      setRegionalParseError(
        err instanceof Error
          ? err.message
          : 'Không thể phân tích tệp Excel theo địa bàn. Vui lòng kiểm tra định dạng tệp .xlsx.'
      );
    } finally {
      setParsingRegional(false);
    }
  };

  const handleCommitRegionalImport = async () => {
    if (!regionalParsed || !regionalParsed.canProceedToMerge) return;

    const shouldImportState = includeRegionalState && regionalStateMergePlan !== null;
    const shouldImportEcovis = includeRegionalEcovis && regionalEcovisMergePlan !== null;
    if (!shouldImportState && !shouldImportEcovis) {
      setActionBanner({
        type: 'error',
        message: 'Vui lòng chọn ít nhất một nhóm dữ liệu (Giá Nhà nước hoặc ECOVIS) để nạp.',
      });
      return;
    }

    if (shouldImportState && regionalStateMergePlan!.finalRecords.length > MAX_RECORDS_PER_VERSION) {
      setActionBanner({
        type: 'error',
        message: `Tổng số bản ghi Giá Nhà nước sau gộp (${regionalStateMergePlan!.finalRecords.length}) vượt giới hạn ${MAX_RECORDS_PER_VERSION.toLocaleString('vi-VN')} bản ghi/phiên bản.`,
      });
      return;
    }
    if (shouldImportEcovis && regionalEcovisMergePlan!.finalRecords.length > MAX_RECORDS_PER_VERSION) {
      setActionBanner({
        type: 'error',
        message: `Tổng số bản ghi ECOVIS sau gộp (${regionalEcovisMergePlan!.finalRecords.length}) vượt giới hạn ${MAX_RECORDS_PER_VERSION.toLocaleString('vi-VN')} bản ghi/phiên bản.`,
      });
      return;
    }

    setCommittingRegional(true);
    setActionBanner(null);
    setProgress(null);

    const regionCfg = regionalParsed.selectedRegion;
    const modeLabel =
      regionalUpdateMode === 'replace_region' ? 'Thay thế địa bàn' : 'Bổ sung & cập nhật';
    const effDate = regionalEffectiveDate.trim() || new Date().toISOString().slice(0, 10);
    const completedMessages: string[] = [];

    try {
      if (shouldImportState && regionalStateMergePlan) {
        setRegionalProgressLabel(
          `Đang nạp Bảng giá đất Nhà nước — ${regionCfg.displayLabel} (${regionalStateMergePlan.finalRecords.length.toLocaleString('vi-VN')} tổng bản ghi)...`
        );
        const existingStateActiveMap = buildActiveRegionVersionMap(
          overview?.versions.state_price ?? []
        );
        delete existingStateActiveMap[regionCfg.id];
        const stateNotes = formatRegionalImportNotes(
          {
            regionLabel: regionCfg.displayLabel,
            modeLabel,
            newCount: regionalStateMergePlan.newCount,
            updatedCount: regionalStateMergePlan.updatedCount,
            unchangedCount: regionalStateMergePlan.unchangedCount,
            preservedOtherRegionsCount: regionalStateMergePlan.otherRegionsPreservedCount,
            stateCount: regionalParsed.statePrice.validRecords.length,
            ecovisCount: regionalParsed.ecovis.validRecords.length,
            activeRegionVersionMap: existingStateActiveMap,
          },
          regionalCustomNotes
        );
        const stateRes = await importAndStageDatasetVersion(
          {
            datasetKind: 'state_price',
            versionLabel: `Giá Nhà nước · ${regionCfg.shortName} (${effDate})`,
            sourceDocumentName: 'Nghị quyết 15/2025/NQ-HĐND tỉnh Khánh Hòa',
            sourceFileName: regionalParsed.fileName,
            effectiveDate: effDate,
            notes: stateNotes,
            records: regionalStateMergePlan.finalRecords,
            activate: regionalActivateNow,
          },
          (update) => setProgress(update)
        );
        completedMessages.push(
          `Giá Nhà nước: ${stateRes.versionId} (${stateRes.rowCount.toLocaleString('vi-VN')} tổng dòng: +${regionalStateMergePlan.newCount} mới, ${regionalStateMergePlan.updatedCount} cập nhật, giữ nguyên ${regionalStateMergePlan.otherRegionsPreservedCount} dòng địa bàn khác)`
        );
      }

      if (shouldImportEcovis && regionalEcovisMergePlan) {
        setRegionalProgressLabel(
          `Đang nạp Dữ liệu khảo sát ECOVIS — ${regionCfg.displayLabel} (${regionalEcovisMergePlan.finalRecords.length.toLocaleString('vi-VN')} tổng bản ghi)...`
        );
        const existingEcovisActiveMap = buildActiveRegionVersionMap(
          overview?.versions.ecovis ?? []
        );
        delete existingEcovisActiveMap[regionCfg.id];
        const ecovisNotes = formatRegionalImportNotes(
          {
            regionLabel: regionCfg.displayLabel,
            modeLabel,
            newCount: regionalEcovisMergePlan.newCount,
            updatedCount: regionalEcovisMergePlan.updatedCount,
            unchangedCount: regionalEcovisMergePlan.unchangedCount,
            preservedOtherRegionsCount: regionalEcovisMergePlan.otherRegionsPreservedCount,
            stateCount: regionalParsed.statePrice.validRecords.length,
            ecovisCount: regionalParsed.ecovis.validRecords.length,
            activeRegionVersionMap: existingEcovisActiveMap,
          },
          regionalCustomNotes
        );
        const ecovisRes = await importAndStageDatasetVersion(
          {
            datasetKind: 'ecovis',
            versionLabel: `ECOVIS · ${regionCfg.shortName} (${effDate})`,
            sourceDocumentName: 'Báo cáo khảo sát giá đất ECOVIS (187/2025/39/BC-E.AFA)',
            sourceFileName: regionalParsed.fileName,
            effectiveDate: effDate,
            notes: ecovisNotes,
            records: regionalEcovisMergePlan.finalRecords,
            activate: regionalActivateNow,
          },
          (update) => setProgress(update)
        );
        completedMessages.push(
          `ECOVIS: ${ecovisRes.versionId} (${ecovisRes.rowCount.toLocaleString('vi-VN')} tổng dòng: +${regionalEcovisMergePlan.newCount} mới, ${regionalEcovisMergePlan.updatedCount} cập nhật, giữ nguyên ${regionalEcovisMergePlan.otherRegionsPreservedCount} dòng địa bàn khác)`
        );
      }

      setActionBanner({
        type: 'success',
        message: `Hoàn tất import dữ liệu ${regionCfg.shortName} từ tệp "${regionalParsed.fileName}". ${completedMessages.join(' | ')}.`,
      });
      setRegionalParsed(null);
      setRegionalCustomNotes('');
      setRegionalProgressLabel(null);
      await loadOverview();
    } catch (err) {
      setActionBanner({
        type: 'error',
        message:
          err instanceof Error
            ? err.message
            : 'Nạp dữ liệu theo địa bàn vào Cloud Firestore thất bại.',
      });
    } finally {
      setCommittingRegional(false);
    }
  };

  // === VERSION MANAGEMENT & SAFE DELETION HANDLERS (TASK 1 & COMBINED LOCALITY BUNDLES) ===
  const handleActivateOrRollback = async (
    ver: FirestoreDatasetVersionSummary,
    action: 'activate' | 'rollback'
  ) => {
    setBusyVersionId(ver.versionId);
    setActionBanner(null);
    try {
      const res = await restoreDatasetVersionByScope({
        datasetKind: ver.datasetKind,
        targetVersionId: ver.versionId,
        action,
      });
      setActionBanner({
        type: 'success',
        message:
          res.mode === 'locality_isolated_merge'
            ? `Đã khôi phục phiên bản ${res.restoredVersionId} cho địa bàn ${res.regionLabel} (${getKindLabel(ver.datasetKind)} · ${res.restoredLocalityRecordCount.toLocaleString('vi-VN')} dòng địa bàn, bảo toàn nguyên vẹn ${res.preservedOtherLocalitiesRecordCount.toLocaleString('vi-VN')} dòng của các địa bàn khác · mã kiểm toán ${res.eventId}).`
            : action === 'rollback'
            ? `Đã khôi phục phiên bản ${res.restoredVersionId} cho phạm vi ${res.regionLabel} — nhóm ${getKindLabel(ver.datasetKind)} (mã kiểm toán ${res.eventId}).`
            : `Đã kích hoạt phiên bản ${res.restoredVersionId} cho phạm vi ${res.regionLabel} — nhóm ${getKindLabel(ver.datasetKind)}.`,
      });
      await loadOverview();
    } catch (err) {
      setActionBanner({
        type: 'error',
        message:
          err instanceof Error ? err.message : 'Chuyển đổi phiên bản dữ liệu thất bại.',
      });
    } finally {
      setBusyVersionId(null);
    }
  };

  const handleActivateOrRollbackBundle = async (bundle: CombinedLocalityVersionBundle) => {
    setBusyVersionId(bundle.bundleId);
    setActionBanner(null);
    const messages: string[] = [];
    try {
      if (
        bundle.stateVersion &&
        bundle.stateVersion.commitState === 'committed' &&
        !bundle.stateVersion.isActive
      ) {
        const action = overview?.activePointers.state_price ? 'rollback' : 'activate';
        const res = await restoreDatasetVersionByScope({
          datasetKind: 'state_price',
          targetVersionId: bundle.stateVersion.versionId,
          action,
        });
        messages.push(
          `Giá Nhà nước (${res.restoredVersionId}: ${res.restoredLocalityRecordCount.toLocaleString('vi-VN')} dòng địa bàn)`
        );
      }

      if (
        bundle.ecovisVersion &&
        bundle.ecovisVersion.commitState === 'committed' &&
        !bundle.ecovisVersion.isActive
      ) {
        const action = overview?.activePointers.ecovis ? 'rollback' : 'activate';
        const res = await restoreDatasetVersionByScope({
          datasetKind: 'ecovis',
          targetVersionId: bundle.ecovisVersion.versionId,
          action,
        });
        messages.push(
          `ECOVIS (${res.restoredVersionId}: ${res.restoredLocalityRecordCount.toLocaleString('vi-VN')} dòng địa bàn)`
        );
      }

      setActionBanner({
        type: 'success',
        message: `Đã khôi phục/kích hoạt đồng bộ phiên bản địa bàn ${bundle.shortRegionLabel}: ${messages.join(' + ')}.`,
      });
      await loadOverview();
    } catch (err) {
      setActionBanner({
        type: 'error',
        message:
          err instanceof Error
            ? err.message
            : `Chuyển đổi phiên bản địa bàn ${bundle.shortRegionLabel} thất bại.`,
      });
    } finally {
      setBusyVersionId(null);
    }
  };

  const handleAbortStaging = async (ver: FirestoreDatasetVersionSummary) => {
    setBusyVersionId(ver.versionId);
    setActionBanner(null);
    try {
      await abortStagingDatasetVersion(ver.versionId);
      setActionBanner({
        type: 'success',
        message: `Đã chuyển phiên bản staging "${ver.versionLabel}" (${ver.versionId}) sang trạng thái đã hủy (aborted).`,
      });
      await loadOverview();
    } catch (err) {
      setActionBanner({
        type: 'error',
        message: err instanceof Error ? err.message : 'Hủy phiên bản staging thất bại.',
      });
    } finally {
      setBusyVersionId(null);
    }
  };

  const handleAbortStagingBundle = async (bundle: CombinedLocalityVersionBundle) => {
    setBusyVersionId(bundle.bundleId);
    setActionBanner(null);
    try {
      if (bundle.stateVersion?.commitState === 'staging') {
        await abortStagingDatasetVersion(bundle.stateVersion.versionId);
      }
      if (bundle.ecovisVersion?.commitState === 'staging') {
        await abortStagingDatasetVersion(bundle.ecovisVersion.versionId);
      }
      setActionBanner({
        type: 'success',
        message: `Đã hủy phiên bản staging của địa bàn ${bundle.shortRegionLabel}.`,
      });
      await loadOverview();
    } catch (err) {
      setActionBanner({
        type: 'error',
        message: err instanceof Error ? err.message : 'Hủy phiên bản staging thất bại.',
      });
    } finally {
      setBusyVersionId(null);
    }
  };

  const isVersionPhysicalPointer = (ver: FirestoreDatasetVersionSummary | null): boolean => {
    if (!ver) return false;
    if (typeof ver.isPointerActive === 'boolean') return ver.isPointerActive;
    return overview?.activePointers[ver.datasetKind]?.activeVersionId === ver.versionId;
  };

  const openDeleteConfirmation = (ver: FirestoreDatasetVersionSummary) => {
    const alternativeCommitted = (overview?.versions[ver.datasetKind] ?? []).filter(
      (candidate) =>
        candidate.versionId !== ver.versionId && candidate.commitState === 'committed'
    );
    const requiresFallback = isVersionPhysicalPointer(ver);
    setDeleteFallbackVersionId(
      requiresFallback
        ? alternativeCommitted[0]?.versionId ?? DEACTIVATE_NO_FALLBACK_VALUE
        : ''
    );
    setDeleteBundleTarget(null);
    setDeleteTarget(ver);
  };

  const openDeleteBundleConfirmation = (bundle: CombinedLocalityVersionBundle) => {
    if (bundle.stateVersion && !bundle.ecovisVersion) {
      openDeleteConfirmation(bundle.stateVersion);
      return;
    }
    if (bundle.ecovisVersion && !bundle.stateVersion) {
      openDeleteConfirmation(bundle.ecovisVersion);
      return;
    }

    const sv = bundle.stateVersion;
    const ev = bundle.ecovisVersion;
    const stateAlternatives = sv
      ? (overview?.versions.state_price ?? []).filter(
          (c) => c.versionId !== sv.versionId && c.commitState === 'committed'
        )
      : [];
    const ecovisAlternatives = ev
      ? (overview?.versions.ecovis ?? []).filter(
          (c) => c.versionId !== ev.versionId && c.commitState === 'committed'
        )
      : [];

    const stateNeedsFallback = isVersionPhysicalPointer(sv);
    const ecovisNeedsFallback = isVersionPhysicalPointer(ev);

    setDeleteFallbackVersionId(
      stateNeedsFallback
        ? stateAlternatives[0]?.versionId ?? DEACTIVATE_NO_FALLBACK_VALUE
        : ''
    );
    setDeleteEcovisFallbackVersionId(
      ecovisNeedsFallback
        ? ecovisAlternatives[0]?.versionId ?? DEACTIVATE_NO_FALLBACK_VALUE
        : ''
    );
    setDeleteTarget(null);
    setDeleteBundleTarget(bundle);
  };

  const closeDeleteConfirmation = () => {
    if (deletingVersion) return;
    setDeleteTarget(null);
    setDeleteBundleTarget(null);
    setDeleteFallbackVersionId('');
    setDeleteEcovisFallbackVersionId('');
  };

  const handleConfirmDeleteVersion = async () => {
    if (!deleteTarget && !deleteBundleTarget) return;
    setDeletingVersion(true);
    setActionBanner(null);

    if (deleteBundleTarget) {
      setBusyVersionId(deleteBundleTarget.bundleId);
      try {
        const deletedParts: string[] = [];
        let totalDeletedRecords = 0;

        if (deleteBundleTarget.stateVersion) {
          const sv = deleteBundleTarget.stateVersion;
          const requiresFallback = isVersionPhysicalPointer(sv);
          const shouldDeactivateWithoutFallback =
            requiresFallback &&
            (!deleteFallbackVersionId || deleteFallbackVersionId === DEACTIVATE_NO_FALLBACK_VALUE);
          const res = await deleteDatasetVersionSafely({
            datasetKind: 'state_price',
            versionId: sv.versionId,
            fallbackVersionId:
              requiresFallback && !shouldDeactivateWithoutFallback ? deleteFallbackVersionId : null,
            allowDeactivateIfNoFallback: shouldDeactivateWithoutFallback,
          });
          totalDeletedRecords += res.deletedRecordCount;
          deletedParts.push(
            `Giá Nhà nước (${sv.versionId}: ${res.deletedRecordCount.toLocaleString('vi-VN')} dòng)`
          );
        }

        if (deleteBundleTarget.ecovisVersion) {
          const ev = deleteBundleTarget.ecovisVersion;
          const requiresFallback = isVersionPhysicalPointer(ev);
          const shouldDeactivateWithoutFallback =
            requiresFallback &&
            (!deleteEcovisFallbackVersionId ||
              deleteEcovisFallbackVersionId === DEACTIVATE_NO_FALLBACK_VALUE);
          const res = await deleteDatasetVersionSafely({
            datasetKind: 'ecovis',
            versionId: ev.versionId,
            fallbackVersionId:
              requiresFallback && !shouldDeactivateWithoutFallback
                ? deleteEcovisFallbackVersionId
                : null,
            allowDeactivateIfNoFallback: shouldDeactivateWithoutFallback,
          });
          totalDeletedRecords += res.deletedRecordCount;
          deletedParts.push(
            `ECOVIS (${ev.versionId}: ${res.deletedRecordCount.toLocaleString('vi-VN')} dòng)`
          );
        }

        setActionBanner({
          type: 'success',
          message: `Đã xóa hoàn toàn dữ liệu phiên bản địa bàn ${deleteBundleTarget.shortRegionLabel}: ${deletedParts.join(' + ')} (tổng cộng ${totalDeletedRecords.toLocaleString('vi-VN')} bản ghi).`,
        });
        setDeleteBundleTarget(null);
        setDeleteFallbackVersionId('');
        setDeleteEcovisFallbackVersionId('');
        setRegionalParsed(null);
        setRegionalExistingState([]);
        setRegionalExistingEcovis([]);
        await loadOverview();
      } catch (err) {
        setActionBanner({
          type: 'error',
          message:
            err instanceof Error
              ? err.message
              : `Không thể xóa phiên bản địa bàn ${deleteBundleTarget.shortRegionLabel}.`,
        });
        setDeleteBundleTarget(null);
        setDeleteFallbackVersionId('');
        setDeleteEcovisFallbackVersionId('');
      } finally {
        setDeletingVersion(false);
        setBusyVersionId(null);
      }
      return;
    }

    if (!deleteTarget) return;
    setBusyVersionId(deleteTarget.versionId);
    try {
      const requiresFallback = isVersionPhysicalPointer(deleteTarget);
      const shouldDeactivateWithoutFallback =
        requiresFallback &&
        (!deleteFallbackVersionId || deleteFallbackVersionId === DEACTIVATE_NO_FALLBACK_VALUE);
      const res = await deleteDatasetVersionSafely({
        datasetKind: deleteTarget.datasetKind,
        versionId: deleteTarget.versionId,
        fallbackVersionId:
          requiresFallback && !shouldDeactivateWithoutFallback ? deleteFallbackVersionId : null,
        allowDeactivateIfNoFallback: shouldDeactivateWithoutFallback,
      });

      setActionBanner({
        type: 'success',
        message: res.switchedActiveToVersionId
          ? `Đã chuyển dữ liệu hiện hành sang phiên bản ${res.switchedActiveToVersionId} và xóa hoàn toàn phiên bản "${deleteTarget.versionLabel}" (${res.deletedRecordCount.toLocaleString('vi-VN')} bản ghi).`
          : res.deactivatedActivePointer
          ? `Đã gỡ kích hoạt nhóm ${getKindLabel(deleteTarget.datasetKind)} và xóa sạch phiên bản "${deleteTarget.versionLabel}" (${res.versionId}) cùng ${res.deletedRecordCount.toLocaleString('vi-VN')} bản ghi dữ liệu.`
          : `Đã xóa hoàn toàn phiên bản "${deleteTarget.versionLabel}" (${res.versionId}) cùng ${res.deletedRecordCount.toLocaleString('vi-VN')} bản ghi dữ liệu liên quan.`,
      });
      setDeleteTarget(null);
      setDeleteFallbackVersionId('');
      setRegionalParsed(null);
      setRegionalExistingState([]);
      setRegionalExistingEcovis([]);
      await loadOverview();
    } catch (err) {
      setActionBanner({
        type: 'error',
        message:
          err instanceof Error
            ? err.message
            : `Không thể xóa phiên bản "${deleteTarget.versionId}".`,
      });
      setDeleteTarget(null);
      setDeleteFallbackVersionId('');
    } finally {
      setDeletingVersion(false);
      setBusyVersionId(null);
    }
  };

  const handleConfirmPurgeVersions = async () => {
    if (!purgeTargetKind) return;
    setPurgingAll(true);
    setPurgeProgressMsg('Đang khởi tạo tiến trình xóa sạch dữ liệu phiên bản...');
    setActionBanner(null);
    try {
      const res = await purgeAllDatasetVersionsSafely({
        datasetKind: purgeTargetKind,
        onProgress: (msg) => setPurgeProgressMsg(msg),
      });
      const scopeLabel =
        purgeTargetKind === 'all'
          ? 'tất cả các nhóm dữ liệu'
          : `nhóm ${getKindLabel(purgeTargetKind)}`;
      setActionBanner({
        type: 'success',
        message: `Đã xóa sạch dữ liệu phiên bản của ${scopeLabel} (${res.deletedVersionsCount} phiên bản, ${res.deletedRecordsCount.toLocaleString('vi-VN')} bản ghi đã xóa). Hệ thống hiện trống hoàn toàn và sẵn sàng nạp dữ liệu mới.`,
      });
      setPurgeTargetKind(null);
      setPurgeProgressMsg(null);
      setRegionalParsed(null);
      setRegionalExistingState([]);
      setRegionalExistingEcovis([]);
      await loadOverview();
    } catch (err) {
      setActionBanner({
        type: 'error',
        message:
          err instanceof Error
            ? err.message
            : 'Xóa sạch dữ liệu phiên bản thất bại.',
      });
      setPurgeTargetKind(null);
      setPurgeProgressMsg(null);
    } finally {
      setPurgingAll(false);
    }
  };

  const handleExportJsonBackup = async (ver: FirestoreDatasetVersionSummary) => {
    setBusyVersionId(ver.versionId);
    setActionBanner(null);
    try {
      const backup = await exportDatasetVersionBackupJson(ver.datasetKind, ver.versionId);
      downloadJsonPayload(`backup_${ver.datasetKind}_${ver.versionId}.json`, backup);
      setActionBanner({
        type: 'success',
        message: `Đã xuất bản sao lưu JSON (${backup.records.length.toLocaleString('vi-VN')} bản ghi) cho phiên bản ${ver.versionId}.`,
      });
    } catch (err) {
      setActionBanner({
        type: 'error',
        message:
          err instanceof Error ? err.message : 'Xuất bản sao lưu JSON thất bại.',
      });
    } finally {
      setBusyVersionId(null);
    }
  };

  const handleExportJsonBackupBundle = async (bundle: CombinedLocalityVersionBundle) => {
    if (bundle.stateVersion && !bundle.ecovisVersion) {
      await handleExportJsonBackup(bundle.stateVersion);
      return;
    }
    if (bundle.ecovisVersion && !bundle.stateVersion) {
      await handleExportJsonBackup(bundle.ecovisVersion);
      return;
    }
    if (!bundle.stateVersion || !bundle.ecovisVersion) return;

    setBusyVersionId(bundle.bundleId);
    setActionBanner(null);
    try {
      const [stateBackup, ecovisBackup] = await Promise.all([
        exportDatasetVersionBackupJson('state_price', bundle.stateVersion.versionId),
        exportDatasetVersionBackupJson('ecovis', bundle.ecovisVersion.versionId),
      ]);
      const combinedPayload = {
        exportedAt: new Date().toISOString(),
        regionId: bundle.regionId,
        regionLabel: bundle.regionLabel,
        effectiveDate: bundle.effectiveDate,
        state_price: stateBackup,
        ecovis: ecovisBackup,
      };
      const regionSlug = bundle.regionId ?? 'khanh_hoa';
      downloadJsonPayload(
        `backup_${regionSlug}_${bundle.effectiveDate || 'all'}.json`,
        combinedPayload
      );
      setActionBanner({
        type: 'success',
        message: `Đã xuất bản sao lưu JSON gộp của địa bàn ${bundle.shortRegionLabel} (Giá Nhà nước: ${stateBackup.records.length.toLocaleString('vi-VN')} dòng · ECOVIS: ${ecovisBackup.records.length.toLocaleString('vi-VN')} dòng).`,
      });
    } catch (err) {
      setActionBanner({
        type: 'error',
        message:
          err instanceof Error ? err.message : 'Xuất bản sao lưu JSON theo địa bàn thất bại.',
      });
    } finally {
      setBusyVersionId(null);
    }
  };

  // === PDF ARCHIVE HANDLERS ===
  const handlePdfFilePick = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    setPdfFileName(file.name);
    setPdfFileSizeBytes(file.size);
    if (!pdfTitle.trim()) {
      setPdfTitle(file.name.replace(/\.pdf$/i, ''));
    }
  };

  const handleSavePdfMetadata = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pdfTitle.trim() || !pdfFileName.trim()) return;
    setSavingPdf(true);
    setActionBanner(null);
    try {
      const parsedPages = pdfPageCount.trim() ? Number(pdfPageCount.trim()) : null;
      await createPdfReferenceDocument({
        fileName: pdfFileName.trim(),
        documentTitle: pdfTitle.trim(),
        documentCategory: pdfCategory,
        pageCount:
          parsedPages !== null && Number.isInteger(parsedPages) && parsedPages > 0
            ? parsedPages
            : null,
        effectiveDate: pdfEffectiveDate.trim(),
        appendixNote: pdfAppendixNote.trim(),
        fileSizeBytes: pdfFileSizeBytes,
      });
      setPdfTitle('');
      setPdfFileName('');
      setPdfEffectiveDate('');
      setPdfPageCount('');
      setPdfAppendixNote('');
      setPdfFileSizeBytes(0);
      setActionBanner({
        type: 'success',
        message: 'Đã lưu thông tin tài liệu PDF nguồn vào Cloud Firestore.',
      });
      await loadOverview();
    } catch (err) {
      setActionBanner({
        type: 'error',
        message: err instanceof Error ? err.message : 'Lưu tài liệu PDF thất bại.',
      });
    } finally {
      setSavingPdf(false);
    }
  };

  const handleDeletePdf = async (docId: string) => {
    setActionBanner(null);
    try {
      await deletePdfReferenceDocument(docId);
      setActionBanner({
        type: 'success',
        message: `Đã xóa mục tài liệu PDF (${docId}) khỏi danh mục.`,
      });
      await loadOverview();
    } catch (err) {
      setActionBanner({
        type: 'error',
        message: err instanceof Error ? err.message : 'Xóa tài liệu PDF thất bại.',
      });
    }
  };

  // === MARKET SURVEY SOURCE URL HANDLERS ===
  const handleSaveMarketSourceUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    setMarketUrlFeedback(null);
    setActionBanner(null);

    const trimmed = marketSourceUrlInput.trim();
    if (!trimmed) {
      setMarketUrlFeedback({
        type: 'error',
        message:
          'Vui lòng nhập đường dẫn website nguồn trước khi bấm "Lưu đường dẫn nguồn".',
      });
      return;
    }

    const previewNormalized = normalizeMarketSurveyUrlInput(trimmed);
    if (!previewNormalized) {
      setMarketUrlFeedback({
        type: 'error',
        message:
          'Đường dẫn website nguồn không hợp lệ. Vui lòng nhập địa chỉ hợp lệ (ví dụ: https://www.facebook.com/groups/... hoặc batdongsan.com.vn).',
      });
      return;
    }

    setSavingMarketUrl(true);
    try {
      const result = await addMarketSurveySourceUrl(previewNormalized);
      setSavedMarketSourceUrls(result.urls);
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              marketSurveySourceUrls: result.urls,
              marketSurveySourceUrl: result.urls[0] ?? null,
            }
          : prev
      );
      setMarketSourceUrlInput('');
      const msg = result.alreadyExisted
        ? `Đường dẫn này đã có sẵn trong danh sách đã lưu (${result.addedUrl}).`
        : `Đã lưu đường dẫn nguồn mới (${result.addedUrl}) và cập nhật danh sách (${result.urls.length} link).`;
      setMarketUrlFeedback({ type: 'success', message: msg });
      setActionBanner({ type: 'success', message: msg });
    } catch (err) {
      const errMsg =
        err instanceof Error
          ? err.message
          : 'Lưu đường dẫn website nguồn khảo sát thị trường thất bại.';
      setMarketUrlFeedback({ type: 'error', message: errMsg });
      setActionBanner({ type: 'error', message: errMsg });
    } finally {
      setSavingMarketUrl(false);
    }
  };

  const handleRemoveMarketSourceUrl = async (urlToRemove: string) => {
    setRemovingMarketUrl(urlToRemove);
    setMarketUrlFeedback(null);
    setActionBanner(null);
    try {
      const updatedUrls = await removeMarketSurveySourceUrl(urlToRemove);
      setSavedMarketSourceUrls(updatedUrls);
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              marketSurveySourceUrls: updatedUrls,
              marketSurveySourceUrl: updatedUrls[0] ?? null,
            }
          : prev
      );
      const msg = `Đã xóa đường dẫn khỏi danh sách nguồn khảo sát (${urlToRemove}).`;
      setMarketUrlFeedback({ type: 'success', message: msg });
      setActionBanner({ type: 'success', message: msg });
    } catch (err) {
      const errMsg =
        err instanceof Error
          ? err.message
          : 'Xóa đường dẫn nguồn khảo sát thị trường thất bại.';
      setMarketUrlFeedback({ type: 'error', message: errMsg });
      setActionBanner({ type: 'error', message: errMsg });
    } finally {
      setRemovingMarketUrl(null);
    }
  };

  const validDraftMarketSourceUrl = normalizeMarketSurveyUrlInput(marketSourceUrlInput);
  const selectedRegionConfig = getRegionalConfig(selectedRegionId);

  const deleteTargetDetails = deleteTarget ? parseVersionMetadataDetails(deleteTarget) : null;
  const deleteTargetRequiresPointerFallback = isVersionPhysicalPointer(deleteTarget);
  const deleteFallbackCandidates = deleteTarget
    ? (overview?.versions[deleteTarget.datasetKind] ?? []).filter(
        (candidate) =>
          candidate.versionId !== deleteTarget.versionId && candidate.commitState === 'committed'
      )
    : [];

  const bundleStateNeedsFallback = deleteBundleTarget
    ? isVersionPhysicalPointer(deleteBundleTarget.stateVersion)
    : false;
  const bundleEcovisNeedsFallback = deleteBundleTarget
    ? isVersionPhysicalPointer(deleteBundleTarget.ecovisVersion)
    : false;
  const bundleStateFallbackCandidates =
    deleteBundleTarget?.stateVersion
      ? (overview?.versions.state_price ?? []).filter(
          (c) =>
            c.versionId !== deleteBundleTarget.stateVersion!.versionId &&
            c.commitState === 'committed'
        )
      : [];
  const bundleEcovisFallbackCandidates =
    deleteBundleTarget?.ecovisVersion
      ? (overview?.versions.ecovis ?? []).filter(
          (c) =>
            c.versionId !== deleteBundleTarget.ecovisVersion!.versionId &&
            c.commitState === 'committed'
        )
      : [];

  const totalStoredVersionsCount = ALL_DATASET_KINDS.reduce(
    (sum, kind) => sum + (overview?.versions[kind]?.length ?? 0),
    0
  );
  const hasAnyActivePointer = ALL_DATASET_KINDS.some(
    (kind) => Boolean(overview?.activePointers[kind])
  );
  const nonRegionalDatasetKinds: DatasetKind[] = ['market_survey', 'k_factor_rules'];

  return (
    <div className="space-y-6">
      {/* Status Banner */}
      {actionBanner && (
        <div
          role="status"
          className={`rounded-md border px-4 py-3 text-sm flex items-start gap-2.5 ${
            actionBanner.type === 'success'
              ? 'border-[#B8DEC9] bg-[#ECF7F2] text-[#0B5D3F]'
              : 'border-[#FECACA] bg-[#FEF2F2] text-[#991B1B]'
          }`}
        >
          {actionBanner.type === 'success' ? (
            <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
          ) : (
            <AlertCircle className="h-4 w-4 shrink-0 mt-0.5 text-[#DC2626]" />
          )}
          <span className="leading-relaxed">{actionBanner.message}</span>
        </div>
      )}

      {overviewError && (
        <div
          role="alert"
          className="rounded-md border border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-sm text-[#991B1B] flex items-center justify-between gap-3"
        >
          <div className="flex items-start gap-2">
            <AlertCircle className="h-4 w-4 shrink-0 mt-0.5 text-[#DC2626]" />
            <span>{overviewError}</span>
          </div>
          <button
            type="button"
            onClick={() => void loadOverview()}
            className="banking-btn-secondary !min-h-[34px] !px-3 !text-xs shrink-0"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Tải lại
          </button>
        </div>
      )}

      {/* 1. Active Datasets Overview on Cloud Firestore */}
      <section className="banking-card p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div>
            <h2 className="banking-section-title flex items-center gap-2">
              <Database className="h-4 w-4 text-[#09a463]" />
              Thống kê dữ liệu
            </h2>
            <p className="text-xs text-[#6B7280] mt-0.5">
              Dữ liệu đang kích hoạt tại collection <code className="font-mono">/active_versions</code> được hiển thị công khai trên trang tra cứu.
            </p>
          </div>
          <button
            type="button"
            disabled={loadingOverview}
            onClick={() => void loadOverview()}
            className="banking-btn-secondary !min-h-[36px] !px-3 !text-[13px]"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingOverview ? 'animate-spin' : ''}`} />
            Làm mới
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
          {ALL_DATASET_KINDS.map((kind) => {
            const ptr = overview?.activePointers[kind] ?? null;
            const totalVersions = overview?.versions[kind]?.length ?? 0;
            const isRegionalDatasetKind = kind === 'state_price' || kind === 'ecovis';
            return (
              <div
                key={kind}
                className="rounded-md border border-[#E2E5E9] bg-[#F8F9FA] p-3.5 space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-[#1F2429]">
                    {getKindLabel(kind)}
                  </span>
                  <span className="text-[11px] font-mono text-[#6B7280]">
                    {totalVersions} {isRegionalDatasetKind ? 'địa bàn' : 'phiên bản'}
                  </span>
                </div>
                {ptr ? (
                  <>
                    <div className="banking-figure text-xl font-bold text-[#0B5D3F]">
                      {ptr.rowCount.toLocaleString('vi-VN')} dòng
                    </div>
                    <div className="text-xs text-[#4B5563] truncate" title={ptr.versionLabel}>
                      {ptr.versionLabel}
                    </div>
                    <div className="text-[11px] text-[#6B7280] flex items-center gap-2">
                      <span className="inline-flex items-center gap-0.5">
                        <MapPin className="h-3 w-3" />
                        {ptr.spatialRecordsCount} GPS
                      </span>
                      <span>· {ptr.effectiveDate}</span>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="banking-figure text-lg font-semibold text-[#6B7280]">
                      Chưa kích hoạt
                    </div>
                    <div className="text-xs text-[#6B7280]">
                      Chưa có phiên bản chính thức
                    </div>
                  </>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* 2. Data Import Panel (Regional Excel + Single Dataset — NO Template Download Buttons) */}
      <section className="banking-card p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-[#E2E5E9] pb-4">
          <div>
            <h2 className="banking-section-title flex items-center gap-2">
              <FileSpreadsheet className="h-4 w-4 text-[#09a463]" />
              Nhập dữ liệu
            </h2>
          </div>
          <div className="inline-flex rounded-md border border-[#E2E5E9] bg-[#F8F9FA] p-1 gap-1 self-start">
            <button
              type="button"
              disabled={committingRegional}
              onClick={() => setImportTab('regional_excel')}
              className={`px-3 py-1.5 rounded text-xs font-semibold transition-colors cursor-pointer ${
                importTab === 'regional_excel'
                  ? 'bg-[#09a463] text-white'
                  : 'text-[#4B5563] hover:text-[#1F2429]'
              }`}
            >
              Nhập Excel theo địa bàn
            </button>
            <button
              type="button"
              disabled={committingRegional}
              onClick={() => setImportTab('single_dataset')}
              className={`px-3 py-1.5 rounded text-xs font-semibold transition-colors cursor-pointer ${
                importTab === 'single_dataset'
                  ? 'bg-[#09a463] text-white'
                  : 'text-[#4B5563] hover:text-[#1F2429]'
              }`}
            >
              Giá thị trường
            </button>
          </div>
        </div>

        {/* TAB A: REGIONAL EXCEL IMPORT (8 KHÁNH HÒA REGIONS) */}
        {importTab === 'regional_excel' && (
          <div className="space-y-4">
            {/* Step 1: Select Region */}
            <div className="space-y-2">
              <div className="text-xs font-semibold text-[#1F2429]">
                Bước 1. Chọn địa bàn cần nhập / cập nhật dữ liệu (8 địa bàn Khánh Hòa)
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {SUPPORTED_IMPORT_REGIONS.map((region) => {
                  const isSelected = selectedRegionId === region.id;
                  return (
                    <button
                      key={region.id}
                      type="button"
                      disabled={committingRegional || parsingRegional}
                      onClick={() => handleSelectRegion(region.id)}
                      className={`px-3 py-2.5 rounded-md border text-left transition-colors cursor-pointer ${
                        isSelected
                          ? 'border-[#09a463] bg-[#ECFDF5] text-[#0B5D3F]'
                          : 'border-[#E2E5E9] bg-white text-[#4B5563] hover:bg-[#F8F9FA]'
                      }`}
                    >
                      <div className="text-xs font-semibold">{region.shortName}</div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Step 2: Update Mode & Metadata */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
              <div className="rounded-md border border-[#E2E5E9] bg-[#F8F9FA] p-3.5 space-y-2">
                <div className="text-xs font-semibold text-[#1F2429]">
                  Bước 2. Chế độ cập nhật cho {selectedRegionConfig.displayLabel}
                </div>
                <div className="space-y-2 text-xs">
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="regional-update-mode"
                      checked={regionalUpdateMode === 'replace_region'}
                      onChange={() => setRegionalUpdateMode('replace_region')}
                      disabled={committingRegional}
                      className="mt-0.5 accent-[#0B5D3F]"
                    />
                    <span>
                      <strong className="text-[#1F2429]">
                        Thay thế toàn bộ dữ liệu {selectedRegionConfig.shortName}
                      </strong>{' '}
                      <span className="text-[#6B7280]">
                        — cập nhật đồng bộ theo file mới; giữ nguyên 100% dữ liệu các địa bàn khác.
                      </span>
                    </span>
                  </label>
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input
                      type="radio"
                      name="regional-update-mode"
                      checked={regionalUpdateMode === 'merge_upsert'}
                      onChange={() => setRegionalUpdateMode('merge_upsert')}
                      disabled={committingRegional}
                      className="mt-0.5 accent-[#0B5D3F]"
                    />
                    <span>
                      <strong className="text-[#1F2429]">
                        Bổ sung / cập nhật bản ghi trong {selectedRegionConfig.shortName}
                      </strong>{' '}
                      <span className="text-[#6B7280]">
                        — giữ lại các tuyến/bản ghi cũ cùng địa bàn chưa có trong file, không tạo bản ghi trùng.
                      </span>
                    </span>
                  </label>
                </div>
              </div>

              <div className="rounded-md border border-[#E2E5E9] bg-[#F8F9FA] p-3.5 grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label htmlFor="reg-eff-date" className="banking-label">
                    Ngày hiệu lực / Khảo sát
                  </label>
                  <input
                    id="reg-eff-date"
                    value={regionalEffectiveDate}
                    onChange={(e) => setRegionalEffectiveDate(e.target.value)}
                    placeholder="2026-01-01"
                    className="banking-input bg-white"
                  />
                </div>
                <div>
                  <label htmlFor="reg-notes" className="banking-label">
                    Ghi chú đợt cập nhật
                  </label>
                  <input
                    id="reg-notes"
                    value={regionalCustomNotes}
                    onChange={(e) => setRegionalCustomNotes(e.target.value)}
                    placeholder={`VD: Cập nhật ${selectedRegionConfig.shortName}`}
                    className="banking-input bg-white"
                  />
                </div>
              </div>
            </div>

            {/* Step 3: Upload Regional Excel File */}
            <div className="rounded-md border border-dashed border-[#CBD2D9] bg-[#F8F9FA] p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div className="text-xs text-[#4B5563] space-y-1">
                <div className="font-semibold text-[#1F2429]">
                  Bước 3. Chọn tệp Excel (.xlsx) của {selectedRegionConfig.shortName}
                </div>
                <div>
                  File dự kiến:{' '}
                  <code className="font-mono text-[#0B5D3F]">
                    {selectedRegionConfig.expectedFileName}
                  </code>{' '}
                  (tự nhận diện sheet Bảng giá Nhà nước NQ 15 và sheet ECOVIS, đối chiếu địa bàn tự động).
                </div>
              </div>
              <label className="banking-btn-primary cursor-pointer shrink-0 !min-h-[40px]">
                {parsingRegional ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Upload className="h-4 w-4" />
                )}
                <span>
                  {parsingRegional ? 'Đang phân tích file Excel...' : 'Tải lên file Excel địa bàn'}
                </span>
                <input
                  type="file"
                  accept=".xlsx"
                  disabled={parsingRegional || committingRegional}
                  onChange={(e) => void handleRegionalExcelUpload(e)}
                  className="hidden"
                />
              </label>
            </div>

            {regionalParseError && (
              <div
                role="alert"
                className="rounded-md border border-[#FECACA] bg-[#FEF2F2] px-3.5 py-2.5 text-xs text-[#991B1B]"
              >
                {regionalParseError}
              </div>
            )}

            {/* Step 4: Regional Parse & Live Merge Preview */}
            {regionalParsed && (
              <div className="rounded-md border border-[#E2E5E9] bg-white p-4 space-y-4">
                {/* Header & Region Verification Banner */}
                <div className="flex flex-wrap items-start justify-between gap-2 border-b border-[#E2E5E9] pb-3">
                  <div>
                    <div className="text-sm font-semibold text-[#1F2429]">
                      Xem trước phân tích: {regionalParsed.fileName}
                    </div>
                    <div className="text-xs text-[#6B7280] mt-0.5">
                      Địa bàn đang chọn:{' '}
                      <strong className="text-[#1F2429]">
                        {regionalParsed.selectedRegion.displayLabel}
                      </strong>
                    </div>
                  </div>
                  <span
                    className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-semibold border ${
                      regionalParsed.regionCheck.ok
                        ? 'border-[#B8DEC9] bg-[#ECF7F2] text-[#0B5D3F]'
                        : 'border-[#FECACA] bg-[#FEF2F2] text-[#991B1B]'
                    }`}
                  >
                    {regionalParsed.regionCheck.ok ? (
                      <CheckCircle2 className="h-3.5 w-3.5" />
                    ) : (
                      <ShieldAlert className="h-3.5 w-3.5" />
                    )}
                    {regionalParsed.regionCheck.ok ? 'Khớp địa bàn' : 'Sai địa bàn — Đã chặn'}
                  </span>
                </div>

                {/* Blocking Errors */}
                {regionalParsed.blockingErrors.length > 0 && (
                  <div
                    role="alert"
                    className="rounded-md border border-[#FECACA] bg-[#FEF2F2] p-3 space-y-1 text-xs text-[#991B1B]"
                  >
                    <div className="font-semibold flex items-center gap-1.5">
                      <AlertTriangle className="h-4 w-4 shrink-0" />
                      Không thể nạp dữ liệu do phát hiện lỗi chặn:
                    </div>
                    {regionalParsed.blockingErrors.map((errMsg, i) => (
                      <div key={i}>• {errMsg}</div>
                    ))}
                  </div>
                )}

                {/* Detected Sheets Summary */}
                <div className="space-y-1.5">
                  <div className="text-xs font-semibold text-[#1F2429] flex items-center gap-1.5">
                    <Layers className="h-3.5 w-3.5 text-[#09a463]" />
                    Cấu trúc các sheet phát hiện trong tệp ({regionalParsed.sheets.length} sheet)
                  </div>
                  <div className="divide-y divide-[#E2E5E9] rounded border border-[#E2E5E9] text-xs">
                    {regionalParsed.sheets.map((s) => (
                      <div
                        key={s.sheetName}
                        className="px-3 py-2 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1 bg-white"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono font-semibold text-[#1F2429]">
                            {s.sheetName}
                          </span>
                          <span
                            className={`rounded px-1.5 py-0.5 text-[11px] font-semibold ${
                              s.role === 'state_price'
                                ? 'bg-[#ECF7F2] text-[#0B5D3F]'
                                : s.role === 'ecovis'
                                ? 'bg-[#EFF6FF] text-[#1D4ED8]'
                                : 'bg-[#F3F4F6] text-[#6B7280]'
                            }`}
                          >
                            {s.role === 'state_price'
                              ? 'Giá Nhà nước'
                              : s.role === 'ecovis'
                              ? 'ECOVIS'
                              : 'Bỏ qua'}
                          </span>
                          <span className="text-[#6B7280]">{s.dataRowCount} dòng</span>
                        </div>
                        <div className="text-[11px] text-[#4B5563] sm:text-right">
                          <div>{s.reason}</div>
                          {s.role === 'ignored' && s.detectedColumns.length > 0 && (
                            <div className="mt-0.5 text-[10px] text-[#6B7280] font-mono break-words">
                              Cột tiêu đề (dòng {s.headerRowNumber}): {s.detectedColumns.slice(0, 12).join(' · ')}
                            </div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Merge & Diff Breakdown for State Price & ECOVIS */}
                {regionalParsed.canProceedToMerge && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
                    {/* State Price Card */}
                    <div className="rounded-md border border-[#E2E5E9] bg-[#F8F9FA] p-3.5 space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <label className="inline-flex items-center gap-2 text-xs font-semibold text-[#1F2429] cursor-pointer">
                          <input
                            type="checkbox"
                            checked={includeRegionalState}
                            disabled={!regionalStateMergePlan || committingRegional}
                            onChange={(e) => setIncludeRegionalState(e.target.checked)}
                            className="h-4 w-4 accent-[#0B5D3F]"
                          />
                          Bảng giá đất Nhà nước (NQ 15)
                        </label>
                        <span className="font-mono text-xs font-bold text-[#0B5D3F]">
                          {regionalParsed.statePrice.validRecords.length.toLocaleString('vi-VN')}{' '}
                          bản ghi
                        </span>
                      </div>
                      {regionalStateMergePlan ? (
                        <div className="grid grid-cols-2 gap-2 text-[11px]">
                          <div className="rounded bg-white border border-[#E2E5E9] p-2">
                            <span className="text-[#6B7280]">Thêm mới:</span>{' '}
                            <strong className="font-mono text-[#0B5D3F]">
                              +{regionalStateMergePlan.newCount}
                            </strong>
                          </div>
                          <div className="rounded bg-white border border-[#E2E5E9] p-2">
                            <span className="text-[#6B7280]">Cập nhật giá/chi tiết:</span>{' '}
                            <strong className="font-mono text-[#1D4ED8]">
                              {regionalStateMergePlan.updatedCount}
                            </strong>
                          </div>
                          <div className="rounded bg-white border border-[#E2E5E9] p-2">
                            <span className="text-[#6B7280]">Trùng/Giữ nguyên:</span>{' '}
                            <strong className="font-mono text-[#4B5563]">
                              {regionalStateMergePlan.unchangedCount}
                            </strong>
                          </div>
                          <div className="rounded bg-white border border-[#E2E5E9] p-2">
                            <span className="text-[#6B7280]">Địa bàn khác giữ nguyên:</span>{' '}
                            <strong className="font-mono text-[#0B5D3F]">
                              {regionalStateMergePlan.otherRegionsPreservedCount}
                            </strong>
                          </div>
                          <div className="col-span-2 rounded bg-white border border-[#D4E4DC] px-2.5 py-1.5 flex items-center justify-between">
                            <span className="text-[#4B5563]">Tổng phiên bản sau gộp:</span>
                            <strong className="font-mono text-xs text-[#0B5D3F]">
                              {regionalStateMergePlan.finalRecords.length.toLocaleString('vi-VN')} dòng
                            </strong>
                          </div>
                          {regionalStateMergePlan.isExactNoOpReupload && (
                            <div className="col-span-2 text-[#0B5D3F] font-medium">
                              ✓ Dữ liệu Nhà nước trùng khớp 100% với địa bàn hiện hành (không tạo bản ghi trùng lặp).
                            </div>
                          )}
                          {regionalStateMergePlan.ambiguousConflicts.length > 0 && (
                            <div className="col-span-2 text-[#B45309]">
                              ⚠ {regionalStateMergePlan.ambiguousConflicts.length} dòng trùng khóa tuyến/vị trí khác mã — cần kiểm tra.
                            </div>
                          )}
                        </div>
                      ) : (
                        <div className="text-xs text-[#6B7280]">
                          Không phát hiện sheet Giá Nhà nước trong tệp.
                        </div>
                      )}
                    </div>

                    {/* ECOVIS Card */}
                    <div className="rounded-md border border-[#E2E5E9] bg-[#F8F9FA] p-3.5 space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <label className="inline-flex items-center gap-2 text-xs font-semibold text-[#1F2429] cursor-pointer">
                          <input
                            type="checkbox"
                            checked={includeRegionalEcovis}
                            disabled={!regionalEcovisMergePlan || committingRegional}
                            onChange={(e) => setIncludeRegionalEcovis(e.target.checked)}
                            className="h-4 w-4 accent-[#0B5D3F]"
                          />
                          Dữ liệu khảo sát ECOVIS
                        </label>
                        <span className="font-mono text-xs font-bold text-[#1D4ED8]">
                          {regionalParsed.ecovis.validRecords.length.toLocaleString('vi-VN')}{' '}
                          bản ghi
                        </span>
                      </div>
                      {regionalEcovisMergePlan ? (
                        <div className="grid grid-cols-2 gap-2 text-[11px]">
                          <div className="rounded bg-white border border-[#E2E5E9] p-2">
                            <span className="text-[#6B7280]">Thêm mới:</span>{' '}
                            <strong className="font-mono text-[#0B5D3F]">
                              +{regionalEcovisMergePlan.newCount}
                            </strong>
                          </div>
                          <div className="rounded bg-white border border-[#E2E5E9] p-2">
                            <span className="text-[#6B7280]">Cập nhật giá/chi tiết:</span>{' '}
                            <strong className="font-mono text-[#1D4ED8]">
                              {regionalEcovisMergePlan.updatedCount}
                            </strong>
                          </div>
                          <div className="rounded bg-white border border-[#E2E5E9] p-2">
                            <span className="text-[#6B7280]">Trùng/Giữ nguyên:</span>{' '}
                            <strong className="font-mono text-[#4B5563]">
                              {regionalEcovisMergePlan.unchangedCount}
                            </strong>
                          </div>
                          <div className="rounded bg-white border border-[#E2E5E9] p-2">
                            <span className="text-[#6B7280]">Địa bàn khác giữ nguyên:</span>{' '}
                            <strong className="font-mono text-[#0B5D3F]">
                              {regionalEcovisMergePlan.otherRegionsPreservedCount}
                            </strong>
                          </div>
                          <div className="col-span-2 rounded bg-white border border-[#D4E4DC] px-2.5 py-1.5 flex items-center justify-between">
                            <span className="text-[#4B5563]">Tổng phiên bản sau gộp:</span>
                            <strong className="font-mono text-xs text-[#1D4ED8]">
                              {regionalEcovisMergePlan.finalRecords.length.toLocaleString('vi-VN')} dòng
                            </strong>
                          </div>
                          {regionalEcovisMergePlan.isExactNoOpReupload && (
                            <div className="col-span-2 text-[#0B5D3F] font-medium">
                              ✓ Dữ liệu ECOVIS trùng khớp 100% với địa bàn hiện hành (không tạo bản ghi trùng lặp).
                            </div>
                          )}
                          {regionalEcovisMergePlan.ambiguousConflicts.length > 0 && (
                            <div className="col-span-2 text-[#B45309]">
                              ⚠ {regionalEcovisMergePlan.ambiguousConflicts.length} dòng trùng khóa tuyến/vị trí khác mã — cần kiểm tra.
                            </div>
                          )}
                        </div>
                      ) : (
                        <div className="text-xs text-[#6B7280]">
                          Không phát hiện sheet ECOVIS trong tệp.
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* Sample Preview Table (first 5 State + 5 ECOVIS rows) */}
                {regionalParsed.canProceedToMerge && (
                  <div className="space-y-2">
                    <div className="text-xs font-semibold text-[#1F2429]">
                      Mẫu dữ liệu trích xuất (5 dòng đầu mỗi nhóm để đối chiếu trước khi nạp)
                    </div>
                    <div className="overflow-x-auto rounded border border-[#E2E5E9]">
                      <table className="min-w-full text-[11px] divide-y divide-[#E2E5E9]">
                        <thead className="bg-[#F8F9FA] text-[#4B5563] text-left">
                          <tr>
                            <th className="px-2.5 py-1.5 font-semibold">Nhóm</th>
                            <th className="px-2.5 py-1.5 font-semibold">Mã</th>
                            <th className="px-2.5 py-1.5 font-semibold">Xã / Phường</th>
                            <th className="px-2.5 py-1.5 font-semibold">Tuyến đường</th>
                            <th className="px-2.5 py-1.5 font-semibold">Đoạn tuyến</th>
                            <th className="px-2.5 py-1.5 font-semibold">Vị trí</th>
                            <th className="px-2.5 py-1.5 font-semibold text-right">Đơn giá</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#E2E5E9] bg-white">
                          {regionalParsed.statePrice.validRecords.slice(0, 5).map((r) => (
                            <tr key={`sp-${r.recordCode}`}>
                              <td className="px-2.5 py-1.5 font-semibold text-[#0B5D3F]">Nhà nước</td>
                              <td className="px-2.5 py-1.5 font-mono text-[#4B5563]">{r.recordCode}</td>
                              <td className="px-2.5 py-1.5">{r.wardCommune}</td>
                              <td className="px-2.5 py-1.5 font-medium text-[#1F2429]">{r.streetName}</td>
                              <td className="px-2.5 py-1.5 text-[#4B5563] max-w-[200px] truncate">
                                {r.roadSegment || '—'}
                              </td>
                              <td className="px-2.5 py-1.5">{r.position}</td>
                              <td className="px-2.5 py-1.5 text-right font-mono font-semibold text-[#1F2429]">
                                {formatCurrencyVnd(r.unitPrice)}
                              </td>
                            </tr>
                          ))}
                          {regionalParsed.ecovis.validRecords.slice(0, 5).map((r) => (
                            <tr key={`eco-${r.recordCode}`}>
                              <td className="px-2.5 py-1.5 font-semibold text-[#1D4ED8]">ECOVIS</td>
                              <td className="px-2.5 py-1.5 font-mono text-[#4B5563]">{r.recordCode}</td>
                              <td className="px-2.5 py-1.5">{r.wardCommune}</td>
                              <td className="px-2.5 py-1.5 font-medium text-[#1F2429]">{r.streetName}</td>
                              <td className="px-2.5 py-1.5 text-[#4B5563] max-w-[200px] truncate">
                                {r.roadSegment || '—'}
                              </td>
                              <td className="px-2.5 py-1.5">{r.position}</td>
                              <td className="px-2.5 py-1.5 text-right font-mono font-semibold text-[#1F2429]">
                                {formatCurrencyVnd(r.surveyUnitPrice)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {/* Confirm Regional Import Footer */}
                {regionalParsed.canProceedToMerge && (
                  <div className="space-y-3 pt-2 border-t border-[#E2E5E9]">
                    {regionalUpdateMode === 'replace_region' &&
                      ((regionalStateMergePlan?.existingInRegionCount ?? 0) > 0 ||
                        (regionalEcovisMergePlan?.existingInRegionCount ?? 0) > 0) && (
                        <div className="rounded border border-[#FDE68A] bg-[#FFFBEB] px-3 py-2 text-xs text-[#92400E]">
                          Lưu ý: Chế độ <strong>Thay thế địa bàn</strong> sẽ thay thế các bản ghi cũ thuộc{' '}
                          <strong>{regionalParsed.selectedRegion.displayLabel}</strong> bằng dữ liệu trong tệp mới. Dữ liệu của tất cả các địa bàn khác và các phiên bản cũ trong lịch sử vẫn được bảo toàn nguyên vẹn.
                        </div>
                      )}

                    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                      <label className="inline-flex items-center gap-2 text-xs font-medium text-[#1F2429] cursor-pointer">
                        <input
                          type="checkbox"
                          checked={regionalActivateNow}
                          onChange={(e) => setRegionalActivateNow(e.target.checked)}
                          disabled={committingRegional}
                          className="h-4 w-4 accent-[#0B5D3F]"
                        />
                        Kích hoạt công khai ngay sau khi đối chiếu đủ 100% số bản ghi trên Cloud Firestore
                      </label>

                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          disabled={committingRegional}
                          onClick={() => {
                            setRegionalParsed(null);
                            setRegionalParseError(null);
                          }}
                          className="banking-btn-secondary !min-h-[38px] !px-3.5 !text-xs"
                        >
                          Hủy xem trước
                        </button>
                        <button
                          type="button"
                          disabled={
                            committingRegional ||
                            (!includeRegionalState && !includeRegionalEcovis)
                          }
                          onClick={() => void handleCommitRegionalImport()}
                          className="banking-btn-primary shrink-0"
                        >
                          {committingRegional ? (
                            <Loader2 className="h-4 w-4 animate-spin" />
                          ) : (
                            <Database className="h-4 w-4" />
                          )}
                          <span>
                            {committingRegional
                              ? 'Đang nạp dữ liệu địa bàn...'
                              : `Xác nhận Import ${regionalParsed.selectedRegion.shortName}`}
                          </span>
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* TAB B: MARKET SURVEY SOURCE CONFIGURATION (GATE 2.2.8 — TASK 5) */}
        {importTab === 'single_dataset' && (
          <div className="space-y-4">
            <div className="rounded-md border border-[#D4E4DC] bg-[#F8FAF9] p-4 space-y-3.5">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="space-y-0.5">
                  <h3 className="text-[13px] font-semibold text-[#1F2429] flex items-center gap-1.5">
                    <Link2 className="h-4 w-4 text-[#0B5D3F]" />
                    Đường dẫn website nguồn khảo sát thị trường
                  </h3>
                  <p className="text-xs text-[#4B5563]">
                    Lưu tại tài liệu <code className="font-mono">/dataset_categories/market_survey</code> trên Cloud Firestore và hiển thị trên trang tra cứu.
                  </p>
                </div>
                {validDraftMarketSourceUrl && (
                  <a
                    href={validDraftMarketSourceUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="banking-btn-secondary !min-h-[34px] !px-3 !text-xs shrink-0"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    Mở kiểm tra link đang nhập
                  </a>
                )}
              </div>

              <form
                noValidate
                onSubmit={(e) => void handleSaveMarketSourceUrl(e)}
                className="flex flex-col sm:flex-row gap-2.5"
              >
                <input
                  id="adm-market-source-url"
                  type="text"
                  inputMode="url"
                  autoComplete="off"
                  value={marketSourceUrlInput}
                  onChange={(e) => {
                    setMarketSourceUrlInput(e.target.value);
                    if (marketUrlFeedback) setMarketUrlFeedback(null);
                  }}
                  placeholder="https://... hoặc nhập tên miền website nguồn (VD: batdongsan.com.vn)"
                  className="banking-input flex-1"
                />
                <button
                  type="submit"
                  disabled={savingMarketUrl}
                  className="banking-btn-primary !min-h-[40px] !px-4 !text-xs shrink-0"
                >
                  {savingMarketUrl ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Link2 className="h-3.5 w-3.5" />
                  )}
                  <span>{savingMarketUrl ? 'Đang lưu...' : 'Lưu đường dẫn nguồn'}</span>
                </button>
              </form>

              {marketUrlFeedback && (
                <div
                  role={marketUrlFeedback.type === 'error' ? 'alert' : 'status'}
                  className={`rounded-md border px-3 py-2 text-xs flex items-start gap-2 ${
                    marketUrlFeedback.type === 'success'
                      ? 'border-[#B8DEC9] bg-[#ECF7F2] text-[#0B5D3F]'
                      : 'border-[#FECACA] bg-[#FEF2F2] text-[#991B1B]'
                  }`}
                >
                  {marketUrlFeedback.type === 'success' ? (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                  ) : (
                    <AlertCircle className="h-3.5 w-3.5 shrink-0 mt-0.5 text-[#DC2626]" />
                  )}
                  <span className="leading-relaxed break-all">{marketUrlFeedback.message}</span>
                </div>
              )}

              {/* Saved Source URLs List */}
              <div className="rounded border border-[#E2E5E9] bg-white overflow-hidden">
                <div className="px-3.5 py-2 border-b border-[#E2E5E9] bg-[#F8F9FA] flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-[#1F2429]">
                    Danh sách đường link nguồn đã lưu ({savedMarketSourceUrls.length})
                  </span>
                  {loadingOverview && savedMarketSourceUrls.length === 0 && (
                    <span className="text-[11px] text-[#6B7280] inline-flex items-center gap-1">
                      <Loader2 className="h-3 w-3 animate-spin" />
                      Đang tải...
                    </span>
                  )}
                </div>
                {savedMarketSourceUrls.length === 0 ? (
                  <div className="px-3.5 py-3 text-xs text-[#6B7280]">
                    Chưa có đường link website nguồn nào được lưu. Dán link vào ô phía trên và bấm{' '}
                    <strong className="text-[#1F2429]">Lưu đường dẫn nguồn</strong> để thêm vào danh sách.
                  </div>
                ) : (
                  <ul className="divide-y divide-[#E2E5E9]">
                    {savedMarketSourceUrls.map((url, idx) => {
                      const isRemoving = removingMarketUrl === url;
                      return (
                        <li
                          key={url}
                          className="px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                        >
                          <div className="min-w-0 flex items-center gap-2">
                            <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded bg-[#F1F5F9] font-mono text-[11px] font-semibold text-[#475569]">
                              {idx + 1}
                            </span>
                            <a
                              href={url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-[#0B5D3F] hover:underline font-medium break-all"
                            >
                              {url}
                            </a>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <a
                              href={url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="banking-btn-secondary !min-h-[30px] !px-2.5 !text-[11px]"
                            >
                              <ExternalLink className="h-3 w-3" />
                              Mở kiểm tra
                            </a>
                            <button
                              type="button"
                              disabled={isRemoving || savingMarketUrl}
                              onClick={() => void handleRemoveMarketSourceUrl(url)}
                              className="inline-flex items-center gap-1 rounded border border-[#FECACA] bg-white px-2.5 min-h-[30px] text-[11px] font-medium text-[#B91C1C] hover:bg-[#FEF2F2] disabled:opacity-50 cursor-pointer"
                            >
                              {isRemoving ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Trash2 className="h-3 w-3" />
                              )}
                              <span>{isRemoving ? 'Đang xóa...' : 'Xóa'}</span>
                            </button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>

              <div className="rounded border border-[#E2E5E9] bg-white px-3.5 py-2.5 text-xs text-[#4B5563] space-y-1.5">
                <div className="font-semibold text-[#1F2429]">
                  Hướng dẫn quản lý URL nguồn khảo sát thị trường:
                </div>
                <p className="leading-relaxed">
                  Dán đường dẫn website nguồn vào ô phía trên → bấm <strong>Lưu đường dẫn nguồn</strong> để lưu vào danh sách trên Cloud Firestore → bấm <strong>Mở kiểm tra</strong> để mở website nguồn trong tab mới, hoặc bấm <strong>Xóa</strong> nếu muốn gỡ đường dẫn cũ.
                </p>
              </div>
            </div>
          </div>
        )}

        {/* Batch Upload Progress Indicator (Shared for Regional & Single Import) */}
        {progress && (
          <div className="rounded-md border border-[#D4E4DC] bg-[#F2F8F5] p-3.5 space-y-2 text-xs text-[#174632]">
            {regionalProgressLabel && (
              <div className="font-semibold text-[#0B5D3F]">{regionalProgressLabel}</div>
            )}
            <div className="flex items-center justify-between gap-2 font-medium">
              <span>{progress.message}</span>
              <span className="font-mono">
                {progress.writtenRows}/{progress.totalRows}
              </span>
            </div>
            <div className="h-2 w-full rounded bg-white overflow-hidden border border-[#D4E4DC]">
              <div
                className="h-full bg-[#0B5D3F] transition-all duration-200"
                style={{
                  width: `${
                    progress.totalRows > 0
                      ? Math.min(100, Math.round((progress.writtenRows / progress.totalRows) * 100))
                      : 0
                  }%`,
                }}
              />
            </div>
          </div>
        )}
      </section>

      {/* 3. Version History, Rollback, JSON Backup & Safe Version Deletion (Grouped by Locality for Giá Nhà nước & ECOVIS) */}
      <section className="banking-card p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="banking-section-title flex items-center gap-2">
              <History className="h-4 w-4 text-[#09a463]" />
              Dữ liệu địa bàn
            </h2>
            <p className="text-xs text-[#6B7280] mt-0.5">
              Dữ liệu Giá Nhà nước và ECOVIS được gom chung theo từng địa bàn. Cập nhật, khôi phục hoặc xóa một địa bàn không ảnh hưởng đến dữ liệu của các địa bàn khác.
            </p>
          </div>
          {(totalStoredVersionsCount > 0 || hasAnyActivePointer) && (
            <button
              type="button"
              disabled={purgingAll || deletingVersion}
              onClick={() => setPurgeTargetKind('all')}
              className="inline-flex items-center justify-center gap-1.5 rounded-md border border-[#FECACA] bg-[#FEF2F2] px-3.5 min-h-[36px] text-xs font-semibold text-[#B91C1C] hover:bg-[#FEE2E2] disabled:opacity-50 cursor-pointer transition-colors shrink-0"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Xóa sạch tất cả phiên bản
            </button>
          )}
        </div>

        <div className="space-y-4 max-h-[420px] sm:max-h-[480px] lg:max-h-[540px] overflow-y-auto pr-1.5">
          {/* Unified Locality Tables for Giá Nhà nước + ECOVIS */}
          {localityVersionGroups.length === 0 ? (
            <div className="space-y-2">
              <div className="text-xs font-semibold uppercase tracking-wide text-[#4B5563]">
                BẢNG GIÁ ĐẤT THEO ĐỊA BÀN (GIÁ NHÀ NƯỚC &amp; ECOVIS) (0)
              </div>
              <div className="rounded-md border border-[#E2E5E9] bg-[#F8F9FA] px-3.5 py-2.5 text-xs text-[#6B7280]">
                Chưa có phiên bản Giá Nhà nước &amp; ECOVIS nào được lưu trên Cloud Firestore.
              </div>
            </div>
          ) : (
            localityVersionGroups.map((locGroup) => (
              <div key={locGroup.groupKey} className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs font-semibold uppercase tracking-wide text-[#0B5D3F] flex items-center gap-1.5">
                    <MapPin className="h-3.5 w-3.5 text-[#09a463]" />
                    <span>
                      ĐỊA BÀN: {locGroup.shortRegionLabel} — GIÁ NHÀ NƯỚC &amp; ECOVIS (
                      {locGroup.bundles.length})
                    </span>
                  </div>
                </div>
                <div className="divide-y divide-[#E2E5E9] rounded-md border border-[#E2E5E9] overflow-hidden">
                  {locGroup.bundles.map((bundle) => {
                    const metaDetails = bundle.metaDetails;
                    const sv = bundle.stateVersion;
                    const ev = bundle.ecovisVersion;
                    const isBusyRow =
                      busyVersionId === bundle.bundleId ||
                      (sv ? busyVersionId === sv.versionId : false) ||
                      (ev ? busyVersionId === ev.versionId : false);
                    const canSwitch =
                      (sv !== null && sv.commitState === 'committed' && !sv.isActive) ||
                      (ev !== null && ev.commitState === 'committed' && !ev.isActive);
                    const hasStaging =
                      sv?.commitState === 'staging' || ev?.commitState === 'staging';
                    const hasCommitted =
                      sv?.commitState === 'committed' || ev?.commitState === 'committed';
                    const hasAnyActiveInCatalog = Boolean(
                      overview?.activePointers.state_price || overview?.activePointers.ecovis
                    );
                    const combinedHeaderLabel =
                      sv && ev
                        ? `Giá Nhà nước & ECOVIS · ${locGroup.shortRegionLabel}${
                            bundle.effectiveDate ? ` (${bundle.effectiveDate})` : ''
                          }`
                        : formatShortLocalityText(
                            sv?.versionLabel ?? ev?.versionLabel ?? locGroup.shortRegionLabel
                          );

                    return (
                      <div
                        key={bundle.bundleId}
                        className="p-3.5 bg-white flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3"
                      >
                        <div className="min-w-0 space-y-1.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-semibold text-[#1F2429]">
                              {combinedHeaderLabel}
                            </span>
                            <span className="text-[11px] font-medium text-[#374151] bg-[#F3F4F6] border border-[#E5E7EB] px-2 py-0.5 rounded">
                              {formatShortLocalityLabel(metaDetails.regionLabel)}
                            </span>
                            {bundle.isActive && (
                              <span className="text-[11px] font-semibold text-[#0B5D3F] bg-[#ECF7F2] border border-[#B8DEC9] px-2 py-0.5 rounded">
                                Đang kích hoạt
                              </span>
                            )}
                            {bundle.commitState !== 'committed' && (
                              <span className="text-[11px] font-semibold text-[#B45309] bg-[#FFFBEB] border border-[#FDE68A] px-2 py-0.5 rounded">
                                {bundle.commitState === 'staging'
                                  ? 'Staging (chưa xác nhận)'
                                  : 'Aborted (đã hủy)'}
                              </span>
                            )}
                          </div>

                          {/* Combined State Price & ECOVIS metrics inside the single locality row */}
                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            {sv && (
                              <span className="inline-flex flex-wrap items-center gap-1.5 rounded border border-[#B8DEC9] bg-[#ECF7F2]/60 px-2.5 py-1 text-[#0B5D3F]">
                                <strong className="font-semibold">Giá Nhà nước:</strong>
                                <span>
                                  {sv.verifiedRowCount.toLocaleString('vi-VN')}/
                                  {sv.expectedRowCount.toLocaleString('vi-VN')} dòng (
                                  {sv.spatialRecordsCount} GPS)
                                </span>
                                <span className="font-mono text-[11px] text-[#4B5563]">
                                  · {sv.versionId}
                                </span>
                              </span>
                            )}
                            {ev && (
                              <span className="inline-flex flex-wrap items-center gap-1.5 rounded border border-[#BFDBFE] bg-[#EFF6FF]/70 px-2.5 py-1 text-[#1D4ED8]">
                                <strong className="font-semibold">ECOVIS:</strong>
                                <span>
                                  {ev.verifiedRowCount.toLocaleString('vi-VN')}/
                                  {ev.expectedRowCount.toLocaleString('vi-VN')} dòng (
                                  {ev.spatialRecordsCount} GPS)
                                </span>
                                <span className="font-mono text-[11px] text-[#4B5563]">
                                  · {ev.versionId}
                                </span>
                              </span>
                            )}
                          </div>

                          <div className="text-xs text-[#4B5563] flex flex-wrap gap-x-3 gap-y-0.5">
                            <span>Hiệu lực: {bundle.effectiveDate || '—'}</span>
                            <span>Nạp lúc: {formatDateTimeVi(bundle.importedAt)}</span>
                            <span>Tệp: {bundle.sourceFileName || '—'}</span>
                            <span>Người nạp: {bundle.importedByEmail || 'Admin'}</span>
                          </div>

                          {metaDetails.summaryBadge && (
                            <div className="text-[11px] text-[#0B5D3F] font-medium">
                              {metaDetails.modeLabel ? `${metaDetails.modeLabel} · ` : ''}
                              {formatShortLocalityText(metaDetails.summaryBadge)}
                            </div>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          {canSwitch && (
                            <button
                              type="button"
                              disabled={isBusyRow}
                              onClick={() => void handleActivateOrRollbackBundle(bundle)}
                              className="banking-btn-secondary !min-h-[34px] !px-3 !text-xs"
                            >
                              {isBusyRow ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <RotateCcw className="h-3.5 w-3.5" />
                              )}
                              {hasAnyActiveInCatalog ? 'Khôi phục phiên bản này' : 'Kích hoạt'}
                            </button>
                          )}
                          {hasStaging && (
                            <button
                              type="button"
                              disabled={isBusyRow}
                              onClick={() => void handleAbortStagingBundle(bundle)}
                              className="banking-btn-secondary !min-h-[34px] !px-3 !text-xs"
                            >
                              Hủy staging
                            </button>
                          )}
                          {hasCommitted && (
                            <button
                              type="button"
                              disabled={isBusyRow}
                              onClick={() => void handleExportJsonBackupBundle(bundle)}
                              className="banking-btn-secondary !min-h-[34px] !px-3 !text-xs"
                            >
                              <Download className="h-3.5 w-3.5" />
                              Xuất JSON
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={isBusyRow || deletingVersion}
                            onClick={() => openDeleteBundleConfirmation(bundle)}
                            className="inline-flex items-center justify-center gap-1.5 rounded-md border border-[#FECACA] bg-white px-3 min-h-[34px] text-xs font-semibold text-[#B91C1C] hover:bg-[#FEF2F2] disabled:opacity-50 cursor-pointer transition-colors"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            Xóa dữ liệu
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))
          )}

          {/* Other non-regional dataset kinds (Thị trường, Hệ số K) when they have versions */}
          {nonRegionalDatasetKinds.map((kind) => {
            const list = overview?.versions[kind] ?? [];
            const hasPointerForKind = Boolean(overview?.activePointers[kind]);
            if (list.length === 0 && !hasPointerForKind) return null;
            return (
              <div key={kind} className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs font-semibold uppercase tracking-wide text-[#4B5563]">
                    {getKindLabel(kind)} ({list.length})
                  </div>
                  {(list.length > 0 || hasPointerForKind) && (
                    <button
                      type="button"
                      disabled={purgingAll || deletingVersion}
                      onClick={() => setPurgeTargetKind(kind)}
                      className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#B91C1C] hover:underline disabled:opacity-50 cursor-pointer"
                    >
                      <Trash2 className="h-3 w-3" />
                      Xóa sạch nhóm {getKindLabel(kind)}
                    </button>
                  )}
                </div>
                <div className="divide-y divide-[#E2E5E9] rounded-md border border-[#E2E5E9] overflow-hidden">
                  {list.map((ver) => {
                    const isBusyRow = busyVersionId === ver.versionId;
                    const canSwitch = ver.commitState === 'committed' && !ver.isActive;
                    const metaDetails = parseVersionMetadataDetails(ver);
                    return (
                      <div
                        key={ver.versionId}
                        className="p-3.5 bg-white flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3"
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-semibold text-[#1F2429]">
                              {formatShortLocalityText(ver.versionLabel)}
                            </span>
                            <span className="text-[11px] font-medium text-[#374151] bg-[#F3F4F6] border border-[#E5E7EB] px-2 py-0.5 rounded">
                              {formatShortLocalityLabel(metaDetails.regionLabel)}
                            </span>
                            {ver.isActive && (
                              <span className="text-[11px] font-semibold text-[#0B5D3F] bg-[#ECF7F2] border border-[#B8DEC9] px-2 py-0.5 rounded">
                                Đang kích hoạt
                              </span>
                            )}
                            {ver.commitState !== 'committed' && (
                              <span className="text-[11px] font-semibold text-[#B45309] bg-[#FFFBEB] border border-[#FDE68A] px-2 py-0.5 rounded">
                                {ver.commitState === 'staging'
                                  ? 'Staging (chưa xác nhận)'
                                  : 'Aborted (đã hủy)'}
                              </span>
                            )}
                          </div>
                          <div className="text-xs text-[#4B5563] flex flex-wrap gap-x-3 gap-y-0.5">
                            <span className="font-mono">{ver.versionId}</span>
                            <span>
                              {ver.verifiedRowCount.toLocaleString('vi-VN')}/
                              {ver.expectedRowCount.toLocaleString('vi-VN')} dòng (
                              {ver.spatialRecordsCount} GPS)
                            </span>
                            <span>Hiệu lực: {ver.effectiveDate}</span>
                            <span>Nạp lúc: {formatDateTimeVi(ver.importedAt)}</span>
                          </div>
                          <div className="text-[11px] text-[#6B7280] flex flex-wrap gap-x-3 gap-y-0.5">
                            <span>Tệp: {ver.sourceFileName || '—'}</span>
                            <span>Người nạp: {ver.importedByEmail || 'Admin'}</span>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          {canSwitch && (
                            <button
                              type="button"
                              disabled={isBusyRow}
                              onClick={() =>
                                void handleActivateOrRollback(
                                  ver,
                                  overview?.activePointers[kind] ? 'rollback' : 'activate'
                                )
                              }
                              className="banking-btn-secondary !min-h-[34px] !px-3 !text-xs"
                            >
                              {isBusyRow ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <RotateCcw className="h-3.5 w-3.5" />
                              )}
                              {overview?.activePointers[kind]
                                ? 'Khôi phục phiên bản này'
                                : 'Kích hoạt'}
                            </button>
                          )}
                          {ver.commitState === 'staging' && (
                            <button
                              type="button"
                              disabled={isBusyRow}
                              onClick={() => void handleAbortStaging(ver)}
                              className="banking-btn-secondary !min-h-[34px] !px-3 !text-xs"
                            >
                              Hủy staging
                            </button>
                          )}
                          {ver.commitState === 'committed' && (
                            <button
                              type="button"
                              disabled={isBusyRow}
                              onClick={() => void handleExportJsonBackup(ver)}
                              className="banking-btn-secondary !min-h-[34px] !px-3 !text-xs"
                            >
                              <Download className="h-3.5 w-3.5" />
                              Xuất JSON
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={isBusyRow || deletingVersion}
                            onClick={() => openDeleteConfirmation(ver)}
                            className="inline-flex items-center justify-center gap-1.5 rounded-md border border-[#FECACA] bg-white px-3 min-h-[34px] text-xs font-semibold text-[#B91C1C] hover:bg-[#FEF2F2] disabled:opacity-50 cursor-pointer transition-colors"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            Xóa dữ liệu
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* 4. Immutable Activation & Rollback Audit Log */}
      <section className="banking-card p-5 space-y-3">
        <div>
          <h2 className="banking-section-title">
            Nhật ký dữ liệu
          </h2>
        </div>

        {(overview?.activationHistory.length ?? 0) === 0 ? (
          <div className="rounded-md border border-[#E2E5E9] bg-[#F8F9FA] px-3.5 py-3 text-xs text-[#6B7280]">
            Chưa có sự kiện kích hoạt, khôi phục hoặc xóa dữ liệu nào.
          </div>
        ) : (
          <div className="divide-y divide-[#E2E5E9] rounded-md border border-[#E2E5E9] max-h-64 overflow-y-auto">
            {overview!.activationHistory.slice(0, 30).map((evt) => (
              <div
                key={evt.eventId}
                className="p-3 bg-white text-xs flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1.5"
              >
                <div className="space-y-0.5">
                  <div className="font-semibold text-[#1F2429]">
                    <span
                      className={
                        evt.action === 'delete'
                          ? 'text-[#B91C1C]'
                          : evt.action === 'rollback'
                          ? 'text-[#B45309]'
                          : 'text-[#0B5D3F]'
                      }
                    >
                      [
                      {evt.action === 'delete'
                        ? 'XÓA DỮ LIỆU'
                        : evt.action === 'rollback'
                        ? 'KHÔI PHỤC'
                        : 'KÍCH HOẠT'}
                      ]
                    </span>{' '}
                    {getKindLabel(evt.datasetKind)}:{' '}
                    {evt.action === 'delete' ? (
                      <>
                        <span className="font-mono text-[#B91C1C] line-through">
                          {evt.fromVersionId || '(đã xóa)'}
                        </span>
                        {evt.toVersionId ? (
                          <>
                            {' '}
                            →{' '}
                            <span className="font-mono text-[#0B5D3F]">
                              chuyển sang {evt.toVersionId}
                            </span>
                          </>
                        ) : null}
                      </>
                    ) : (
                      <>
                        <span className="font-mono text-[#6B7280]">
                          {evt.fromVersionId || '(chưa có)'}
                        </span>{' '}
                        → <span className="font-mono text-[#0B5D3F]">{evt.toVersionId}</span>
                      </>
                    )}
                  </div>
                  {evt.reason && (
                    <div className="text-[#4B5563]">{formatShortLocalityText(evt.reason)}</div>
                  )}
                </div>
                <div className="text-[11px] text-[#6B7280] sm:text-right shrink-0">
                  <div>{evt.actorEmail}</div>
                  <div className="font-mono">{formatDateTimeVi(evt.createdAt)}</div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 5. PDF Source Metadata Catalog (/pdf_documents) */}
      <section className="banking-card p-5 space-y-4">
        <div>
          <h2 className="banking-section-title flex items-center gap-2">
            <FileText className="h-4 w-4 text-[#09a463]" />
            Văn bản tham chiếu
          </h2>
        </div>

        <form onSubmit={(e) => void handleSavePdfMetadata(e)} className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label htmlFor="pdf-title" className="banking-label">
              Tên văn bản / Báo cáo *
            </label>
            <input
              id="pdf-title"
              required
              value={pdfTitle}
              onChange={(e) => setPdfTitle(e.target.value)}
              placeholder="VD: Nghị quyết 15/2025/NQ-HĐND"
              className="banking-input"
            />
          </div>
          <div>
            <label htmlFor="pdf-filename" className="banking-label">
              Tên file PDF *
            </label>
            <div className="flex gap-1.5">
              <input
                id="pdf-filename"
                required
                value={pdfFileName}
                onChange={(e) => setPdfFileName(e.target.value)}
                placeholder="NQ15_2025_KhanhHoa.pdf"
                className="banking-input flex-1"
              />
              <label className="banking-btn-secondary !min-h-[40px] !px-2.5 cursor-pointer shrink-0">
                <Upload className="h-3.5 w-3.5" />
                <input
                  type="file"
                  accept=".pdf"
                  onChange={handlePdfFilePick}
                  className="hidden"
                />
              </label>
            </div>
          </div>
          <div>
            <label htmlFor="pdf-cat" className="banking-label">
              Phân loại tài liệu
            </label>
            <select
              id="pdf-cat"
              value={pdfCategory}
              onChange={(e) =>
                setPdfCategory(e.target.value as PdfReferenceDocument['documentCategory'])
              }
              className="banking-input"
            >
              <option value="bang_gia_nha_nuoc">Bảng giá đất Nhà nước</option>
              <option value="bao_cao_ecovis">Báo cáo ECOVIS</option>
              <option value="quy_dinh_he_so_k">Quy định Hệ số K</option>
              <option value="khac">Tài liệu tham khảo khác</option>
            </select>
          </div>
          <div>
            <label htmlFor="pdf-eff" className="banking-label">
              Ngày hiệu lực / Ban hành
            </label>
            <input
              id="pdf-eff"
              value={pdfEffectiveDate}
              onChange={(e) => setPdfEffectiveDate(e.target.value)}
              placeholder="01/01/2026"
              className="banking-input"
            />
          </div>
          <div>
            <label htmlFor="pdf-pages" className="banking-label">
              Số trang
            </label>
            <input
              id="pdf-pages"
              type="number"
              min={1}
              max={50000}
              value={pdfPageCount}
              onChange={(e) => setPdfPageCount(e.target.value)}
              placeholder="VD: 248"
              className="banking-input font-mono"
            />
          </div>
          <div>
            <label htmlFor="pdf-note" className="banking-label">
              Ghi chú phụ lục
            </label>
            <input
              id="pdf-note"
              value={pdfAppendixNote}
              onChange={(e) => setPdfAppendixNote(e.target.value)}
              placeholder="VD: Trang 235–241 Khánh Sơn"
              className="banking-input"
            />
          </div>
          <div className="sm:col-span-3 flex justify-end">
            <button type="submit" disabled={savingPdf} className="banking-btn-primary">
              {savingPdf && <Loader2 className="h-4 w-4 animate-spin" />}
              Lưu danh mục tài liệu PDF
            </button>
          </div>
        </form>

        {(overview?.pdfDocuments.length ?? 0) > 0 && (
          <div className="divide-y divide-[#E2E5E9] rounded-md border border-[#E2E5E9]">
            {overview!.pdfDocuments.map((pdf) => (
              <div
                key={pdf.id}
                className="p-3 bg-white flex items-center justify-between gap-3 text-xs"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="font-semibold text-[#1F2429] truncate">{pdf.documentTitle}</div>
                  <div className="text-[#6B7280] flex flex-wrap gap-x-3">
                    <span className="font-mono">{pdf.fileName}</span>
                    {pdf.effectiveDate && <span>Hiệu lực: {pdf.effectiveDate}</span>}
                    {pdf.pageCount && <span>{pdf.pageCount} trang</span>}
                    {pdf.appendixNote && <span>{pdf.appendixNote}</span>}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void handleDeletePdf(pdf.id)}
                  className="text-[#B91C1C] hover:bg-[#FEF2F2] p-2 rounded cursor-pointer shrink-0"
                  title="Xóa mục tài liệu"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Safe Single-Version or Combined Locality Bundle Deletion Confirmation Modal (TASK 1) */}
      {((deleteTarget && deleteTargetDetails) || deleteBundleTarget) && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-version-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
        >
          <div className="w-full max-w-lg rounded-lg border border-[#E2E5E9] bg-white shadow-xl overflow-hidden">
            <div className="flex items-center justify-between gap-3 border-b border-[#E2E5E9] px-5 py-3.5 bg-[#FEF2F2]">
              <h3
                id="delete-version-modal-title"
                className="text-sm font-bold text-[#991B1B] flex items-center gap-2"
              >
                <AlertTriangle className="h-4 w-4 shrink-0" />
                Xác nhận xóa dữ liệu phiên bản
              </h3>
              <button
                type="button"
                disabled={deletingVersion}
                onClick={closeDeleteConfirmation}
                className="rounded p-1 text-[#6B7280] hover:bg-white/70 hover:text-[#1F2429] cursor-pointer"
                aria-label="Đóng hộp thoại xác nhận xóa"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {deleteBundleTarget ? (
              <div className="p-5 space-y-4 text-xs text-[#374151]">
                <p className="leading-relaxed">
                  Thao tác này sẽ xóa đồng bộ cả dữ liệu <strong>Giá Nhà nước</strong> và{' '}
                  <strong>ECOVIS</strong> thuộc phiên bản địa bàn{' '}
                  <strong>{deleteBundleTarget.shortRegionLabel}</strong> được chọn bên dưới.
                </p>

                <div className="rounded-md border border-[#E2E5E9] bg-[#F8F9FA] p-3.5 space-y-1.5">
                  <div className="flex justify-between gap-2">
                    <span className="text-[#6B7280]">Địa bàn:</span>
                    <span className="font-semibold text-[#1F2429]">
                      {deleteBundleTarget.shortRegionLabel}
                    </span>
                  </div>
                  {deleteBundleTarget.stateVersion && (
                    <div className="flex justify-between gap-2">
                      <span className="text-[#6B7280]">Giá Nhà nước:</span>
                      <span className="font-mono text-[#0B5D3F]">
                        {deleteBundleTarget.stateVersion.versionId} (
                        {deleteBundleTarget.stateVersion.verifiedRowCount.toLocaleString('vi-VN')}{' '}
                        dòng)
                      </span>
                    </div>
                  )}
                  {deleteBundleTarget.ecovisVersion && (
                    <div className="flex justify-between gap-2">
                      <span className="text-[#6B7280]">ECOVIS:</span>
                      <span className="font-mono text-[#1D4ED8]">
                        {deleteBundleTarget.ecovisVersion.versionId} (
                        {deleteBundleTarget.ecovisVersion.verifiedRowCount.toLocaleString('vi-VN')}{' '}
                        dòng)
                      </span>
                    </div>
                  )}
                  <div className="flex justify-between gap-2">
                    <span className="text-[#6B7280]">Thời điểm nạp:</span>
                    <span className="font-mono text-[#1F2429]">
                      {formatDateTimeVi(deleteBundleTarget.importedAt)}
                    </span>
                  </div>
                </div>

                {(bundleStateNeedsFallback || bundleEcovisNeedsFallback) && (
                  <div className="rounded-md border border-[#FDE68A] bg-[#FFFBEB] p-3.5 space-y-3 text-[#92400E]">
                    <div className="font-semibold flex items-center gap-1.5">
                      <ShieldAlert className="h-4 w-4 shrink-0" />
                      Cảnh báo ảnh hưởng: Phiên bản địa bàn này đang kích hoạt tra cứu công khai
                    </div>

                    {bundleStateNeedsFallback && (
                      <div className="space-y-1">
                        <div className="font-medium">Giá Nhà nước khi xóa phiên bản hiện hành:</div>
                        {bundleStateFallbackCandidates.length > 0 ? (
                          <select
                            value={deleteFallbackVersionId}
                            onChange={(e) => setDeleteFallbackVersionId(e.target.value)}
                            disabled={deletingVersion}
                            className="banking-input bg-white text-[#1F2429]"
                          >
                            {bundleStateFallbackCandidates.map((cand) => (
                              <option key={cand.versionId} value={cand.versionId}>
                                Chuyển sang: {cand.versionLabel} ({cand.verifiedRowCount} dòng)
                              </option>
                            ))}
                            <option value={DEACTIVATE_NO_FALLBACK_VALUE}>
                              Không chuyển sang phiên bản khác (gỡ kích hoạt và xóa sạch)
                            </option>
                          </select>
                        ) : (
                          <p>
                            Đây là phiên bản Giá Nhà nước duy nhất — hệ thống sẽ gỡ kích hoạt và xóa sạch bản ghi.
                          </p>
                        )}
                      </div>
                    )}

                    {bundleEcovisNeedsFallback && (
                      <div className="space-y-1">
                        <div className="font-medium">ECOVIS khi xóa phiên bản hiện hành:</div>
                        {bundleEcovisFallbackCandidates.length > 0 ? (
                          <select
                            value={deleteEcovisFallbackVersionId}
                            onChange={(e) => setDeleteEcovisFallbackVersionId(e.target.value)}
                            disabled={deletingVersion}
                            className="banking-input bg-white text-[#1F2429]"
                          >
                            {bundleEcovisFallbackCandidates.map((cand) => (
                              <option key={cand.versionId} value={cand.versionId}>
                                Chuyển sang: {cand.versionLabel} ({cand.verifiedRowCount} dòng)
                              </option>
                            ))}
                            <option value={DEACTIVATE_NO_FALLBACK_VALUE}>
                              Không chuyển sang phiên bản khác (gỡ kích hoạt và xóa sạch)
                            </option>
                          </select>
                        ) : (
                          <p>
                            Đây là phiên bản ECOVIS duy nhất — hệ thống sẽ gỡ kích hoạt và xóa sạch bản ghi.
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                )}

                <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#E2E5E9]">
                  <button
                    type="button"
                    disabled={deletingVersion}
                    onClick={closeDeleteConfirmation}
                    className="banking-btn-secondary !min-h-[38px] !px-4 !text-xs"
                  >
                    Hủy
                  </button>
                  <button
                    type="button"
                    disabled={
                      deletingVersion ||
                      (bundleStateNeedsFallback && !deleteFallbackVersionId) ||
                      (bundleEcovisNeedsFallback && !deleteEcovisFallbackVersionId)
                    }
                    onClick={() => void handleConfirmDeleteVersion()}
                    className="inline-flex items-center justify-center gap-1.5 rounded-md bg-[#DC2626] px-4 min-h-[38px] text-xs font-semibold text-white hover:bg-[#B91C1C] disabled:opacity-50 cursor-pointer transition-colors"
                  >
                    {deletingVersion ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Trash2 className="h-3.5 w-3.5" />
                    )}
                    <span>{deletingVersion ? 'Đang xóa dữ liệu...' : 'Xác nhận xóa dữ liệu'}</span>
                  </button>
                </div>
              </div>
            ) : (
              deleteTarget &&
              deleteTargetDetails && (
                <div className="p-5 space-y-4 text-xs text-[#374151]">
                  <p className="leading-relaxed">
                    Thao tác này chỉ xóa duy nhất phiên bản được chọn bên dưới cùng các bản ghi giá đất thuộc phiên bản đó. Không ảnh hưởng đến các phiên bản khác hoặc nhóm dữ liệu khác.
                  </p>

                  <div className="rounded-md border border-[#E2E5E9] bg-[#F8F9FA] p-3.5 space-y-1.5">
                    <div className="flex justify-between gap-2">
                      <span className="text-[#6B7280]">Tên phiên bản:</span>
                      <span className="font-semibold text-[#1F2429] text-right">
                        {formatShortLocalityText(deleteTarget.versionLabel)}
                      </span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-[#6B7280]">Mã phiên bản:</span>
                      <span className="font-mono text-[#1F2429]">{deleteTarget.versionId}</span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-[#6B7280]">Địa bàn:</span>
                      <span className="font-semibold text-[#1F2429]">
                        {formatShortLocalityLabel(deleteTargetDetails.regionLabel)}
                      </span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-[#6B7280]">Loại dữ liệu:</span>
                      <span className="font-semibold text-[#1F2429]">
                        {getKindLabel(deleteTarget.datasetKind)}
                      </span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-[#6B7280]">Số bản ghi:</span>
                      <span className="font-mono text-[#1F2429]">
                        {deleteTarget.verifiedRowCount.toLocaleString('vi-VN')}/
                        {deleteTarget.expectedRowCount.toLocaleString('vi-VN')} dòng
                      </span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-[#6B7280]">Thời điểm nạp:</span>
                      <span className="font-mono text-[#1F2429]">
                        {formatDateTimeVi(deleteTarget.importedAt)}
                      </span>
                    </div>
                  </div>

                  {deleteTargetRequiresPointerFallback && (
                    <div className="rounded-md border border-[#FDE68A] bg-[#FFFBEB] p-3.5 space-y-2.5 text-[#92400E]">
                      <div className="font-semibold flex items-center gap-1.5">
                        <ShieldAlert className="h-4 w-4 shrink-0" />
                        Cảnh báo ảnh hưởng: Phiên bản này đang được kích hoạt tra cứu công khai
                      </div>
                      {deleteFallbackCandidates.length > 0 ? (
                        <div className="space-y-1.5">
                          <p className="leading-relaxed">
                            Chọn phiên bản thay thế để chuyển dữ liệu hiện hành trước khi xóa, hoặc chọn gỡ kích hoạt để xóa sạch:
                          </p>
                          <select
                            value={deleteFallbackVersionId}
                            onChange={(e) => setDeleteFallbackVersionId(e.target.value)}
                            disabled={deletingVersion}
                            className="banking-input bg-white text-[#1F2429]"
                          >
                            {deleteFallbackCandidates.map((cand) => (
                              <option key={cand.versionId} value={cand.versionId}>
                                {cand.versionLabel} ({cand.verifiedRowCount} dòng · {cand.effectiveDate})
                              </option>
                            ))}
                            <option value={DEACTIVATE_NO_FALLBACK_VALUE}>
                              Không chuyển sang phiên bản khác (gỡ kích hoạt và xóa sạch phiên bản này)
                            </option>
                          </select>
                        </div>
                      ) : (
                        <p className="leading-relaxed">
                          Đây là phiên bản đã xác nhận <strong>duy nhất</strong> đang kích hoạt cho nhóm{' '}
                          <strong>{getKindLabel(deleteTarget.datasetKind)}</strong>. Khi xác nhận xóa, hệ thống sẽ gỡ kích hoạt nhóm dữ liệu này và xóa sạch toàn bộ bản ghi của phiên bản.
                        </p>
                      )}
                    </div>
                  )}

                  <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#E2E5E9]">
                    <button
                      type="button"
                      disabled={deletingVersion}
                      onClick={closeDeleteConfirmation}
                      className="banking-btn-secondary !min-h-[38px] !px-4 !text-xs"
                    >
                      Hủy
                    </button>
                    <button
                      type="button"
                      disabled={
                        deletingVersion ||
                        (deleteTargetRequiresPointerFallback && !deleteFallbackVersionId)
                      }
                      onClick={() => void handleConfirmDeleteVersion()}
                      className="inline-flex items-center justify-center gap-1.5 rounded-md bg-[#DC2626] px-4 min-h-[38px] text-xs font-semibold text-white hover:bg-[#B91C1C] disabled:opacity-50 cursor-pointer transition-colors"
                    >
                      {deletingVersion ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="h-3.5 w-3.5" />
                      )}
                      <span>{deletingVersion ? 'Đang xóa dữ liệu...' : 'Xác nhận xóa dữ liệu'}</span>
                    </button>
                  </div>
                </div>
              )
            )}
          </div>
        </div>
      )}

      {/* Purge All Versions Confirmation Modal */}
      {purgeTargetKind && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="purge-versions-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
        >
          <div className="w-full max-w-lg rounded-lg border border-[#E2E5E9] bg-white shadow-xl overflow-hidden">
            <div className="flex items-center justify-between gap-3 border-b border-[#E2E5E9] px-5 py-3.5 bg-[#FEF2F2]">
              <h3
                id="purge-versions-modal-title"
                className="text-sm font-bold text-[#991B1B] flex items-center gap-2"
              >
                <AlertTriangle className="h-4 w-4 shrink-0" />
                Xác nhận xóa sạch dữ liệu phiên bản
              </h3>
              <button
                type="button"
                disabled={purgingAll}
                onClick={() => setPurgeTargetKind(null)}
                className="rounded p-1 text-[#6B7280] hover:bg-white/70 hover:text-[#1F2429] cursor-pointer"
                aria-label="Đóng hộp thoại xóa sạch"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs text-[#374151]">
              <p className="leading-relaxed">
                Bạn đang yêu cầu <strong>xóa sạch toàn bộ phiên bản và bản ghi giá đất</strong> của{' '}
                <strong>
                  {purgeTargetKind === 'all'
                    ? 'tất cả các nhóm dữ liệu (Giá Nhà nước, ECOVIS, Thị trường, Hệ số K)'
                    : `nhóm ${getKindLabel(purgeTargetKind)}`}
                </strong>{' '}
                trên Cloud Firestore ({firestoreDatabaseId}).
              </p>

              <div className="rounded-md border border-[#FDE68A] bg-[#FFFBEB] p-3.5 space-y-1.5 text-[#92400E]">
                <div className="font-semibold flex items-center gap-1.5">
                  <ShieldAlert className="h-4 w-4 shrink-0" />
                  Lưu ý quan trọng
                </div>
                <p className="leading-relaxed">
                  Thao tác này sẽ gỡ kích hoạt dữ liệu tra cứu hiện hành, xóa toàn bộ metadata phiên bản và xóa sạch mọi bản ghi trong <code className="font-mono">/dataset_records</code> thuộc phạm vi đã chọn để bạn nạp lại dữ liệu Excel mới hoàn toàn từ đầu.
                </p>
              </div>

              {purgeProgressMsg && (
                <div className="rounded-md border border-[#D4E4DC] bg-[#F2F8F5] px-3.5 py-2.5 text-xs text-[#0B5D3F] flex items-center gap-2">
                  <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                  <span>{purgeProgressMsg}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-[#E2E5E9]">
                <button
                  type="button"
                  disabled={purgingAll}
                  onClick={() => setPurgeTargetKind(null)}
                  className="banking-btn-secondary !min-h-[38px] !px-4 !text-xs"
                >
                  Hủy
                </button>
                <button
                  type="button"
                  disabled={purgingAll}
                  onClick={() => void handleConfirmPurgeVersions()}
                  className="inline-flex items-center justify-center gap-1.5 rounded-md bg-[#DC2626] px-4 min-h-[38px] text-xs font-semibold text-white hover:bg-[#B91C1C] disabled:opacity-50 cursor-pointer transition-colors"
                >
                  {purgingAll ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Trash2 className="h-3.5 w-3.5" />
                  )}
                  <span>{purgingAll ? 'Đang xóa sạch dữ liệu...' : 'Xác nhận xóa sạch'}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
