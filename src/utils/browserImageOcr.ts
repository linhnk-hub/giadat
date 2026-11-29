import { createWorker, PSM, type LoggerMessage, type Worker } from 'tesseract.js';
import {
  parseImageOcrText,
  type OcrCoordinateConfidence,
  type ParsedImageOcrResult,
} from './imageOcrParser';

export interface BrowserOcrProgress {
  stage: string;
  progress: number; // 0..100
}

export interface BrowserImageOcrOutcome {
  ok: boolean;
  parsed: ParsedImageOcrResult;
  errorMessage?: string;
}

export type PreprocessMode =
  | 'auto_contrast'
  | 'invert_white_text'
  | 'bright_text_binary'
  | 'dark_text_contrast';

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

function addressRichness(parsed: ParsedImageOcrResult): number {
  if (!parsed.hasAddress) return 0;
  let score = 0;
  if (parsed.address.districtCity) score += 4;
  if (parsed.address.wardCommune) score += 4;
  if (parsed.address.streetName) score += 3;
  if (parsed.address.matchedCatalog) score += 2;
  if (parsed.address.rawAddress) score += 1;
  return score;
}

export function mergeOcrResults(
  primary: ParsedImageOcrResult,
  secondary: ParsedImageOcrResult
): ParsedImageOcrResult {
  const combinedRaw = [primary.rawText, secondary.rawText]
    .filter((t) => t.trim().length > 0)
    .join('\n');

  const combinedParsed = parseImageOcrText(combinedRaw);

  // Pick the highest-confidence valid coordinates across primary, secondary, and combined
  const coordCandidates = [primary, secondary, combinedParsed].filter((p) => p.hasCoordinates);
  coordCandidates.sort(
    (a, b) => confidenceRank(b.coordinateConfidence) - confidenceRank(a.coordinateConfidence)
  );
  const bestCoordSource = coordCandidates[0] ?? null;

  // Pick the richest address across primary, secondary, and combined
  const addrCandidates = [primary, secondary, combinedParsed].filter((p) => p.hasAddress);
  addrCandidates.sort((a, b) => addressRichness(b) - addressRichness(a));
  const bestAddrSource = addrCandidates[0] ?? primary;

  const latitude = bestCoordSource?.latitude ?? null;
  const longitude = bestCoordSource?.longitude ?? null;
  const hasCoordinates = latitude !== null && longitude !== null;
  const address = bestAddrSource.address;
  const hasAddress = Boolean(
    address.rawAddress || address.streetName || address.wardCommune || address.districtCity
  );

  return {
    rawText: combinedRaw,
    latitude,
    longitude,
    coordinateFormat: bestCoordSource?.coordinateFormat ?? null,
    coordinateMatchedText: bestCoordSource?.coordinateMatchedText ?? null,
    coordinateConfidence: bestCoordSource?.coordinateConfidence ?? null,
    invalidCoordinateDetected:
      !hasCoordinates &&
      (primary.invalidCoordinateDetected ||
        secondary.invalidCoordinateDetected ||
        combinedParsed.invalidCoordinateDetected),
    address,
    detectedLandType:
      primary.detectedLandType ||
      secondary.detectedLandType ||
      combinedParsed.detectedLandType ||
      '',
    hasAddress,
    hasCoordinates,
  };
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
  return parseImageOcrText(res.data?.text || '');
}

/**
 * Run 100% browser-side Vietnamese + English OCR on an uploaded GeoSnapCam/field photo
 * using tesseract.js. Prioritizes the bottom GeoSnapCam telemetry strip with multi-pass
 * cropping, upscaling, and dark/light overlay contrast handling before falling back to full-image OCR.
 */
