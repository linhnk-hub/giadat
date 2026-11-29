import { createWorker, type LoggerMessage, type Worker } from 'tesseract.js';
import {
  parseImageOcrText,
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

const MAX_CANVAS_EDGE = 1600;
const MIN_STRIP_WIDTH = 900;

let sharedWorkerPromise: Promise<Worker> | null = null;
let activeProgressHandler: ((progress: BrowserOcrProgress) => void) | null = null;

function mapLoggerToProgress(msg: LoggerMessage): BrowserOcrProgress | null {
  const pct = Math.max(0, Math.min(100, Math.round((msg.progress || 0) * 100)));
  if (msg.status === 'loading tesseract core' || msg.status === 'initializing tesseract') {
    return { stage: 'Đang khởi tạo bộ nhận diện chữ trên trình duyệt...', progress: Math.min(25, pct) };
  }
  if (msg.status === 'loading language traineddata' || msg.status === 'initializing api') {
    return {
      stage: 'Đang tải dữ liệu nhận diện tiếng Việt (chỉ lần đầu)...',
      progress: 20 + Math.round(pct * 0.3),
    };
  }
  if (msg.status === 'recognizing text') {
    return {
      stage: 'Đang đọc địa chỉ & tọa độ trên ảnh...',
      progress: 50 + Math.round(pct * 0.5),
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
 * Render a crop/region of an image to an offscreen canvas with grayscale + contrast
 * stretching. Automatically inverts dark-background overlays (e.g. GeoSnapCam white
 * text on dark translucent bars) so Tesseract reads them accurately.
 */
function preprocessRegionToCanvas(
  img: HTMLImageElement,
  region: { sx: number; sy: number; sw: number; sh: number },
  options: { maxEdge: number; minWidth?: number; autoInvertDark?: boolean }
): HTMLCanvasElement {
  const { sx, sy, sw, sh } = region;
  const longest = Math.max(sw, sh, 1);
  let scale = longest > options.maxEdge ? options.maxEdge / longest : 1;

  if (options.minWidth && sw * scale < options.minWidth) {
    scale = Math.min(2.2, options.minWidth / Math.max(sw, 1));
  }

  const targetW = Math.max(1, Math.round(sw * scale));
  const targetH = Math.max(1, Math.round(sh * scale));

  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return canvas;

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, targetW, targetH);
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, targetW, targetH);

  const imgData = ctx.getImageData(0, 0, targetW, targetH);
  const data = imgData.data;

  // Convert to grayscale and measure average luminance
  let lumSum = 0;
  let minLum = 255;
  let maxLum = 0;
  const pixelCount = targetW * targetH;

  for (let i = 0; i < data.length; i += 4) {
    const lum = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
    data[i] = lum;
    data[i + 1] = lum;
    data[i + 2] = lum;
    lumSum += lum;
    if (lum < minLum) minLum = lum;
    if (lum > maxLum) maxLum = lum;
  }

  const avgLum = pixelCount > 0 ? lumSum / pixelCount : 128;
  const shouldInvert = Boolean(options.autoInvertDark && avgLum < 118);
  const range = Math.max(1, maxLum - minLum);

  for (let i = 0; i < data.length; i += 4) {
    // Stretch contrast gently
    let val = Math.round(((data[i] - minLum) / range) * 255);
    if (shouldInvert) {
      val = 255 - val;
    }
    // Slight contrast boost around midtones
    val = val < 128 ? Math.max(0, Math.round(val * 0.92)) : Math.min(255, Math.round(val * 1.06));
    data[i] = val;
    data[i + 1] = val;
    data[i + 2] = val;
  }

  ctx.putImageData(imgData, 0, 0);
  return canvas;
}

function mergeOcrResults(primary: ParsedImageOcrResult, secondary: ParsedImageOcrResult): ParsedImageOcrResult {
  const combinedRaw = [primary.rawText, secondary.rawText]
    .filter((t) => t.trim().length > 0)
    .join('\n');

  // Re-parse combined text first so address + coordinate fragments across passes combine cleanly
  const combinedParsed = parseImageOcrText(combinedRaw);

  const latitude = primary.hasCoordinates
    ? primary.latitude
    : secondary.hasCoordinates
    ? secondary.latitude
    : combinedParsed.latitude;
  const longitude = primary.hasCoordinates
    ? primary.longitude
    : secondary.hasCoordinates
    ? secondary.longitude
    : combinedParsed.longitude;
  const coordinateFormat = primary.hasCoordinates
    ? primary.coordinateFormat
    : secondary.hasCoordinates
    ? secondary.coordinateFormat
    : combinedParsed.coordinateFormat;
  const coordinateMatchedText = primary.hasCoordinates
    ? primary.coordinateMatchedText
    : secondary.hasCoordinates
    ? secondary.coordinateMatchedText
    : combinedParsed.coordinateMatchedText;

  const address = primary.hasAddress
    ? primary.address
    : secondary.hasAddress
    ? secondary.address
    : combinedParsed.address;

  const hasCoordinates = latitude !== null && longitude !== null;
  const hasAddress = Boolean(
    address.rawAddress || address.streetName || address.wardCommune || address.districtCity
  );

  return {
    rawText: combinedRaw,
    latitude,
    longitude,
    coordinateFormat,
    coordinateMatchedText,
    invalidCoordinateDetected:
      !hasCoordinates &&
      (primary.invalidCoordinateDetected ||
        secondary.invalidCoordinateDetected ||
        combinedParsed.invalidCoordinateDetected),
    address,
    hasAddress,
    hasCoordinates,
  };
}

/**
 * Run 100% browser-side Vietnamese + English OCR on an uploaded photo using tesseract.js.
 * Never uploads the image to any external OCR server and never throws uncaught errors.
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

    // Pass 1: Bottom 38% strip (where GeoSnapCam / GPS Map Camera / Timestamp Camera stamps live)
    let bottomParsed = emptyParsed;
    if (h >= 240) {
      const stripY = Math.floor(h * 0.62);
      const stripH = h - stripY;
      const bottomCanvas = preprocessRegionToCanvas(
        img,
        { sx: 0, sy: stripY, sw: w, sh: stripH },
        { maxEdge: MAX_CANVAS_EDGE, minWidth: MIN_STRIP_WIDTH, autoInvertDark: true }
      );
      const bottomRes = await worker.recognize(bottomCanvas);
      bottomParsed = parseImageOcrText(bottomRes.data?.text || '');
    }

    // Fast path: if bottom strip already extracted BOTH coordinates and address, finish immediately
    if (bottomParsed.hasCoordinates && bottomParsed.hasAddress) {
      onProgress?.({ stage: 'Hoàn tất nhận diện chữ trên ảnh.', progress: 100 });
      return { ok: true, parsed: bottomParsed };
    }

    // Pass 2: Full resized image (handles top overlays, screenshots, documents, non-bottom text)
    onProgress?.({ stage: 'Đang quét toàn bộ ảnh để tìm thêm địa chỉ / tọa độ...', progress: 72 });
    const fullCanvas = preprocessRegionToCanvas(
      img,
      { sx: 0, sy: 0, sw: w, sh: h },
      { maxEdge: MAX_CANVAS_EDGE, autoInvertDark: true }
    );
    const fullRes = await worker.recognize(fullCanvas);
    const fullParsed = parseImageOcrText(fullRes.data?.text || '');

    const merged = mergeOcrResults(bottomParsed, fullParsed);
    onProgress?.({ stage: 'Hoàn tất nhận diện chữ trên ảnh.', progress: 100 });

    return { ok: true, parsed: merged };
  } catch (err) {
    // Reset cached worker if it failed unexpectedly so next retry starts fresh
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
