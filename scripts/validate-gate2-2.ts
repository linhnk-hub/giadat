/**
 * GATE 2.2 — Automated Regression Verification Suite
 *
 * Strictly isolated / mocked verification (ZERO live Firestore reads/writes/deletes,
 * ZERO live external OSM network requests).
 *
 * Covers:
 * - Task A: Admin GIS (`parseNum`, `validateAdminSegmentInput`, `(0,0)` rejection,
 *   partial endpoint rejection, span validation, multi-signal Khánh Hòa check)
 * - Task B: OSM Request Reliability (Overpass invalid/(0,0) guard, Nominatim timeout,
 *   HTTP 429 rate-limit, HTTP 500, network error, serialized concurrency mutex)
 * - Task C & D: OCR Multi-pass Consensus, No Cross-Pass LAT/LON Stitching,
 *   Careful Whitespace Repair, LON Label Variants, Confidence Downgrades,
 *   Strict `shouldAutoApplyOcrCoordinates` Guard, EXIF vs OCR Conflict Thresholds
 * - Task E: Segment Anchor Cache Coherence (Firestore success with anchors,
 *   Firestore success with 0 anchors clearing stale cache, Firestore error fallback)
 * - Protected Invariants: 2 distinct Lê Duẩn segments (`segmentKey` & `anchorHash` intact)
 */

import * as fs from 'node:fs';
import {
  parseNum,
  validateAdminSegmentInput,
} from '../src/components/modules/RoadSegmentAdminPanel';
import {
  parseNumericCoord,
  resolveNextCoordSourceAfterEdit,
  resolveOcrCoordinateState,
} from '../src/components/modules/QuickLookupModule';
import {
  fetchOsmRoadsAroundPoint,
  searchNominatimKhanhHoaCandidatesDetailed,
  type OsmRoadWay,
} from '../src/utils/osmRoadGeometry';
import { reverseGeocodeInBrowser } from '../src/utils/reverseGeocodeClient';
import {
  extractCoordinatesFromOcrText,
  isHighConfidenceOcrCoordinateProposal,
  parseImageOcrText,
  repairCoordinateWhitespace,
  shouldAutoApplyOcrCoordinates,
} from '../src/utils/imageOcrParser';
import {
  aggregateOcrPassResults,
  mergeOcrResults,
} from '../src/utils/browserImageOcr';
import { detectExifOcrConflict } from '../src/utils/geoLookup';
import {
  removeVerifiedSegmentAnchor,
  resolveSegmentAnchorsWithCache,
  upsertVerifiedSegmentAnchor,
  type SegmentAnchorCacheAdapter,
} from '../src/services/segmentAnchorStore';
import {
  buildSegmentKey,
  computeAnchorHash,
  type VerifiedSegmentAnchor,
} from '../src/utils/roadSegmentMatcher';

let passedCount = 0;
let failedCount = 0;

