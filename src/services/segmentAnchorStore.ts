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
  updateDoc,
  where,
} from 'firebase/firestore';
import { auth, db, FIXED_ADMIN_EMAIL } from '../firebase';
import {
  computeAnchorHash,
  type VerifiedSegmentAnchor,
} from '../utils/roadSegmentMatcher';

export const SEGMENT_ANCHOR_DOC_PREFIX = 'seg_anchor_v1_';
const LOCAL_STORAGE_KEY = 'khanh_hoa_verified_segment_anchors_v1';
const PDF_COLLECTION = 'pdf_documents';
const MAX_APPENDIX_NOTE_CHARS = 480;
const ANCHORS_PER_CHUNK = 7;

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
 * Fetches all Admin-verified road segment anchors from Cloud Firestore (`giadat`),
 * merging local metadata (segmentKey/note) when available.
 */
export async function fetchVerifiedSegmentAnchors(): Promise<VerifiedSegmentAnchor[]> {
  const localList = loadLocalAnchors();
  const localByHash = new Map(localList.map((a) => [a.anchorHash, a]));

  try {
    const q = query(
      collection(db, PDF_COLLECTION),
      where('visibility', '==', 'public'),
      limit(100)
    );
    const snap = await getDocs(q);
    const remoteByHash = new Map<string, VerifiedSegmentAnchor>();

    for (const d of snap.docs) {
      if (!isInternalSegmentAnchorDocId(d.id)) continue;
      const data = d.data();
      const entries = parseChunkDoc(
        String(data.appendixNote ?? ''),
        String(data.effectiveDate ?? '')
      );
      for (const entry of entries) {
        const localMatch = localByHash.get(entry.anchorHash);
        remoteByHash.set(entry.anchorHash, {
          ...entry,
          segmentKey: localMatch?.segmentKey || entry.segmentKey,
          note: localMatch?.note,
        });
      }
    }

    const merged = Array.from(remoteByHash.values());
    if (merged.length > 0) {
      saveLocalAnchors(merged);
      return merged;
    }
    return localList;
  } catch {
    return localList;
  }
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
  const existingSnap = await getDocs(
    query(collection(db, PDF_COLLECTION), where('visibility', '==', 'public'), limit(100))
  );
  const existingChunkIds = new Set(
    existingSnap.docs.map((d) => d.id).filter(isInternalSegmentAnchorDocId)
  );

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

/**
 * Saves or updates a single Admin-verified road segment anchor in Cloud Firestore + localStorage.
 */
export async function upsertVerifiedSegmentAnchor(params: {
  segmentKey: string;
  startLat: number;
  startLng: number;
  endLat: number;
  endLng: number;
  note?: string;
}): Promise<VerifiedSegmentAnchor[]> {
  const admin = assertAdminForAnchors();
  const anchorHash = computeAnchorHash(params.segmentKey);
  const current = await fetchVerifiedSegmentAnchors();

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
    ...current.filter((a) => a.anchorHash !== anchorHash),
    updatedEntry,
  ];

  await syncVerifiedAnchorsToFirestore(next);
  saveLocalAnchors(next);
  return next;
}

/**
 * Removes an Admin-verified road segment anchor (reverting that segment to unverified).
 */
export async function removeVerifiedSegmentAnchor(
  segmentKey: string
): Promise<VerifiedSegmentAnchor[]> {
  assertAdminForAnchors();
  const anchorHash = computeAnchorHash(segmentKey);
  const current = await fetchVerifiedSegmentAnchors();
  const next = current.filter((a) => a.anchorHash !== anchorHash);

  await syncVerifiedAnchorsToFirestore(next);
  saveLocalAnchors(next);
  return next;
}
