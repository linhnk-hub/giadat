/**
 * Zero-Rules-Change Cloud Firestore Store for Admin-Verified Road Segment Anchors
 *
 * Persists Admin-verified start/end coordinates for price-table road segments WITHOUT:
 * - Modifying `firestore.rules`
 * - Mutating any of the 423 original immutable rows in `/dataset_records`
 * - Requiring any backend server or Cloud Function
 *
 * Storage strategy (100% compliant with existing `/pdf_documents/{docId}` rules):
 * - Stores chunked public metadata documents with IDs `seg_anchor_v1_01`, `seg_anchor_v1_02`, ...
 * - Each chunk packs up to 7 compact verified anchor tuples in `appendixNote` (strictly <= 500 chars)
 * - `fetchPublicPdfDocuments()` filters out `seg_anchor_*` IDs so the PDF archive UI remains untouched
 * - Mirrors to `localStorage` for instant load & offline resilience
 */

import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  startAfter,
  updateDoc,
  where,
  type DocumentData,
  type Query,
  type QueryDocumentSnapshot,
  type QuerySnapshot,
} from 'firebase/firestore';
import { auth, db, FIXED_ADMIN_EMAIL } from '../firebase';
import {
  computeAnchorHash,
  type VerifiedSegmentAnchor,
} from '../utils/roadSegmentMatcher';
import { haversineDistanceMeters } from '../utils/osmRoadGeometry';

export const SEGMENT_ANCHOR_DOC_PREFIX = 'seg_anchor_v1_';
const LOCAL_STORAGE_KEY = 'khanh_hoa_verified_segment_anchors_v1';
const PDF_COLLECTION = 'pdf_documents';
const MAX_APPENDIX_NOTE_CHARS = 480;
const ANCHORS_PER_CHUNK = 7;
const PDF_QUERY_PAGE_SIZE = 100;
const MAX_PDF_SCAN_PAGES = 5;

export type SegmentAnchorDataSource = 'firestore' | 'firestore_empty' | 'cache_fallback';

export interface FetchSegmentAnchorsResult {
  anchors: VerifiedSegmentAnchor[];
  source: SegmentAnchorDataSource;
  firestoreReachable: boolean;
  errorMessage: string | null;
  truncatedByLimit?: boolean;
}

export interface SegmentAnchorCacheAdapter {
  load: () => VerifiedSegmentAnchor[];
  save: (anchors: VerifiedSegmentAnchor[]) => void;
  clear: () => void;
}

// Compact wire format inside `appendixNote`: [anchorHash, startLat, startLng, endLat, endLng]
type CompactAnchorTuple = [string, number, number, number, number];

export function isInternalSegmentAnchorDocId(docId: string): boolean {
  return docId.startsWith(SEGMENT_ANCHOR_DOC_PREFIX);
}

function roundCoord5(val: number): number {
  return Math.round(val * 100000) / 100000;
}

function loadLocalAnchors(): VerifiedSegmentAnchor[] {
  if (typeof window === 'undefined' || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(LOCAL_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is VerifiedSegmentAnchor =>
        Boolean(item) &&
        typeof item.anchorHash === 'string' &&
        typeof item.startLat === 'number' &&
        typeof item.startLng === 'number' &&
        typeof item.endLat === 'number' &&
        typeof item.endLng === 'number'
    );
  } catch {
    return [];
  }
}

function saveLocalAnchors(anchors: VerifiedSegmentAnchor[]): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(anchors));
  } catch {
    // Ignore storage quota errors
  }
}