function assert(condition: boolean, label: string, detail?: string): void {
  if (condition) {
    passedCount += 1;
    console.log(`  [PASS] ${label}`);
  } else {
    failedCount += 1;
    console.error(`  [FAIL] ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

async function runGate22Verification(): Promise<void> {
  console.log('==================================================================');
  console.log('GATE 2.2 — AUTOMATED REGRESSION VERIFICATION SUITE (ISOLATED/MOCK)');
  console.log('==================================================================\n');

  // ---------------------------------------------------------------------------
  // 1. TASK A — ADMIN GIS INPUT PARSING & VALIDATION
  // ---------------------------------------------------------------------------
  console.log('1. Task A — Admin GIS Input Parsing & Validation:');

  assert(parseNum('') === null, 'parseNum("") returns null (never 0)');
  assert(parseNum('   \t\n ') === null, 'parseNum("   ") returns null (never 0)');
  assert(parseNum('abc') === null, 'parseNum("abc") rejects non-numeric string');
  assert(parseNum('12.34.56') === null, 'parseNum("12.34.56") rejects multi-dot string');
  assert(parseNum('12,34.56') === null, 'parseNum("12,34.56") rejects mixed comma and dot');
  assert(parseNum('12.005860') === 12.00586, 'parseNum("12.005860") parses standard decimal dot');
  assert(parseNum('108,940467') === 108.940467, 'parseNum("108,940467") parses decimal comma');
  assert(parseNum('0') === 0, 'parseNum("0") parses explicit zero for downstream (0,0) rejection');

  // Empty LAT/LON
  const vEmpty = validateAdminSegmentInput({
    startLatInput: '',
    startLngInput: '',
    endLatInput: '',
    endLngInput: '',
  });
  assert(!vEmpty.valid && vEmpty.startLat === null, 'Empty LAT/LON is rejected and never coerced to 0');

  // Single axis only (LAT entered, LON missing)
  const vSingleAxis = validateAdminSegmentInput({
    startLatInput: '12.005860',
    startLngInput: '',
    endLatInput: '12.006223',
    endLngInput: '108.942966',
  });
  assert(!vSingleAxis.valid, 'Single-axis input (missing start LON) is rejected');

  // Missing one endpoint (Start A complete, End B empty)
  const vOneEndpoint = validateAdminSegmentInput({
    startLatInput: '12.005860',
    startLngInput: '108.940467',
    endLatInput: '',
    endLngInput: '',
  });
  assert(!vOneEndpoint.valid, 'Missing End point (B) blocks saving');

  // Out-of-range LAT/LON
  const vOutLat = validateAdminSegmentInput({
    startLatInput: '95.123456',
    startLngInput: '108.940467',
    endLatInput: '12.006223',
    endLngInput: '108.942966',
  });
  assert(!vOutLat.valid, 'Out-of-range LAT (> 90) is rejected');

  const vOutLon = validateAdminSegmentInput({
    startLatInput: '12.005860',
    startLngInput: '185.940467',
    endLatInput: '12.006223',
    endLngInput: '108.942966',
  });
  assert(!vOutLon.valid, 'Out-of-range LON (> 180) is rejected');

  // (0, 0) rejection
  const vZero = validateAdminSegmentInput({
    startLatInput: '0',
    startLngInput: '0',
    endLatInput: '12.006223',
    endLngInput: '108.942966',
  });
  assert(!vZero.valid, '(0, 0) coordinate pair is strictly rejected');

  // Too close (< 5m)
  const vTooShort = validateAdminSegmentInput({
    startLatInput: '12.005860',
    startLngInput: '108.940467',
    endLatInput: '12.005861',
    endLngInput: '108.940468',
  });
  assert(!vTooShort.valid, 'Segment span < 5 m is rejected');

  // Valid Khánh Hòa coordinates WITHOUT loaded OSM street ways -> requires manual Admin confirmation
  const vNoOsmCorroboration = validateAdminSegmentInput({
    startLatInput: '12.005860',
    startLngInput: '108.940467',
    endLatInput: '12.006223',
    endLngInput: '108.942966',
    streetName: 'Đường Lê Duẩn',
    localOsmWays: [],
  });
  assert(
    vNoOsmCorroboration.valid && vNoOsmCorroboration.requiresManualGeoConfirmation,
    'Coordinates without OSM street corroboration require manual Admin confirmation (no blind bbox auto-trust)'
  );

  // Valid Khánh Hòa coordinates WITH matching OSM street geometry -> corroborated
  const mockLeDuanWay: OsmRoadWay = {
    id: 101,
    name: 'Đường Lê Duẩn',
    highway: 'secondary',
    geometry: [
      { lat: 12.00586, lng: 108.940467 },
      { lat: 12.00605, lng: 108.9417 },
      { lat: 12.006223, lng: 108.942966 },
    ],
  };
  const vWithOsmCorroboration = validateAdminSegmentInput({
    startLatInput: '12.005860',
    startLngInput: '108.940467',
    endLatInput: '12.006223',
    endLngInput: '108.942966',
    streetName: 'Đường Lê Duẩn',
    localOsmWays: [mockLeDuanWay],
  });
  assert(
    vWithOsmCorroboration.valid &&
      vWithOsmCorroboration.osmStreetCorroborated &&
      !vWithOsmCorroboration.requiresManualGeoConfirmation,
    'Coordinates corroborated by matching OSM street geometry in Khánh Hòa pass without warning'
  );

  // ---------------------------------------------------------------------------
  // 2. TASK B — OSM REQUEST RELIABILITY (MOCKED FETCH, ZERO LIVE CALLS)
  // ---------------------------------------------------------------------------
  console.log('\n2. Task B — OSM Request Reliability (Overpass & Nominatim):');

  const overpassZeroRes = await fetchOsmRoadsAroundPoint(0, 0, 800);
  assert(
    !overpassZeroRes.available && overpassZeroRes.status === 'invalid_coordinates',
    'fetchOsmRoadsAroundPoint(0, 0) rejects immediately without calling network'
  );

  const overpassInvalidRes = await fetchOsmRoadsAroundPoint(95, 200, 800);
  assert(
    !overpassInvalidRes.available && overpassInvalidRes.status === 'invalid_coordinates',
    'fetchOsmRoadsAroundPoint(95, 200) rejects out-of-range coordinates without calling network'
  );

  // Nominatim HTTP 429 rate-limited
  const nom429 = await searchNominatimKhanhHoaCandidatesDetailed('Lê Duẩn, Tô Hạp', {
    skipCache: true,
    minIntervalMs: 0,
    fetchImpl: async () => new Response('Too Many Requests', { status: 429 }),
  });
  assert(
    !nom429.ok && nom429.errorType === 'rate_limited' && nom429.httpStatus === 429,
    'Nominatim HTTP 429 returns structured rate_limited error instead of silent empty success'
  );

  // Nominatim HTTP 500 error
  const nom500 = await searchNominatimKhanhHoaCandidatesDetailed('Trần Phú, Nha Trang', {
    skipCache: true,
    minIntervalMs: 0,
    fetchImpl: async () => new Response('Server Error', { status: 500 }),
  });
  assert(
    !nom500.ok && nom500.errorType === 'http_error' && nom500.httpStatus === 500,
    'Nominatim HTTP 500 returns structured http_error'
  );

  // Nominatim network failure
  const nomNetErr = await searchNominatimKhanhHoaCandidatesDetailed('Hòn Nghệ, Vĩnh Nguyên', {
    skipCache: true,
    minIntervalMs: 0,
    fetchImpl: async () => {
      throw new Error('Failed to fetch');
    },
  });
  assert(
    !nomNetErr.ok && nomNetErr.errorType === 'network_error',
    'Nominatim network exception returns structured network_error'
  );

  // Nominatim timeout (AbortController)
  const nomTimeout = await searchNominatimKhanhHoaCandidatesDetailed('Timeout Query Test', {
    skipCache: true,
    minIntervalMs: 0,
    timeoutMs: 35,
    fetchImpl: async (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const abortErr = new Error('The operation was aborted');
          abortErr.name = 'AbortError';
          reject(abortErr);
        });
      }),
  });
  assert(
    !nomTimeout.ok && nomTimeout.errorType === 'timeout',
    'Nominatim request exceeding timeoutMs aborts cleanly and reports errorType="timeout"'
  );

  // Nominatim concurrency serialization test (2 concurrent calls must execute sequentially)
  const callTimestamps: number[] = [];
  await Promise.all([
    searchNominatimKhanhHoaCandidatesDetailed('Query Concurrent A', {
      skipCache: true,
      minIntervalMs: 40,
      fetchImpl: async () => {
        callTimestamps.push(Date.now());
        return new Response(JSON.stringify([]), { status: 200 });
      },
    }),
    searchNominatimKhanhHoaCandidatesDetailed('Query Concurrent B', {
      skipCache: true,
      minIntervalMs: 40,
      fetchImpl: async () => {
        callTimestamps.push(Date.now());
        return new Response(JSON.stringify([]), { status: 200 });
      },
    }),
  ]);
  assert(
    callTimestamps.length === 2 && callTimestamps[1] - callTimestamps[0] >= 30,
    `Concurrent Nominatim requests are serialized by queue mutex (delta=${callTimestamps[1] - callTimestamps[0]}ms)`
  );

  // ---------------------------------------------------------------------------
  // 3. TASK C & D — OCR MULTI-PASS CONSENSUS, NORMALIZATION & AUTO-APPLY GUARD
  // ---------------------------------------------------------------------------
  console.log('\n3. Task C & D — OCR Coordinate Normalization, Multi-Pass Consensus & Auto-Apply Guard:');

  // 3.1 Two independent agreeing passes -> confirmed_multi_pass + high + auto-apply allowed
  const cleanPass1 = parseImageOcrText(
    '43 Lê Duẩn, Thị trấn Tô Hạp, Huyện Khánh Sơn, Khánh Hòa\nLat: 12.005860  Lon: 108.940467'
  );
  const cleanPass2 = parseImageOcrText(
    '43 Le Duan, Thi tran To Hap, Khanh Son, Khanh Hoa\nLAT: 12.005861  LON: 108.940468'
  );
  const agreedMulti = aggregateOcrPassResults([
    { passName: 'pass1', parsed: cleanPass1 },
    { passName: 'pass2', parsed: cleanPass2 },
  ]);
  assert(
    agreedMulti.coordinateConsensus === 'confirmed_multi_pass' &&
      agreedMulti.coordinateConfidence === 'high' &&
      isHighConfidenceOcrCoordinateProposal(agreedMulti) === true &&
      shouldAutoApplyOcrCoordinates(agreedMulti, false) === false,
    'Two independent agreeing passes (< 15m) yield confirmed_multi_pass + high confidence proposal, while Gate 2.2.2 blocks auto-apply until user confirms'
  );
  assert(
    shouldAutoApplyOcrCoordinates(agreedMulti, true) === false,
    'When EXIF GPS exists, shouldAutoApplyOcrCoordinates is always false (never overwrites EXIF)'
  );

  // 3.2 Two conflicting passes (e.g. 108.946820 vs 108.846820) -> conflicting_passes + low + blocked
  const conflictPassA = parseImageOcrText('Lat: 12.005860 Lon: 108.946820');
  const conflictPassB = parseImageOcrText('Lat: 12.005860 Lon: 108.846820');
  const conflictAgg = aggregateOcrPassResults([
    { passName: 'pass1', parsed: conflictPassA },
    { passName: 'pass2', parsed: conflictPassB },
  ]);
  assert(
    conflictAgg.coordinateConsensus === 'conflicting_passes' &&
      conflictAgg.coordinateConfidence === 'low' &&
      (conflictAgg.coordinateConflictMeters ?? 0) > 10_000 &&
      shouldAutoApplyOcrCoordinates(conflictAgg, false) === false,
    `Conflicting passes (108.946820 vs 108.846820, diff=${conflictAgg.coordinateConflictMeters}m) flagged as conflicting_passes + low confidence and blocked from auto-apply`
  );

  // 3.3 Single pass only -> single_pass_only + capped at medium + blocked from auto-apply
  const singleOnlyAgg = aggregateOcrPassResults([{ passName: 'pass1', parsed: cleanPass1 }]);
  assert(
    singleOnlyAgg.coordinateConsensus === 'single_pass_only' &&
      singleOnlyAgg.coordinateConfidence !== 'high' &&
      shouldAutoApplyOcrCoordinates(singleOnlyAgg, false) === false,
    'Single-pass coordinate detection is marked single_pass_only and blocked from auto-apply'
  );

  // 3.4 No cross-pass LAT + LON stitching!
  // Pass 1 has only LAT, Pass 2 has only LON -> mergeOcrResults must NOT fabricate a coordinate pair
  const latOnlyPass = parseImageOcrText('Lat: 12.005860\n43 Lê Duẩn, Tô Hạp, Khánh Sơn');
  const lonOnlyPass = parseImageOcrText('Lon: 108.940467\n43 Lê Duẩn, Tô Hạp, Khánh Sơn');
  const crossMerged = mergeOcrResults(latOnlyPass, lonOnlyPass);
  assert(
    !latOnlyPass.hasCoordinates &&
      !lonOnlyPass.hasCoordinates &&
      !crossMerged.hasCoordinates &&
      crossMerged.latitude === null &&
      crossMerged.longitude === null,
    'mergeOcrResults NEVER stitches LAT from pass 1 with LON from pass 2 across passes'
  );

  // 3.5 Careful whitespace repair in coordinates vs non-merging of unrelated numbers
  const wsDotSpace = extractCoordinatesFromOcrText('Lat: 12. 005860  Lon: 108 . 945840');
  assert(
    wsDotSpace.best !== null &&
      wsDotSpace.best.latitude === 12.00586 &&
      wsDotSpace.best.longitude === 108.94584 &&
      wsDotSpace.best.hadWhitespaceRepair === true &&
      wsDotSpace.best.confidence !== 'high',
    'Whitespace around decimal dot ("108 . 945840") is repaired and flagged with hadWhitespaceRepair downgrade'
  );

  const wsMidFrac = extractCoordinatesFromOcrText('Lat: 12.005860  Lon: 108.94 5840');
  assert(
    wsMidFrac.best !== null &&
      wsMidFrac.best.latitude === 12.00586 &&
      wsMidFrac.best.longitude === 108.94584 &&
      wsMidFrac.best.hadWhitespaceRepair === true,
    'Mid-fraction OCR split ("108.94 5840") is repaired into 108.945840 and flagged with hadWhitespaceRepair'
  );

  // Ensure unrelated numbers are NEVER merged by repairCoordinateWhitespace
  const unrelatedPair = repairCoordinateWhitespace('12.34 108.94');
  assert(
    unrelatedPair.text === '12.34 108.94' && unrelatedPair.repairedTokens.size === 0,
    'Two separate decimal numbers ("12.34 108.94") are NEVER merged together'
  );

  const houseAndInts = repairCoordinateWhitespace('43 108 945840');
  assert(
    houseAndInts.text === '43 108 945840' && houseAndInts.repairedTokens.size === 0,
    'House number + integers without decimal point ("43 108 945840") are NEVER merged'
  );

  const areaWithUnit = repairCoordinateWhitespace('Diện tích: 108. 500 m2');
  assert(
    areaWithUnit.text === 'Diện tích: 108. 500 m2' && areaWithUnit.repairedTokens.size === 0,
    'Number followed by area unit ("108. 500 m2") is NEVER repaired as a coordinate'
  );

  // 3.6 LON label variants (L0N, 1ON, L0NG, 1ONG, LDN) recognized & downgraded
  for (const variantLabel of ['L0N', '1ON', 'L0NG', '1ONG', 'LDN']) {
    const parsedVar = parseImageOcrText(`LAT: 12.005860  ${variantLabel}: 108.940467`);
    assert(
      parsedVar.hasCoordinates &&
        parsedVar.latitude === 12.00586 &&
        parsedVar.longitude === 108.940467 &&
        parsedVar.coordinateHadLabelVariant === true &&
        parsedVar.coordinateConfidence !== 'high' &&
        shouldAutoApplyOcrCoordinates(parsedVar, false) === false,
      `LON label variant "${variantLabel}" is recognized, flagged with coordinateHadLabelVariant, and downgraded`
    );
  }

  // 3.7 Character substitution (O->0, l->1) and missing decimals (< 4) downgraded & blocked
  const charSubPass1 = parseImageOcrText('Lat: 12.005860 Lon: 108.94O467');
  const charSubPass2 = parseImageOcrText('Lat: 12.005860 Lon: 108.94O467');
  const charSubAgg = aggregateOcrPassResults([
    { passName: 'p1', parsed: charSubPass1 },
    { passName: 'p2', parsed: charSubPass2 },
  ]);
  assert(
    charSubAgg.hasCoordinates &&
      charSubAgg.coordinateHadCharSubstitution === true &&
      charSubAgg.coordinateConfidence !== 'high' &&
      shouldAutoApplyOcrCoordinates(charSubAgg, false) === false,
    'Coordinates with O->0 character substitution are downgraded and blocked from auto-apply even across 2 passes'
  );

  const lowDecPass1 = parseImageOcrText('Lat: 12.005 Lon: 108.940');
  const lowDecPass2 = parseImageOcrText('Lat: 12.005 Lon: 108.940');
  const lowDecAgg = aggregateOcrPassResults([
    { passName: 'p1', parsed: lowDecPass1 },
    { passName: 'p2', parsed: lowDecPass2 },
  ]);
  assert(
    lowDecAgg.hasCoordinates &&
      lowDecAgg.coordinateConfidence === 'low' &&
      shouldAutoApplyOcrCoordinates(lowDecAgg, false) === false,
    'Coordinates with < 4 decimal digits are graded low confidence and blocked from auto-apply'
  );

  // 3.8 EXIF vs OCR cross-check thresholds (<= 30m consistent, 30-150m minor_drift, > 150m conflict)
  const cmpConsistent = detectExifOcrConflict({
    exifLatitude: 12.00586,
    exifLongitude: 108.940467,
    ocrLatitude: 12.00587,
    ocrLongitude: 108.940475,
    ocrHasGps: true,
  });
  assert(cmpConsistent.status === 'consistent', 'EXIF vs OCR <= 30m -> status="consistent"');

  const cmpDrift = detectExifOcrConflict({
    exifLatitude: 12.00586,
    exifLongitude: 108.940467,
    ocrLatitude: 12.0065,
    ocrLongitude: 108.940467,
    ocrHasGps: true,
  });
  assert(cmpDrift.status === 'minor_drift', 'EXIF vs OCR 30m..150m -> status="minor_drift"');

  const cmpConflict = detectExifOcrConflict({
    exifLatitude: 12.00586,
    exifLongitude: 108.940467,
    ocrLatitude: 12.00586,
    ocrLongitude: 108.840467,
    ocrHasGps: true,
  });
  assert(cmpConflict.status === 'conflict', 'EXIF vs OCR > 150m -> status="conflict"');

  // ---------------------------------------------------------------------------
  // 4. TASK E — SEGMENT ANCHOR CACHE COHERENCE (MOCKED ADAPTER, ZERO LIVE FIRESTORE)
  // ---------------------------------------------------------------------------
  console.log('\n4. Task E — Segment Anchor Cache Coherence (Mocked Adapter):');

  let memoryCache: VerifiedSegmentAnchor[] = [];
  const mockCacheAdapter: SegmentAnchorCacheAdapter = {
    load: () => [...memoryCache],
    save: (list) => {
      memoryCache = [...list];
    },
    clear: () => {
      memoryCache = [];
    },
  };

  const sampleAnchor: VerifiedSegmentAnchor = {
    segmentKey: 'huyen khanh son|thi tran to hap|duong le duan|tu nga ba...|den...',
    anchorHash: 'a1b2c3d4',
    startLat: 12.00586,
    startLng: 108.940467,
    endLat: 12.006223,
    endLng: 108.942966,
    verifiedAt: '2026-11-29',
    verifiedBy: 'Admin (linhnk2013@gmail.com)',
  };

  // Case 1: Firestore returns valid anchors -> updates cache & source='firestore'
  const resFirestoreOk = await resolveSegmentAnchorsWithCache({
    fetchRemote: async () => ({ anchors: [sampleAnchor] }),
    cache: mockCacheAdapter,
  });
  assert(
    resFirestoreOk.source === 'firestore' &&
      resFirestoreOk.firestoreReachable === true &&
      resFirestoreOk.anchors.length === 1 &&
      memoryCache.length === 1,
    'Firestore success with anchors updates cache and returns source="firestore"'
  );

  // Case 2: Firestore returns 0 anchors -> CLEARS stale cache & returns [] (source='firestore_empty')
  const resFirestoreEmpty = await resolveSegmentAnchorsWithCache({
    fetchRemote: async () => ({ anchors: [] }),
    cache: mockCacheAdapter,
  });
  assert(
    resFirestoreEmpty.source === 'firestore_empty' &&
      resFirestoreEmpty.firestoreReachable === true &&
      resFirestoreEmpty.anchors.length === 0 &&
      memoryCache.length === 0,
    'Firestore success with 0 anchors clears old cache and returns [] (never resurrects deleted anchors)'
  );

  // Case 3: Firestore read throws error while cache has data -> returns cache_fallback
  memoryCache = [sampleAnchor];
  const resCacheFallback = await resolveSegmentAnchorsWithCache({
    fetchRemote: async () => {
      throw new Error('Mock Firestore unavailable');
    },
    cache: mockCacheAdapter,
  });
  assert(
    resCacheFallback.source === 'cache_fallback' &&
      resCacheFallback.firestoreReachable === false &&
      resCacheFallback.anchors.length === 1 &&
      Boolean(resCacheFallback.errorMessage),
    'Firestore read failure returns fallback cache explicitly tagged source="cache_fallback" & firestoreReachable=false'
  );

  // ---------------------------------------------------------------------------
  // 5. PROTECTED INVARIANT — TWO DISTINCT LÊ DUẨN SEGMENTS
  // ---------------------------------------------------------------------------
  console.log('\n5. Protected Business Invariant — Two Distinct Lê Duẩn Segments:');

  const leDuanSeg1Key = buildSegmentKey({
    canonicalDistrict: 'Huyện Khánh Sơn',
    canonicalWard: 'Thị trấn Tô Hạp',
    streetName: 'Đường Lê Duẩn',
    rawRoadSegment: 'Từ Ngã ba đường Lê Duẩn - Hai Bà Trưng đến Giáp Cầu Thành',
    startPoint: 'Ngã ba đường Lê Duẩn - Hai Bà Trưng',
    endPoint: 'Giáp Cầu Thành',
  });
  const leDuanSeg2Key = buildSegmentKey({
    canonicalDistrict: 'Huyện Khánh Sơn',
    canonicalWard: 'Thị trấn Tô Hạp',
    streetName: 'Đường Lê Duẩn',
    rawRoadSegment: 'Từ Giáp Cầu Thành đến Ngã ba đi thôn Tà Lương',
    startPoint: 'Giáp Cầu Thành',
    endPoint: 'Ngã ba đi thôn Tà Lương',
  });
  assert(
    leDuanSeg1Key !== leDuanSeg2Key &&
      computeAnchorHash(leDuanSeg1Key) !== computeAnchorHash(leDuanSeg2Key),
    `Two Lê Duẩn segments remain strictly distinct (hash1=${computeAnchorHash(leDuanSeg1Key)}, hash2=${computeAnchorHash(leDuanSeg2Key)})`
  );

  // ---------------------------------------------------------------------------
  // 6. GATE 2.2.2 — SAFETY PATCH REGRESSION SUITE
  // ---------------------------------------------------------------------------
  console.log('\n6. Gate 2.2.2 — OCR Safety Patch (Task 1 — HIGH-01):');

  // 6.1 No EXIF + 2 passes agreeing HIGH -> NEVER auto-apply
  const state2PassUnconfirmed = resolveOcrCoordinateState({
    parsed: agreedMulti,
    exifLat: null,
    exifLng: null,
    userConfirmedOcr: false,
  });
  assert(
    shouldAutoApplyOcrCoordinates(agreedMulti, false) === false &&
      state2PassUnconfirmed.appliedLat === null &&
      state2PassUnconfirmed.appliedLng === null &&
      state2PassUnconfirmed.coordSource === null &&
      state2PassUnconfirmed.ocrConfirmed === false,
    'No EXIF + 2 agreeing HIGH OCR passes -> does NOT auto-apply coordinates'
  );

  // 6.2 No EXIF + 3 passes agreeing HIGH -> NEVER auto-apply
  const cleanPass3 = parseImageOcrText(
    '43 Le Duan, Thi tran To Hap, Khanh Son, Khanh Hoa\nLat: 12.005860  Lon: 108.940467'
  );
  const agreed3Pass = aggregateOcrPassResults([
    { passName: 'pass1', parsed: cleanPass1 },
    { passName: 'pass2', parsed: cleanPass2 },
    { passName: 'pass3', parsed: cleanPass3 },
  ]);
  const state3PassUnconfirmed = resolveOcrCoordinateState({
    parsed: agreed3Pass,
    exifLat: null,
    exifLng: null,
    userConfirmedOcr: false,
  });
  assert(
    agreed3Pass.coordinateConsensus === 'confirmed_multi_pass' &&
      agreed3Pass.coordinateConfidence === 'high' &&
      agreed3Pass.coordinatePassCount === 3 &&
      shouldAutoApplyOcrCoordinates(agreed3Pass, false) === false &&
      state3PassUnconfirmed.appliedLat === null &&
      state3PassUnconfirmed.coordSource === null &&
      state3PassUnconfirmed.ocrConfirmed === false,
    'No EXIF + 3 agreeing HIGH OCR passes -> does NOT auto-apply coordinates'
  );

  // 6.3 User actively clicks "Xác nhận sử dụng tọa độ OCR" -> coordinates ARE applied
  const stateUserConfirmed = resolveOcrCoordinateState({
    parsed: agreedMulti,
    exifLat: null,
    exifLng: null,
    userConfirmedOcr: true,
  });
  assert(
    stateUserConfirmed.appliedLat === 12.00586 &&
      stateUserConfirmed.appliedLng === 108.940467 &&
      stateUserConfirmed.coordSource === 'ocr' &&
      stateUserConfirmed.ocrConfirmed === true,
    'When user actively confirms ("Xác nhận sử dụng tọa độ OCR"), OCR coordinates are applied with coordSource="ocr"'
  );

  // 6.4 Photo HAS EXIF GPS + user has not overridden -> EXIF remains priority, OCR does not overwrite
  const stateWithExif = resolveOcrCoordinateState({
    parsed: agreed3Pass,
    exifLat: 12.245001,
    exifLng: 109.194321,
    userConfirmedOcr: false,
  });
  assert(
    stateWithExif.appliedLat === 12.245001 &&
      stateWithExif.appliedLng === 109.194321 &&
      stateWithExif.coordSource === 'exif' &&
      stateWithExif.ocrConfirmed === false,
    'When photo has EXIF GPS, EXIF remains priority and is never overwritten automatically by OCR'
  );

  // 6.5 Editing coordinates after confirming OCR -> provenance transitions to edited_ocr
  const provAfterOcrEdit = resolveNextCoordSourceAfterEdit('ocr', '12.006100', '108.940467');
  const provAfterExifEdit = resolveNextCoordSourceAfterEdit('exif', '12.245100', '109.194321');
  const provManualNew = resolveNextCoordSourceAfterEdit(null, '12.100000', '109.000000');
  const provCleared = resolveNextCoordSourceAfterEdit('edited_ocr', '  ', '');
  assert(
    provAfterOcrEdit === 'edited_ocr' &&
      provAfterExifEdit === 'edited_exif' &&
      provManualNew === 'manual' &&
      provCleared === null,
    'Coordinate provenance transitions accurately on user edit (ocr -> edited_ocr, exif -> edited_exif, null -> manual, empty -> null)'
  );

  // ---------------------------------------------------------------------------
  // 7. GATE 2.2.2 — FIRESTORE ANCHOR TRUNCATION SAFETY (Task 2 — MED-02)
  // ---------------------------------------------------------------------------
  console.log('\n7. Gate 2.2.2 — Firestore Anchor Truncation Safety (Task 2 — MED-02):');

  let syncCallCount = 0;
  const mockAdmin = () => ({ uid: 'admin-uid', email: 'linhnk2013@gmail.com' });

  // 7.1 truncatedByLimit = true -> blocks upsertVerifiedSegmentAnchor (0 Firestore writes)
  let upsertTruncatedBlocked = false;
  try {
    await upsertVerifiedSegmentAnchor(
      {
        segmentKey: leDuanSeg1Key,
        startLat: 12.00586,
        startLng: 108.940467,
        endLat: 12.006223,
        endLng: 108.942966,
      },
      {
        assertAdmin: mockAdmin,
        fetchStatus: async () => ({
          anchors: [sampleAnchor],
          source: 'firestore',
          firestoreReachable: true,
          errorMessage: null,
          truncatedByLimit: true,
        }),
        syncToFirestore: async () => {
          syncCallCount += 1;
        },
        cache: mockCacheAdapter,
      }
    );
  } catch (err) {
    upsertTruncatedBlocked =
      err instanceof Error && err.message.includes('truncatedByLimit');
  }
  assert(
    upsertTruncatedBlocked && syncCallCount === 0,
    'truncatedByLimit=true strictly blocks upsertVerifiedSegmentAnchor with ZERO Firestore write calls'
  );

  // 7.2 truncatedByLimit = true -> blocks removeVerifiedSegmentAnchor (0 Firestore deletes/writes)
  let removeTruncatedBlocked = false;
  try {
    await removeVerifiedSegmentAnchor(leDuanSeg1Key, {
      assertAdmin: mockAdmin,
      fetchStatus: async () => ({
        anchors: [sampleAnchor],
        source: 'firestore',
        firestoreReachable: true,
        errorMessage: null,
        truncatedByLimit: true,
      }),
      syncToFirestore: async () => {
        syncCallCount += 1;
      },
      cache: mockCacheAdapter,
    });
  } catch (err) {
    removeTruncatedBlocked =
      err instanceof Error && err.message.includes('truncatedByLimit');
  }
  assert(
    removeTruncatedBlocked && syncCallCount === 0,
    'truncatedByLimit=true strictly blocks removeVerifiedSegmentAnchor with ZERO Firestore write/delete calls'
  );

  // 7.3 firestoreReachable = false -> blocks upsert & remove (0 Firestore writes)
  let unreachableBlocked = false;
  try {
    await upsertVerifiedSegmentAnchor(
      {
        segmentKey: leDuanSeg1Key,
        startLat: 12.00586,
        startLng: 108.940467,
        endLat: 12.006223,
        endLng: 108.942966,
      },
      {
        assertAdmin: mockAdmin,
        fetchStatus: async () => ({
          anchors: [sampleAnchor],
          source: 'cache_fallback',
          firestoreReachable: false,
          errorMessage: 'Network offline',
          truncatedByLimit: false,
        }),
        syncToFirestore: async () => {
          syncCallCount += 1;
        },
        cache: mockCacheAdapter,
      }
    );
  } catch {
    unreachableBlocked = true;
  }
  assert(
    unreachableBlocked && syncCallCount === 0,
    'firestoreReachable=false strictly blocks upsertVerifiedSegmentAnchor with ZERO Firestore writes'
  );

  // 7.4 truncatedByLimit = false & firestoreReachable = true -> allows upsert & remove
  const upsertedList = await upsertVerifiedSegmentAnchor(
    {
      segmentKey: leDuanSeg1Key,
      startLat: 12.00586,
      startLng: 108.940467,
      endLat: 12.006223,
      endLng: 108.942966,
    },
    {
      assertAdmin: mockAdmin,
      fetchStatus: async () => ({
        anchors: [sampleAnchor],
        source: 'firestore',
        firestoreReachable: true,
        errorMessage: null,
        truncatedByLimit: false,
      }),
      syncToFirestore: async () => {
        syncCallCount += 1;
      },
      cache: mockCacheAdapter,
    }
  );
  assert(
    syncCallCount === 1 && upsertedList.length === 2,
    'truncatedByLimit=false & firestoreReachable=true allows upsertVerifiedSegmentAnchor when valid'
  );

  // ---------------------------------------------------------------------------
  // 8. GATE 2.2.2 — UNIFIED NOMINATIM QUEUE (Task 3 — MED-01)
  // ---------------------------------------------------------------------------
  console.log('\n8. Gate 2.2.2 — Unified Nominatim Queue (Task 3 — MED-01):');

  // 8.1 Forward search and reverseGeocodeInBrowser share the exact same queue mutex
  const unifiedQueueOrder: Array<{ kind: 'search' | 'reverse'; at: number }> = [];
  await Promise.all([
    searchNominatimKhanhHoaCandidatesDetailed('Unified Queue Search 1', {
      skipCache: true,
      minIntervalMs: 45,
      fetchImpl: async () => {
        unifiedQueueOrder.push({ kind: 'search', at: Date.now() });
        return new Response(JSON.stringify([]), { status: 200 });
      },
    }),
    reverseGeocodeInBrowser(12.00586, 108.940467, {
      minIntervalMs: 45,
      fetchImpl: async () => {
        unifiedQueueOrder.push({ kind: 'reverse', at: Date.now() });
        return new Response(
          JSON.stringify({
            display_name: 'Đường Lê Duẩn, Thị trấn Tô Hạp, Huyện Khánh Sơn, Khánh Hòa',
            address: {
              road: 'Đường Lê Duẩn',
              town: 'Thị trấn Tô Hạp',
              county: 'Huyện Khánh Sơn',
              state: 'Khánh Hòa',
            },
          }),
          { status: 200 }
        );
      },
    }),
  ]);
  const unifiedDeltaMs =
    unifiedQueueOrder.length === 2 ? unifiedQueueOrder[1].at - unifiedQueueOrder[0].at : 0;
  assert(
    unifiedQueueOrder.length === 2 && unifiedDeltaMs >= 35,
    `Nominatim search and reverseGeocodeInBrowser share the same queue and never fire concurrently (delta=${unifiedDeltaMs}ms)`
  );

  // 8.2 reverseGeocodeInBrowser handles HTTP 429 rate-limit cleanly via shared queue
  const rev429 = await reverseGeocodeInBrowser(12.00586, 108.940467, {
    minIntervalMs: 0,
    fetchImpl: async () => new Response('Too Many Requests', { status: 429 }),
  });
  assert(
    !rev429.available && rev429.note.includes('429'),
    'reverseGeocodeInBrowser handles HTTP 429 rate-limit cleanly'
  );

  // 8.3 reverseGeocodeInBrowser handles timeout cleanly via shared queue
  const revTimeout = await reverseGeocodeInBrowser(12.00586, 108.940467, {
    minIntervalMs: 0,
    timeoutMs: 35,
    fetchImpl: async (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const abortErr = new Error('The operation was aborted');
          abortErr.name = 'AbortError';
          reject(abortErr);
        });
      }),
  });
  assert(
    !revTimeout.available && revTimeout.note.includes('Hết thời gian'),
    'reverseGeocodeInBrowser aborts on timeout and returns timeout diagnostic note'
  );

  // 8.4 reverseGeocodeInBrowser handles network error cleanly via shared queue
  const revNetErr = await reverseGeocodeInBrowser(12.00586, 108.940467, {
    minIntervalMs: 0,
    fetchImpl: async () => {
      throw new Error('Network disconnected');
    },
  });
  assert(
    !revNetErr.available && revNetErr.note.includes('Không thể kết nối'),
    'reverseGeocodeInBrowser handles network error cleanly'
  );

  // ---------------------------------------------------------------------------
  // 9. GATE 2.2.2 — LOW PRIORITY FIXES (Task 4 — LOW-01 & LOW-02)
  // ---------------------------------------------------------------------------
  console.log('\n9. Gate 2.2.2 — Low Priority Fixes (Task 4 — LOW-01 & LOW-02):');

  // 9.1 Verify all 3 "Định danh lại từ GPS" buttons in QuickLookupModule.tsx use overwriteAddress: true
  const quickLookupSource = fs.readFileSync(
    new URL('../src/components/modules/QuickLookupModule.tsx', import.meta.url),
    'utf8'
  );
  const overwriteCalls =
    quickLookupSource.match(
      /runReverseGeocode\(parsedLat!,\s*parsedLng!,\s*\{\s*overwriteAddress:\s*true\s*\}\)/g
    ) ?? [];
  const bareCalls =
    quickLookupSource.match(/runReverseGeocode\(parsedLat!,\s*parsedLng!\)/g) ?? [];
  assert(
    overwriteCalls.length === 3 && bareCalls.length === 0,
    `All 3 "Định danh lại từ GPS" buttons consistently pass { overwriteAddress: true } (count=${overwriteCalls.length}, bare=${bareCalls.length})`
  );

  // 9.2 Strict coordinate parsing consistency between Admin (parseNum) and QuickLookup (parseNumericCoord)
  assert(
    parseNumericCoord('') === null &&
      parseNumericCoord('   ') === null &&
      parseNumericCoord('abc') === null &&
      parseNumericCoord('12.34.56') === null &&
      parseNumericCoord('12,34.56') === null &&
      parseNumericCoord('.5') === null &&
      parseNumericCoord('12.') === null &&
      parseNum('.5') === null &&
      parseNum('12.') === null &&
      parseNumericCoord('12.005860') === 12.00586 &&
      parseNumericCoord('108,940467') === 108.940467,
    'parseNumericCoord and parseNum enforce identical strict numeric coordinate validation'
  );

  console.log('\n==================================================================');
  console.log(`TOTAL PASSED: ${passedCount} | TOTAL FAILED: ${failedCount}`);
  console.log('==================================================================');

  if (failedCount > 0) {
    process.exit(1);
  }
}

void runGate22Verification();
