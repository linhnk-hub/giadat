import { createWorker, PSM, type LoggerMessage, type Worker } from 'tesseract.js';
import {
  extractAddressFromOcrText,
  hasMeaningfulOcrOverlayText,
  parseImageOcrText,
  type OcrCoordinateConfidence,
  type OcrCoordinateConsensus,
  type OcrCoordinatePassCandidate,
  type ParsedImageOcrResult,
} from './imageOcrParser';
import { haversineDistanceMeters } from './osmRoadGeometry';

export interface BrowserOcrProgress {
  stage: string;
  progress: number; // 0..100
}

export interface BrowserImageOcrOptions {
  cameraModel?: string | null;
  software?: string | null;
  hasExifGps?: boolean;
  fileName?: string | null;
}

export interface BrowserImageOcrOutcome {
  ok: boolean;
  parsed: ParsedImageOcrResult;
  skippedNoOverlay?: boolean;
  errorMessage?: string;
}

export type PreprocessMode =
  | 'auto_contrast'
  | 'invert_white_text'
  | 'bright_text_binary'
  | 'dark_text_contrast';

export interface OcrPassObservation {
  passName: string;
  parsed: ParsedImageOcrResult;
}

/**
 * Maximum spatial difference (meters) allowed between independent OCR passes
 * to be considered in consensus. Differences above this threshold flag a conflict
 * requiring manual user review (e.g. a 1-digit misread like 108.946820 vs 108.846820
 * is ~10.9 km and will immediately be flagged).
 */
export const OCR_CONSENSUS_MAX_DIFF_METERS = 15;

const MAX_CANVAS_EDGE = 2200;
const MIN_STRIP_WIDTH = 1600;

let sharedWorkerPromise: Promise<Worker> | null = null;
let activeProgressHandler: ((progress: BrowserOcrProgress) => void) | null = null;

function mapLoggerToProgress(msg: LoggerMessage): BrowserOcrProgress | null {
  const pct = Math.max(0, Math.min(100, Math.round((msg.progress || 0) * 100)));
  if (msg.status === 'loading tesseract core' || msg.status === 'initializing tesseract') {
    return {
      stage: 'Đang khởi tạo bộ nhận diện chữ trên trình duyệt...',
      progress: Math.min(20, pct),
    };
  }
  if (msg.status === 'loading language traineddata' || msg.status === 'initializing api') {
    return {
      stage: 'Đang tải dữ liệu nhận diện tiếng Việt (chỉ lần đầu)...',
      progress: 18 + Math.round(pct * 0.25),
    };
  }
  if (msg.status === 'recognizing text') {
    return {
      stage: 'Đang đọc địa chỉ & tọa độ trên ảnh...',
      progress: 45 + Math.round(pct * 0.5),
    };
  }
  return null;
}

async function getOrCreateOcrWorker(): Promise<Worker> {
  if (!sharedWorkerPromise) {
    sharedWorkerPromise = createWorker('vie+eng', 1, {
      logger: (msg) => {
        if (!activeProgressHandler) return;
        const mapped = mapLoggerToProgress(msg);
        if (mapped) activeProgressHandler(mapped);
      },
    }).catch((err) => {
      sharedWorkerPromise = null;
      throw err;
    });
  }
  return sharedWorkerPromise;
}

function loadImageElement(file: File): Promise<{ img: HTMLImageElement; objectUrl: string }> {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => resolve({ img, objectUrl });
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('Không thể giải mã hình ảnh để nhận diện chữ.'));
    };
    img.src = objectUrl;
  });
}

/**
 * Pure RGBA pixel preprocessing shared by canvas OCR and Node verification tests.
 * Handles dark translucent GeoSnapCam overlays (white/light-gray text on dark bars),
 * light cards (dark text on bright bars), and percentile contrast stretching.
 */