function clearLocalAnchors(): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.removeItem(LOCAL_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

const browserCacheAdapter: SegmentAnchorCacheAdapter = {
  load: loadLocalAnchors,
  save: saveLocalAnchors,
  clear: clearLocalAnchors,
};

function parseChunkDoc(
  appendixNote: string,
  effectiveDate: string
): VerifiedSegmentAnchor[] {
  if (!appendixNote || !appendixNote.trim().startsWith('[')) return [];
  try {
    const parsed = JSON.parse(appendixNote) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: VerifiedSegmentAnchor[] = [];
    for (const item of parsed) {
      if (
        Array.isArray(item) &&
        item.length >= 5 &&
        typeof item[0] === 'string' &&
        typeof item[1] === 'number' &&
        typeof item[2] === 'number' &&
        typeof item[3] === 'number' &&
        typeof item[4] === 'number'
      ) {
        out.push({
          segmentKey: '',
          anchorHash: item[0],
          startLat: item[1],
          startLng: item[2],
          endLat: item[3],
          endLng: item[4],
          verifiedAt: effectiveDate || '',
          verifiedBy: 'Admin (linhnk2013@gmail.com)',
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Pure cache-coherence resolver separating:
 * 1) Firestore read succeeded with anchors -> overwrite cache & return source='firestore'
 * 2) Firestore read succeeded with 0 anchors -> CLEAR stale cache & return [] (source='firestore_empty')
 * 3) Firestore read failed -> return fallback cache clearly marked source='cache_fallback'
 */
export async function resolveSegmentAnchorsWithCache(params: {
  fetchRemote: () => Promise<{ anchors: VerifiedSegmentAnchor[]; truncatedByLimit?: boolean }>;
  cache?: SegmentAnchorCacheAdapter;
}): Promise<FetchSegmentAnchorsResult> {
  const cache = params.cache ?? browserCacheAdapter;
  const localList = cache.load();
  const localByHash = new Map(localList.map((a) => [a.anchorHash, a]));

  try {
    const remoteRes = await params.fetchRemote();
    const remoteByHash = new Map<string, VerifiedSegmentAnchor>();

    for (const entry of remoteRes.anchors) {
      const localMatch = localByHash.get(entry.anchorHash);
      remoteByHash.set(entry.anchorHash, {
        ...entry,
        segmentKey: localMatch?.segmentKey || entry.segmentKey,
        note: localMatch?.note ?? entry.note,
      });
    }

    const merged = Array.from(remoteByHash.values());
    if (merged.length > 0) {
      cache.save(merged);
      return {
        anchors: merged,
        source: 'firestore',
        firestoreReachable: true,
        errorMessage: null,
        truncatedByLimit: remoteRes.truncatedByLimit,
      };
    }

    // Firestore read succeeded and confirmed zero anchors exist: clear old local cache
    // so deleted anchors can NEVER resurrect from stale localStorage.
    cache.clear();
    return {
      anchors: [],
      source: 'firestore_empty',
      firestoreReachable: true,
      errorMessage: null,
      truncatedByLimit: remoteRes.truncatedByLimit,
    };
  } catch (err) {
    const message =
      err instanceof Error
        ? err.message
        : 'Không thể đọc mốc tọa độ đoạn đường từ Cloud Firestore.';
    return {
      anchors: localList,
      source: 'cache_fallback',
      firestoreReachable: false,
      errorMessage: message,
    };
  }
}

/**
 * Fetches all public `/pdf_documents` pages (1 page when < 100 docs -> 0 extra read cost;
 * paginates up to MAX_PDF_SCAN_PAGES only if page hits 100 so normal PDFs don't hide anchor chunks).
 */
async function scanPublicPdfAnchorDocs(): Promise<{
  docs: QueryDocumentSnapshot<DocumentData>[];
  truncatedByLimit: boolean;
}> {
  const matchedAnchorDocs: QueryDocumentSnapshot<DocumentData>[] = [];
  let cursor: QueryDocumentSnapshot<DocumentData> | null = null;
  let truncatedByLimit = false;

  for (let page = 0; page < MAX_PDF_SCAN_PAGES; page++) {
    const q: Query<DocumentData> = cursor
      ? query(
          collection(db, PDF_COLLECTION),
          where('visibility', '==', 'public'),
          startAfter(cursor),
          limit(PDF_QUERY_PAGE_SIZE)
        )
      : query(
          collection(db, PDF_COLLECTION),
          where('visibility', '==', 'public'),
          limit(PDF_QUERY_PAGE_SIZE)
        );

    const snap: QuerySnapshot<DocumentData> = await getDocs(q);
    for (const d of snap.docs) {
      if (isInternalSegmentAnchorDocId(d.id)) {
        matchedAnchorDocs.push(d);
      }
    }

    if (snap.docs.length < PDF_QUERY_PAGE_SIZE) {
      break;
    }

    cursor = snap.docs[snap.docs.length - 1];
    if (page === MAX_PDF_SCAN_PAGES - 1) {
      truncatedByLimit = true;
    }
  }

  return { docs: matchedAnchorDocs, truncatedByLimit };
}

/**
 * Fetches all Admin-verified road segment anchors from Cloud Firestore (`giadat`)
 * with explicit data-source status (`firestore` | `firestore_empty` | `cache_fallback`).
 */
export async function fetchVerifiedSegmentAnchorsWithStatus(): Promise<FetchSegmentAnchorsResult> {
  return resolveSegmentAnchorsWithCache({
    fetchRemote: async () => {
      const { docs, truncatedByLimit } = await scanPublicPdfAnchorDocs();
      const entries: VerifiedSegmentAnchor[] = [];
      for (const d of docs) {
        const data = d.data();
        const parsed = parseChunkDoc(
          String(data.appendixNote ?? ''),
          String(data.effectiveDate ?? '')
        );
        entries.push(...parsed);
      }
      return { anchors: entries, truncatedByLimit };
    },
  });
}

/**
 * Fetches all Admin-verified road segment anchors from Cloud Firestore (`giadat`),
 * merging local metadata (segmentKey/note) when available.
 */
export async function fetchVerifiedSegmentAnchors(): Promise<VerifiedSegmentAnchor[]> {
  const res = await fetchVerifiedSegmentAnchorsWithStatus();
  return res.anchors;
}

function assertAdminForAnchors(): { uid: string; email: string } {
  const user = auth.currentUser;
  if (
    !user ||
    !user.email ||
    !user.emailVerified ||
    user.email.trim().toLowerCase() !== FIXED_ADMIN_EMAIL.toLowerCase()
  ) {
    throw new Error(
      'Chỉ Quản trị viên đã đăng nhập Google hợp lệ mới được xác minh và lưu tọa độ đoạn đường.'
    );
  }
  return { uid: user.uid, email: user.email };
}

function buildChunkPayloads(anchors: VerifiedSegmentAnchor[]): string[] {
  const tuples: CompactAnchorTuple[] = anchors.map((a) => [
    a.anchorHash || computeAnchorHash(a.segmentKey),
    roundCoord5(a.startLat),
    roundCoord5(a.startLng),
    roundCoord5(a.endLat),
    roundCoord5(a.endLng),
  ]);

  const chunks: string[] = [];
  let current: CompactAnchorTuple[] = [];

  for (const tuple of tuples) {
    const next = [...current, tuple];
    const encoded = JSON.stringify(next);
    if (next.length > ANCHORS_PER_CHUNK || encoded.length > MAX_APPENDIX_NOTE_CHARS) {
      if (current.length > 0) {
        chunks.push(JSON.stringify(current));
      }
      current = [tuple];
    } else {
      current = next;
    }
  }
  if (current.length > 0) {
    chunks.push(JSON.stringify(current));
  }
  return chunks;
}

export interface SegmentAnchorMutationDeps {
  assertAdmin?: () => { uid: string; email: string };
  fetchStatus?: () => Promise<FetchSegmentAnchorsResult>;
  syncToFirestore?: (anchors: VerifiedSegmentAnchor[]) => Promise<void>;
  cache?: SegmentAnchorCacheAdapter;
}

/**
 * Persists the complete set of Admin-verified segment anchors to Cloud Firestore
 * using `/pdf_documents/seg_anchor_v1_XX` chunk docs (strictly obeying existing firestore.rules).
 */
async function syncVerifiedAnchorsToFirestore(
  anchors: VerifiedSegmentAnchor[]
): Promise<void> {
  assertAdminForAnchors();
  const chunks = buildChunkPayloads(anchors);
  const nowIso = new Date().toISOString();
  const dateLabel = nowIso.slice(0, 10);

  // Discover existing chunk docs so stale trailing chunks can be removed cleanly
  const { docs: existingAnchorDocs, truncatedByLimit } = await scanPublicPdfAnchorDocs();
  if (truncatedByLimit) {
    throw new Error(
      'Dữ liệu trên Cloud Firestore vượt quá giới hạn trang quét an toàn (truncatedByLimit = true). Đã chặn thao tác ghi/xóa chunk để không làm mất mốc đã xác minh.'
    );
  }
  const existingChunkIds = new Set(existingAnchorDocs.map((d) => d.id));

  const writtenIds = new Set<string>();

  for (let i = 0; i < chunks.length; i++) {
    const chunkId = `${SEGMENT_ANCHOR_DOC_PREFIX}${String(i + 1).padStart(2, '0')}`;
    writtenIds.add(chunkId);
    const ref = doc(db, PDF_COLLECTION, chunkId);
    const existingDoc = existingChunkIds.has(chunkId) ? await getDoc(ref) : null;

    if (existingDoc && existingDoc.exists()) {
      // Obey `allow update` affectedKeys strictly!
      await updateDoc(ref, {
        documentTitle: `Tọa độ đoạn đường xác minh #${i + 1} (${anchors.length} đoạn)`,
        documentCategory: 'khac',
        pageCount: null,
        effectiveDate: dateLabel,
        appendixNote: chunks[i],
        visibility: 'public',
        updatedAt: serverTimestamp(),
      });
    } else {
      // Obey `allow create` isValidPdfDocument strictly!
      await setDoc(ref, {
        id: chunkId,
        fileName: `__${chunkId}__.json`,
        documentTitle: `Tọa độ đoạn đường xác minh #${i + 1} (${anchors.length} đoạn)`,
        documentCategory: 'khac',
        pageCount: null,
        effectiveDate: dateLabel,
        appendixNote: chunks[i],
        fileSizeBytes: 0,
        uploadedAt: nowIso,
        visibility: 'public',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  }

  // Delete any trailing old chunk docs that are no longer needed
  for (const oldId of existingChunkIds) {
    if (!writtenIds.has(oldId)) {
      await deleteDoc(doc(db, PDF_COLLECTION, oldId));
    }
  }
}

function assertValidAnchorCoordinates(params: {
  startLat: number;
  startLng: number;
  endLat: number;
  endLng: number;
}): void {
  const { startLat, startLng, endLat, endLng } = params;
  const allFinite =
    Number.isFinite(startLat) &&
    Number.isFinite(startLng) &&
    Number.isFinite(endLat) &&
    Number.isFinite(endLng);
  if (!allFinite) {
    throw new Error('Tọa độ Điểm đầu (A) hoặc Điểm cuối (B) không hợp lệ.');
  }
  if (
    startLat < -90 ||
    startLat > 90 ||
    endLat < -90 ||
    endLat > 90 ||
    startLng < -180 ||
    startLng > 180 ||
    endLng < -180 ||
    endLng > 180
  ) {
    throw new Error('Tọa độ nằm ngoài phạm vi hợp lệ WGS84 (LAT [-90, 90], LON [-180, 180]).');
  }
  if (
    (Math.abs(startLat) < 1e-6 && Math.abs(startLng) < 1e-6) ||
    (Math.abs(endLat) < 1e-6 && Math.abs(endLng) < 1e-6)
  ) {
    throw new Error('Không chấp nhận tọa độ mặc định (0, 0) cho Điểm đầu (A) hoặc Điểm cuối (B).');
  }
  const spanMeters = haversineDistanceMeters(startLat, startLng, endLat, endLng);
  if (spanMeters < 5) {
    throw new Error('Điểm đầu (A) và Điểm cuối (B) quá gần nhau (< 5 m).');
  }
}

/**
 * Saves or updates a single Admin-verified road segment anchor in Cloud Firestore + localStorage.
 * Strictly blocks mutation if Firestore is unreachable OR if anchor scan was truncated by page limit.
 */
export async function upsertVerifiedSegmentAnchor(
  params: {
    segmentKey: string;
    startLat: number;
    startLng: number;
    endLat: number;
    endLng: number;
    note?: string;
  },
  deps?: SegmentAnchorMutationDeps
): Promise<VerifiedSegmentAnchor[]> {
  const assertAdminFn = deps?.assertAdmin ?? assertAdminForAnchors;
  const fetchStatusFn = deps?.fetchStatus ?? fetchVerifiedSegmentAnchorsWithStatus;
  const syncFn = deps?.syncToFirestore ?? syncVerifiedAnchorsToFirestore;
  const cache = deps?.cache ?? browserCacheAdapter;

  const admin = assertAdminFn();
  assertValidAnchorCoordinates(params);

  const anchorHash = computeAnchorHash(params.segmentKey);
  const currentRes = await fetchStatusFn();
  if (!currentRes.firestoreReachable) {
    throw new Error(
      `Không thể đọc danh sách mốc hiện tại trên Cloud Firestore để đồng bộ an toàn (${currentRes.errorMessage || 'mất kết nối'}). Đã hủy thao tác ghi để tránh ghi đè dữ liệu.`
    );
  }
  if (currentRes.truncatedByLimit) {
    throw new Error(
      'Danh sách mốc đoạn đường trên Cloud Firestore chưa được đọc đầy đủ (truncatedByLimit = true). Đã chặn thao tác lưu để tuyệt đối không ghi đè hoặc làm mất các mốc đã xác minh.'
    );
  }

  const updatedEntry: VerifiedSegmentAnchor = {
    segmentKey: params.segmentKey,
    anchorHash,
    startLat: Number(params.startLat.toFixed(6)),
    startLng: Number(params.startLng.toFixed(6)),
    endLat: Number(params.endLat.toFixed(6)),
    endLng: Number(params.endLng.toFixed(6)),
    verifiedAt: new Date().toISOString(),
    verifiedBy: admin.email,
    note: params.note?.trim() || undefined,
  };

  const next = [
    ...currentRes.anchors.filter((a) => a.anchorHash !== anchorHash),
    updatedEntry,
  ];

  await syncFn(next);
  cache.save(next);
  return next;
}

/**
 * Removes an Admin-verified road segment anchor (reverting that segment to unverified).
 * Strictly blocks deletion if Firestore is unreachable OR if anchor scan was truncated by page limit.
 */
export async function removeVerifiedSegmentAnchor(
  segmentKey: string,
  deps?: SegmentAnchorMutationDeps
): Promise<VerifiedSegmentAnchor[]> {
  const assertAdminFn = deps?.assertAdmin ?? assertAdminForAnchors;
  const fetchStatusFn = deps?.fetchStatus ?? fetchVerifiedSegmentAnchorsWithStatus;
  const syncFn = deps?.syncToFirestore ?? syncVerifiedAnchorsToFirestore;
  const cache = deps?.cache ?? browserCacheAdapter;

  assertAdminFn();
  const anchorHash = computeAnchorHash(segmentKey);
  const currentRes = await fetchStatusFn();
  if (!currentRes.firestoreReachable) {
    throw new Error(
      `Không thể đọc danh sách mốc hiện tại trên Cloud Firestore (${currentRes.errorMessage || 'mất kết nối'}). Đã hủy thao tác xóa để bảo vệ dữ liệu.`
    );
  }
  if (currentRes.truncatedByLimit) {
    throw new Error(
      'Danh sách mốc đoạn đường trên Cloud Firestore chưa được đọc đầy đủ (truncatedByLimit = true). Đã chặn thao tác xóa để tuyệt đối không ghi đè hoặc làm mất các mốc đã xác minh.'
    );
  }
  const next = currentRes.anchors.filter((a) => a.anchorHash !== anchorHash);

  await syncFn(next);
  if (next.length === 0) {
    cache.clear();
  } else {
    cache.save(next);
  }
  return next;
}