export async function runBrowserImageOcr(
  file: File,
  onProgress?: (progress: BrowserOcrProgress) => void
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
    onProgress?.({ stage: 'Đang chuẩn bị hình ảnh để nhận diện chữ...', progress: 5 });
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

    activeProgressHandler = onProgress || null;
    const worker = await getOrCreateOcrWorker();

    let bestResult = emptyParsed;

    if (h >= 180) {
      // Pass 1: GeoSnapCam bottom 30% info bar — explicitly invert white/light text on dark translucent card
      onProgress?.({ stage: 'Đang quét dải thông tin địa chỉ & tọa độ cuối ảnh...', progress: 35 });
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
      bestResult = mergeOcrResults(bestResult, pass1);

      if (bestResult.hasCoordinates && bestResult.hasAddress) {
        onProgress?.({ stage: 'Hoàn tất nhận diện địa chỉ & tọa độ trên ảnh.', progress: 100 });
        return { ok: true, parsed: bestResult };
      }

      // Pass 2: Tighter bottom 24% strip with bright-text adaptive binarization (isolates small GeoSnapCam LAT/LON lines)
      if (!bestResult.hasCoordinates) {
        onProgress?.({
          stage: 'Đang phóng to & tăng tương phản vùng tọa độ cuối ảnh...',
          progress: 55,
        });
        const stripY24 = Math.floor(h * 0.76);
        const stripH24 = h - stripY24;
        const coordBinaryCanvas = preprocessRegionToCanvas(
          img,
          { sx: 0, sy: stripY24, sw: w, sh: stripH24 },
          {
            maxEdge: MAX_CANVAS_EDGE,
            minWidth: 1900,
            maxScale: 3.2,
            mode: 'bright_text_binary',
          }
        );
        const pass2 = await recognizeCanvas(worker, coordBinaryCanvas, PSM.SINGLE_BLOCK);
        bestResult = mergeOcrResults(bestResult, pass2);
      }

      if (bestResult.hasCoordinates && bestResult.hasAddress) {
        onProgress?.({ stage: 'Hoàn tất nhận diện địa chỉ & tọa độ trên ảnh.', progress: 100 });
        return { ok: true, parsed: bestResult };
      }

      // Pass 3: Right 78% of bottom 30% strip (removes left mini-map thumbnail in GeoSnapCam / GPS Map Camera)
      if (!bestResult.hasCoordinates && w >= 300) {
        onProgress?.({
          stage: 'Đang tách vùng chữ tọa độ khỏi ảnh bản đồ thu nhỏ...',
          progress: 70,
        });
        const cropX = Math.floor(w * 0.2);
        const rightTextCanvas = preprocessRegionToCanvas(
          img,
          { sx: cropX, sy: stripY30, sw: w - cropX, sh: stripH30 },
          {
            maxEdge: MAX_CANVAS_EDGE,
            minWidth: 1700,
            maxScale: 3.2,
            mode: 'bright_text_binary',
          }
        );
        const pass3 = await recognizeCanvas(worker, rightTextCanvas, PSM.SINGLE_BLOCK);
        bestResult = mergeOcrResults(bestResult, pass3);
      }

      if (bestResult.hasCoordinates && bestResult.hasAddress) {
        onProgress?.({ stage: 'Hoàn tất nhận diện địa chỉ & tọa độ trên ảnh.', progress: 100 });
        return { ok: true, parsed: bestResult };
      }

      // Pass 4: Non-inverted high-contrast bottom 30% strip (handles dark text on white/light bottom banners)
      if (!bestResult.hasCoordinates || !bestResult.hasAddress) {
        onProgress?.({
          stage: 'Đang kiểm tra nền sáng vùng thông tin cuối ảnh...',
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
        bestResult = mergeOcrResults(bestResult, pass4);
      }

      if (bestResult.hasCoordinates && bestResult.hasAddress) {
        onProgress?.({ stage: 'Hoàn tất nhận diện địa chỉ & tọa độ trên ảnh.', progress: 100 });
        return { ok: true, parsed: bestResult };
      }
    }

    // Pass 5: Full resized image (handles top overlays, screenshots, documents, non-bottom text)
    onProgress?.({ stage: 'Đang quét toàn bộ ảnh để tìm thêm địa chỉ / tọa độ...', progress: 90 });
    const fullCanvas = preprocessRegionToCanvas(
      img,
      { sx: 0, sy: 0, sw: w, sh: h },
      { maxEdge: 1800, mode: 'auto_contrast' }
    );
    const fullParsed = await recognizeCanvas(worker, fullCanvas, PSM.AUTO);
    bestResult = mergeOcrResults(bestResult, fullParsed);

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