export function preprocessRgbaBuffer(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  mode: PreprocessMode
): void {
  const pixelCount = width * height;
  if (pixelCount <= 0) return;

  const gray = new Uint8Array(pixelCount);
  const hist = new Uint32Array(256);
  let lumSum = 0;

  for (let p = 0, i = 0; p < pixelCount; p++, i += 4) {
    const lum = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
    gray[p] = lum;
    hist[lum] += 1;
    lumSum += lum;
  }

  // Compute 2nd and 98th percentile luminance to resist isolated specular/black outliers
  const lowCut = Math.floor(pixelCount * 0.02);
  const highCut = Math.floor(pixelCount * 0.98);
  let acc = 0;
  let pLow = 0;
  let pHigh = 255;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= lowCut) {
      pLow = v;
      break;
    }
  }
  acc = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= highCut) {
      pHigh = v;
      break;
    }
  }

  const avgLum = lumSum / pixelCount;
  const span = Math.max(16, pHigh - pLow);

  // For bright_text_binary: isolate bright/white/light-gray GeoSnapCam overlay text
  // over dark semi-transparent bars using adaptive bright-foreground thresholding.
  if (mode === 'bright_text_binary') {
    // Find threshold separating dark backdrop from white/light-gray overlay glyphs
    const bottomThreshold = Math.max(115, Math.min(185, Math.round(pLow + span * 0.52)));
    for (let p = 0, i = 0; p < pixelCount; p++, i += 4) {
      const g = gray[p];
      // Softly preserve anti-aliased edges around threshold so small digits remain crisp
      let val: number;
      if (g >= bottomThreshold + 18) {
        val = 0; // Crisp black ink for bright overlay text
      } else if (g <= bottomThreshold - 18) {
        val = 255; // Pure white background
      } else {
        const ratio = (g - (bottomThreshold - 18)) / 36;
        val = Math.round(255 * (1 - ratio));
      }
      data[i] = val;
      data[i + 1] = val;
      data[i + 2] = val;
      data[i + 3] = 255;
    }
    return;
  }

  const shouldInvert =
    mode === 'invert_white_text' || (mode === 'auto_contrast' && avgLum < 132);

  for (let p = 0, i = 0; p < pixelCount; p++, i += 4) {
    let val = Math.round(((gray[p] - pLow) / span) * 255);
    if (val < 0) val = 0;
    if (val > 255) val = 255;

    if (shouldInvert) {
      val = 255 - val;
    }

    // S-curve contrast enhancement to sharpen small coordinate digits & decimal dots
    if (val < 115) {
      val = Math.max(0, Math.round(val * 0.78));
    } else if (val > 145) {
      val = Math.min(255, Math.round(145 + (val - 145) * 1.18));
    }

    data[i] = val;
    data[i + 1] = val;
    data[i + 2] = val;
    data[i + 3] = 255;
  }
}

/**
 * Render a crop/region of an image to an offscreen canvas with upscaling and
 * targeted contrast preprocessing for GeoSnapCam / GPS camera overlays.
 */
function preprocessRegionToCanvas(
  img: HTMLImageElement,
  region: { sx: number; sy: number; sw: number; sh: number },
  options: { maxEdge: number; minWidth?: number; maxScale?: number; mode: PreprocessMode }
): HTMLCanvasElement {
  const { sx, sy, sw, sh } = region;
  const longest = Math.max(sw, sh, 1);
  let scale = longest > options.maxEdge ? options.maxEdge / longest : 1;

  if (options.minWidth && sw * scale < options.minWidth) {
    const cap = options.maxScale ?? 3.0;
    scale = Math.min(cap, options.minWidth / Math.max(sw, 1));
  }

  const targetW = Math.max(1, Math.round(sw * scale));
  const targetH = Math.max(1, Math.round(sh * scale));

  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return canvas;

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, targetW, targetH);
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, targetW, targetH);

  const imgData = ctx.getImageData(0, 0, targetW, targetH);
  preprocessRgbaBuffer(imgData.data, targetW, targetH, options.mode);
  ctx.putImageData(imgData, 0, 0);
  return canvas;
}

function confidenceRank(c: OcrCoordinateConfidence | null): number {
  if (c === 'high') return 3;
  if (c === 'medium') return 2;
  if (c === 'low') return 1;
  return 0;
}

function addressRichness(addr: ParsedImageOcrResult['address']): number {
  const hasAny = Boolean(
    addr.rawAddress || addr.streetName || addr.wardCommune || addr.districtCity
  );
  if (!hasAny) return 0;
  let score = 0;
  if (addr.districtCity) score += 4;
  if (addr.wardCommune) score += 4;
  if (addr.streetName) score += 3;
  if (addr.matchedCatalog) score += 2;
  if (addr.rawAddress) score += 1;
  return score;
}

function extractSignalDowngradeReasons(parsed: ParsedImageOcrResult): string[] {
  const fromCandidate = parsed.coordinatePassCandidates?.[0]?.downgradeReasons;
  if (Array.isArray(fromCandidate)) {
    return [...fromCandidate];
  }
  const reasons: string[] = [];
  if (parsed.coordinateHadCharSubstitution) {
    reasons.push('Có ký tự dễ nhầm số được chuẩn hóa (O/Q→0 hoặc l/I/|→1)');
  }
  if (parsed.coordinateHadWhitespaceRepair) {
    reasons.push('Có khoảng trắng bị tách trong chuỗi tọa độ đã được ghép lại');
  }
  if (parsed.coordinateHadLabelVariant) {
    reasons.push('Nhãn LAT/LON bị biến dạng OCR (VD: L0N, 1ON, LDN)');
  }
  if (parsed.coordinateMinDecimals !== null && parsed.coordinateMinDecimals !== undefined && parsed.coordinateMinDecimals < 4) {
    reasons.push(`Số chữ số thập phân thấp (${parsed.coordinateMinDecimals} chữ số, cần >= 4)`);
  }
  return reasons;
}

function isCleanHighPass(parsed: ParsedImageOcrResult): boolean {
  return (
    parsed.hasCoordinates &&
    parsed.coordinateConfidence === 'high' &&
    !parsed.coordinateHadCharSubstitution &&
    !parsed.coordinateHadWhitespaceRepair &&
    !parsed.coordinateHadLabelVariant &&
    extractSignalDowngradeReasons(parsed).length === 0
  );
}

/**
 * Aggregate independent OCR passes without EVER concatenating rawText to cross-pair
 * LAT from one pass with LON from another pass.
 *
 * Rules:
 * - Coordinates are compared strictly between independent passes that each extracted
 *   a complete valid (LAT, LON) pair.
 * - If any two passes disagree by > OCR_CONSENSUS_MAX_DIFF_METERS (15 m), marks
 *   coordinateConsensus = 'conflicting_passes' and coordinateConfidence = 'low'.
 * - Requires >= 2 clean agreeing passes to grant 'high' + 'confirmed_multi_pass'.
 * - Single-pass coordinate detections are never promoted to 'high' or auto-applied.
 */
export function aggregateOcrPassResults(passes: OcrPassObservation[]): ParsedImageOcrResult {
  const emptyParsed = parseImageOcrText('');
  if (passes.length === 0) return emptyParsed;

  const combinedRaw = passes
    .map((p) => p.parsed.rawText.trim())
    .filter((t) => t.length > 0)
    .join('\n');

  // Address extraction may safely inspect individual passes AND combined text
  // (addresses never cross-stitch LAT/LON).
  const combinedAddress = combinedRaw ? extractAddressFromOcrText(combinedRaw) : emptyParsed.address;
  const addressPool = [
    ...passes.map((p) => p.parsed.address),
    combinedAddress,
  ];
  addressPool.sort((a, b) => addressRichness(b) - addressRichness(a));
  const bestAddress = addressPool[0] ?? emptyParsed.address;
  const hasAddress = Boolean(
    bestAddress.rawAddress ||
      bestAddress.streetName ||
      bestAddress.wardCommune ||
      bestAddress.districtCity
  );

  const detectedLandType =
    passes.map((p) => p.parsed.detectedLandType).find((t) => Boolean(t)) || '';

  // Coordinates: STRICTLY from independent passes that each produced a complete valid pair
  const coordPasses = passes.filter(
    (p) =>
      p.parsed.hasCoordinates &&
      p.parsed.latitude !== null &&
      p.parsed.longitude !== null
  );

  const passCandidates: OcrCoordinatePassCandidate[] = coordPasses.map((p) => ({
    passName: p.passName,
    latitude: p.parsed.latitude!,
    longitude: p.parsed.longitude!,
    confidence: p.parsed.coordinateConfidence ?? 'low',
    matchedText: p.parsed.coordinateMatchedText ?? '',
    downgradeReasons: extractSignalDowngradeReasons(p.parsed),
  }));

  const anyInvalidDetected = passes.some((p) => p.parsed.invalidCoordinateDetected);

  if (coordPasses.length === 0) {
    return {
      rawText: combinedRaw,
      latitude: null,
      longitude: null,
      coordinateFormat: null,
      coordinateMatchedText: null,
      coordinateConfidence: null,
      coordinateConsensus: 'none',
      coordinatePassCount: 0,
      coordinateConflictMeters: null,
      coordinateReviewReasons: [],
      coordinatePassCandidates: [],
      coordinateHadCharSubstitution: false,
      coordinateHadWhitespaceRepair: false,
      coordinateHadLabelVariant: false,
      coordinateMinDecimals: null,
      invalidCoordinateDetected: anyInvalidDetected,
      address: bestAddress,
      detectedLandType,
      hasAddress,
      hasCoordinates: false,
    };
  }

  // Single pass only -> never 'high', never auto-apply
  if (coordPasses.length === 1) {
    const only = coordPasses[0].parsed;
    const signalReasons = extractSignalDowngradeReasons(only);
    const cappedConfidence: OcrCoordinateConfidence =
      only.coordinateConfidence === 'low' ? 'low' : 'medium';
    const reviewReasons = Array.from(
      new Set([
        ...signalReasons,
        'Chỉ có 1 lượt quét OCR đọc được tọa độ (chưa có xác nhận chéo từ lượt quét thứ 2).',
      ])
    );

    return {
      rawText: combinedRaw,
      latitude: only.latitude,
      longitude: only.longitude,
      coordinateFormat: only.coordinateFormat,
      coordinateMatchedText: only.coordinateMatchedText,
      coordinateConfidence: cappedConfidence,
      coordinateConsensus: 'single_pass_only',
      coordinatePassCount: 1,
      coordinateConflictMeters: null,
      coordinateReviewReasons: reviewReasons,
      coordinatePassCandidates: passCandidates,
      coordinateHadCharSubstitution: Boolean(only.coordinateHadCharSubstitution),
      coordinateHadWhitespaceRepair: Boolean(only.coordinateHadWhitespaceRepair),
      coordinateHadLabelVariant: Boolean(only.coordinateHadLabelVariant),
      coordinateMinDecimals: only.coordinateMinDecimals ?? null,
      invalidCoordinateDetected: false,
      address: bestAddress,
      detectedLandType,
      hasAddress,
      hasCoordinates: true,
    };
  }

  // >= 2 independent passes extracted coordinates: compute pairwise Haversine distance
  let maxPairwiseMeters = 0;
  for (let i = 0; i < coordPasses.length; i++) {
    for (let j = i + 1; j < coordPasses.length; j++) {
      const dist = haversineDistanceMeters(
        coordPasses[i].parsed.latitude!,
        coordPasses[i].parsed.longitude!,
        coordPasses[j].parsed.latitude!,
        coordPasses[j].parsed.longitude!
      );
      if (dist > maxPairwiseMeters) {
        maxPairwiseMeters = dist;
      }
    }
  }

  // Select representative pass by cleanliness & confidence rank (NEVER purely by decimal count)
  const rankedPasses = [...coordPasses].sort((a, b) => {
    const aReasons = extractSignalDowngradeReasons(a.parsed).length;
    const bReasons = extractSignalDowngradeReasons(b.parsed).length;
    if (aReasons !== bReasons) return aReasons - bReasons;
    return confidenceRank(b.parsed.coordinateConfidence) - confidenceRank(a.parsed.coordinateConfidence);
  });
  const representative = rankedPasses[0].parsed;

  if (maxPairwiseMeters > OCR_CONSENSUS_MAX_DIFF_METERS) {
    const conflictRounded = Math.round(maxPairwiseMeters);
    const signalReasons = Array.from(
      new Set(coordPasses.flatMap((p) => extractSignalDowngradeReasons(p.parsed)))
    );
    const reviewReasons = [
      `Phát hiện xung đột tọa độ giữa các lượt quét OCR (chênh lệch ${conflictRounded.toLocaleString('vi-VN')} m > ${OCR_CONSENSUS_MAX_DIFF_METERS} m) — cần đối chiếu và xác nhận thủ công.`,
      ...signalReasons,
    ];

    return {
      rawText: combinedRaw,
      latitude: representative.latitude,
      longitude: representative.longitude,
      coordinateFormat: representative.coordinateFormat,
      coordinateMatchedText: representative.coordinateMatchedText,
      coordinateConfidence: 'low',
      coordinateConsensus: 'conflicting_passes',
      coordinatePassCount: coordPasses.length,
      coordinateConflictMeters: conflictRounded,
      coordinateReviewReasons: reviewReasons,
      coordinatePassCandidates: passCandidates,
      coordinateHadCharSubstitution: coordPasses.some((p) => Boolean(p.parsed.coordinateHadCharSubstitution)),
      coordinateHadWhitespaceRepair: coordPasses.some((p) => Boolean(p.parsed.coordinateHadWhitespaceRepair)),
      coordinateHadLabelVariant: coordPasses.some((p) => Boolean(p.parsed.coordinateHadLabelVariant)),
      coordinateMinDecimals: representative.coordinateMinDecimals ?? null,
      invalidCoordinateDetected: false,
      address: bestAddress,
      detectedLandType,
      hasAddress,
      hasCoordinates: true,
    };
  }

  // All >= 2 independent passes agree within <= 15 m
  const cleanAgreeing = coordPasses.filter((p) => isCleanHighPass(p.parsed));
  let finalConfidence: OcrCoordinateConfidence;
  let reviewReasons: string[] = [];
  let hadCharSub = false;
  let hadWsRepair = false;
  let hadLabelVar = false;

  if (cleanAgreeing.length >= 2) {
    finalConfidence = 'high';
    reviewReasons = [];
  } else {
    const allReasons = Array.from(
      new Set(coordPasses.flatMap((p) => extractSignalDowngradeReasons(p.parsed)))
    );
    hadCharSub = coordPasses.some((p) => Boolean(p.parsed.coordinateHadCharSubstitution));
    hadWsRepair = coordPasses.some((p) => Boolean(p.parsed.coordinateHadWhitespaceRepair));
    hadLabelVar = coordPasses.some((p) => Boolean(p.parsed.coordinateHadLabelVariant));

    const minDec = coordPasses.reduce<number | null>((acc, p) => {
      const d = p.parsed.coordinateMinDecimals;
      if (d === null || d === undefined) return acc;
      return acc === null ? d : Math.min(acc, d);
    }, null);

    if (
      representative.coordinateConfidence === 'low' ||
      (minDec !== null && minDec < 4)
    ) {
      finalConfidence = 'low';
    } else {
      finalConfidence = 'medium';
    }
    reviewReasons =
      allReasons.length > 0
        ? allReasons
        : ['Chưa đủ 2 lượt quét sạch không hạ bậc — vui lòng kiểm tra kỹ trước khi xác nhận sử dụng tọa độ OCR.'];
  }

  const consensus: OcrCoordinateConsensus = 'confirmed_multi_pass';

  return {
    rawText: combinedRaw,
    latitude: representative.latitude,
    longitude: representative.longitude,
    coordinateFormat: representative.coordinateFormat,
    coordinateMatchedText: representative.coordinateMatchedText,
    coordinateConfidence: finalConfidence,
    coordinateConsensus: consensus,
    coordinatePassCount: coordPasses.length,
    coordinateConflictMeters: Math.round(maxPairwiseMeters),
    coordinateReviewReasons: reviewReasons,
    coordinatePassCandidates: passCandidates,
    coordinateHadCharSubstitution: hadCharSub,
    coordinateHadWhitespaceRepair: hadWsRepair,
    coordinateHadLabelVariant: hadLabelVar,
    coordinateMinDecimals: representative.coordinateMinDecimals ?? null,
    invalidCoordinateDetected: false,
    address: bestAddress,
    detectedLandType,
    hasAddress,
    hasCoordinates: true,
  };
}

/**
 * Safely merge two independent OCR pass results without concatenating rawText for
 * coordinate parsing (prevents cross-pass LAT + LON contamination).
 */
export function mergeOcrResults(
  primary: ParsedImageOcrResult,
  secondary: ParsedImageOcrResult
): ParsedImageOcrResult {
  const passes: OcrPassObservation[] = [];
  if (primary.rawText.trim() || primary.hasCoordinates || primary.hasAddress) {
    passes.push({ passName: 'pass_1', parsed: primary });
  }
  if (secondary.rawText.trim() || secondary.hasCoordinates || secondary.hasAddress) {
    passes.push({ passName: 'pass_2', parsed: secondary });
  }
  return aggregateOcrPassResults(passes);
}

/**
 * Isolate the coordinate segment on lines that contain explicit Lat/Lon labels
 * when a full-width bottom crop also picked up left-side mini-map noise on the same row
 * (e.g. "Google 50m | Lat 12.005860° Long 108.940467°"), while keeping all address lines intact.
 */
export function prioritizeGeoSnapCoordinateLines(rawText: string): string {
  if (!rawText) return '';
  const coordLineMarker =
    /\b(?:lat(?:itude)?|l[ạaâ]t|1at(?:itude)?|l4t|la1|lon(?:g(?:itude)?)?|lng|l0n(?:g(?:itude)?)?|1on(?:g(?:itude)?)?|1ng|ldn|lcn)\b\s*[.:=\-]?\s*[+-NS]?\s*[\dOoQqIl|]{1,3}[.,][\dOoQqIl|]{2,9}/i;

  return rawText
    .split(/\r?\n/)
    .map((line) => {
      const m = coordLineMarker.exec(line);
      if (!m || m.index <= 0) return line;
      const prefix = line.slice(0, m.index).trim();
      // If prefix before Lat/Lon does not itself contain a valid coordinate label, strip mini-map prefix noise
      if (
        prefix.length > 0 &&
        !/\b(?:lat(?:itude)?|lon(?:g(?:itude)?)?|lng|v[ĩi]\s*[đd][ộo]|kinh\s*[đd][ộo])\b/i.test(
          prefix
        )
      ) {
        return line.slice(m.index).trim();
      }
      return line;
    })
    .join('\n');
}

async function recognizeCanvas(
  worker: Worker,
  canvas: HTMLCanvasElement,
  psm: PSM = PSM.AUTO
): Promise<ParsedImageOcrResult> {
  try {
    await worker.setParameters({ tessedit_pageseg_mode: psm });
  } catch {
    // Proceed with default PSM if runtime ignores parameter update
  }
  const res = await worker.recognize(canvas);
  return parseImageOcrText(prioritizeGeoSnapCoordinateLines(res.data?.text || ''));
}

function hasHighConfidenceMultiPassConsensus(res: ParsedImageOcrResult): boolean {
  return (
    res.hasAddress &&
    res.hasCoordinates &&
    res.coordinateConsensus === 'confirmed_multi_pass' &&
    res.coordinateConfidence === 'high' &&
    (res.coordinateReviewReasons?.length ?? 0) === 0
  );
}

/**
 * Inspect EXIF / filename metadata to determine whether the photo was explicitly
 * produced by a GPS/address overlay app or by a default native phone camera.
 */
export function detectOverlayAppSignature(
  options?: BrowserImageOcrOptions
): 'overlay_app' | 'default_camera' | 'unknown' {
  if (!options) return 'unknown';
  const combinedMeta = [options.software, options.cameraModel, options.fileName]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join(' ')
    .toLowerCase();

  if (
    /\b(geosnap|geosnapcam|gps\s*map\s*camera|timestamp\s*camera|notecam|surveycam|timemark|map\s*camera|spotlens|gps\s*camera|watermark)\b/i.test(
      combinedMeta
    )
  ) {
    return 'overlay_app';
  }

  const cam = (options.cameraModel || '').trim();
  if (
    cam &&
    /\b(apple|iphone|ipad|samsung|sm-[a-z0-9]+|xiaomi|redmi|poco|oppo|vivo|google|pixel|realme|huawei|honor|oneplus|nokia|sony|canon|nikon|fujifilm)\b/i.test(
      cam
    )
  ) {
    return 'default_camera';
  }

  return 'unknown';
}

/**
 * Pure RGBA pixel analysis that checks whether an image contains a printed digital
 * text/address/GPS overlay stamp (such as GeoSnapCamera, GPS Map Camera, Timestamp Camera)
 * in the bottom 35% or top 25% of the frame.
 *
 * Printed overlay text produces multiple horizontal scanlines containing >= 8 narrow
 * (1..8 px) high-contrast achromatic/digital-ink glyph stroke transitions
 * (|L[x] - L[x±2]| >= 55). Standard photos taken with a phone's default camera app
 * (natural scenery, roads, land parcels, houses) lack these structured digital glyph rows.
 */
export function detectVisualTextOverlayInRgba(
  data: Uint8ClampedArray,
  width: number,
  height: number
): {
  hasTextOverlay: boolean;
  textScanlineCount: number;
  maxRowStrokes: number;
} {
  if (width < 32 || height < 32 || data.length < width * height * 4) {
    return { hasTextOverlay: false, textScanlineCount: 0, maxRowStrokes: 0 };
  }

  const lum = new Uint8Array(width * height);
  const sat = new Uint8Array(width * height);

  for (let p = 0, i = 0; p < width * height; p++, i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    lum[p] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
    const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
    const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
    sat[p] = maxC - minC;
  }

  const scanZones: Array<{ yStart: number; yEnd: number }> = [
    { yStart: Math.floor(height * 0.65), yEnd: height - 1 },
    { yStart: 0, yEnd: Math.floor(height * 0.25) },
  ];

  let totalTextScanlines = 0;
  let maxRowStrokes = 0;

  for (const zone of scanZones) {
    let zoneTextRows = 0;
    for (let y = zone.yStart; y <= zone.yEnd; y++) {
      const rowOffset = y * width;
      let brightStrokes = 0;
      let inBrightStroke = false;
      let brightStrokeWidth = 0;

      let darkStrokes = 0;
      let inDarkStroke = false;
      let darkStrokeWidth = 0;

      for (let x = 2; x < width - 2; x++) {
        const idx = rowOffset + x;
        const l = lum[idx];
        const s = sat[idx];

        // 1. Bright digital font ink (white/light-yellow/cyan) on darker background
        const isBrightInk =
          l >= 195 &&
          s <= 80 &&
          (l - lum[idx - 2] >= 55 || l - lum[idx + 2] >= 55);

        if (isBrightInk) {
          if (!inBrightStroke) {
            inBrightStroke = true;
            brightStrokeWidth = 1;
          } else {
            brightStrokeWidth += 1;
          }
        } else if (inBrightStroke) {
          if (brightStrokeWidth >= 1 && brightStrokeWidth <= 9) {
            brightStrokes += 1;
          }
          inBrightStroke = false;
          brightStrokeWidth = 0;
        }

        // 2. Crisp dark digital font ink on lighter background banner
        const isDarkInk =
          l <= 55 &&
          s <= 55 &&
          (lum[idx - 2] - l >= 55 || lum[idx + 2] - l >= 55);

        if (isDarkInk) {
          if (!inDarkStroke) {
            inDarkStroke = true;
            darkStrokeWidth = 1;
          } else {
            darkStrokeWidth += 1;
          }
        } else if (inDarkStroke) {
          if (darkStrokeWidth >= 1 && darkStrokeWidth <= 9) {
            darkStrokes += 1;
          }
          inDarkStroke = false;
          darkStrokeWidth = 0;
        }
      }

      if (inBrightStroke && brightStrokeWidth >= 1 && brightStrokeWidth <= 9) {
        brightStrokes += 1;
      }
      if (inDarkStroke && darkStrokeWidth >= 1 && darkStrokeWidth <= 9) {
        darkStrokes += 1;
      }

      const rowStrokes = Math.max(brightStrokes, darkStrokes);
      if (rowStrokes > maxRowStrokes) {
        maxRowStrokes = rowStrokes;
      }
      if (rowStrokes >= 8) {
        zoneTextRows += 1;
      }
    }
    totalTextScanlines += zoneTextRows;
  }

  return {
    hasTextOverlay: totalTextScanlines >= 4,
    textScanlineCount: totalTextScanlines,
    maxRowStrokes,
  };
}

function probeImageForVisualTextOverlay(img: HTMLImageElement): {
  hasTextOverlay: boolean;
  textScanlineCount: number;
  maxRowStrokes: number;
} {
  const natW = img.naturalWidth || img.width;
  const natH = img.naturalHeight || img.height;
  if (!natW || !natH) {
    return { hasTextOverlay: false, textScanlineCount: 0, maxRowStrokes: 0 };
  }
  const maxProbeEdge = 480;
  const scale = Math.min(1, maxProbeEdge / Math.max(natW, natH, 1));
  const probeW = Math.max(32, Math.round(natW * scale));
  const probeH = Math.max(32, Math.round(natH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = probeW;
  canvas.height = probeH;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    return { hasTextOverlay: true, textScanlineCount: 0, maxRowStrokes: 0 };
  }
  ctx.drawImage(img, 0, 0, probeW, probeH);
  const imgData = ctx.getImageData(0, 0, probeW, probeH);
  return detectVisualTextOverlayInRgba(imgData.data, probeW, probeH);
}

/**
 * Run 100% browser-side Vietnamese + English OCR on an uploaded GeoSnapCam/field photo
 * using tesseract.js.
 *
 * If the uploaded photo has no text/address/GPS overlay (e.g., taken by the phone's
 * default camera app without an address/GPS watermark stamp), OCR is NOT activated
 * and returns `skippedNoOverlay: true` immediately so no meaningless OCR output is produced.
 */
export async function runBrowserImageOcr(
  file: File,
  onProgress?: (progress: BrowserOcrProgress) => void,
  options?: BrowserImageOcrOptions
): Promise<BrowserImageOcrOutcome> {
  const emptyParsed = parseImageOcrText('');

  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return {
      ok: false,
      parsed: emptyParsed,
      errorMessage: 'OCR trình duyệt chỉ hoạt động trong môi trường web.',
    };
  }

  let objectUrl: string | null = null;
  try {
    const loaded = await loadImageElement(file);
    objectUrl = loaded.objectUrl;
    const { img } = loaded;

    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) {
      return {
        ok: false,
        parsed: emptyParsed,
        errorMessage: 'Không thể đọc kích thước ảnh để nhận diện chữ.',
      };
    }

    // Gate 1: Fast pre-check before turning on OCR progress or creating Tesseract worker.
    // Standard phone camera photos without any printed text/address/GPS overlay are skipped immediately.
    const appSig = detectOverlayAppSignature({
      ...options,
      fileName: options?.fileName ?? file.name,
    });
    const visualProbe = probeImageForVisualTextOverlay(img);
    if (appSig !== 'overlay_app' && !visualProbe.hasTextOverlay) {
      return {
        ok: true,
        parsed: emptyParsed,
        skippedNoOverlay: true,
      };
    }

    onProgress?.({ stage: 'Đang chuẩn bị hình ảnh để nhận diện chữ...', progress: 5 });
    activeProgressHandler = onProgress || null;
    const worker = await getOrCreateOcrWorker();

    const passObservations: OcrPassObservation[] = [];
    let bestResult = emptyParsed;

    const recordPass = (passName: string, parsed: ParsedImageOcrResult) => {
      passObservations.push({ passName, parsed });
      bestResult = aggregateOcrPassResults(passObservations);
    };

    if (h >= 180) {
      // Pass 1: GeoSnapCam bottom 30% info bar — invert white/light text on dark translucent card
      onProgress?.({ stage: 'Đang quét lượt 1 dải thông tin địa chỉ & tọa độ cuối ảnh...', progress: 30 });
      const stripY30 = Math.floor(h * 0.7);
      const stripH30 = h - stripY30;
      const bottomInvertedCanvas = preprocessRegionToCanvas(
        img,
        { sx: 0, sy: stripY30, sw: w, sh: stripH30 },
        {
          maxEdge: MAX_CANVAS_EDGE,
          minWidth: MIN_STRIP_WIDTH,
          maxScale: 3.0,
          mode: 'invert_white_text',
        }
      );
      const pass1 = await recognizeCanvas(worker, bottomInvertedCanvas, PSM.SINGLE_BLOCK);
      recordPass('pass1_bottom30_invert', pass1);

      let hasOverlayTextSignal = hasMeaningfulOcrOverlayText(pass1.rawText, pass1);

      // If Pass 1 (dark background) found no meaningful address/GPS text, probe Pass 4 (light background)
      // before running heavy multi-pass OCR on a plain default-camera photo.
      let ranPass4Early = false;
      if (!hasOverlayTextSignal) {
        ranPass4Early = true;
        const bottomLightCanvas = preprocessRegionToCanvas(
          img,
          { sx: 0, sy: stripY30, sw: w, sh: stripH30 },
          {
            maxEdge: MAX_CANVAS_EDGE,
            minWidth: MIN_STRIP_WIDTH,
            maxScale: 2.6,
            mode: 'dark_text_contrast',
          }
        );
        const pass4Early = await recognizeCanvas(worker, bottomLightCanvas, PSM.SINGLE_BLOCK);
        recordPass('pass4_bottom30_light', pass4Early);
        hasOverlayTextSignal = hasMeaningfulOcrOverlayText(pass4Early.rawText, pass4Early);
      }

      if (!hasOverlayTextSignal && appSig !== 'overlay_app') {
        return {
          ok: true,
          parsed: emptyParsed,
          skippedNoOverlay: true,
        };
      }

      // Pass 2: ALWAYS run independent verification pass on tighter bottom 24% strip with bright-text binarization
      // Excluding the left 18% mini-map thumbnail when w >= 360 so GeoSnapCam mini-map noise doesn't corrupt Lat/Lon lines
      onProgress?.({
        stage: 'Đang đối chiếu lượt 2 vùng tọa độ cuối ảnh để kiểm tra độ nhất quán...',
        progress: 52,
      });
      const stripY24 = Math.floor(h * 0.76);
      const stripH24 = h - stripY24;
      const pass2Left = w >= 360 ? Math.floor(w * 0.18) : 0;
      const coordBinaryCanvas = preprocessRegionToCanvas(
        img,
        { sx: pass2Left, sy: stripY24, sw: w - pass2Left, sh: stripH24 },
        {
          maxEdge: MAX_CANVAS_EDGE,
          minWidth: 1900,
          maxScale: 3.2,
          mode: 'bright_text_binary',
        }
      );
      const pass2 = await recognizeCanvas(worker, coordBinaryCanvas, PSM.SINGLE_BLOCK);
      recordPass('pass2_bottom24_binary', pass2);

      if (hasHighConfidenceMultiPassConsensus(bestResult)) {
        onProgress?.({ stage: 'Hoàn tất nhận diện & đối chiếu tọa độ trên ảnh.', progress: 100 });
        return { ok: true, parsed: bestResult };
      }

      // Pass 3: Right 80% of bottom 30% strip (removes left mini-map thumbnail in GeoSnapCam / GPS Map Camera)
      if (!hasHighConfidenceMultiPassConsensus(bestResult) && w >= 300) {
        onProgress?.({
          stage: 'Đang tách vùng chữ tọa độ khỏi ảnh bản đồ thu nhỏ (lượt 3)...',
          progress: 68,
        });
        const cropX = Math.floor(w * 0.2);
        const rightTextCanvas = preprocessRegionToCanvas(
          img,
          { sx: cropX, sy: stripY30, sw: w - cropX, sh: stripH30 },
          {
            maxEdge: MAX_CANVAS_EDGE,
            minWidth: 1700,
            maxScale: 3.2,
            mode: 'invert_white_text',
          }
        );
        const pass3 = await recognizeCanvas(worker, rightTextCanvas, PSM.SINGLE_BLOCK);
        recordPass('pass3_right_text_binary', pass3);
      }

      if (hasHighConfidenceMultiPassConsensus(bestResult)) {
        onProgress?.({ stage: 'Hoàn tất nhận diện & đối chiếu tọa độ trên ảnh.', progress: 100 });
        return { ok: true, parsed: bestResult };
      }

      // Pass 4: Non-inverted high-contrast bottom 30% strip (handles dark text on white/light bottom banners)
      if (!ranPass4Early && !hasHighConfidenceMultiPassConsensus(bestResult)) {
        onProgress?.({
          stage: 'Đang kiểm tra nền sáng vùng thông tin cuối ảnh (lượt 4)...',
          progress: 80,
        });
        const bottomLightCanvas = preprocessRegionToCanvas(
          img,
          { sx: 0, sy: stripY30, sw: w, sh: stripH30 },
          {
            maxEdge: MAX_CANVAS_EDGE,
            minWidth: MIN_STRIP_WIDTH,
            maxScale: 2.6,
            mode: 'dark_text_contrast',
          }
        );
        const pass4 = await recognizeCanvas(worker, bottomLightCanvas, PSM.SINGLE_BLOCK);
        recordPass('pass4_bottom30_light', pass4);
      }

      if (hasHighConfidenceMultiPassConsensus(bestResult)) {
        onProgress?.({ stage: 'Hoàn tất nhận diện & đối chiếu tọa độ trên ảnh.', progress: 100 });
        return { ok: true, parsed: bestResult };
      }
    }

    // Pass 5: Full resized image (handles top overlays, screenshots, documents, non-bottom text)
    onProgress?.({ stage: 'Đang quét toàn bộ ảnh để tìm thêm địa chỉ / tọa độ...', progress: 92 });
    const fullCanvas = preprocessRegionToCanvas(
      img,
      { sx: 0, sy: 0, sw: w, sh: h },
      { maxEdge: 1800, mode: 'auto_contrast' }
    );
    const fullParsed = await recognizeCanvas(worker, fullCanvas, PSM.AUTO);
    recordPass('pass5_full_auto', fullParsed);

    if (
      !bestResult.hasCoordinates &&
      !bestResult.hasAddress &&
      !hasMeaningfulOcrOverlayText(bestResult.rawText, bestResult)
    ) {
      return {
        ok: true,
        parsed: emptyParsed,
        skippedNoOverlay: true,
      };
    }

    onProgress?.({ stage: 'Hoàn tất nhận diện chữ trên ảnh.', progress: 100 });
    return { ok: true, parsed: bestResult };
  } catch (err) {
    if (sharedWorkerPromise) {
      void sharedWorkerPromise.then((w) => w.terminate()).catch(() => undefined);
      sharedWorkerPromise = null;
    }
    return {
      ok: false,
      parsed: emptyParsed,
      errorMessage:
        err instanceof Error
          ? err.message
          : 'Không thể đọc chữ tự động trên ảnh. Bạn vẫn có thể chọn địa bàn hoặc nhập thủ công bên dưới.',
    };
  } finally {
    activeProgressHandler = null;
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
    }
  }
}
