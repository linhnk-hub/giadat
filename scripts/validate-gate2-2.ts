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
  extractValidatedExifGps,
  isSupportedPhotoFile,
  NO_GPS_INFO_MESSAGE,
  parseNumericCoord,
  PHOTO_FILE_INPUT_ACCEPT,
  PHOTO_SELECT_BUTTON_LABEL,
  resolveManualAddressPanelState,
  resolveNextCoordSourceAfterEdit,
  resolveOcrCoordinateState,
  type ManualAddressSnapshot,
} from '../src/components/modules/QuickLookupModule';
import {
  formatShortLocalityLabel,
  formatShortLocalityText,
  groupRegionalVersionsByLocality,
} from '../src/components/modules/DataManagementModule';
import {
  buildManualAddressGeocodeQueries,
  buildManualAddressKey,
  geocodeManualAddressInKhanhHoa,
} from '../src/utils/manualAddressGeocoder';
import {
  resolveLegacyAutoFillFromCurrentUnit,
} from '../src/constants/khanhHoaAdminUnitsCurrent';
import {
  buildGoogleMapsLocationCheckUrl,
} from '../src/utils/formatters';
import {
  EMPTY_MARKET_REFERENCE_TEXT,
  filterRecordsByLandPosition,
  LAND_POSITION_EXPLANATION,
  LAND_POSITION_OPTIONS,
  matchesSelectedLandPosition,
  resolveRecognizedOrManualRouteAndWard,
  resolveRoadSegmentSelectionState,
} from '../src/components/modules/ParcelMapAndSegmentCard';
import {
  buildGoogleLandPriceSearchQuery,
  normalizeGoogleLandPriceItem,
  searchGoogleLandPricesByLocation,
} from '../src/services/googleMarketPriceSearch';
import readXlsxFile from 'read-excel-file/node';
import {
  doesListingMatchSingleConfiguredUrl,
  EMPTY_MARKET_SURVEY_MESSAGE,
  findMatchingConfiguredSourceUrl,
  normalizeMarketLandCategory,
  parseStructuredVietnamesePriceAndArea,
  searchMarketSurveyListings,
} from '../src/utils/marketSurveySearch';
import {
  buildLocationMarketWebSearchPlan,
  PRIORITY_MARKET_WEB_SOURCES,
  resolveMarketWebSearchLocation,
} from '../src/utils/marketWebSearch';
import {
  selectWorkbookSheetForDataset,
  validateAndPreviewImport,
  type WorkbookSheetInput,
} from '../src/utils/importExport';
import {
  buildRegionalDatasetMergePlan,
  parseRegionalExcelWorkbook,
  SUPPORTED_IMPORT_REGIONS,
  type SupportedRegionId,
} from '../src/utils/regionalExcelImport';
import {
  buildActivationEventReason,
  buildActiveRegionVersionMap,
  buildFirestoreRecordDoc,
  deleteDatasetVersionSafely,
  encodeActiveRegionMapTag,
  formatRegionalImportNotes,
  parseActiveRegionMapFromNotes,
  parseVersionMetadataDetails,
  resolveScopedVersionStatuses,
  restoreDatasetVersionByScope,
  type FirestoreDatasetVersionSummary,
  type FirestoreScopedRestoreAdapter,
  type FirestoreVersionDeleteAdapter,
} from '../src/services/firestoreDatasetStore';
import {
  fetchOsmRoadsAroundPoint,
  searchNominatimKhanhHoaCandidatesDetailed,
  type OsmRoadWay,
} from '../src/utils/osmRoadGeometry';
import { reverseGeocodeInBrowser } from '../src/utils/reverseGeocodeClient';
import {
  extractCoordinatesFromOcrText,
  hasMeaningfulOcrOverlayText,
  isHighConfidenceOcrCoordinateProposal,
  parseImageOcrText,
  repairCoordinateWhitespace,
  shouldAutoApplyOcrCoordinates,
} from '../src/utils/imageOcrParser';
import {
  aggregateOcrPassResults,
  detectOverlayAppSignature,
  detectVisualTextOverlayInRgba,
  mergeOcrResults,
  prioritizeGeoSnapCoordinateLines,
} from '../src/utils/browserImageOcr';
import {
  detectExifOcrConflict,
  runUnifiedLandPriceLookup,
  validateCoordinateForKhanhHoa,
} from '../src/utils/geoLookup';

import {
  removeVerifiedSegmentAnchor,
  resolveSegmentAnchorsWithCache,
  upsertVerifiedSegmentAnchor,
  type SegmentAnchorCacheAdapter,
} from '../src/services/segmentAnchorStore';
import {
  buildSegmentKey,
  computeAnchorHash,
  extractUniquePriceSegments,
  matchCoordinateToPriceSegments,
  type VerifiedSegmentAnchor,
} from '../src/utils/roadSegmentMatcher';
import type {
  EcovisRecord,
  MarketListingRecord,
  StateLandPriceRecord,
} from '../src/types/valuation';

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

  // ---------------------------------------------------------------------------
  // 10. GATE 2.2.3 — NHÓM A: USER-DRIVEN ROAD SELECTION & NO ADMIN WAITING UX
  // ---------------------------------------------------------------------------
  console.log('\n10. Gate 2.2.3 — Nhóm A: User-Driven Road Selection & Removal of Admin Waiting UX:');

  const mockStateSeg1: StateLandPriceRecord = {
    id: 'st-ld-1',
    recordCode: 'ST-LD-1',
    legalDocumentName: 'NQ 15/2025/NQ-HĐND',
    districtCity: 'Huyện Khánh Sơn',
    wardCommune: 'Thị trấn Tô Hạp',
    streetName: 'Đường Lê Duẩn',
    roadSegment: 'Từ Ngã ba đường Lê Duẩn - Hai Bà Trưng đến Giáp Cầu Thành',
    startPoint: 'Ngã ba đường Lê Duẩn - Hai Bà Trưng',
    endPoint: 'Giáp Cầu Thành',
    landType: 'Đất ở tại đô thị (ODT)',
    position: 'Vị trí 1',
    unitPrice: 7_200_000,
    unit: 'đ/m²',
    sourcePageOrAppendix: 'Phụ lục 1',
    effectiveDate: '2025-01-01',
    importedAt: '2025-01-01',
    versionId: 'v1',
  };

  const mockStateSeg2: StateLandPriceRecord = {
    id: 'st-ld-2',
    recordCode: 'ST-LD-2',
    legalDocumentName: 'NQ 15/2025/NQ-HĐND',
    districtCity: 'Huyện Khánh Sơn',
    wardCommune: 'Thị trấn Tô Hạp',
    streetName: 'Đường Lê Duẩn',
    roadSegment: 'Từ Giáp Cầu Thành đến Ngã ba đi thôn Tà Lương',
    startPoint: 'Giáp Cầu Thành',
    endPoint: 'Ngã ba đi thôn Tà Lương',
    landType: 'Đất ở tại đô thị (ODT)',
    position: 'Vị trí 1',
    unitPrice: 4_500_000,
    unit: 'đ/m²',
    sourcePageOrAppendix: 'Phụ lục 1',
    effectiveDate: '2025-01-01',
    importedAt: '2025-01-01',
    versionId: 'v1',
  };

  const mockEcovisSeg1: EcovisRecord = {
    id: 'ec-ld-1',
    recordCode: 'EC-LD-1',
    districtCity: 'Huyện Khánh Sơn',
    wardCommune: 'Thị trấn Tô Hạp',
    streetName: 'Đường Lê Duẩn',
    roadSegment: 'Từ Ngã ba đường Lê Duẩn - Hai Bà Trưng – Giáp Cầu Thành',
    landType: 'Đất ở tại đô thị (ODT)',
    position: 'Vị trí 1',
    surveyUnitPrice: 18_000_000,
    unit: 'đ/m²',
    sourceDocument: 'Khảo sát ECOVIS',
    appendixAndPage: 'Phụ lục A',
    surveyOrReportDate: '2025-01-01',
    importedAt: '2025-01-01',
    versionId: 'v1',
  };

  const mockEcovisSeg2: EcovisRecord = {
    id: 'ec-ld-2',
    recordCode: 'EC-LD-2',
    districtCity: 'Huyện Khánh Sơn',
    wardCommune: 'Thị trấn Tô Hạp',
    streetName: 'Đường Lê Duẩn',
    roadSegment: 'Từ Giáp Cầu Thành – Ngã ba đi thôn Tà Lương',
    landType: 'Đất ở tại đô thị (ODT)',
    position: 'Vị trí 1',
    surveyUnitPrice: 11_500_000,
    unit: 'đ/m²',
    sourceDocument: 'Khảo sát ECOVIS',
    appendixAndPage: 'Phụ lục A',
    surveyOrReportDate: '2025-01-01',
    importedAt: '2025-01-01',
    versionId: 'v1',
  };

  const anchorSeg1: VerifiedSegmentAnchor = {
    segmentKey: leDuanSeg1Key,
    anchorHash: computeAnchorHash(leDuanSeg1Key),
    startLat: 12.00586,
    startLng: 108.940467,
    endLat: 12.006223,
    endLng: 108.942966,
    verifiedAt: '2026-11-29',
    verifiedBy: 'Admin',
  };

  // A.1 Single matching segment with coordinate -> auto-concludes single segment, no Admin waiting content
  const matchSingleVerified = matchCoordinateToPriceSegments({
    latitude: 12.00605,
    longitude: 108.9417,
    osmWays: [mockLeDuanWay],
    stateRecords: [mockStateSeg1, mockStateSeg2],
    ecovisRecords: [mockEcovisSeg1, mockEcovisSeg2],
    verifiedAnchors: [anchorSeg1],
  });
  const selSingle = resolveRoadSegmentSelectionState({
    segmentMatch: matchSingleVerified,
    selectedSegmentKey: null,
  });
  assert(
    matchSingleVerified.status === 'matched_verified' &&
      selSingle.mode === 'auto_concluded_single' &&
      selSingle.activeSegment?.segmentKey === leDuanSeg1Key &&
      !matchSingleVerified.conclusionLabel.includes('Admin') &&
      !matchSingleVerified.reasonDetail.includes('Admin') &&
      !matchSingleVerified.reasonDetail.includes('Quản trị viên'),
    'A.1 Coordinate with 1 matching segment auto-concludes cleanly without any Admin waiting message'
  );

  // A.2 Coordinate with multiple matching segments -> displays suggestion list for user to pick, never auto-picks
  const matchMultiSuggested = matchCoordinateToPriceSegments({
    latitude: 12.00605,
    longitude: 108.9417,
    osmWays: [mockLeDuanWay],
    stateRecords: [mockStateSeg1, mockStateSeg2],
    ecovisRecords: [mockEcovisSeg1, mockEcovisSeg2],
    verifiedAnchors: [],
  });
  const selBeforePick = resolveRoadSegmentSelectionState({
    segmentMatch: matchMultiSuggested,
    selectedSegmentKey: null,
  });
  assert(
    matchMultiSuggested.concludedSegment === null &&
      selBeforePick.mode === 'awaiting_user_selection' &&
      selBeforePick.activeSegment === null &&
      selBeforePick.suggestedSegments.length === 2 &&
      !matchMultiSuggested.reasonDetail.includes('Admin') &&
      !matchMultiSuggested.reasonDetail.includes('Quản trị viên'),
    'A.2 Coordinate with multiple candidate segments presents suggestion list and does NOT auto-select'
  );

  // A.3 Insufficient basis to determine road segment -> never auto-selects a wrong road segment
  const matchInsufficient = matchCoordinateToPriceSegments({
    latitude: 12.15,
    longitude: 109.05,
    osmWays: [],
    stateRecords: [mockStateSeg1, mockStateSeg2],
    ecovisRecords: [mockEcovisSeg1, mockEcovisSeg2],
    verifiedAnchors: [],
  });
  const selInsufficient = resolveRoadSegmentSelectionState({
    segmentMatch: matchInsufficient,
    selectedSegmentKey: null,
  });
  assert(
    matchInsufficient.concludedSegment === null &&
      selInsufficient.mode === 'insufficient_basis' &&
      selInsufficient.activeSegment === null &&
      !matchInsufficient.reasonDetail.includes('Admin') &&
      !matchInsufficient.reasonDetail.includes('Quản trị viên'),
    'A.3 Insufficient basis does NOT auto-select any wrong road segment and contains zero Admin waiting content'
  );

  // A.4 User selects a road segment -> system continues lookup on the exact selected segment
  const selAfterUserPickSeg2 = resolveRoadSegmentSelectionState({
    segmentMatch: matchMultiSuggested,
    selectedSegmentKey: leDuanSeg2Key,
  });
  const lookupForPickedSeg2 = runUnifiedLandPriceLookup({
    query: {
      latitude: 12.00605,
      longitude: 108.9417,
      districtCity: 'Huyện Khánh Sơn',
      wardCommune: 'Thị trấn Tô Hạp',
      streetName: 'Đường Lê Duẩn',
      roadSegment: selAfterUserPickSeg2.activeSegment?.roadSegment,
      radiusMeters: 1000,
    },
    stateRecords: [mockStateSeg1, mockStateSeg2],
    ecovisRecords: [mockEcovisSeg1, mockEcovisSeg2],
    marketListings: [],
  });
  assert(
    selAfterUserPickSeg2.mode === 'user_selected_suggested' &&
      selAfterUserPickSeg2.activeSegment?.anchorHash === '94f51c32' &&
      selAfterUserPickSeg2.matchedStateRecords.length === 1 &&
      selAfterUserPickSeg2.matchedStateRecords[0].id === 'st-ld-2' &&
      lookupForPickedSeg2.statePrice.exactMatches.length === 1 &&
      lookupForPickedSeg2.statePrice.exactMatches[0].record.id === 'st-ld-2' &&
      lookupForPickedSeg2.ecovis.exactMatches.length === 1 &&
      lookupForPickedSeg2.ecovis.exactMatches[0].record.id === 'ec-ld-2',
    'A.4 When user selects a road segment, both segment card and unified lookup narrow exact matches to that chosen segment'
  );

  // A.5 Verify user-facing source files contain zero "Chờ Admin xác minh tọa độ" or Admin coordinate waiting messages
  const parcelCardSource = fs.readFileSync(
    new URL('../src/components/modules/ParcelMapAndSegmentCard.tsx', import.meta.url),
    'utf8'
  );
  const matcherSource = fs.readFileSync(
    new URL('../src/utils/roadSegmentMatcher.ts', import.meta.url),
    'utf8'
  );
  const forbiddenWaitingPatterns = [
    /Chờ Admin xác minh tọa độ/i,
    /chưa được Quản trị viên xác minh tọa độ/i,
    /Chưa có đoạn đường nào trong bảng giá được Quản trị viên xác minh/i,
    /Đã quản trị viên xác minh/i,
    /cần Admin xác định phạm vi/i,
    /cần Admin bổ sung thủ công/i,
  ];
  const hasAnyForbiddenWaitingText = forbiddenWaitingPatterns.some(
    (re) =>
      re.test(parcelCardSource) ||
      re.test(matcherSource) ||
      re.test(quickLookupSource)
  );
  assert(
    !hasAnyForbiddenWaitingText,
    'A.5 Zero Admin coordinate waiting messages remain in user-facing lookup modules'
  );

  // ---------------------------------------------------------------------------
  // 11. GATE 2.2.3 — NHÓM B: MANUAL ADDRESS INPUT VISIBILITY & DATA PRESERVATION
  // ---------------------------------------------------------------------------
  console.log('\n11. Gate 2.2.3 — Nhóm B: Manual Address Input Visibility & Data Preservation:');

  const sampleSnapshot: ManualAddressSnapshot = {
    latInput: '12.005860',
    lngInput: '108.940467',
    currentAdminUnit: 'Xã Khánh Sơn',
    districtCity: 'Huyện Khánh Sơn',
    wardCommune: 'Thị trấn Tô Hạp',
    streetName: 'Đường Lê Duẩn',
    landType: 'Đất ở tại đô thị (ODT)',
  };

  // B.1 Initial page load -> manual address form is NOT auto-opened
  const stInit = resolveManualAddressPanelState({
    prevOpen: false,
    event: 'initial_load',
    snapshot: sampleSnapshot,
  });
  assert(
    stInit.isOpen === false,
    'B.1 On initial lookup page load, manual address input form is closed (isOpen=false)'
  );

  // B.2 Photo uploaded -> manual address form does NOT auto-open
  const stAfterUpload = resolveManualAddressPanelState({
    prevOpen: stInit.isOpen,
    event: 'photo_uploaded',
    snapshot: sampleSnapshot,
  });
  assert(
    stAfterUpload.isOpen === false,
    'B.2 After uploading a photo, manual address input form does NOT auto-open'
  );

  // B.3 Lookup results returned / OCR confirmed -> prioritizes results, does NOT auto-open manual form
  const stAfterResults = resolveManualAddressPanelState({
    prevOpen: stAfterUpload.isOpen,
    event: 'lookup_results_ready',
    snapshot: sampleSnapshot,
  });
  const stAfterOcrConfirm = resolveManualAddressPanelState({
    prevOpen: stAfterResults.isOpen,
    event: 'ocr_confirmed',
    snapshot: sampleSnapshot,
  });
  assert(
    stAfterResults.isOpen === false && stAfterOcrConfirm.isOpen === false,
    'B.3 When lookup results return or OCR is confirmed, UI prioritizes results and does NOT auto-open manual form'
  );

  // B.4 User explicitly clicks "Nhập thủ công" -> manual form opens normally
  const stUserOpened = resolveManualAddressPanelState({
    prevOpen: stAfterOcrConfirm.isOpen,
    event: 'user_open_manual',
    snapshot: sampleSnapshot,
  });
  assert(
    stUserOpened.isOpen === true,
    'B.4 When user actively clicks "Nhập thủ công", manual address form opens (isOpen=true)'
  );

  // B.5 User closes manual form -> returns to results view
  const stUserClosed = resolveManualAddressPanelState({
    prevOpen: stUserOpened.isOpen,
    event: 'user_close_manual',
    snapshot: sampleSnapshot,
  });
  assert(
    stUserClosed.isOpen === false,
    'B.5 When user closes manual address form, UI returns cleanly to lookup results view (isOpen=false)'
  );

  // B.6 All recognized/entered address & coordinate fields are preserved 100% across open/close transitions,
  // and QuickLookupModule.tsx strictly gates the manual section on `showAdvancedFilters`
  const snapshotPreserved =
    stUserClosed.snapshot.latInput === sampleSnapshot.latInput &&
    stUserClosed.snapshot.lngInput === sampleSnapshot.lngInput &&
    stUserClosed.snapshot.currentAdminUnit === sampleSnapshot.currentAdminUnit &&
    stUserClosed.snapshot.districtCity === sampleSnapshot.districtCity &&
    stUserClosed.snapshot.wardCommune === sampleSnapshot.wardCommune &&
    stUserClosed.snapshot.streetName === sampleSnapshot.streetName &&
    stUserClosed.snapshot.landType === sampleSnapshot.landType;

  const hasOldAutoOpenCondition = quickLookupSource.includes(
    '(showAdvancedFilters || photo !== null || hasAnyActiveInput)'
  );
  const hasAutoSetAdvancedTrue =
    quickLookupSource.includes('setShowAdvancedFilters(true)');

  assert(
    snapshotPreserved && !hasOldAutoOpenCondition && !hasAutoSetAdvancedTrue,
    'B.6 Address and coordinate data are preserved 100%, and QuickLookupModule never auto-opens showAdvancedFilters'
  );

  // ---------------------------------------------------------------------------
  // 12. GATE 2.2.4 — NHÓM A: XÓA "(3 DÒNG)" & BẢO TOÀN DỮ LIỆU
  // ---------------------------------------------------------------------------
  console.log('\n12. Gate 2.2.4 — Nhóm A: Remove "(3 dòng)" Label & Preserve 100% Data Rows:');

  const mockStateSeg1VT2: StateLandPriceRecord = {
    ...mockStateSeg1,
    id: 'st-ld-1-vt2',
    recordCode: 'ST-LD-1-VT2',
    position: 'Vị trí 2',
    unitPrice: 5_040_000,
  };
  const mockStateSeg1VT3: StateLandPriceRecord = {
    ...mockStateSeg1,
    id: 'st-ld-1-vt3',
    recordCode: 'ST-LD-1-VT3',
    position: 'Vị trí 3',
    unitPrice: 3_600_000,
  };

  const mockEcovisSeg1VT2: EcovisRecord = {
    ...mockEcovisSeg1,
    id: 'ec-ld-1-vt2',
    recordCode: 'EC-LD-1-VT2',
    position: 'Vị trí 2',
    surveyUnitPrice: 12_600_000,
  };
  const mockEcovisSeg1VT3: EcovisRecord = {
    ...mockEcovisSeg1,
    id: 'ec-ld-1-vt3',
    recordCode: 'EC-LD-1-VT3',
    position: 'Vị trí 3',
    surveyUnitPrice: 9_000_000,
  };

  const stateThreeRows = [mockStateSeg1, mockStateSeg1VT2, mockStateSeg1VT3];
  const ecovisThreeRows = [mockEcovisSeg1, mockEcovisSeg1VT2, mockEcovisSeg1VT3];

  // A.1 State Price header contains "BẢNG GIÁ ĐẤT NHÀ NƯỚC" and zero "(3 dòng)" or "dòng)"
  const hasCleanStateHeader =
    parcelCardSource.includes('<span>BẢNG GIÁ ĐẤT NHÀ NƯỚC</span>') &&
    !parcelCardSource.includes('Bảng giá Nhà nước (') &&
    !/BẢNG GIÁ ĐẤT NHÀ NƯỚC\s*\([^)]*dòng\)/i.test(parcelCardSource);
  assert(
    hasCleanStateHeader,
    '2.2.4-A.1 Tiêu đề BẢNG GIÁ ĐẤT NHÀ NƯỚC không chứa "(3 dòng)" hoặc ghi chú số dòng'
  );

  // A.2 ECOVIS header contains "KHẢO SÁT ECOVIS" and zero "(3 dòng)" or "dòng)"
  const hasCleanEcovisHeader =
    parcelCardSource.includes('<span>KHẢO SÁT ECOVIS</span>') &&
    !parcelCardSource.includes('Khảo sát ECOVIS (') &&
    !/KHẢO SÁT ECOVIS\s*\([^)]*dòng\)/i.test(parcelCardSource);
  assert(
    hasCleanEcovisHeader,
    '2.2.4-A.2 Tiêu đề KHẢO SÁT ECOVIS không chứa "(3 dòng)" hoặc ghi chú số dòng'
  );

  // A.3 & A.4 All 3 rows and exact unit prices remain 100% intact when unselected
  const unselectedStateRows = filterRecordsByLandPosition(stateThreeRows, null);
  const unselectedEcovisRows = filterRecordsByLandPosition(ecovisThreeRows, null);
  assert(
    unselectedStateRows.length === 3 &&
      unselectedStateRows[0].unitPrice === 7_200_000 &&
      unselectedStateRows[1].unitPrice === 5_040_000 &&
      unselectedStateRows[2].unitPrice === 3_600_000 &&
      unselectedEcovisRows.length === 3 &&
      unselectedEcovisRows[0].surveyUnitPrice === 18_000_000 &&
      unselectedEcovisRows[1].surveyUnitPrice === 12_600_000 &&
      unselectedEcovisRows[2].surveyUnitPrice === 9_000_000,
    '2.2.4-A.3/A.4 Toàn bộ 3 dòng dữ liệu thực tế (Vị trí 1, Vị trí 2, Vị trí 3) và giá trị đơn giá được bảo toàn 100%'
  );

  // ---------------------------------------------------------------------------
  // 13. GATE 2.2.4 — NHÓM B: LỰA CHỌN VỊ TRÍ ĐẤT (VỊ TRÍ 1, VỊ TRÍ 2, VỊ TRÍ 3)
  // ---------------------------------------------------------------------------
  console.log('\n13. Gate 2.2.4 — Nhóm B: Land Position Selection & Explanation:');

  // B.1 Exact 3 land position options: Vị trí 1, Vị trí 2, Vị trí 3
  assert(
    LAND_POSITION_OPTIONS.length === 3 &&
      LAND_POSITION_OPTIONS[0] === 'Vị trí 1' &&
      LAND_POSITION_OPTIONS[1] === 'Vị trí 2' &&
      LAND_POSITION_OPTIONS[2] === 'Vị trí 3',
    '2.2.4-B.1 Có đủ 3 lựa chọn Vị trí đất: Vị trí 1, Vị trí 2, Vị trí 3'
  );

  // B.2 & B.3 User can select each position (Vị trí 1, Vị trí 2, Vị trí 3) and filtering reflects the exact chosen position
  const filteredVT1State = filterRecordsByLandPosition(stateThreeRows, 'Vị trí 1');
  const filteredVT2State = filterRecordsByLandPosition(stateThreeRows, 'Vị trí 2');
  const filteredVT3State = filterRecordsByLandPosition(stateThreeRows, 'Vị trí 3');
  const filteredVT1Ecovis = filterRecordsByLandPosition(ecovisThreeRows, 'Vị trí 1');
  const filteredVT2Ecovis = filterRecordsByLandPosition(ecovisThreeRows, 'Vị trí 2');
  const filteredVT3Ecovis = filterRecordsByLandPosition(ecovisThreeRows, 'Vị trí 3');

  assert(
    filteredVT1State.length === 1 &&
      filteredVT1State[0].position === 'Vị trí 1' &&
      filteredVT1State[0].unitPrice === 7_200_000 &&
      filteredVT2State.length === 1 &&
      filteredVT2State[0].position === 'Vị trí 2' &&
      filteredVT2State[0].unitPrice === 5_040_000 &&
      filteredVT3State.length === 1 &&
      filteredVT3State[0].position === 'Vị trí 3' &&
      filteredVT3State[0].unitPrice === 3_600_000 &&
      filteredVT1Ecovis.length === 1 &&
      filteredVT1Ecovis[0].surveyUnitPrice === 18_000_000 &&
      filteredVT2Ecovis.length === 1 &&
      filteredVT2Ecovis[0].surveyUnitPrice === 12_600_000 &&
      filteredVT3Ecovis.length === 1 &&
      filteredVT3Ecovis[0].surveyUnitPrice === 9_000_000 &&
      matchesSelectedLandPosition('VT1', 'Vị trí 1') &&
      matchesSelectedLandPosition('VT2', 'Vị trí 2') &&
      matchesSelectedLandPosition('VT3', 'Vị trí 3'),
    '2.2.4-B.2/B.3 Chọn từng vị trí (Vị trí 1, Vị trí 2, Vị trí 3) lọc và phản ánh đúng bản ghi vị trí tương ứng'
  );

  // B.4 Land position explanation covers Vị trí 1, Vị trí 2, Vị trí 3 and includes legal verification note
  assert(
    LAND_POSITION_EXPLANATION.positions.length === 3 &&
      LAND_POSITION_EXPLANATION.positions[0].position === 'Vị trí 1' &&
      LAND_POSITION_EXPLANATION.positions[0].description.length > 20 &&
      LAND_POSITION_EXPLANATION.positions[1].position === 'Vị trí 2' &&
      LAND_POSITION_EXPLANATION.positions[1].description.length > 20 &&
      LAND_POSITION_EXPLANATION.positions[2].position === 'Vị trí 3' &&
      LAND_POSITION_EXPLANATION.positions[2].description.length > 20 &&
      LAND_POSITION_EXPLANATION.legalVerificationNote.includes('văn bản quy định bảng giá đất hiện hành'),
    '2.2.4-B.4 Phần thuyết minh nguyên tắc xác định vị trí đất đầy đủ cho Vị trí 1, Vị trí 2, Vị trí 3 và lưu ý đối chiếu văn bản hiện hành'
  );

  // B.5 Never auto-assigns a land position when basis is missing (default state is null)
  const hasNullInitialPositionInCard = parcelCardSource.includes(
    'useState<LandPositionOption | null>(null)'
  );
  const hasNullInitialPositionInLookup = quickLookupSource.includes(
    'useState<LandPositionOption | null>(null)'
  );
  assert(
    hasNullInitialPositionInCard &&
      hasNullInitialPositionInLookup &&
      matchesSelectedLandPosition('Vị trí 1', null) &&
      matchesSelectedLandPosition('Vị trí 2', null) &&
      matchesSelectedLandPosition('Vị trí 3', null),
    '2.2.4-B.5 Không tự động gán vị trí đất khi chưa có căn cứ (trạng thái mặc định là null / hiển thị tất cả vị trí)'
  );

  // ---------------------------------------------------------------------------
  // 14. GATE 2.2.4 — NHÓM C: GIÁ THỊ TRƯỜNG (THAM KHẢO)
  // ---------------------------------------------------------------------------
  console.log('\n14. Gate 2.2.4 — Nhóm C: Market Reference Price Section:');

  // C.1 Section "GIÁ THỊ TRƯỜNG (THAM KHẢO)" appears immediately after "KHẢO SÁT ECOVIS"
  const idxStateTitle = parcelCardSource.indexOf('<span>BẢNG GIÁ ĐẤT NHÀ NƯỚC</span>');
  const idxEcovisTitle = parcelCardSource.indexOf('<span>KHẢO SÁT ECOVIS</span>');
  const idxMarketTitle = parcelCardSource.indexOf('<span>GIÁ THỊ TRƯỜNG (THAM KHẢO)</span>');
  assert(
    idxStateTitle !== -1 &&
      idxEcovisTitle !== -1 &&
      idxMarketTitle !== -1 &&
      idxStateTitle < idxEcovisTitle &&
      idxEcovisTitle < idxMarketTitle,
    '2.2.4-C.1 Mục GIÁ THỊ TRƯỜNG (THAM KHẢO) nằm ngay phía dưới phần KHẢO SÁT ECOVIS'
  );

  // C.2 When valid market data exists, searchMarketSurveyListings returns valid summary & items
  const mockValidMarketListing: MarketListingRecord = {
    id: 'mkt-ld-1',
    listingCode: 'MKT-LD-1',
    sourceName: 'Batdongsan',
    url: 'https://batdongsan.com.vn/ban-dat-duong-le-duan-khanh-son-pr123456',
    postedDate: '2025-11-15',
    address: 'Đường Lê Duẩn, Thị trấn Tô Hạp, Huyện Khánh Sơn, Khánh Hòa',
    wardCommune: 'Thị trấn Tô Hạp',
    areaSqm: 100,
    askingPriceVnd: 1_950_000_000,
    unitPricePerSqm: 19_500_000,
    propertyType: 'Đất ở',
    locationInfo: 'Mặt tiền đường Lê Duẩn',
    verificationStatus: 'da_xac_minh_so_bo',
    verificationNote: 'Giá rao bán tham khảo',
    isDuplicate: false,
    createdAt: '2025-11-16T00:00:00.000Z',
    latitude: 12.00605,
    longitude: 108.9417,
  };
  const marketWithMatches = searchMarketSurveyListings([mockValidMarketListing], {
    latitude: 12.00605,
    longitude: 108.9417,
    radiusMeters: 1000,
    legacyDistrict: 'Huyện Khánh Sơn',
    legacyWard: 'Thị trấn Tô Hạp',
    streetName: 'Đường Lê Duẩn',
    configuredSourceUrls: [],
  });
  assert(
    marketWithMatches.hasMatches === true &&
      marketWithMatches.summary !== null &&
      marketWithMatches.summary.sampleCount === 1 &&
      marketWithMatches.summary.medianUnitPrice === 19_500_000 &&
      marketWithMatches.items[0].locationLabel.includes('Lê Duẩn'),
    '2.2.4-C.2 Khi có dữ liệu thị trường hợp lệ, hệ thống hiển thị đầy đủ thống kê và danh sách mẫu rao bán'
  );

  // C.3 & C.4 When no market data matches, displays exact text "Chưa có số liệu về giá trị thị trường." and never fabricates from State or ECOVIS
  const marketWithoutMatches = searchMarketSurveyListings([], {
    latitude: 12.00605,
    longitude: 108.9417,
    radiusMeters: 1000,
    legacyDistrict: 'Huyện Khánh Sơn',
    legacyWard: 'Thị trấn Tô Hạp',
    streetName: 'Đường Lê Duẩn',
    configuredSourceUrls: [],
  });
  assert(
    EMPTY_MARKET_REFERENCE_TEXT === 'Chưa có số liệu về giá trị thị trường.' &&
      parcelCardSource.includes('EMPTY_MARKET_REFERENCE_TEXT') &&
      marketWithoutMatches.hasMatches === false &&
      marketWithoutMatches.summary === null &&
      marketWithoutMatches.items.length === 0,
    '2.2.4-C.3/C.4 Khi không có dữ liệu thị trường, hiển thị đúng "Chưa có số liệu về giá trị thị trường." và không tự tạo giá giả từ Nhà nước hoặc ECOVIS'
  );

  // ---------------------------------------------------------------------------
  // 15. GATE 2.2.4 — NHÓM D: XÓA PHẦN TÓM TẮT & MENU ĐIỀU HƯỚNG TRÙNG LẶP
  // ---------------------------------------------------------------------------
  console.log('\n15. Gate 2.2.4 — Nhóm D: Remove Redundant 3-Group Summary & Duplicate Sections:');

  // D.1 Removed redundant 3-group summary strip ("1. GIÁ ĐẤT NHÀ NƯỚC", "2. GIÁ ĐẤT ECOVIS", "3. GIÁ THAM KHẢO THỊ TRƯỜNG")
  const hasRedundantSummaryStrip =
    quickLookupSource.includes('1. GIÁ ĐẤT NHÀ NƯỚC') ||
    quickLookupSource.includes('2. GIÁ ĐẤT ECOVIS') ||
    quickLookupSource.includes('3. GIÁ THAM KHẢO THỊ TRƯỜNG');
  assert(
    !hasRedundantSummaryStrip,
    '2.2.4-D.1 Đã xóa hoàn toàn danh sách tóm tắt 3 nhóm giá (1. GIÁ ĐẤT NHÀ NƯỚC, 2. GIÁ ĐẤT ECOVIS, 3. GIÁ THAM KHẢO THỊ TRƯỜNG)'
  );

  // D.2 Removed redundant duplicate bottom sections ("Bảng giá đất Nhà nước", "Giá đất khảo sát ECOVIS", "Giá thị trường tham khảo")
  const hasRedundantDuplicateSections =
    quickLookupSource.includes('DETAILED PILLAR 1') ||
    quickLookupSource.includes('DETAILED PILLAR 2') ||
    quickLookupSource.includes('DETAILED PILLAR 3') ||
    quickLookupSource.includes('Giá đất khảo sát ECOVIS') ||
    quickLookupSource.includes('Giá thị trường tham khảo');
  assert(
    !hasRedundantDuplicateSections,
    '2.2.4-D.2 Đã xóa các khối/menu lặp lại (Bảng giá đất Nhà nước, Giá đất khảo sát ECOVIS, Giá thị trường tham khảo) ở phần dưới'
  );

  // D.3 Results view displays all 3 price groups in exact order: 1. BẢNG GIÁ ĐẤT NHÀ NƯỚC -> 2. KHẢO SÁT ECOVIS -> 3. GIÁ THỊ TRƯỜNG (THAM KHẢO)
  const idxPosControl = parcelCardSource.indexOf('Vị trí đất:');
  assert(
    idxPosControl !== -1 &&
      idxPosControl < idxStateTitle &&
      idxStateTitle < idxEcovisTitle &&
      idxEcovisTitle < idxMarketTitle,
    '2.2.4-D.3 Kết quả tra cứu hiển thị liền mạch theo đúng thứ tự: Vị trí đất -> 1. BẢNG GIÁ ĐẤT NHÀ NƯỚC -> 2. KHẢO SÁT ECOVIS -> 3. GIÁ THỊ TRƯỜNG (THAM KHẢO)'
  );

  // ---------------------------------------------------------------------------
  // 16. GATE 2.2.4 — NHÓM E: SAFETY REGRESSION
  // ---------------------------------------------------------------------------
  console.log('\n16. Gate 2.2.4 — Nhóm E: Safety Regression (OCR, GPS, Road Segments, Anchors, Lê Duẩn):');

  assert(
    shouldAutoApplyOcrCoordinates(agreed3Pass, false) === false &&
      shouldAutoApplyOcrCoordinates(agreed3Pass, true) === false &&
      leDuanSeg1Key !== leDuanSeg2Key &&
      computeAnchorHash(leDuanSeg1Key) === '68121dec' &&
      computeAnchorHash(leDuanSeg2Key) === '94f51c32',
    '2.2.4-E.1 Safety invariants (OCR confirmation gate, Firestore anchor protection, and 2 distinct Lê Duẩn segments 68121dec & 94f51c32) remain 100% intact'
  );

  // ---------------------------------------------------------------------------
  // 17. GATE 2.2.5 — E1: IMAGE / EXIF GPS / GEOSNAPCAMERA OCR TESTS
  // ---------------------------------------------------------------------------
  console.log('\n17. Gate 2.2.5 — E1: Image / EXIF GPS (Take Photo vs Photo Library) & GeoSnapCamera OCR:');

  // E1.1 Photo with standard EXIF GPS or raw EXIF GPS tags (DMS array + N/S/E/W ref) is extracted accurately
  const exifStandard = extractValidatedExifGps({ latitude: 12.245081, longitude: 109.19432 }, null);
  assert(
    exifStandard.hasValidExifGps &&
      exifStandard.latitude === 12.245081 &&
      exifStandard.longitude === 109.19432,
    '2.2.5-E1.1a Ảnh có EXIF GPS chuẩn (Photo Library / Choose File) đọc đúng Lat/Lon'
  );

  const exifFromRawDms = extractValidatedExifGps(null, {
    GPSLatitude: [12, 0, 21.096],
    GPSLatitudeRef: 'N',
    GPSLongitude: [108, 56, 25.6812],
    GPSLongitudeRef: 'E',
  });
  assert(
    exifFromRawDms.hasValidExifGps &&
      exifFromRawDms.latitude === 12.00586 &&
      exifFromRawDms.longitude === 108.940467,
    '2.2.5-E1.1b Ảnh có thẻ EXIF GPS thô (GPSLatitude/GPSLongitude DMS + N/E) được quy đổi chính xác sang độ thập phân'
  );

  const exifSouthWest = extractValidatedExifGps(null, {
    GPSLatitude: 12.245081,
    GPSLatitudeRef: 'S',
    GPSLongitude: 109.19432,
    GPSLongitudeRef: 'W',
  });
  assert(
    exifSouthWest.hasValidExifGps &&
      exifSouthWest.latitude === -12.245081 &&
      exifSouthWest.longitude === -109.19432,
    '2.2.5-E1.1c Thẻ GPSLatitudeRef="S" và GPSLongitudeRef="W" áp dụng đúng dấu âm (-)'
  );

  // E1.2 Photo without EXIF GPS (e.g. iOS Safari Take Photo direct camera capture) or invalid (0,0)/out-of-range
  // does NOT fabricate coordinates and shows clear notice
  const exifMissingTakePhoto = extractValidatedExifGps(null, {
    Make: 'Apple',
    Model: 'iPhone 15 Pro',
    Orientation: 1,
  });
  const exifZeroRejected = extractValidatedExifGps({ latitude: 0, longitude: 0 }, {
    GPSLatitude: 0,
    GPSLongitude: 0,
  });
  const exifOutBoundsRejected = extractValidatedExifGps({ latitude: 95.1, longitude: 109.2 }, null);
  assert(
    !exifMissingTakePhoto.hasValidExifGps &&
      exifMissingTakePhoto.latitude === null &&
      exifMissingTakePhoto.longitude === null &&
      !exifZeroRejected.hasValidExifGps &&
      !exifOutBoundsRejected.hasValidExifGps &&
      NO_GPS_INFO_MESSAGE ===
        'Ảnh chưa có thông tin GPS. Vui lòng xác nhận vị trí hoặc nhập địa chỉ đất.',
    '2.2.5-E1.2 Ảnh Take Photo không có EXIF GPS (hoặc tọa độ 0,0 / ngoài biên) không tự tạo tọa độ giả và hiển thị thông báo rõ ràng'
  );

  // Verify <input type="file" accept={PHOTO_FILE_INPUT_ACCEPT} /> uses image/* (for Android Photo Picker without camera) and never uses capture attribute
  const fileInputMatch = quickLookupSource.match(/<input[\s\S]*?ref=\{fileInputRef\}[\s\S]*?\/>/);
  assert(
    Boolean(fileInputMatch) &&
      fileInputMatch![0].includes('accept={PHOTO_FILE_INPUT_ACCEPT}') &&
      PHOTO_FILE_INPUT_ACCEPT === 'image/*' &&
      !fileInputMatch![0].includes('capture'),
    '2.2.5-E1.3 Input chọn ảnh sử dụng PHOTO_FILE_INPUT_ACCEPT="image/*" (kích hoạt Photo Picker không có camera trên Android) và không có thuộc tính capture'
  );

  // E1.4 GeoSnapCamera standard 1-line and 2-line formats + trailing degree symbol (° / º / * / misread o/O)
  const geoSnap1Line = parseImageOcrText(
    'Thị trấn Tô Hạp, Huyện Khánh Sơn, Tỉnh Khánh Hòa, Việt Nam\nLat 12.005860° Long 108.940467°\n28/11/2026 09:42 GMT+07:00'
  );
  const geoSnap2LinesMisreadDeg = parseImageOcrText(
    '43 Lê Duẩn, Thị trấn Tô Hạp, Huyện Khánh Sơn, Khánh Hòa\nLat: 12.005860o\nLon: 108.940467O'
  );
  assert(
    geoSnap1Line.hasCoordinates &&
      geoSnap1Line.latitude === 12.00586 &&
      geoSnap1Line.longitude === 108.940467 &&
      geoSnap2LinesMisreadDeg.hasCoordinates &&
      geoSnap2LinesMisreadDeg.latitude === 12.00586 &&
      geoSnap2LinesMisreadDeg.longitude === 108.940467 &&
      geoSnap2LinesMisreadDeg.coordinateHadCharSubstitution === false,
    '2.2.5-E1.4 Ảnh GeoSnapCamera chuẩn (1 dòng hoặc 2 dòng, kể cả ký hiệu độ ° cuối số bị OCR đọc nhầm thành o/O) nhận diện đúng 6 chữ số thập phân Lat/Lon'
  );

  // E1.5 GeoSnapCamera OCR noise: decimal comma, extra spaces, character substitutions, mini-map prefix noise, and priority of labeled Lat/Lon over random numbers
  const geoSnapMiniMapNoise = prioritizeGeoSnapCoordinateLines(
    '43 Lê Duẩn, Thị trấn Tô Hạp, Khánh Sơn, Khánh Hòa\nGoogle 50m 14.555555, 107.666666 | Lat: 12,005860°  L0n: 108,94O467°'
  );
  const parsedGeoSnapNoisy = parseImageOcrText(
    `15.123456, 107.654321\n${geoSnapMiniMapNoise}`
  );
  assert(
    parsedGeoSnapNoisy.hasCoordinates &&
      parsedGeoSnapNoisy.latitude === 12.00586 &&
      parsedGeoSnapNoisy.longitude === 108.940467 &&
      parsedGeoSnapNoisy.coordinateHadCharSubstitution === true &&
      parsedGeoSnapNoisy.coordinateHadLabelVariant === true,
    '2.2.5-E1.5 Dòng có nhãn Lat/Lon được ưu tiên tuyệt đối hơn các cặp số không nhãn hoặc nhiễu bản đồ thu nhỏ trên ảnh'
  );

  // E1.6 Swapped Lat/Lon values under Lat/Lon labels are detected, normalized to valid Lat/Lon, and downgraded to low confidence
  const swappedLabeled = parseImageOcrText('Lat: 108.940467  Lon: 12.005860');
  assert(
    swappedLabeled.hasCoordinates &&
      swappedLabeled.latitude === 12.00586 &&
      swappedLabeled.longitude === 108.940467 &&
      swappedLabeled.coordinateConfidence === 'low' &&
      shouldAutoApplyOcrCoordinates(swappedLabeled, false) === false,
    '2.2.5-E1.6 Khi giá trị dưới nhãn Lat và Lon bị đảo ngược (Lat=108.94, Lon=12.00), hệ thống không bao giờ gán Lat > 90 mà chuẩn hóa lại và hạ mức tin cậy xuống low'
  );

  // E1.7 Invalid hemisphere combinations (Lat with E/W or Lon with N/S) or out-of-range coordinates are strictly rejected
  const invalidHemi = parseImageOcrText('Lat: 12.005860 E  Lon: 108.940467 N');
  const invalidOutBounds = parseImageOcrText('Lat: 95.123450  Lon: 195.123450');
  assert(
    !invalidHemi.hasCoordinates &&
      invalidHemi.invalidCoordinateDetected &&
      !invalidOutBounds.hasCoordinates &&
      invalidOutBounds.invalidCoordinateDetected,
    '2.2.5-E1.7 Tọa độ sai ký hiệu bán cầu (Lat đi với E/W hoặc Lon đi với N/S) hoặc ngoài biên WGS84 bị từ chối hoàn toàn'
  );

  // ---------------------------------------------------------------------------
  // 18. GATE 2.2.5 — E2: ADMIN UI SIMPLIFICATION (16 REQUIREMENTS) & GIS PANEL REMOVAL
  // ---------------------------------------------------------------------------
  console.log('\n18. Gate 2.2.5 — E2: Admin UI Simplification (16 Requirements) & GIS Module Removal:');

  const adminLoginSource = fs.readFileSync(
    new URL('../src/components/admin/AdminLoginPage.tsx', import.meta.url),
    'utf-8'
  );
  const adminPortalSource = fs.readFileSync(
    new URL('../src/components/admin/AdminPortalPage.tsx', import.meta.url),
    'utf-8'
  );
  const dataManagementSource = fs.readFileSync(
    new URL('../src/components/modules/DataManagementModule.tsx', import.meta.url),
    'utf-8'
  );

  // B1: Removed long authorization notice on AdminLoginPage
  assert(
    !adminLoginSource.includes(
      'Khu vực dành riêng cho Quản trị viên được cấp quyền qua Firebase Authentication (Google Sign-In)'
    ) &&
      !adminLoginSource.includes('Hệ thống không hỗ trợ tự đăng ký tài khoản quản trị.'),
    '2.2.5-B1 Đã xóa đoạn thông báo phân quyền dài dòng trên trang đăng nhập Admin'
  );

  // B2: Replaced "CỔNG QUẢN TRỊ (ADMIN) / Tra cứu nhanh giá đất – Khánh Hòa" with "QUẢN TRỊ HỆ THỐNG"
  assert(
    adminLoginSource.includes('QUẢN TRỊ HỆ THỐNG') &&
      !adminLoginSource.includes('Cổng Quản Trị (Admin)') &&
      !adminLoginSource.includes('Tra cứu nhanh giá đất – Khánh Hòa'),
    '2.2.5-B2 Đã đổi tiêu đề cổng đăng nhập thành "QUẢN TRỊ HỆ THỐNG"'
  );

  // B3: Removed "Hoặc đăng nhập bằng Email & mật khẩu Firebase" and deny-by-default security paragraph while keeping Google Sign-In
  assert(
    !adminLoginSource.toLowerCase().includes('hoặc đăng nhập bằng email & mật khẩu firebase') &&
      !adminLoginSource.includes('Mọi quyền ghi dữ liệu đều áp dụng nguyên tắc từ chối mặc định') &&
      adminLoginSource.includes('signInWithGoogle'),
    '2.2.5-B3 Đã xóa 2 đoạn ghi chú dài dòng ở vùng đăng nhập và bảo toàn chức năng đăng nhập Google'
  );

  // B4: Replaced "Quay lại ứng dụng tra cứu" with "Quay lại Trang chủ"
  assert(
    adminLoginSource.includes('Quay lại Trang chủ') &&
      !adminLoginSource.includes('Quay lại ứng dụng tra cứu'),
    '2.2.5-B4 Đã đổi nút quay lại thành "Quay lại Trang chủ"'
  );

  // B5: Removed "Đang đăng nhập với tài khoản ... Mọi thao tác nạp phiên bản..."
  assert(
    !adminPortalSource.includes('Đang đăng nhập với tài khoản') &&
      !adminPortalSource.includes(
        'Mọi thao tác nạp phiên bản, kích hoạt, khôi phục (rollback) và cập nhật danh mục PDF được thực thi trực tiếp trên Cloud Firestore'
      ),
    '2.2.5-B5 Đã xóa đoạn mô tả tài khoản và database dài dòng trên AdminPortalPage'
  );

  // B6: Replaced "Quản trị Kho dữ liệu Giá đất Khánh Hòa" with "DỮ LIỆU GIÁ ĐẤT KHÁNH HÒA"
  assert(
    adminPortalSource.includes('DỮ LIỆU GIÁ ĐẤT KHÁNH HÒA') &&
      !adminPortalSource.includes('Quản trị Kho dữ liệu Giá đất Khánh Hòa'),
    '2.2.5-B6 Đã đổi tiêu đề kho dữ liệu thành "DỮ LIỆU GIÁ ĐẤT KHÁNH HÒA"'
  );

  // B7: Replaced "Khu vực Quản trị (Admin Portal) · Cloud Firestore (giadat)" with "QUẢN TRỊ HỆ THỐNG"
  assert(
    adminPortalSource.includes('QUẢN TRỊ HỆ THỐNG') &&
      !adminPortalSource.includes('Khu vực Quản trị (Admin Portal)'),
    '2.2.5-B7 Đã đổi tiêu đề khu vực quản trị trên thanh điều hướng thành "QUẢN TRỊ HỆ THỐNG"'
  );

  // B8: Replaced "Giao diện tra cứu" with "Trang chủ"
  assert(
    adminPortalSource.includes('Trang chủ') &&
      !adminPortalSource.includes('Giao diện tra cứu'),
    '2.2.5-B8 Đã đổi nhãn điều hướng "Giao diện tra cứu" thành "Trang chủ"'
  );

  // B9: Replaced "Nạp bộ dữ liệu mới (Staging-First & Xác minh nguyên tử)" + subtitle with "Nhập dữ liệu"
  assert(
    dataManagementSource.includes('Nhập dữ liệu') &&
      !dataManagementSource.includes('Nạp bộ dữ liệu mới') &&
      !dataManagementSource.includes('Dữ liệu được kiểm lỗi trước khi nạp, ghi theo lô'),
    '2.2.5-B9 Đã đổi tiêu đề khối nạp dữ liệu thành "Nhập dữ liệu" và bỏ đoạn mô tả dài phía dưới'
  );

  // B10: Replaced "Lịch sử phiên bản, Khôi phục (Rollback) & Sao lưu JSON" + subtitle with "Dữ liệu địa bàn"
  assert(
    dataManagementSource.includes('Dữ liệu địa bàn') &&
      !dataManagementSource.includes('Lịch sử phiên bản, Khôi phục (Rollback)') &&
      !dataManagementSource.includes('Các phiên bản đã xác nhận (committed) là bất biến'),
    '2.2.5-B10 Đã đổi tiêu đề lịch sử phiên bản thành "Dữ liệu địa bàn" và bỏ đoạn mô tả dài phía dưới'
  );

  // B11: Replaced "Nhật ký kích hoạt & khôi phục (/activation_history)" + subtitle with "Nhật ký dữ liệu"
  assert(
    dataManagementSource.includes('Nhật ký dữ liệu') &&
      !dataManagementSource.includes('Nhật ký kích hoạt') &&
      !dataManagementSource.includes('Ghi nhận nguyên tử mọi sự kiện chuyển phiên bản đang hoạt động'),
    '2.2.5-B11 Đã đổi tiêu đề nhật ký thành "Nhật ký dữ liệu" và bỏ đoạn mô tả dài phía dưới'
  );

  // B12: Replaced "Danh mục tài liệu PDF nguồn (/pdf_documents)" + subtitle with "Văn bản tham chiếu"
  assert(
    dataManagementSource.includes('Văn bản tham chiếu') &&
      !dataManagementSource.includes('Danh mục tài liệu PDF nguồn') &&
      !dataManagementSource.includes('Chỉ lưu siêu dữ liệu văn bản pháp lý'),
    '2.2.5-B12 Đã đổi tiêu đề danh mục PDF thành "Văn bản tham chiếu" và bỏ đoạn mô tả dài phía dưới'
  );

  // B13: Replaced "Tên tệp PDF" with "Tên file PDF"
  assert(
    dataManagementSource.includes('Tên file PDF') &&
      !dataManagementSource.includes('Tên tệp PDF'),
    '2.2.5-B13 Đã đổi nhãn "Tên tệp PDF" thành "Tên file PDF"'
  );

  // PHẦN C: Removed RoadSegmentAdminPanel from Admin UI (DataManagementModule), while preserving RoadSegmentAdminPanel.tsx and shared GIS/road-segment modules
  assert(
    !dataManagementSource.includes('RoadSegmentAdminPanel') &&
      !adminPortalSource.includes('RoadSegmentAdminPanel') &&
      fs.existsSync(new URL('../src/components/modules/RoadSegmentAdminPanel.tsx', import.meta.url)) &&
      fs.existsSync(new URL('../src/utils/roadSegmentMatcher.ts', import.meta.url)) &&
      fs.existsSync(new URL('../src/services/segmentAnchorStore.ts', import.meta.url)),
    '2.2.5-C Đã xóa module "Xác minh tọa độ đoạn đường bảng giá (GIS · OpenStreetMap)" khỏi giao diện Admin nhưng giữ nguyên các file logic/dữ liệu dùng chung'
  );

  // ---------------------------------------------------------------------------
  // 19. GATE 2.2.5 — E3: DATA INTEGRITY & PUBLIC LOOKUP PRESERVATION
  // ---------------------------------------------------------------------------
  console.log('\n19. Gate 2.2.5 — E3: Data Integrity (3 Price Groups, Road Segments, Anchors, Valuation Logic):');

  const e3Lookup = runUnifiedLandPriceLookup({
    query: {
      latitude: 12.006,
      longitude: 108.9415,
      radiusMeters: 1000,
      districtCity: 'Huyện Khánh Sơn',
      wardCommune: 'Thị trấn Tô Hạp',
      streetName: 'Đường Lê Duẩn',
      landType: 'Đất ở tại đô thị (ODT)',
    },
    stateRecords: [mockStateSeg1, mockStateSeg2],
    ecovisRecords: [mockEcovisSeg1, mockEcovisSeg2],
    marketListings: [mockValidMarketListing],
  });
  assert(
    e3Lookup.statePrice.exactMatches.length === 2 &&
      e3Lookup.ecovis.exactMatches.length === 2 &&
      marketWithMatches.items.length === 1 &&
      computeAnchorHash(leDuanSeg1Key) === '68121dec' &&
      computeAnchorHash(leDuanSeg2Key) === '94f51c32',
    '2.2.5-E3.1 Ba nhóm giá (Nhà nước, ECOVIS, Thị trường), gợi ý đoạn đường công khai và dữ liệu anchor/segmentKey được bảo toàn 100%'
  );

  // ---------------------------------------------------------------------------
  // 20. GATE 2.2.6 — G1: ADMIN LOGIN GOOGLE-ONLY VERIFICATION
  // ---------------------------------------------------------------------------
  console.log('\n20. Gate 2.2.6 — G1: Admin Login Google-Only Verification:');

  const adminAuthContextSource = fs.readFileSync(
    new URL('../src/context/AdminAuthContext.tsx', import.meta.url),
    'utf-8'
  );

  // G1.1 AdminLoginPage has NO email input, NO password input, NO Email Login button, NO email/password state
  assert(
    !adminLoginSource.includes('admin-email') &&
      !adminLoginSource.includes('admin-password') &&
      !adminLoginSource.includes('Email quản trị viên') &&
      !adminLoginSource.includes('Mật khẩu') &&
      !adminLoginSource.includes('Đăng nhập bằng Email') &&
      !adminLoginSource.includes('type="email"') &&
      !adminLoginSource.includes('type="password"') &&
      !adminLoginSource.includes('signInWithEmail'),
    '2.2.6-G1.1 Trang đăng nhập Admin không còn input Email, không còn input Password, không còn nút Đăng nhập bằng Email'
  );

  // G1.2 AdminLoginPage retains Google Sign-In button, Quay lại Trang chủ, QUẢN TRỊ HỆ THỐNG, and error alert
  assert(
    adminLoginSource.includes('Đăng nhập bằng tài khoản Google') &&
      adminLoginSource.includes('signInWithGoogle') &&
      adminLoginSource.includes('Quay lại Trang chủ') &&
      adminLoginSource.includes('QUẢN TRỊ HỆ THỐNG') &&
      adminLoginSource.includes('role="alert"'),
    '2.2.6-G1.2 Trang đăng nhập Admin chỉ giữ duy nhất nút "Đăng nhập bằng tài khoản Google", "Quay lại Trang chủ", "QUẢN TRỊ HỆ THỐNG" và thông báo lỗi'
  );

  // G1.3 AdminAuthContext preserves Google Sign-In + FIXED_ADMIN_EMAIL + Firestore Rules check and has no Email/Password login prompt
  assert(
    adminAuthContextSource.includes('signInWithPopup(auth, googleProvider)') &&
      adminAuthContextSource.includes('FIXED_ADMIN_EMAIL') &&
      adminAuthContextSource.includes('verifyAdminFirestoreAccess') &&
      !adminAuthContextSource.includes('signInWithEmailAndPassword') &&
      !adminAuthContextSource.includes('Email hoặc mật khẩu không chính xác'),
    '2.2.6-G1.3 Cơ chế xác thực Google Sign-In, kiểm tra quyền Admin cố định và Firestore Rules hoạt động nguyên vẹn, không còn thông báo lỗi yêu cầu đăng nhập Email/Mật khẩu'
  );

  // ---------------------------------------------------------------------------
  // 21. GATE 2.2.6 — G2: MARKET SOURCE CONFIGURATION & LOCATION MATCHING TESTS
  // ---------------------------------------------------------------------------
  console.log('\n21. Gate 2.2.6 — G2: Market Source Configuration, Dynamic Add/Remove, 3-Tier Matching & Anti-Fabrication:');

  const marketSearchSource = fs.readFileSync(
    new URL('../src/utils/marketSurveySearch.ts', import.meta.url),
    'utf-8'
  );

  // G2.1 Dynamic source configuration (never hardcoded 5 fixed URLs in marketSurveySearch.ts)
  const hasHardcodedGroup980 = marketSearchSource.includes('980687202546608');
  const hasHardcodedGroup135 = marketSearchSource.includes('1358986631784660');
  const hasHardcodedGroup401 = marketSearchSource.includes('401918596858713');
  assert(
    !hasHardcodedGroup980 && !hasHardcodedGroup135 && !hasHardcodedGroup401,
    '2.2.6-G2.1 Không hardcode danh sách 5 link cố định trong mã nguồn tra cứu thị trường; luôn đọc động từ cấu hình Admin'
  );

  // G2.2 Dynamic effect when Admin adds or removes a source URL (including specific Facebook Groups & domains)
  const fbGroup1Listing: MarketListingRecord = {
    ...mockValidMarketListing,
    id: 'mkt-fb-g1',
    listingCode: 'MKT-FB-G1',
    sourceName: 'Facebook Group BĐS Khánh Hòa 1',
    url: 'https://www.facebook.com/groups/980687202546608/posts/998877665544/',
    address: 'Đường Lê Duẩn, Thị trấn Tô Hạp, Huyện Khánh Sơn, Khánh Hòa',
    askingPriceVnd: 2_200_000_000,
    areaSqm: 110,
    unitPricePerSqm: 20_000_000,
  };
  const fbGroup2Listing: MarketListingRecord = {
    ...mockValidMarketListing,
    id: 'mkt-fb-g2',
    listingCode: 'MKT-FB-G2',
    sourceName: 'Facebook Group BĐS Khánh Hòa 2',
    url: 'https://www.facebook.com/groups/1358986631784660/posts/112233445566/',
    address: 'Đường Lê Duẩn, Thị trấn Tô Hạp, Huyện Khánh Sơn, Khánh Hòa',
    askingPriceVnd: 1_800_000_000,
    areaSqm: 100,
    unitPricePerSqm: 18_000_000,
  };
  const gulandListing: MarketListingRecord = {
    ...mockValidMarketListing,
    id: 'mkt-guland-1',
    listingCode: 'MKT-GULAND-1',
    sourceName: 'Guland',
    url: 'https://guland.vn/post/ban-dat-mat-tien-duong-le-duan-thi-tran-to-hap-998877',
    address: 'Đường Lê Duẩn, Thị trấn Tô Hạp, Huyện Khánh Sơn, Khánh Hòa',
    askingPriceVnd: 2_100_000_000,
    areaSqm: 100,
    unitPricePerSqm: 21_000_000,
  };

  const poolListings = [mockValidMarketListing, fbGroup1Listing, fbGroup2Listing, gulandListing];

  // When Admin configures only batdongsan.com.vn and Facebook Group 980687202546608
  const searchWith2Sources = searchMarketSurveyListings(poolListings, {
    latitude: 12.00605,
    longitude: 108.9417,
    radiusMeters: 1000,
    legacyDistrict: 'Huyện Khánh Sơn',
    legacyWard: 'Thị trấn Tô Hạp',
    streetName: 'Đường Lê Duẩn',
    configuredSourceUrls: [
      'https://batdongsan.com.vn/',
      'https://www.facebook.com/groups/980687202546608/',
    ],
  });

  // When Admin adds guland.vn/mua-ban-bat-dong-san and removes batdongsan.com.vn
  const searchAfterAdminEdit = searchMarketSurveyListings(poolListings, {
    latitude: 12.00605,
    longitude: 108.9417,
    radiusMeters: 1000,
    legacyDistrict: 'Huyện Khánh Sơn',
    legacyWard: 'Thị trấn Tô Hạp',
    streetName: 'Đường Lê Duẩn',
    configuredSourceUrls: [
      'https://www.facebook.com/groups/980687202546608/',
      'https://guland.vn/mua-ban-bat-dong-san',
    ],
  });

  assert(
    searchWith2Sources.items.length === 2 &&
      searchWith2Sources.items.some((i) => i.record.id === 'mkt-ld-1') &&
      searchWith2Sources.items.some((i) => i.record.id === 'mkt-fb-g1') &&
      !searchWith2Sources.items.some((i) => i.record.id === 'mkt-fb-g2') &&
      !searchWith2Sources.items.some((i) => i.record.id === 'mkt-guland-1') &&
      searchAfterAdminEdit.items.length === 2 &&
      searchAfterAdminEdit.items.some((i) => i.record.id === 'mkt-fb-g1') &&
      searchAfterAdminEdit.items.some((i) => i.record.id === 'mkt-guland-1') &&
      !searchAfterAdminEdit.items.some((i) => i.record.id === 'mkt-ld-1') &&
      doesListingMatchSingleConfiguredUrl(
        fbGroup1Listing.url,
        'https://www.facebook.com/groups/980687202546608/'
      ) === true &&
      doesListingMatchSingleConfiguredUrl(
        fbGroup2Listing.url,
        'https://www.facebook.com/groups/980687202546608/'
      ) === false &&
      findMatchingConfiguredSourceUrl(gulandListing.url, [
        'https://guland.vn/mua-ban-bat-dong-san',
      ]) === 'https://guland.vn/mua-ban-bat-dong-san',
    '2.2.6-G2.2 Khi Admin thêm hoặc xóa nguồn URL (kể cả từng Facebook Group cụ thể hoặc domain), lần tra cứu kế tiếp áp dụng ngay cấu hình mới'
  );

  // G2.3 Per-source status transparency for all 5 configured sources (CORS/login/anti-bot vs matched data)
  const fiveAdminUrls = [
    'https://www.facebook.com/groups/980687202546608/',
    'https://www.facebook.com/groups/1358986631784660/',
    'https://www.facebook.com/groups/401918596858713/',
    'https://batdongsan.com.vn/',
    'https://guland.vn/mua-ban-bat-dong-san',
  ];
  const searchWith5Sources = searchMarketSurveyListings(poolListings, {
    latitude: 12.00605,
    longitude: 108.9417,
    radiusMeters: 1000,
    legacyDistrict: 'Huyện Khánh Sơn',
    legacyWard: 'Thị trấn Tô Hạp',
    streetName: 'Đường Lê Duẩn',
    configuredSourceUrls: fiveAdminUrls,
  });
  const statusGroup401 = searchWith5Sources.configuredSourceStatuses.find(
    (s) => s.sourceUrl === 'https://www.facebook.com/groups/401918596858713/'
  );
  const statusGroup980 = searchWith5Sources.configuredSourceStatuses.find(
    (s) => s.sourceUrl === 'https://www.facebook.com/groups/980687202546608/'
  );
  assert(
    searchWith5Sources.configuredSourceStatuses.length === 5 &&
      statusGroup980?.status === 'has_matching_data' &&
      statusGroup980?.matchedCount === 1 &&
      statusGroup401?.status === 'browser_crawl_restricted' &&
      statusGroup401?.browserDirectQueryAllowed === false &&
      statusGroup401.reason.includes('CORS'),
    '2.2.6-G2.3 Hệ thống phân biệt minh bạch trạng thái từng nguồn: Đã cấu hình có dữ liệu khớp vs Giới hạn thu thập trực tiếp từ trình duyệt (CORS/Đăng nhập/Chống bot)'
  );

  // G2.4 Deduplication of duplicate listings & rejection of non-Khánh Hòa common street names + 3-tier classification
  const duplicateListing: MarketListingRecord = {
    ...mockValidMarketListing,
    id: 'mkt-ld-dup',
    listingCode: 'MKT-LD-DUP',
    url: 'https://batdongsan.com.vn/ban-dat-duong-le-duan-khanh-son-pr123456?utm_source=zalo',
  };
  const haNoiLeDuanListing: MarketListingRecord = {
    ...mockValidMarketListing,
    id: 'mkt-hn-ld',
    listingCode: 'MKT-HN-LD',
    url: 'https://batdongsan.com.vn/ban-dat-duong-le-duan-dong-da-ha-noi-pr999999',
    address: 'Đường Lê Duẩn, Quận Đống Đa, Hà Nội',
    wardCommune: 'Phường Trung Phụng',
    locationInfo: 'Mặt phố Lê Duẩn, Hà Nội',
    latitude: undefined,
    longitude: undefined,
  };
  const sameWardOtherStreetListing: MarketListingRecord = {
    ...mockValidMarketListing,
    id: 'mkt-ward-1',
    listingCode: 'MKT-WARD-1',
    url: 'https://batdongsan.com.vn/ban-dat-thi-tran-to-hap-khanh-son-pr222333',
    address: 'Khu dân cư Thị trấn Tô Hạp, Huyện Khánh Sơn, Khánh Hòa',
    wardCommune: 'Thị trấn Tô Hạp',
    locationInfo: 'Trung tâm Thị trấn Tô Hạp',
    latitude: undefined,
    longitude: undefined,
  };
  const districtOnlyListing: MarketListingRecord = {
    ...mockValidMarketListing,
    id: 'mkt-dist-1',
    listingCode: 'MKT-DIST-1',
    url: 'https://batdongsan.com.vn/ban-dat-xa-son-binh-huyen-khanh-son-pr333444',
    address: 'Xã Sơn Bình, Huyện Khánh Sơn, Khánh Hòa',
    wardCommune: 'Xã Sơn Bình',
    locationInfo: 'Huyện Khánh Sơn',
    latitude: undefined,
    longitude: undefined,
  };

  const tierTestResult = searchMarketSurveyListings(
    [
      mockValidMarketListing,
      duplicateListing,
      haNoiLeDuanListing,
      sameWardOtherStreetListing,
      districtOnlyListing,
    ],
    {
      latitude: null,
      longitude: null,
      radiusMeters: 1500,
      legacyDistrict: 'Huyện Khánh Sơn',
      legacyWard: 'Thị trấn Tô Hạp',
      streetName: 'Đường Lê Duẩn',
      configuredSourceUrls: ['https://batdongsan.com.vn/'],
    }
  );

  assert(
    tierTestResult.deduplicatedCount === 1 &&
      !tierTestResult.items.some((i) => i.record.id === 'mkt-hn-ld') &&
      tierTestResult.items.length === 3 &&
      tierTestResult.items[0].record.id === 'mkt-ld-1' &&
      tierTestResult.items[0].matchTier === 'same_location_or_segment' &&
      tierTestResult.items[0].matchTierLabel === 'Cùng vị trí / đoạn đường' &&
      tierTestResult.items[1].record.id === 'mkt-ward-1' &&
      tierTestResult.items[1].matchTier === 'same_area_or_ward' &&
      tierTestResult.items[1].matchTierLabel === 'Cùng khu vực' &&
      tierTestResult.items[2].record.id === 'mkt-dist-1' &&
      tierTestResult.items[2].matchTier === 'district_reference' &&
      tierTestResult.items[2].matchTierLabel === 'Tham khảo rộng trong khu vực',
    '2.2.6-G2.4 Khử trùng lặp chính xác, loại bỏ tin trùng tên đường ngoài Khánh Hòa (Hà Nội), và phân biệt đúng 3 cấp: Cùng vị trí / đoạn đường, Cùng khu vực, Tham khảo rộng trong khu vực'
  );

  // G2.5 Vietnamese price/area normalization & strict unitPricePerSqm calculation (no guessing when area or price is missing)
  const parsedVi1 = parseStructuredVietnamesePriceAndArea(
    'Bán đất mặt tiền Lê Duẩn giá 2,5 tỷ, diện tích 100 m2 sổ đỏ'
  );
  const parsedVi2 = parseStructuredVietnamesePriceAndArea(
    'Cần bán lô đất 850 triệu, DT 85m² tại Tô Hạp'
  );
  const parsedViUnit = parseStructuredVietnamesePriceAndArea(
    'Đất nền trung tâm giá 35 triệu/m², kích thước 5x20'
  );
  const listingMissingArea: MarketListingRecord = {
    ...mockValidMarketListing,
    id: 'mkt-no-area',
    url: 'https://batdongsan.com.vn/ban-dat-le-duan-khanh-son-pr777888',
    askingPriceVnd: 2_500_000_000,
    areaSqm: 0,
    unitPricePerSqm: 0,
    locationInfo: 'Bán đất đường Lê Duẩn giá 2,5 tỷ, Thị trấn Tô Hạp',
    verificationNote: '',
  };
  const missingAreaSearch = searchMarketSurveyListings([listingMissingArea], {
    latitude: null,
    longitude: null,
    radiusMeters: 1000,
    legacyDistrict: 'Huyện Khánh Sơn',
    legacyWard: 'Thị trấn Tô Hạp',
    streetName: 'Đường Lê Duẩn',
    configuredSourceUrls: [],
  });
  assert(
    parsedVi1.askingPriceVnd === 2_500_000_000 &&
      parsedVi1.areaSqm === 100 &&
      parsedVi2.askingPriceVnd === 850_000_000 &&
      parsedVi2.areaSqm === 85 &&
      parsedViUnit.explicitUnitPricePerSqm === 35_000_000 &&
      parsedViUnit.areaSqm === 100 &&
      missingAreaSearch.items.length === 1 &&
      missingAreaSearch.items[0].askingPriceVnd === 2_500_000_000 &&
      missingAreaSearch.items[0].areaSqm === null &&
      missingAreaSearch.items[0].unitPricePerSqm === null &&
      EMPTY_MARKET_SURVEY_MESSAGE === 'Chưa có số liệu về giá trị thị trường.',
    '2.2.6-G2.5 Chuẩn hóa đúng giá tiếng Việt (2,5 tỷ / 850 triệu / 35 triệu/m² / 100 m2 / 5x20), không suy đoán đơn giá/m² khi thiếu diện tích, và thông báo rỗng đúng chuẩn "Chưa có số liệu về giá trị thị trường."'
  );

  // ---------------------------------------------------------------------------
  // 22. GATE 2.2.6 — G3: CANONICAL DATASET REGRESSION (214 STATE + 209 ECOVIS = 423, 97 SEGMENTS, 2 LÊ DUẨN)
  // ---------------------------------------------------------------------------
  console.log('\n22. Gate 2.2.6 — G3: Canonical Dataset Integrity (214 State, 209 ECOVIS, 423 Total, 97 Road Segments, 2 Lê Duẩn):');

  const giadatPrompt04Url = new URL(
    '../giadat/Bang_Gia_Dat_Khanh_Son_Chuan_Hoa_PROMPT04.xlsx',
    import.meta.url
  );
  const rootPrompt04Url = new URL(
    '../Bang_Gia_Dat_Khanh_Son_Chuan_Hoa_PROMPT04.xlsx',
    import.meta.url
  );
  const workbookPath = fs.existsSync(giadatPrompt04Url) ? giadatPrompt04Url : rootPrompt04Url;
  const wbBuffer = fs.readFileSync(workbookPath);
  const workbookSheets = await readXlsxFile(wbBuffer);
  const parsedSheets: WorkbookSheetInput[] = workbookSheets.map((ws) => ({
    sheet: ws.sheet,
    rows: ws.data.map((row) =>
      row.map((cell) =>
        cell === null || cell === undefined
          ? ''
          : cell instanceof Date
          ? cell.toISOString().slice(0, 10)
          : String(cell).trim()
      )
    ),
  }));

  const stateSheet = selectWorkbookSheetForDataset(parsedSheets, 'state_price')!;
  const ecovisSheet = selectWorkbookSheetForDataset(parsedSheets, 'ecovis')!;

  const statePreview = validateAndPreviewImport(
    'state_price',
    'Bang_Gia_Dat_Khanh_Son_Chuan_Hoa_PROMPT04.xlsx',
    stateSheet.rows,
    {
      sourceDocumentName: 'Nghị quyết 15/2025/NQ-HĐND tỉnh Khánh Hòa',
      effectiveDate: '2025-01-01',
      versionId: 'verify_state',
      selectedSheetName: stateSheet.sheet,
    }
  );
  const ecovisPreview = validateAndPreviewImport(
    'ecovis',
    'Bang_Gia_Dat_Khanh_Son_Chuan_Hoa_PROMPT04.xlsx',
    ecovisSheet.rows,
    {
      sourceDocumentName: 'Báo cáo khảo sát giá đất ECOVIS',
      effectiveDate: '2025-01-01',
      versionId: 'verify_ecovis',
      selectedSheetName: ecovisSheet.sheet,
    }
  );

  const canonicalStateRecords = statePreview.validRows as StateLandPriceRecord[];
  const canonicalEcovisRecords = ecovisPreview.validRows as EcovisRecord[];
  const canonicalSegments = extractUniquePriceSegments(
    canonicalStateRecords,
    canonicalEcovisRecords,
    []
  );
  const leDuanCanonicalSegments = canonicalSegments.filter((s) =>
    s.streetName.toLowerCase().includes('lê duẩn')
  );
  const leDuanHashes = leDuanCanonicalSegments
    .map((s) => computeAnchorHash(s.segmentKey))
    .sort();

  assert(
    canonicalStateRecords.length === 214 &&
      canonicalEcovisRecords.length === 209 &&
      canonicalStateRecords.length + canonicalEcovisRecords.length === 423 &&
      canonicalSegments.length === 97 &&
      leDuanCanonicalSegments.length === 2 &&
      leDuanHashes[0] !== leDuanHashes[1] &&
      leDuanHashes[0] === '36474bee' &&
      leDuanHashes[1] === '5ebb41dd' &&
      computeAnchorHash(leDuanSeg1Key) === '68121dec' &&
      computeAnchorHash(leDuanSeg2Key) === '94f51c32',
    `2.2.6-G3.1 Bảo toàn tuyệt đối 214 bản ghi Nhà nước + 209 bản ghi ECOVIS = 423 bản ghi, 97 nhóm đoạn đường và 2 đoạn đường Lê Duẩn tách biệt (workbook: ${leDuanHashes.join(', ')}; canonical keys: 68121dec, 94f51c32)`
  );

  // =========================================================================
  // 23. GATE 2.2.7 — LOCATION-BASED MARKET SEARCH & MARKET PRICE ANALYSIS
  // =========================================================================
  console.log('\n--- 23. GATE 2.2.7: Location-Based Market Search & Market Price Analysis ---');

  // 2.2.7-1: Dynamic query generation from active parcel location & 7 priority sources in exact order
  const leDuanSearchPlan = buildLocationMarketWebSearchPlan({
    streetName: 'Đường Lê Duẩn',
    wardCommune: 'Thị trấn Tô Hạp',
    districtCity: 'Huyện Khánh Sơn',
    landType: 'Đất ở tại đô thị (ODT)',
    selectedLandPosition: 'Vị trí 1',
  });
  const expectedDomains = [
    'nhatot.com',
    'alonhadat.com.vn',
    'mogi.vn',
    'meeyland.com',
    'homedy.com',
    'batdongsan.com.vn',
    'guland.vn',
  ];
  const actualPriorityDomains = PRIORITY_MARKET_WEB_SOURCES.map((s) => s.domain);
  const actualSourceQueryDomains = leDuanSearchPlan.bySource.map((q) => q.sourceDomain);
  const allLeDuanQueryTexts = leDuanSearchPlan.allQueries.map((q) => q.query).join(' | ');

  assert(
    leDuanSearchPlan.location.hasLocation === true &&
      leDuanSearchPlan.byStreet.length >= 2 &&
      leDuanSearchPlan.byWardDistrict.length >= 2 &&
      leDuanSearchPlan.byArea.length >= 2 &&
      leDuanSearchPlan.bySource.length === 7 &&
      JSON.stringify(actualPriorityDomains) === JSON.stringify(expectedDomains) &&
      JSON.stringify(actualSourceQueryDomains) === JSON.stringify(expectedDomains) &&
      allLeDuanQueryTexts.includes('Đường Lê Duẩn') &&
      allLeDuanQueryTexts.includes('Thị trấn Tô Hạp') &&
      allLeDuanQueryTexts.includes('Huyện Khánh Sơn') &&
      allLeDuanQueryTexts.includes('Khánh Hòa') &&
      allLeDuanQueryTexts.includes('đất thổ cư') &&
      allLeDuanQueryTexts.includes('đất mặt tiền') &&
      allLeDuanQueryTexts.includes('đất trong hẻm') &&
      allLeDuanQueryTexts.includes('nhà đất chính chủ') &&
      leDuanSearchPlan.bySource.every(
        (q) => q.sourceDomain && q.query.startsWith(`site:${q.sourceDomain} `)
      ),
    `2.2.7-1 Sinh truy vấn động theo vị trí đất đầy đủ (tên đường, xã/huyện, khu vực, mặt tiền/hẻm/chính chủ và đủ 7 nguồn ưu tiên đúng thứ tự)`
  );

  // 2.2.7-2: Zero hardcoded locations (empty input returns no queries; changing location updates all queries)
  const emptyLocationPlan = buildLocationMarketWebSearchPlan({
    streetName: '',
    wardCommune: '',
    districtCity: '',
    latitude: null,
    longitude: null,
  });
  const camLamPlan = buildLocationMarketWebSearchPlan({
    streetName: 'Đường Đinh Tiên Hoàng',
    wardCommune: 'Thị trấn Cam Đức',
    districtCity: 'Huyện Cam Lâm',
    landType: 'Đất trồng cây lâu năm (CLN)',
  });
  const emptyResolved = resolveMarketWebSearchLocation({});

  assert(
    emptyResolved.hasLocation === false &&
      emptyLocationPlan.location.hasLocation === false &&
      emptyLocationPlan.allQueries.length === 0 &&
      camLamPlan.location.hasLocation === true &&
      camLamPlan.allQueries.length > 0 &&
      camLamPlan.allQueries.every(
        (q) =>
          !q.query.includes('Lê Duẩn') &&
          !q.query.includes('Tô Hạp') &&
          !q.query.includes('Khánh Sơn') &&
          q.query.includes('Khánh Hòa')
      ) &&
      camLamPlan.byStreet.some((q) => q.query.includes('Đường Đinh Tiên Hoàng')) &&
      camLamPlan.byWardDistrict.some(
        (q) => q.query.includes('Thị trấn Cam Đức') && q.query.includes('đất nông nghiệp')
      ),
    `2.2.7-2 Không hardcode địa điểm mẫu: vị trí trống trả về 0 truy vấn, đổi vị trí sang Cam Lâm cập nhật động toàn bộ truy vấn`
  );

  // 2.2.7-3: Safe external links & UI audit (no auto-popups, transparent labeling, section order preserved)
  const allLinksSafe = leDuanSearchPlan.allQueries.every(
    (q) =>
      q.deliveryMode === 'external_web_search_link' &&
      q.searchUrl.startsWith('https://www.google.com/search?q=') &&
      q.searchUrl.includes(encodeURIComponent('Khánh Hòa'))
  );
  const parcelCardSourceFor227 = fs.readFileSync(
    'src/components/modules/ParcelMapAndSegmentCard.tsx',
    'utf-8'
  );
  const marketWebSearchSourceFor227 = fs.readFileSync(
    'src/utils/marketWebSearch.ts',
    'utf-8'
  );
  const idxStateTitle227 = parcelCardSourceFor227.indexOf('BẢNG GIÁ ĐẤT NHÀ NƯỚC');
  const idxEcovisTitle227 = parcelCardSourceFor227.indexOf('KHẢO SÁT ECOVIS');
  const idxMarketTitle227 = parcelCardSourceFor227.indexOf('GIÁ THỊ TRƯỜNG (THAM KHẢO)');

  assert(
    allLinksSafe &&
      !parcelCardSourceFor227.includes('window.open(') &&
      !marketWebSearchSourceFor227.includes('window.open(') &&
      !marketWebSearchSourceFor227.includes('fetch(') &&
      parcelCardSourceFor227.includes('rel="noopener noreferrer"') &&
      !parcelCardSourceFor227.includes('Tìm kiếm giá thị trường trên web') &&
      idxStateTitle227 > 0 &&
      idxEcovisTitle227 > idxStateTitle227 &&
      idxMarketTitle227 > idxEcovisTitle227,
    `2.2.7-3 Đã gỡ chức năng "Tìm kiếm giá thị trường trên web" khỏi giao diện kết quả, giữ liên kết ngoài an toàn với rel="noopener noreferrer", không auto-popup và giữ GIÁ THỊ TRƯỜNG bên dưới KHẢO SÁT ECOVIS`
  );

  // 2.2.7-4: Blocked sources (Facebook, Batdongsan, Guland) never falsely report scraped live data
  const blockedSourcesSearchResult = searchMarketSurveyListings([], {
    radiusMeters: 2000,
    streetName: 'Đường Lê Duẩn',
    legacyWard: 'Thị trấn Tô Hạp',
    legacyDistrict: 'Huyện Khánh Sơn',
    landType: 'Đất ở tại đô thị (ODT)',
    configuredSourceUrls: [
      'https://www.facebook.com/groups/batdongsankhanhhoa',
      'https://batdongsan.com.vn/ban-dat-khanh-hoa',
      'https://guland.vn/mua-ban-bat-dong-san-khanh-hoa',
    ],
  });

  assert(
    blockedSourcesSearchResult.hasMatches === false &&
      blockedSourcesSearchResult.items.length === 0 &&
      blockedSourcesSearchResult.summary === null &&
      blockedSourcesSearchResult.configuredSourceStatuses.length === 3 &&
      blockedSourcesSearchResult.configuredSourceStatuses.every(
        (d) => d.browserDirectQueryAllowed === false && d.status === 'browser_crawl_restricted'
      ) &&
      blockedSourcesSearchResult.emptyMessage === EMPTY_MARKET_SURVEY_MESSAGE,
    `2.2.7-4 Nguồn bị chặn (Facebook, Batdongsan, Guland) không bịa dữ liệu và khai báo trung thực trạng thái browser_crawl_restricted khi chưa có bản ghi lưu trong hệ thống`
  );

  // 2.2.7-5: Market data analysis — land-type homogeneity, low-sample warning, P25-P75 common range (>=4 samples) & tier isolation
  const make227Listing = (
    id: string,
    overrides: Partial<MarketListingRecord>
  ): MarketListingRecord => ({
    id,
    listingCode: id,
    sourceName: 'Nhà Tốt',
    url: `https://www.nhatot.com/mua-ban-dat/${id}.htm`,
    postedDate: '2026-03-10',
    address: 'Đường Lê Duẩn, Thị trấn Tô Hạp, Huyện Khánh Sơn, Khánh Hòa',
    wardCommune: 'Thị trấn Tô Hạp',
    areaSqm: 100,
    askingPriceVnd: 1500000000,
    unitPricePerSqm: 15000000,
    propertyType: 'Đất ở tại đô thị (ODT)',
    locationInfo: 'Bán đất Đường Lê Duẩn, Thị trấn Tô Hạp, Huyện Khánh Sơn, Khánh Hòa',
    verificationStatus: 'da_xac_minh_so_bo',
    verificationNote: 'Tin rao kiểm chứng',
    isDuplicate: false,
    createdAt: '2026-03-15',
    ...overrides,
  });

  // Case A: 2 residential samples + 1 agricultural outlier on the same street -> agricultural excluded from residential stats; <4 samples => common range null + low-sample warning
  const mixedLandTypeResult = searchMarketSurveyListings(
    [
      make227Listing('mkt-odt-1', { askingPriceVnd: 1400000000, areaSqm: 100, unitPricePerSqm: 14000000 }),
      make227Listing('mkt-odt-2', { askingPriceVnd: 1600000000, areaSqm: 100, unitPricePerSqm: 16000000 }),
      make227Listing('mkt-cln-outlier', {
        propertyType: 'Đất trồng cây lâu năm (CLN)',
        askingPriceVnd: 300000000,
        areaSqm: 1000,
        unitPricePerSqm: 300000,
      }),
    ],
    {
      radiusMeters: 2000,
      streetName: 'Đường Lê Duẩn',
      legacyWard: 'Thị trấn Tô Hạp',
      legacyDistrict: 'Huyện Khánh Sơn',
      landType: 'Đất ở tại đô thị (ODT)',
      configuredSourceUrls: [],
    }
  );

  // Case B: 4 residential samples on same street + 1 distant district-only sample -> tier 1 pool has 4 samples, P25-P75 computed, distant outlier not mixed into stats
  const fourSampleResult = searchMarketSurveyListings(
    [
      make227Listing('mkt-4-1', { askingPriceVnd: 1000000000, areaSqm: 100, unitPricePerSqm: 10000000 }),
      make227Listing('mkt-4-2', { askingPriceVnd: 1200000000, areaSqm: 100, unitPricePerSqm: 12000000 }),
      make227Listing('mkt-4-3', { askingPriceVnd: 1600000000, areaSqm: 100, unitPricePerSqm: 16000000 }),
      make227Listing('mkt-4-4', { askingPriceVnd: 2000000000, areaSqm: 100, unitPricePerSqm: 20000000 }),
      make227Listing('mkt-distant-outlier', {
        wardCommune: 'Xã Sơn Bình',
        address: 'Thôn Đá Trắng, Xã Sơn Bình, Huyện Khánh Sơn, Khánh Hòa',
        locationInfo: 'Đất khu vực Xã Sơn Bình, Huyện Khánh Sơn, Khánh Hòa',
        askingPriceVnd: 100000000,
        areaSqm: 100,
        unitPricePerSqm: 1000000,
      }),
    ],
    {
      radiusMeters: 2000,
      streetName: 'Đường Lê Duẩn',
      legacyWard: 'Thị trấn Tô Hạp',
      legacyDistrict: 'Huyện Khánh Sơn',
      landType: 'Đất ở tại đô thị (ODT)',
      configuredSourceUrls: [],
    }
  );

  assert(
    normalizeMarketLandCategory('Đất ở tại đô thị (ODT)') === 'residential' &&
      normalizeMarketLandCategory('Đất trồng cây lâu năm (CLN)') === 'agricultural' &&
      mixedLandTypeResult.summary !== null &&
      mixedLandTypeResult.summary.excludedIncompatibleLandTypeCount === 1 &&
      mixedLandTypeResult.summary.sampleCount === 2 &&
      mixedLandTypeResult.summary.minUnitPrice === 14000000 &&
      mixedLandTypeResult.summary.maxUnitPrice === 16000000 &&
      mixedLandTypeResult.summary.medianUnitPrice === 15000000 &&
      mixedLandTypeResult.summary.commonPriceRangeMin === null &&
      mixedLandTypeResult.summary.commonPriceRangeMax === null &&
      mixedLandTypeResult.summary.sampleConfidence === 'low' &&
      mixedLandTypeResult.summary.lowSampleWarning !== null &&
      fourSampleResult.summary !== null &&
      fourSampleResult.summary.sampleCount === 4 &&
      fourSampleResult.summary.totalMatchedCount === 5 &&
      fourSampleResult.summary.minUnitPrice === 10000000 &&
      fourSampleResult.summary.maxUnitPrice === 20000000 &&
      fourSampleResult.summary.medianUnitPrice === 14000000 &&
      fourSampleResult.summary.commonPriceRangeMin === 11500000 &&
      fourSampleResult.summary.commonPriceRangeMax === 17000000 &&
      fourSampleResult.summary.sampleConfidence === 'sufficient' &&
      fourSampleResult.summary.lowSampleWarning === null &&
      fourSampleResult.disclaimer.includes('không phải giá giao dịch thành công'),
    `2.2.7-5 Phân tích giá thị trường chuẩn xác: tách riêng loại đất khác nhóm, tách cấp độ vị trí, cảnh báo khi <4 mẫu, tính khoảng giá phổ biến P25–P75 khi >=4 mẫu và giữ cảnh báo giá rao bán ≠ giá giao dịch`
  );

  // 2.2.7-6: Unit price is NEVER invented when area or asking price is missing/invalid
  const incompleteListingResult = searchMarketSurveyListings(
    [
      make227Listing('mkt-no-area', {
        askingPriceVnd: 1500000000,
        areaSqm: null,
        unitPricePerSqm: null,
        locationInfo: 'Bán đất Đường Lê Duẩn, Thị trấn Tô Hạp, thương lượng',
      }),
    ],
    {
      radiusMeters: 2000,
      streetName: 'Đường Lê Duẩn',
      legacyWard: 'Thị trấn Tô Hạp',
      legacyDistrict: 'Huyện Khánh Sơn',
      landType: 'Đất ở tại đô thị (ODT)',
      configuredSourceUrls: [],
    }
  );

  assert(
    incompleteListingResult.items.length === 1 &&
      incompleteListingResult.items[0].unitPricePerSqm === null &&
      incompleteListingResult.summary !== null &&
      incompleteListingResult.summary.unitPriceSampleCount === 0 &&
      incompleteListingResult.summary.minUnitPrice === null &&
      incompleteListingResult.summary.medianUnitPrice === null &&
      incompleteListingResult.summary.sampleConfidence === 'insufficient',
    `2.2.7-6 Không tự suy diễn đơn giá/m² khi tin rao thiếu giá rao hoặc diện tích hợp lệ`
  );

  // =========================================================================
  // 24. GATE 2.2.9 — VERSION DATA MANAGEMENT & REGIONAL EXCEL IMPORT
  // =========================================================================
  console.log('\n--- 24. GATE 2.2.9: Version Deletion, Template Removal & 5-Region Excel Import ---');

  const readGiadatSheets = async (fileName: string): Promise<WorkbookSheetInput[]> => {
    const fileUrl = new URL(`../giadat/${fileName}`, import.meta.url);
    const rawSheets = await readXlsxFile(fs.readFileSync(fileUrl));
    return rawSheets.map((ws) => ({
      sheet: ws.sheet,
      rows: ws.data.map((row) =>
        row.map((cell) =>
          cell === null || cell === undefined
            ? ''
            : cell instanceof Date
            ? cell.toISOString().slice(0, 10)
            : String(cell).trim()
        )
      ),
    }));
  };

  // 2.2.9-1 & 2.2.9.1: Parse & validate ALL 8 real regional Excel files in /giadat/ + Firestore schema compatibility
  const regionalExpectations: Array<{
    regionId: SupportedRegionId;
    file: string;
    expectedState: number;
    expectedEcovis: number;
  }> = [
    { regionId: 'dien_khanh', file: 'bang_gia_dat_dien_khanh.xlsx', expectedState: 279, expectedEcovis: 309 },
    { regionId: 'nha_trang', file: 'bang_gia_dat_nha_trang.xlsx', expectedState: 90, expectedEcovis: 95 },
    { regionId: 'cam_lam', file: 'bang_gia_dat_cam_lam.xlsx', expectedState: 287, expectedEcovis: 325 },
    { regionId: 'cam_ranh', file: 'bang_gia_dat_cam_ranh.xlsx', expectedState: 466, expectedEcovis: 286 },
    { regionId: 'khanh_son', file: 'bang_gia_dat_khanh_son.xlsx', expectedState: 214, expectedEcovis: 209 },
    { regionId: 'van_ninh', file: 'bang_gia_dat_van_ninh.xlsx', expectedState: 104, expectedEcovis: 103 },
    { regionId: 'ninh_hoa', file: 'bang_gia_dat_ninh_hoa.xlsx', expectedState: 97, expectedEcovis: 291 },
    { regionId: 'khanh_vinh', file: 'bang_gia_dat_khanh_vinh.xlsx', expectedState: 110, expectedEcovis: 323 },
  ];

  const parsedByRegion = new Map<SupportedRegionId, ReturnType<typeof parseRegionalExcelWorkbook>>();
  let allRecordsPassFirestoreSchema = true;

  for (const exp of regionalExpectations) {
    const sheets = await readGiadatSheets(exp.file);
    const parsed = parseRegionalExcelWorkbook(sheets, exp.file, exp.regionId, {
      effectiveDate: '2026-01-01',
    });
    parsedByRegion.set(exp.regionId, parsed);

    // Verify every single extracted record passes strict Gate 2 Firestore record builder
    try {
      parsed.statePrice.validRecords.forEach((rec, i) => {
        buildFirestoreRecordDoc('state_price', `test_sp_${exp.regionId}`, rec, i);
      });
      parsed.ecovis.validRecords.forEach((rec, i) => {
        buildFirestoreRecordDoc('ecovis', `test_eco_${exp.regionId}`, rec, i);
      });
    } catch {
      allRecordsPassFirestoreSchema = false;
    }

    assert(
      parsed.canProceedToMerge === true &&
        parsed.regionCheck.ok === true &&
        parsed.blockingErrors.length === 0 &&
        parsed.statePrice.validRecords.length === exp.expectedState &&
        parsed.ecovis.validRecords.length === exp.expectedEcovis &&
        parsed.statePrice.validRecords.every((r) => r.unitPrice > 0 && r.isDemo === false) &&
        parsed.ecovis.validRecords.every((r) => r.surveyUnitPrice > 0 && r.isDemo === false),
      `2.2.9-1.${exp.regionId} Đọc & ánh xạ chuẩn "${exp.file}" (${parsed.statePrice.validRecords.length} Giá Nhà nước + ${parsed.ecovis.validRecords.length} ECOVIS, tách bạch 2 nguồn, không bịa giá)`
    );
  }

  assert(
    SUPPORTED_IMPORT_REGIONS.length === 8 && allRecordsPassFirestoreSchema,
    '2.2.9-1.schema 100% bản ghi trích xuất từ cả 8 file Excel địa bàn đạt chuẩn schema Cloud Firestore (/dataset_records)'
  );

  // 2.2.9-2: Wrong region upload MUST be blocked
  const nhaTrangSheets = await readGiadatSheets('bang_gia_dat_nha_trang.xlsx');
  const mismatchCheck = parseRegionalExcelWorkbook(
    nhaTrangSheets,
    'bang_gia_dat_nha_trang.xlsx',
    'dien_khanh'
  );
  assert(
    mismatchCheck.regionCheck.ok === false &&
      mismatchCheck.regionCheck.detectedRegionId === 'nha_trang' &&
      mismatchCheck.canProceedToMerge === false &&
      mismatchCheck.blockingErrors.some((e) => e.includes('Thành phố Nha Trang') && e.includes('Diên Khánh')),
    '2.2.9-2 Chặn tuyệt đối khi upload sai địa bàn (file Nha Trang khi đang chọn Diên Khánh)'
  );

  // 2.2.9-3: Multi-region isolation & zero duplicates on re-upload
  const ksParsed = parsedByRegion.get('khanh_son')!;
  const clParsed = parsedByRegion.get('cam_lam')!;
  const ntParsed = parsedByRegion.get('nha_trang')!;

  // Start with Khánh Sơn existing -> import Cam Lâm (replace_region) -> Khánh Sơn 100% preserved!
  const clIntoKsState = buildRegionalDatasetMergePlan<StateLandPriceRecord>({
    datasetKind: 'state_price',
    regionId: 'cam_lam',
    mode: 'replace_region',
    existingRecords: ksParsed.statePrice.validRecords,
    incomingRecords: clParsed.statePrice.validRecords,
  });
  const clIntoKsEcovis = buildRegionalDatasetMergePlan<EcovisRecord>({
    datasetKind: 'ecovis',
    regionId: 'cam_lam',
    mode: 'replace_region',
    existingRecords: ksParsed.ecovis.validRecords,
    incomingRecords: clParsed.ecovis.validRecords,
  });

  // Then import Nha Trang into (Khánh Sơn + Cam Lâm) -> both Khánh Sơn & Cam Lâm preserved!
  const ntIntoCombinedState = buildRegionalDatasetMergePlan<StateLandPriceRecord>({
    datasetKind: 'state_price',
    regionId: 'nha_trang',
    mode: 'replace_region',
    existingRecords: clIntoKsState.finalRecords,
    incomingRecords: ntParsed.statePrice.validRecords,
  });

  // Re-upload the EXACT same Cam Lâm file into (KS + CL + NT) -> 0 new, 0 updated, 0 duplicates!
  const clReuploadState = buildRegionalDatasetMergePlan<StateLandPriceRecord>({
    datasetKind: 'state_price',
    regionId: 'cam_lam',
    mode: 'replace_region',
    existingRecords: ntIntoCombinedState.finalRecords,
    incomingRecords: clParsed.statePrice.validRecords,
  });

  assert(
    clIntoKsState.otherRegionsPreservedCount === 214 &&
      clIntoKsState.newCount === 287 &&
      clIntoKsState.finalRecords.length === 214 + 287 &&
      clIntoKsEcovis.otherRegionsPreservedCount === 209 &&
      clIntoKsEcovis.newCount === 325 &&
      clIntoKsEcovis.finalRecords.length === 209 + 325 &&
      ntIntoCombinedState.otherRegionsPreservedCount === 214 + 287 &&
      ntIntoCombinedState.finalRecords.length === 214 + 287 + 90 &&
      clReuploadState.isExactNoOpReupload === true &&
      clReuploadState.newCount === 0 &&
      clReuploadState.updatedCount === 0 &&
      clReuploadState.unchangedCount === 287 &&
      clReuploadState.otherRegionsPreservedCount === 214 + 90 &&
      clReuploadState.finalRecords.length === 214 + 287 + 90,
    '2.2.9-3 Import nhiều địa bàn bảo toàn 100% dữ liệu địa bàn khác (KS+CL+NT = 591 NN) và upload lại cùng file không sinh bản ghi trùng lặp'
  );

  // 2.2.9-4: Version metadata formatting & parsing stays within Firestore Rules 600-char limit
  const encodedNotes = formatRegionalImportNotes(
    {
      regionLabel: 'Huyện Cam Lâm',
      modeLabel: 'Thay thế địa bàn',
      newCount: 287,
      updatedCount: 0,
      unchangedCount: 0,
      preservedOtherRegionsCount: 214,
      stateCount: 287,
      ecovisCount: 325,
    },
    'Cập nhật đợt 1'
  );
  const parsedMeta = parseVersionMetadataDetails({
    versionLabel: 'Giá Nhà nước · Cam Lâm (2026-01-01)',
    sourceFileName: 'bang_gia_dat_cam_lam.xlsx',
    notes: encodedNotes,
  });
  assert(
    encodedNotes.length <= 600 &&
      parsedMeta.regionLabel === 'Huyện Cam Lâm' &&
      parsedMeta.modeLabel === 'Thay thế địa bàn' &&
      parsedMeta.customNotes === 'Cập nhật đợt 1' &&
      Boolean(parsedMeta.summaryBadge?.includes('Mới: 287')),
    '2.2.9-4 Ghi nhận & phân tích metadata phiên bản theo địa bàn nằm gọn trong giới hạn 600 ký tự của firestore.rules'
  );

  // 2.2.9-5: Safe single-version deletion (mocked Firestore adapter — zero orphans, strict scope, active fallback & Rules lock)
  const makeMockDeleteHarness = (options?: {
    simulatePermissionDenied?: boolean;
    simulatePartialRemaining?: boolean;
  }) => {
    const versions = new Map<string, Record<string, unknown>>([
      ['sp_v1', { versionId: 'sp_v1', datasetKind: 'state_price', commitState: 'committed' }],
      ['sp_v2', { versionId: 'sp_v2', datasetKind: 'state_price', commitState: 'committed' }],
      ['eco_v1', { versionId: 'eco_v1', datasetKind: 'ecovis', commitState: 'committed' }],
    ]);
    const active = new Map<string, Record<string, unknown>>([
      ['state_price', { datasetKind: 'state_price', activeVersionId: 'sp_v2' }],
      ['ecovis', { datasetKind: 'ecovis', activeVersionId: 'eco_v1' }],
    ]);
    const records = new Map<string, { datasetKind: string; versionId: string }>([
      ['sp_v1_r1', { datasetKind: 'state_price', versionId: 'sp_v1' }],
      ['sp_v1_r2', { datasetKind: 'state_price', versionId: 'sp_v1' }],
      ['sp_v2_r1', { datasetKind: 'state_price', versionId: 'sp_v2' }],
      ['eco_v1_r1', { datasetKind: 'ecovis', versionId: 'eco_v1' }],
    ]);

    const adapter: FirestoreVersionDeleteAdapter = {
      assertAdmin: () => ({ uid: 'admin_uid', email: 'linhnk2013@gmail.com' }),
      getVersionDoc: async (id) => ({ exists: versions.has(id), data: versions.get(id) ?? null }),
      getActivePointerDoc: async (kind) => ({ exists: active.has(kind), data: active.get(kind) ?? null }),
      deleteActivePointerDoc: async (kind) => {
        active.delete(kind);
      },
      switchActivePointerToFallback: async ({ datasetKind, fallbackVersionId }) => {
        const fromId = String(active.get(datasetKind)?.activeVersionId ?? '');
        active.set(datasetKind, { datasetKind, activeVersionId: fallbackVersionId });
        return { eventId: 'evt_mock_rollback', fromVersionId: fromId, toVersionId: fallbackVersionId };
      },
      listRecordIdsForVersion: async (kind, versionId) =>
        Array.from(records.entries())
          .filter(([, v]) => v.datasetKind === kind && v.versionId === versionId)
          .map(([k]) => k),
      deleteRecordBatch: async (ids) => {
        if (options?.simulatePermissionDenied) {
          throw new Error('FirebaseError: permission-denied');
        }
        ids.forEach((id) => records.delete(id));
      },
      countRemainingRecordsForVersion: async (kind, versionId) => {
        if (options?.simulatePartialRemaining) return 1;
        return Array.from(records.values()).filter(
          (v) => v.datasetKind === kind && v.versionId === versionId
        ).length;
      },
      deleteVersionDoc: async (id) => {
        if (options?.simulatePermissionDenied) {
          throw new Error('FirebaseError: permission-denied');
        }
        versions.delete(id);
      },
    };

    return { adapter, versions, active, records };
  };

  // Case A: Delete inactive version sp_v1 -> deletes ONLY sp_v1 records + sp_v1 doc; sp_v2 and eco_v1 untouched!
  const hA = makeMockDeleteHarness();
  const delInactiveRes = await deleteDatasetVersionSafely(
    { datasetKind: 'state_price', versionId: 'sp_v1' },
    { adapter: hA.adapter }
  );

  // Case B: Delete active version sp_v2 WITHOUT fallback -> blocked, nothing deleted!
  const hB = makeMockDeleteHarness();
  let activeNoFallbackBlocked = false;
  try {
    await deleteDatasetVersionSafely(
      { datasetKind: 'state_price', versionId: 'sp_v2' },
      { adapter: hB.adapter }
    );
  } catch (err) {
    activeNoFallbackBlocked = err instanceof Error && err.message.includes('đang được kích hoạt');
  }

  // Case C: Delete active version sp_v2 WITH fallback sp_v1 -> switches active to sp_v1 FIRST, then deletes sp_v2!
  const hC = makeMockDeleteHarness();
  const delActiveWithFallbackRes = await deleteDatasetVersionSafely(
    { datasetKind: 'state_price', versionId: 'sp_v2', fallbackVersionId: 'sp_v1' },
    { adapter: hC.adapter }
  );

  // Case D: Mid-delete remaining records > 0 -> preserves version metadata (no orphan records without metadata)
  const hD = makeMockDeleteHarness({ simulatePartialRemaining: true });
  let partialDeletePreservedMeta = false;
  try {
    await deleteDatasetVersionSafely(
      { datasetKind: 'state_price', versionId: 'sp_v1' },
      { adapter: hD.adapter }
    );
  } catch (err) {
    partialDeletePreservedMeta =
      err instanceof Error && err.message.includes('tránh dữ liệu mồ côi') && hD.versions.has('sp_v1');
  }

  // Case E: Live firestore.rules permission-denied -> surfaces clear Rules-lock message & leaves everything intact
  const hE = makeMockDeleteHarness({ simulatePermissionDenied: true });
  let rulesLockReportedCleanly = false;
  try {
    await deleteDatasetVersionSafely(
      { datasetKind: 'state_price', versionId: 'sp_v1' },
      { adapter: hE.adapter }
    );
  } catch (err) {
    rulesLockReportedCleanly =
      err instanceof Error &&
      err.message.includes('allow delete: if false') &&
      hE.versions.has('sp_v1') &&
      hE.records.has('sp_v1_r1');
  }

  assert(
    delInactiveRes.deletedRecordCount === 2 &&
      !hA.versions.has('sp_v1') &&
      hA.versions.has('sp_v2') &&
      hA.versions.has('eco_v1') &&
      hA.records.has('sp_v2_r1') &&
      hA.records.has('eco_v1_r1') &&
      activeNoFallbackBlocked &&
      hB.versions.has('sp_v2') &&
      hB.records.has('sp_v2_r1') &&
      delActiveWithFallbackRes.switchedActiveToVersionId === 'sp_v1' &&
      hC.active.get('state_price')?.activeVersionId === 'sp_v1' &&
      !hC.versions.has('sp_v2') &&
      hC.versions.has('sp_v1') &&
      partialDeletePreservedMeta &&
      rulesLockReportedCleanly,
    '2.2.9-5 Xóa phiên bản an toàn: chỉ xóa đúng phạm vi phiên bản chọn, bảo vệ phiên bản đang kích hoạt, chống dữ liệu mồ côi và báo rõ khóa firestore.rules khi bị từ chối'
  );

  // 2.2.9-6: Static UI & Security Rules audit (Task 1, Task 2, Task 8)
  const dataMgmtSource229 = fs.readFileSync(
    'src/components/modules/DataManagementModule.tsx',
    'utf-8'
  );
  const firestoreRulesSource229 = fs.readFileSync('firestore.rules', 'utf-8');
  assert(
    !dataMgmtSource229.includes('Tải mẫu Excel') &&
      !dataMgmtSource229.includes('Tải mẫu JSON') &&
      !dataMgmtSource229.includes('downloadExcelTemplate') &&
      !dataMgmtSource229.includes('downloadJsonTemplate') &&
      dataMgmtSource229.includes('Xóa dữ liệu') &&
      dataMgmtSource229.includes('Xác nhận xóa dữ liệu') &&
      dataMgmtSource229.includes('Nhập Excel theo địa bàn') &&
      dataMgmtSource229.includes('Xuất JSON') &&
      firestoreRulesSource229.includes('allow delete: if false;'),
    '2.2.9-6 Đã gỡ bỏ hoàn toàn "Tải mẫu Excel" & "Tải mẫu JSON", có đầy đủ nút "Xóa dữ liệu" + modal xác nhận + luồng "Nhập Excel theo địa bàn", giữ nguyên Xuất JSON & firestore.rules'
  );

  // =========================================================================
  // GATE 2.2.9.1 — EXPAND REGIONAL EXCEL IMPORT TO 8 AREAS
  // =========================================================================
  console.log('\n--- GATE 2.2.9.1: 8-AREA REGIONAL EXCEL IMPORT & CONTENT VALIDATION ---');

  // 2.2.9.1-1: Verify 3 new workbooks' specific structural quirks (Mã DL, Banner R3, Section dividers, CCN SXKD, VT1-VT3)
  const vnParsed = parsedByRegion.get('van_ninh')!;
  const nhParsed = parsedByRegion.get('ninh_hoa')!;
  const kvParsed = parsedByRegion.get('khanh_vinh')!;
  const kvCcnRecord = kvParsed.statePrice.validRecords.find((r) => r.recordCode === 'KV_CCN_01');

  assert(
    vnParsed.statePrice.validRecords[0]?.recordCode === 'VN_DT_01' &&
      vnParsed.ecovis.skippedZeroOrEmptyPriceCells === 1 &&
      vnParsed.statePrice.issues.length === 0 &&
      vnParsed.ecovis.issues.length === 0 &&
      nhParsed.statePrice.headerRowNumber === 3 &&
      nhParsed.ecovis.headerRowNumber === 3 &&
      nhParsed.ecovis.layout === 'wide_multi_position' &&
      nhParsed.ecovis.validRecords.some((r) => r.recordCode === 'NH_DT_01_VT3') &&
      kvParsed.statePrice.sourceDataRows === 110 &&
      kvParsed.ecovis.sourceDataRows === 109 &&
      kvParsed.statePrice.issues.length === 0 &&
      kvParsed.ecovis.issues.length === 0 &&
      kvCcnRecord?.unitPrice === 200772 &&
      kvParsed.ecovis.validRecords.every((r) => r.wardCommune !== 'Toàn địa bàn') &&
      kvParsed.ecovis.skippedZeroOrEmptyPriceCells === 4,
    '2.2.9.1-1 Xử lý chuẩn cấu trúc đặc thù của 3 file mới (Vạn Ninh Mã DL & bỏ qua giá 0; Ninh Hòa header R3 & ECOVIS VT1–VT3; Khánh Vĩnh bỏ qua dòng tiêu đề La Mã, giữ CCN Sông Cầu 200.772 & Địa Bàn Xã/Thị Trấn)'
  );

  // 2.2.9.1-2: Strict cross-region & filename-vs-content contradiction blocking for 3 new areas
  const vnSheets = await readGiadatSheets('bang_gia_dat_van_ninh.xlsx');
  const nhSheets = await readGiadatSheets('bang_gia_dat_ninh_hoa.xlsx');
  const kvSheets = await readGiadatSheets('bang_gia_dat_khanh_vinh.xlsx');

  const vnWrongRegion = parseRegionalExcelWorkbook(vnSheets, 'bang_gia_dat_van_ninh.xlsx', 'ninh_hoa');
  const nhWrongRegion = parseRegionalExcelWorkbook(nhSheets, 'bang_gia_dat_ninh_hoa.xlsx', 'van_ninh');
  const kvWrongRegion = parseRegionalExcelWorkbook(kvSheets, 'bang_gia_dat_khanh_vinh.xlsx', 'khanh_son');
  // Filename claims Vạn Ninh, but actual workbook content is Ninh Hòa -> MUST reject even if selectedRegion is van_ninh OR ninh_hoa!
  const fileContentConflict = parseRegionalExcelWorkbook(nhSheets, 'bang_gia_dat_van_ninh.xlsx', 'van_ninh');
  const fileContentConflict2 = parseRegionalExcelWorkbook(nhSheets, 'bang_gia_dat_van_ninh.xlsx', 'ninh_hoa');
  // Unknown workbook with no region evidence in content (even if filename says van_ninh) -> MUST reject!
  const unknownWorkbook = parseRegionalExcelWorkbook(
    [
      {
        sheet: 'DuLieuChung',
        rows: [
          ['Mã DL', 'Tên đường', 'Đơn giá Đất ở NQ 15 (đ/m²)'],
          ['XX_01', 'Đường Mẫu', '1500000'],
        ],
      },
    ],
    'bang_gia_dat_van_ninh.xlsx',
    'van_ninh'
  );

  assert(
    vnWrongRegion.regionCheck.ok === false &&
      vnWrongRegion.regionCheck.detectedRegionId === 'van_ninh' &&
      nhWrongRegion.regionCheck.ok === false &&
      nhWrongRegion.regionCheck.detectedRegionId === 'ninh_hoa' &&
      kvWrongRegion.regionCheck.ok === false &&
      kvWrongRegion.regionCheck.detectedRegionId === 'khanh_vinh' &&
      fileContentConflict.regionCheck.ok === false &&
      fileContentConflict.blockingErrors.some((e) => e.includes('Mâu thuẫn giữa tên file và nội dung')) &&
      fileContentConflict2.regionCheck.ok === false &&
      fileContentConflict2.blockingErrors.some((e) => e.includes('Mâu thuẫn giữa tên file và nội dung')) &&
      unknownWorkbook.regionCheck.ok === false &&
      unknownWorkbook.canProceedToMerge === false,
    '2.2.9.1-2 Kiểm tra địa bàn dựa trên nội dung thực tế: chặn Vạn Ninh↔Ninh Hòa, Khánh Vĩnh↔Khánh Sơn, chặn mâu thuẫn tên file vs nội dung và chặn workbook không rõ địa bàn'
  );

  // 2.2.9.1-3: Full 8-region cumulative import isolation + GPS & recordCode preservation on re-upload
  let cumulativeState: StateLandPriceRecord[] = [];
  let cumulativeEcovis: EcovisRecord[] = [];
  const allRegionIds: SupportedRegionId[] = [
    'dien_khanh',
    'nha_trang',
    'cam_lam',
    'cam_ranh',
    'khanh_son',
    'van_ninh',
    'ninh_hoa',
    'khanh_vinh',
  ];
  for (const regId of allRegionIds) {
    const parsed = parsedByRegion.get(regId)!;
    const spPlan = buildRegionalDatasetMergePlan<StateLandPriceRecord>({
      datasetKind: 'state_price',
      regionId: regId,
      mode: 'replace_region',
      existingRecords: cumulativeState,
      incomingRecords: parsed.statePrice.validRecords,
    });
    const ecoPlan = buildRegionalDatasetMergePlan<EcovisRecord>({
      datasetKind: 'ecovis',
      regionId: regId,
      mode: 'replace_region',
      existingRecords: cumulativeEcovis,
      incomingRecords: parsed.ecovis.validRecords,
    });
    cumulativeState = spPlan.finalRecords;
    cumulativeEcovis = ecoPlan.finalRecords;
  }

  const expectedTotalState8 = 279 + 90 + 287 + 466 + 214 + 104 + 97 + 110; // 1647
  const expectedTotalEcovis8 = 309 + 95 + 325 + 286 + 209 + 103 + 291 + 323; // 1941

  // Attach GPS coordinate to one Vạn Ninh record, then re-import Vạn Ninh -> GPS & other 7 regions preserved, 0 duplicates!
  const withGpsState = cumulativeState.map((r) =>
    r.recordCode === 'VN_DT_01'
      ? { ...r, latitude: 12.6951, longitude: 109.2248, coordinateNote: 'GPS TT Vạn Giã' }
      : r
  );
  const vnReuploadPlan = buildRegionalDatasetMergePlan<StateLandPriceRecord>({
    datasetKind: 'state_price',
    regionId: 'van_ninh',
    mode: 'replace_region',
    existingRecords: withGpsState,
    incomingRecords: vnParsed.statePrice.validRecords,
  });
  const preservedVnGps = vnReuploadPlan.finalRecords.find((r) => r.recordCode === 'VN_DT_01');

  // Re-import Ninh Hòa into 8-region dataset -> other 7 regions preserved untouched, 0 duplicates!
  const nhReuploadPlan = buildRegionalDatasetMergePlan<EcovisRecord>({
    datasetKind: 'ecovis',
    regionId: 'ninh_hoa',
    mode: 'replace_region',
    existingRecords: cumulativeEcovis,
    incomingRecords: nhParsed.ecovis.validRecords,
  });

  // Check unique recordCodes across entire 8-region combined dataset
  const uniqueStateCodes8 = new Set(cumulativeState.map((r) => r.recordCode.toUpperCase())).size;
  const uniqueEcovisCodes8 = new Set(cumulativeEcovis.map((r) => r.recordCode.toUpperCase())).size;

  // Check parseVersionMetadataDetails fallback for all 3 new regions
  const metaVn = parseVersionMetadataDetails({
    versionLabel: 'Giá Nhà nước Vạn Ninh',
    sourceFileName: 'bang_gia_dat_van_ninh.xlsx',
    notes: '',
  });
  const metaNh = parseVersionMetadataDetails({
    versionLabel: 'Giá ECOVIS Ninh Hòa',
    sourceFileName: 'bang_gia_dat_ninh_hoa.xlsx',
    notes: '',
  });
  const metaKv = parseVersionMetadataDetails({
    versionLabel: 'Giá Nhà nước Khánh Vĩnh',
    sourceFileName: 'bang_gia_dat_khanh_vinh.xlsx',
    notes: '',
  });

  assert(
    cumulativeState.length === expectedTotalState8 &&
      cumulativeEcovis.length === expectedTotalEcovis8 &&
      uniqueStateCodes8 === expectedTotalState8 &&
      uniqueEcovisCodes8 === expectedTotalEcovis8 &&
      vnReuploadPlan.isExactNoOpReupload === true &&
      vnReuploadPlan.otherRegionsPreservedCount === expectedTotalState8 - 104 &&
      preservedVnGps?.latitude === 12.6951 &&
      preservedVnGps?.longitude === 109.2248 &&
      nhReuploadPlan.isExactNoOpReupload === true &&
      nhReuploadPlan.otherRegionsPreservedCount === expectedTotalEcovis8 - 291 &&
      metaVn.regionLabel === 'Huyện Vạn Ninh' &&
      metaNh.regionLabel === 'Thị xã Ninh Hòa' &&
      metaKv.regionLabel === 'Huyện Khánh Vĩnh',
    `2.2.9.1-3 Hợp nhất trọn vẹn 8 địa bàn (${expectedTotalState8} NN + ${expectedTotalEcovis8} ECOVIS, 0 trùng mã), re-import bảo toàn 7 địa bàn còn lại + tọa độ GPS + nhận diện metadata 3 địa bàn mới`
  );

  // =========================================================================
  // GATE 2.2.10 — FIRESTORE ADMIN DELETE PERMISSION & SAFE BATCH RETRY AUDIT
  // =========================================================================
  console.log('\n--- GATE 2.2.10: ADMIN DELETE RULES & PARTIAL-BATCH RETRY SAFETY ---');

  // 2.2.10-1: Multi-batch (>400 records) partial failure on batch 2 -> stops, keeps metadata, safe retry succeeds!
  const multiVersions = new Map<string, Record<string, unknown>>([
    ['ecovis_20261129003646_8e7p', { versionId: 'ecovis_20261129003646_8e7p', datasetKind: 'ecovis', commitState: 'committed' }],
    ['ecovis_active_v2', { versionId: 'ecovis_active_v2', datasetKind: 'ecovis', commitState: 'committed' }],
  ]);
  const multiActive = new Map<string, Record<string, unknown>>([
    ['ecovis', { datasetKind: 'ecovis', activeVersionId: 'ecovis_active_v2' }],
  ]);
  const multiRecords = new Map<string, { datasetKind: string; versionId: string }>();
  for (let i = 1; i <= 520; i += 1) {
    multiRecords.set(`eco_old_${i}`, { datasetKind: 'ecovis', versionId: 'ecovis_20261129003646_8e7p' });
  }
  multiRecords.set('eco_active_keep_1', { datasetKind: 'ecovis', versionId: 'ecovis_active_v2' });

  let failOnceOnSecondBatch = true;
  let batchCalls = 0;
  let maxBatchSizeSeen = 0;
  const multiAdapter: FirestoreVersionDeleteAdapter = {
    assertAdmin: () => ({ uid: 'admin_uid', email: 'linhnk2013@gmail.com' }),
    getVersionDoc: async (id) => ({ exists: multiVersions.has(id), data: multiVersions.get(id) ?? null }),
    getActivePointerDoc: async (kind) => ({ exists: multiActive.has(kind), data: multiActive.get(kind) ?? null }),
    switchActivePointerToFallback: async () => {
      throw new Error('Should not switch active pointer for inactive version');
    },
    listRecordIdsForVersion: async (kind, versionId) =>
      Array.from(multiRecords.entries())
        .filter(([, v]) => v.datasetKind === kind && v.versionId === versionId)
        .map(([k]) => k),
    deleteRecordBatch: async (ids) => {
      batchCalls += 1;
      if (ids.length > maxBatchSizeSeen) maxBatchSizeSeen = ids.length;
      if (failOnceOnSecondBatch && batchCalls === 2) {
        failOnceOnSecondBatch = false;
        throw new Error('Network unavailable during batch 2');
      }
      ids.forEach((id) => multiRecords.delete(id));
    },
    countRemainingRecordsForVersion: async (kind, versionId) =>
      Array.from(multiRecords.values()).filter((v) => v.datasetKind === kind && v.versionId === versionId).length,
    deleteVersionDoc: async (id) => {
      multiVersions.delete(id);
    },
  };

  let partialBatchErrMsg = '';
  try {
    await deleteDatasetVersionSafely(
      { datasetKind: 'ecovis', versionId: 'ecovis_20261129003646_8e7p' },
      { adapter: multiAdapter }
    );
  } catch (err) {
    partialBatchErrMsg = err instanceof Error ? err.message : String(err);
  }

  const afterPartialMetaPreserved = multiVersions.has('ecovis_20261129003646_8e7p');
  const afterPartialRemainingOld = Array.from(multiRecords.values()).filter(
    (v) => v.versionId === 'ecovis_20261129003646_8e7p'
  ).length;

  // Retry deleting the same version -> deletes remaining 120 records & metadata; active version record untouched!
  const retryRes = await deleteDatasetVersionSafely(
    { datasetKind: 'ecovis', versionId: 'ecovis_20261129003646_8e7p' },
    { adapter: multiAdapter }
  );

  assert(
    maxBatchSizeSeen === 400 &&
      partialBatchErrMsg.includes('đã xóa 400 bản ghi') &&
      partialBatchErrMsg.includes('Metadata phiên bản ĐƯỢC GIỮ NGUYÊN') &&
      afterPartialMetaPreserved === true &&
      afterPartialRemainingOld === 120 &&
      retryRes.deletedRecordCount === 120 &&
      !multiVersions.has('ecovis_20261129003646_8e7p') &&
      multiVersions.has('ecovis_active_v2') &&
      multiRecords.has('eco_active_keep_1'),
    '2.2.10-1 Batch >400 dòng: lỗi giữa chừng dừng ngay (<=400/batch), giữ metadata, báo đúng 400 dòng đã xóa và retry xóa nốt 120 dòng + metadata mà không ảnh hưởng phiên bản khác'
  );

  // 2.2.10-2: Mid-delete activation race condition + invalid datasetKind/versionId + mismatched versionId
  const raceVersions = new Map<string, Record<string, unknown>>([
    ['eco_race_v1', { versionId: 'eco_race_v1', datasetKind: 'ecovis', commitState: 'committed' }],
    ['eco_mismatch', { versionId: 'eco_other_id', datasetKind: 'ecovis', commitState: 'committed' }],
  ]);
  const raceActive = new Map<string, Record<string, unknown>>([
    ['ecovis', { datasetKind: 'ecovis', activeVersionId: 'eco_other_active' }],
  ]);
  const raceRecords = new Map<string, { datasetKind: string; versionId: string }>();
  for (let i = 1; i <= 450; i += 1) {
    raceRecords.set(`race_${i}`, { datasetKind: 'ecovis', versionId: 'eco_race_v1' });
  }
  let raceBatchCount = 0;
  const raceAdapter: FirestoreVersionDeleteAdapter = {
    assertAdmin: () => ({ uid: 'admin_uid', email: 'linhnk2013@gmail.com' }),
    getVersionDoc: async (id) => ({ exists: raceVersions.has(id), data: raceVersions.get(id) ?? null }),
    getActivePointerDoc: async (kind) => ({ exists: raceActive.has(kind), data: raceActive.get(kind) ?? null }),
    switchActivePointerToFallback: async () => {
      throw new Error('Unexpected switch');
    },
    listRecordIdsForVersion: async (kind, versionId) =>
      Array.from(raceRecords.entries())
        .filter(([, v]) => v.datasetKind === kind && v.versionId === versionId)
        .map(([k]) => k),
    deleteRecordBatch: async (ids) => {
      raceBatchCount += 1;
      ids.forEach((id) => raceRecords.delete(id));
      // Simulate another Admin tab activating eco_race_v1 right after batch 1 completes!
      if (raceBatchCount === 1) {
        raceActive.set('ecovis', { datasetKind: 'ecovis', activeVersionId: 'eco_race_v1' });
      }
    },
    countRemainingRecordsForVersion: async (kind, versionId) =>
      Array.from(raceRecords.values()).filter((v) => v.datasetKind === kind && v.versionId === versionId).length,
    deleteVersionDoc: async (id) => {
      raceVersions.delete(id);
    },
  };

  let raceCaught = false;
  try {
    await deleteDatasetVersionSafely({ datasetKind: 'ecovis', versionId: 'eco_race_v1' }, { adapter: raceAdapter });
  } catch (err) {
    raceCaught =
      err instanceof Error &&
      err.message.includes('vừa được kích hoạt lại trong lúc đang xóa') &&
      raceVersions.has('eco_race_v1') &&
      raceRecords.size === 50;
  }

  let invalidKindBlocked = false;
  try {
    await deleteDatasetVersionSafely(
      { datasetKind: 'invalid_kind' as unknown as 'ecovis', versionId: 'eco_race_v1' },
      { adapter: raceAdapter }
    );
  } catch (err) {
    invalidKindBlocked = err instanceof Error && err.message.includes('Nhóm dữ liệu không hợp lệ');
  }

  let malformedIdBlocked = false;
  try {
    await deleteDatasetVersionSafely({ datasetKind: 'ecovis', versionId: '../bad/id' }, { adapter: raceAdapter });
  } catch (err) {
    malformedIdBlocked = err instanceof Error && err.message.includes('Mã phiên bản cần xóa không hợp lệ');
  }

  let mismatchIdBlocked = false;
  try {
    await deleteDatasetVersionSafely({ datasetKind: 'ecovis', versionId: 'eco_mismatch' }, { adapter: raceAdapter });
  } catch (err) {
    mismatchIdBlocked = err instanceof Error && err.message.includes('trường versionId không khớp');
  }

  assert(
    raceCaught && invalidKindBlocked && malformedIdBlocked && mismatchIdBlocked,
    '2.2.10-2 Phát hiện race condition kích hoạt lại giữa batch (dừng ngay, giữ metadata) và chặn sai datasetKind, versionId sai định dạng, versionId không khớp metadata'
  );

  // =========================================================================
  // GATE 2.2.7 — VERSION SCOPE FIX, IMAGE INPUT, RESULT UI SIMPLIFICATION
  // & MARKET SOURCE VISIBILITY
  // =========================================================================
  console.log(
    '\n--- [GATE 2.2.7] VERSION SCOPE FIX, IMAGE INPUT, RESULT UI SIMPLIFICATION & MARKET SOURCE VISIBILITY ---'
  );

  // 2.2.7-T1A: Scoped version active status isolation by (datasetKind, locality, versionId)
  // Verify:
  // 1) state_price of Vạn Ninh (2026-11-30) does NOT deactivate other localities (Khánh Sơn, Nha Trang, Diên Khánh, Cam Lâm, Cam Ranh, Ninh Hòa, Khánh Vĩnh)
  // 2) ecovis of Vạn Ninh (2026-11-30) is independent of state_price and independent of other localities
  // 3) An older non-active Vạn Ninh version shows isActive=false ("Khôi phục phiên bản này") while the active Vạn Ninh version shows isActive=true ("Đang kích hoạt")
  // 4) When an older Vạn Ninh version is restored via ActiveMap/activationHistory, that older version becomes isActive=true and the newer Vạn Ninh version becomes isActive=false (does NOT rely on global timestamp alone)
  const mockStateVersionsForScope: FirestoreDatasetVersionSummary[] = [
    {
      versionId: 'state_price_van_ninh_20261130_v2',
      datasetKind: 'state_price',
      versionLabel: 'Giá Nhà nước · Vạn Ninh (2026-11-30)',
      sourceDocumentName: 'Bảng giá đất Nhà nước Vạn Ninh',
      sourceFileName: 'bang_gia_dat_van_ninh.xlsx',
      effectiveDate: '2026-11-30',
      importedByUid: 'admin_uid',
      importedByEmail: 'linhnk2013@gmail.com',
      importedAt: '2026-11-30T10:00:00.000Z',
      rowCount: 300,
      expectedRowCount: 300,
      verifiedRowCount: 300,
      spatialRecordsCount: 300,
      commitState: 'committed',
      isActive: false,
      payloadChecksum: 'chk_vn_v2',
      committedAt: '2026-11-30T10:00:00.000Z',
      notes: '[RegionalImport][Region:van_ninh][Name:Vạn Ninh][Source:state_price]',
    },
    {
      versionId: 'state_price_van_ninh_20261128_v1',
      datasetKind: 'state_price',
      versionLabel: 'Giá Nhà nước · Vạn Ninh (2026-11-28)',
      sourceDocumentName: 'Bảng giá đất Nhà nước Vạn Ninh cũ',
      sourceFileName: 'bang_gia_dat_van_ninh_old.xlsx',
      effectiveDate: '2026-11-28',
      importedByUid: 'admin_uid',
      importedByEmail: 'linhnk2013@gmail.com',
      importedAt: '2026-11-28T08:00:00.000Z',
      rowCount: 295,
      expectedRowCount: 295,
      verifiedRowCount: 295,
      spatialRecordsCount: 295,
      commitState: 'committed',
      isActive: false,
      payloadChecksum: 'chk_vn_v1',
      committedAt: '2026-11-28T08:00:00.000Z',
      notes: '[RegionalImport][Region:van_ninh][Name:Vạn Ninh][Source:state_price]',
    },
    {
      versionId: 'state_price_khanh_son_20261129',
      datasetKind: 'state_price',
      versionLabel: 'Giá Nhà nước · Khánh Sơn (2026-11-29)',
      sourceDocumentName: 'Bảng giá đất Nhà nước Khánh Sơn',
      sourceFileName: 'bang_gia_dat_khanh_son.xlsx',
      effectiveDate: '2026-11-29',
      importedByUid: 'admin_uid',
      importedByEmail: 'linhnk2013@gmail.com',
      importedAt: '2026-11-29T09:00:00.000Z',
      rowCount: 250,
      expectedRowCount: 250,
      verifiedRowCount: 250,
      spatialRecordsCount: 250,
      commitState: 'committed',
      isActive: false,
      payloadChecksum: 'chk_ks',
      committedAt: '2026-11-29T09:00:00.000Z',
      notes: '[RegionalImport][Region:khanh_son][Name:Khánh Sơn][Source:state_price]',
    },
    {
      versionId: 'state_price_nha_trang_20261129',
      datasetKind: 'state_price',
      versionLabel: 'Giá Nhà nước · Nha Trang (2026-11-29)',
      sourceDocumentName: 'Bảng giá đất Nhà nước Nha Trang',
      sourceFileName: 'bang_gia_dat_nha_trang.xlsx',
      effectiveDate: '2026-11-29',
      importedByUid: 'admin_uid',
      importedByEmail: 'linhnk2013@gmail.com',
      importedAt: '2026-11-29T08:30:00.000Z',
      rowCount: 280,
      expectedRowCount: 280,
      verifiedRowCount: 280,
      spatialRecordsCount: 280,
      commitState: 'committed',
      isActive: false,
      payloadChecksum: 'chk_nt',
      committedAt: '2026-11-29T08:30:00.000Z',
      notes: '[RegionalImport][Region:nha_trang][Name:Nha Trang][Source:state_price]',
    },
  ];

  const scopedStateStatuses = resolveScopedVersionStatuses({
    datasetKind: 'state_price',
    versions: mockStateVersionsForScope,
    activePointer: {
      datasetKind: 'state_price',
      activeVersionId: 'state_price_van_ninh_20261130_v2',
      versionLabel: 'Giá Nhà nước · Vạn Ninh (2026-11-30)',
      sourceDocumentName: 'Bảng giá đất Nhà nước Vạn Ninh',
      sourceFileName: 'bang_gia_dat_van_ninh.xlsx',
      effectiveDate: '2026-11-30',
      importedAt: '2026-11-30T10:00:00.000Z',
      rowCount: 300,
      spatialRecordsCount: 300,
      notes: '[RegionalImport][Region:van_ninh][Name:Vạn Ninh][Source:state_price]',
      lastEventId: 'evt_state_vn',
    },
    activationHistory: [],
  });

  const vnV2Status = scopedStateStatuses.find(
    (v) => v.versionId === 'state_price_van_ninh_20261130_v2'
  );
  const vnV1Status = scopedStateStatuses.find(
    (v) => v.versionId === 'state_price_van_ninh_20261128_v1'
  );
  const ksStatus = scopedStateStatuses.find(
    (v) => v.versionId === 'state_price_khanh_son_20261129'
  );
  const ntStatus = scopedStateStatuses.find(
    (v) => v.versionId === 'state_price_nha_trang_20261129'
  );

  assert(
    vnV2Status?.isActive === true &&
      vnV2Status?.isPointerActive === true &&
      vnV2Status?.scopeKey === 'state_price::region::van_ninh' &&
      vnV1Status?.isActive === false &&
      vnV1Status?.isPointerActive === false &&
      vnV1Status?.scopeKey === 'state_price::region::van_ninh' &&
      ksStatus?.isActive === true &&
      ksStatus?.isPointerActive === false &&
      ksStatus?.scopeKey === 'state_price::region::khanh_son' &&
      ntStatus?.isActive === true &&
      ntStatus?.isPointerActive === false &&
      ntStatus?.scopeKey === 'state_price::region::nha_trang',
    '2.2.7-1A Trạng thái phiên bản phân lập theo (datasetKind, locality, versionId): Vạn Ninh 2026-11-30 không làm mất trạng thái Đang kích hoạt của Khánh Sơn/Nha Trang; bản Vạn Ninh cũ hiển thị Khôi phục phiên bản này'
  );

  // Verify rollback to older Vạn Ninh version via ActiveMap tag is honored (does not rely on global timestamp)
  const rolledBackNotes = `${mockStateVersionsForScope[0].notes} ${encodeActiveRegionMapTag({
    van_ninh: 'state_price_van_ninh_20261128_v1',
    khanh_son: 'state_price_khanh_son_20261129',
    nha_trang: 'state_price_nha_trang_20261129',
  })}`;
  const rolledBackVersions = mockStateVersionsForScope.map((v, idx) =>
    idx === 0 ? { ...v, notes: rolledBackNotes } : v
  );
  const rolledBackStatuses = resolveScopedVersionStatuses({
    datasetKind: 'state_price',
    versions: rolledBackVersions,
    activePointer: {
      datasetKind: 'state_price',
      activeVersionId: 'state_price_van_ninh_20261130_v2',
      versionLabel: 'Giá Nhà nước · Vạn Ninh (2026-11-30)',
      sourceDocumentName: 'Bảng giá đất Nhà nước Vạn Ninh',
      sourceFileName: 'bang_gia_dat_van_ninh.xlsx',
      effectiveDate: '2026-11-30',
      importedAt: '2026-11-30T10:15:00.000Z',
      rowCount: 300,
      spatialRecordsCount: 300,
      notes: rolledBackNotes,
      lastEventId: 'evt_state_vn_rb',
    },
    activationHistory: [],
  });
  const vnV2AfterRollback = rolledBackStatuses.find(
    (v) => v.versionId === 'state_price_van_ninh_20261130_v2'
  );
  const vnV1AfterRollback = rolledBackStatuses.find(
    (v) => v.versionId === 'state_price_van_ninh_20261128_v1'
  );

  assert(
    vnV1AfterRollback?.isActive === true &&
      vnV2AfterRollback?.isActive === false &&
      parseActiveRegionMapFromNotes(rolledBackNotes).van_ninh ===
        'state_price_van_ninh_20261128_v1' &&
      buildActiveRegionVersionMap(rolledBackStatuses).khanh_son ===
        'state_price_khanh_son_20261129',
    '2.2.7-1B Không phụ thuộc timestamp toàn cục: khi khôi phục phiên bản Vạn Ninh cũ (2026-11-28), bản cũ hiển thị Đang kích hoạt và bản 2026-11-30 chuyển sang Khôi phục phiên bản này'
  );

  // 2.2.7-T1C: Safe Locality-Isolated Restore via restoreDatasetVersionByScope (mocked adapter, ZERO live Firestore writes)
  const simVersionSummaries: FirestoreDatasetVersionSummary[] = [
    {
      versionId: 'ecovis_composite_head',
      datasetKind: 'ecovis',
      versionLabel: 'ECOVIS · Vạn Ninh (2026-11-30)',
      sourceDocumentName: 'Khảo sát ECOVIS Vạn Ninh',
      sourceFileName: 'bang_gia_dat_van_ninh.xlsx',
      effectiveDate: '2026-11-30',
      importedByUid: 'admin_uid',
      importedByEmail: 'linhnk2013@gmail.com',
      importedAt: '2026-11-30T10:00:00.000Z',
      rowCount: 4,
      expectedRowCount: 4,
      verifiedRowCount: 4,
      spatialRecordsCount: 4,
      commitState: 'committed',
      isActive: false,
      payloadChecksum: 'chk_head',
      committedAt: '2026-11-30T10:00:00.000Z',
      notes:
        '[RegionalImport][Region:van_ninh][Name:Vạn Ninh][Source:ecovis] [ActiveMap:khanh_son=ecovis_ks_v2,nha_trang=ecovis_nt_v1,van_ninh=ecovis_composite_head]',
    },
    {
      versionId: 'ecovis_ks_v2',
      datasetKind: 'ecovis',
      versionLabel: 'ECOVIS · Khánh Sơn (2026-11-29)',
      sourceDocumentName: 'Khảo sát ECOVIS Khánh Sơn v2',
      sourceFileName: 'bang_gia_dat_khanh_son.xlsx',
      effectiveDate: '2026-11-29',
      importedByUid: 'admin_uid',
      importedByEmail: 'linhnk2013@gmail.com',
      importedAt: '2026-11-29T09:00:00.000Z',
      rowCount: 2,
      expectedRowCount: 2,
      verifiedRowCount: 2,
      spatialRecordsCount: 2,
      commitState: 'committed',
      isActive: false,
      payloadChecksum: 'chk_ks_v2',
      committedAt: '2026-11-29T09:00:00.000Z',
      notes: '[RegionalImport][Region:khanh_son][Name:Khánh Sơn][Source:ecovis]',
    },
    {
      versionId: 'ecovis_ks_v1_target',
      datasetKind: 'ecovis',
      versionLabel: 'ECOVIS · Khánh Sơn (2026-11-25)',
      sourceDocumentName: 'Khảo sát ECOVIS Khánh Sơn v1',
      sourceFileName: 'bang_gia_dat_khanh_son_v1.xlsx',
      effectiveDate: '2026-11-25',
      importedByUid: 'admin_uid',
      importedByEmail: 'linhnk2013@gmail.com',
      importedAt: '2026-11-25T09:00:00.000Z',
      rowCount: 2,
      expectedRowCount: 2,
      verifiedRowCount: 2,
      spatialRecordsCount: 2,
      commitState: 'committed',
      isActive: false,
      payloadChecksum: 'chk_ks_v1',
      committedAt: '2026-11-25T09:00:00.000Z',
      notes: '[RegionalImport][Region:khanh_son][Name:Khánh Sơn][Source:ecovis]',
    },
    {
      versionId: 'state_price_wrong_kind',
      datasetKind: 'state_price',
      versionLabel: 'Giá Nhà nước · Khánh Sơn',
      sourceDocumentName: 'Bảng giá đất Nhà nước Khánh Sơn',
      sourceFileName: 'bang_gia_dat_khanh_son.xlsx',
      effectiveDate: '2026-11-25',
      importedByUid: 'admin_uid',
      importedByEmail: 'linhnk2013@gmail.com',
      importedAt: '2026-11-25T09:00:00.000Z',
      rowCount: 2,
      expectedRowCount: 2,
      verifiedRowCount: 2,
      spatialRecordsCount: 2,
      commitState: 'committed',
      isActive: false,
      payloadChecksum: 'chk_wrong',
      committedAt: '2026-11-25T09:00:00.000Z',
      notes: '[RegionalImport][Region:khanh_son][Name:Khánh Sơn][Source:state_price]',
    },
  ];

  // Composite head currently holds: 1 Vạn Ninh record, 1 Nha Trang record, and 2 newer Khánh Sơn records (v2)
  // Target version (ecovis_ks_v1_target) holds: 2 older Khánh Sơn records (v1) + 1 accidental Nha Trang record (should be filtered out by locality!)
  const simVersionPayloads = new Map<string, Record<string, unknown>[]>([
    [
      'ecovis:ecovis_composite_head',
      [
        {
          id: 'eco_vn_1',
          recordCode: 'ECO-VN-01',
          districtCity: 'Huyện Vạn Ninh',
          wardCommune: 'Thị trấn Vạn Giã',
          streetName: 'Hùng Vương',
          roadSegment: 'Đoạn 1',
          landType: 'Đất ở tại đô thị (ODT)',
          position: 'Vị trí 1',
          surveyUnitPrice: 12000000,
          unit: 'đ/m²',
        },
        {
          id: 'eco_nt_1',
          recordCode: 'ECO-NT-01',
          districtCity: 'Thành phố Nha Trang',
          wardCommune: 'Phường Lộc Thọ',
          streetName: 'Trần Phú',
          roadSegment: 'Đoạn 1',
          landType: 'Đất ở tại đô thị (ODT)',
          position: 'Vị trí 1',
          surveyUnitPrice: 95000000,
          unit: 'đ/m²',
        },
        {
          id: 'eco_ks_v2_1',
          recordCode: 'ECO-KS-01',
          districtCity: 'Huyện Khánh Sơn',
          wardCommune: 'Thị trấn Tô Hạp',
          streetName: 'Lê Duẩn',
          roadSegment: 'Từ giáp Cầu Tô Hạp đến giáp đường Ngô Quyền',
          landType: 'Đất ở tại đô thị (ODT)',
          position: 'Vị trí 1',
          surveyUnitPrice: 14500000,
          unit: 'đ/m²',
        },
        {
          id: 'eco_ks_v2_2',
          recordCode: 'ECO-KS-02',
          districtCity: 'Huyện Khánh Sơn',
          wardCommune: 'Thị trấn Tô Hạp',
          streetName: 'Lê Duẩn',
          roadSegment: 'Từ giáp đường Ngô Quyền đến Hết địa phận thị trấn Tô Hạp',
          landType: 'Đất ở tại đô thị (ODT)',
          position: 'Vị trí 1',
          surveyUnitPrice: 8500000,
          unit: 'đ/m²',
        },
      ],
    ],
    [
      'ecovis:ecovis_ks_v1_target',
      [
        {
          id: 'eco_ks_v1_1',
          recordCode: 'ECO-KS-01',
          districtCity: 'Huyện Khánh Sơn',
          wardCommune: 'Thị trấn Tô Hạp',
          streetName: 'Lê Duẩn',
          roadSegment: 'Từ giáp Cầu Tô Hạp đến giáp đường Ngô Quyền',
          landType: 'Đất ở tại đô thị (ODT)',
          position: 'Vị trí 1',
          surveyUnitPrice: 14000000,
          unit: 'đ/m²',
        },
        {
          id: 'eco_ks_v1_2',
          recordCode: 'ECO-KS-02',
          districtCity: 'Huyện Khánh Sơn',
          wardCommune: 'Thị trấn Tô Hạp',
          streetName: 'Lê Duẩn',
          roadSegment: 'Từ giáp đường Ngô Quyền đến Hết địa phận thị trấn Tô Hạp',
          landType: 'Đất ở tại đô thị (ODT)',
          position: 'Vị trí 1',
          surveyUnitPrice: 8000000,
          unit: 'đ/m²',
        },
        {
          id: 'eco_nt_polluted',
          recordCode: 'ECO-NT-01',
          districtCity: 'Thành phố Nha Trang',
          wardCommune: 'Phường Lộc Thọ',
          streetName: 'Trần Phú',
          roadSegment: 'Đoạn 1',
          landType: 'Đất ở tại đô thị (ODT)',
          position: 'Vị trí 1',
          surveyUnitPrice: 11111111,
          unit: 'đ/m²',
        },
      ],
    ],
  ]);

  let committedMergedPayloads: Array<Record<string, unknown>> = [];
  let committedNotesSeen = '';
  let statePriceTouched = false;

  const scopedRestoreAdapter: FirestoreScopedRestoreAdapter = {
    assertAdmin: () => ({ uid: 'admin_uid', email: 'linhnk2013@gmail.com' }),
    listKindVersions: async (kind) => {
      if (kind === 'state_price') statePriceTouched = true;
      return simVersionSummaries;
    },
    getActivePointer: async (kind) => ({
      datasetKind: kind,
      activeVersionId: 'ecovis_composite_head',
      versionLabel: 'ECOVIS · Vạn Ninh (2026-11-30)',
      sourceDocumentName: 'Khảo sát ECOVIS Vạn Ninh',
      sourceFileName: 'bang_gia_dat_van_ninh.xlsx',
      effectiveDate: '2026-11-30',
      importedAt: '2026-11-30T10:00:00.000Z',
      rowCount: 4,
      spatialRecordsCount: 4,
      notes:
        '[RegionalImport][Region:van_ninh][Name:Vạn Ninh][Source:ecovis] [ActiveMap:khanh_son=ecovis_ks_v2,nha_trang=ecovis_nt_v1,van_ninh=ecovis_composite_head]',
      lastEventId: 'evt_init',
    }),
    listActivationHistory: async () => [],
    loadVersionRecords: async <T>(kind: string, versionId: string) =>
      (simVersionPayloads.get(`${kind}:${versionId}`) ?? []) as unknown as T[],
    switchPointerWithNotes: async () => {
      throw new Error('Should not call direct pointer switch when other localities have distinct records');
    },
    commitMergedLocalityRestore: async (params) => {
      committedMergedPayloads = params.mergedRecords as unknown as Array<Record<string, unknown>>;
      committedNotesSeen = params.notes;
      return {
        eventId: 'evt_restored_ks_v1',
        newPointerVersionId: 'ecovis_restored_composite_v3',
      };
    },
  };

  const restoreRes = await restoreDatasetVersionByScope(
    {
      datasetKind: 'ecovis',
      targetVersionId: 'ecovis_ks_v1_target',
      action: 'rollback',
      reason: 'Khôi phục ECOVIS Khánh Sơn v1',
    },
    { adapter: scopedRestoreAdapter }
  );

  // Verify Vạn Ninh (12,000,000) and Nha Trang (95,000,000) are preserved untouched,
  // while Khánh Sơn is restored to v1 prices (14,000,000 and 8,000,000), and state_price is untouched!
  const restoredVn = committedMergedPayloads.find(
    (p) => p.districtCity === 'Huyện Vạn Ninh'
  );
  const restoredNt = committedMergedPayloads.find(
    (p) => p.districtCity === 'Thành phố Nha Trang'
  );
  const restoredKsList = committedMergedPayloads.filter(
    (p) => p.districtCity === 'Huyện Khánh Sơn'
  );
  const parsedRestoredMap = parseActiveRegionMapFromNotes(committedNotesSeen);

  let crossCategoryRestoreBlocked = false;
  try {
    await restoreDatasetVersionByScope(
      {
        datasetKind: 'ecovis',
        targetVersionId: 'state_price_wrong_kind',
        action: 'rollback',
      },
      { adapter: scopedRestoreAdapter }
    );
  } catch (err) {
    crossCategoryRestoreBlocked =
      err instanceof Error && err.message.includes('không thuộc nhóm dữ liệu');
  }

  assert(
    restoreRes.regionId === 'khanh_son' &&
      restoreRes.mode === 'locality_isolated_merge' &&
      restoreRes.restoredLocalityRecordCount === 2 &&
      restoreRes.preservedOtherLocalitiesRecordCount === 2 &&
      restoreRes.totalActiveRecordCount === 4 &&
      restoredVn?.surveyUnitPrice === 12000000 &&
      restoredNt?.surveyUnitPrice === 95000000 &&
      restoredKsList.length === 2 &&
      restoredKsList.some((r) => r.surveyUnitPrice === 14000000) &&
      restoredKsList.some((r) => r.surveyUnitPrice === 8000000) &&
      parsedRestoredMap.khanh_son === 'ecovis_ks_v1_target' &&
      parsedRestoredMap.van_ninh === 'ecovis_composite_head' &&
      parsedRestoredMap.nha_trang === 'ecovis_nt_v1' &&
      statePriceTouched === false &&
      crossCategoryRestoreBlocked,
    '2.2.7-1C Khôi phục phiên bản theo địa phương (restoreDatasetVersionByScope): chỉ khôi phục đúng (datasetKind, locality, versionId), giữ nguyên 100% dữ liệu các địa phương khác & nhóm dữ liệu khác'
  );

  // 2.2.7-T2: Image Input — Only Select Existing Photos, Never Open Camera
  const quickLookupSrc227 = fs.readFileSync(
    new URL('../src/components/modules/QuickLookupModule.tsx', import.meta.url),
    'utf8'
  );
  const hasNoCaptureAttr = !/\bcapture\s*=/.test(quickLookupSrc227);
  const hasNoGetUserMedia =
    !quickLookupSrc227.includes('getUserMedia') &&
    !quickLookupSrc227.includes('mediaDevices');
  const hasExactButtonLabel =
    PHOTO_SELECT_BUTTON_LABEL === 'Chọn ảnh chụp vị trí đất' &&
    quickLookupSrc227.includes('PHOTO_SELECT_BUTTON_LABEL');
  const hasUnconditionalNoGpsNotice =
    NO_GPS_INFO_MESSAGE ===
      'Ảnh chưa có thông tin GPS. Vui lòng xác nhận vị trí hoặc nhập địa chỉ đất.' &&
    quickLookupSrc227.includes('photo.latitude === null && !ocrConfirmed') &&
    quickLookupSrc227.includes('{NO_GPS_INFO_MESSAGE}');

  assert(
    hasNoCaptureAttr &&
      hasNoGetUserMedia &&
      hasExactButtonLabel &&
      hasUnconditionalNoGpsNotice,
    '2.2.7-2 Input ảnh: giữ nhãn "Chọn ảnh chụp vị trí đất", không có capture/getUserMedia, và hiển thị thông báo khi ảnh không có EXIF GPS'
  );

  // 2.2.7-T3 & T4 (updated for Gate 2.2.8 Task 4): Result UI Simplification & Market Source Configuration Links Intact
  const parcelCardSrc227 = fs.readFileSync(
    new URL('../src/components/modules/ParcelMapAndSegmentCard.tsx', import.meta.url),
    'utf8'
  );
  const bankingCardOccurrences = (parcelCardSrc227.match(/banking-card/g) ?? []).length;
  const segmentPriceTablesSlice = parcelCardSrc227.slice(
    parcelCardSrc227.indexOf('const SegmentPriceTables')
  );
  const idxPos227 = segmentPriceTablesSlice.indexOf('Vị trí đất:');
  const idxState227 = segmentPriceTablesSlice.indexOf('<span>BẢNG GIÁ ĐẤT NHÀ NƯỚC</span>');
  const idxEcovis227 = segmentPriceTablesSlice.indexOf('<span>KHẢO SÁT ECOVIS</span>');
  const idxMarket227 = segmentPriceTablesSlice.indexOf('<span>GIÁ THỊ TRƯỜNG (THAM KHẢO)</span>');
  const idxOpenSourceLink227 = segmentPriceTablesSlice.indexOf('Mở nguồn');
  const idxEmptyMarket227 = segmentPriceTablesSlice.indexOf('EMPTY_MARKET_REFERENCE_TEXT');

  assert(
    bankingCardOccurrences === 1 &&
      idxPos227 > 0 &&
      idxState227 > idxPos227 &&
      idxEcovis227 > idxState227 &&
      idxMarket227 > idxEcovis227,
    '2.2.7-3 Giao diện kết quả tối giản: gộp thành 1 khung banking-card thống nhất với đường kẻ mảnh, giữ đúng thứ tự Vị trí đất -> BẢNG GIÁ ĐẤT NHÀ NƯỚC -> KHẢO SÁT ECOVIS -> GIÁ THỊ TRƯỜNG (THAM KHẢO)'
  );

  const marketSourcesEvaluatedWithZeroListings = searchMarketSurveyListings([], {
    latitude: 12.0065,
    longitude: 108.9432,
    radiusMeters: 1500,
    streetName: 'Lê Duẩn',
    roadSegment: 'Từ giáp Cầu Tô Hạp đến giáp đường Ngô Quyền',
    legacyWard: 'Thị trấn Tô Hạp',
    legacyDistrict: 'Huyện Khánh Sơn',
    landType: 'Đất ở tại đô thị (ODT)',
    configuredSourceUrls: [
      'https://batdongsan.com.vn/ban-dat-khanh-hoa',
      'https://www.facebook.com/groups/nhadatkhanhhoa',
      'https://guland.vn/khanh-hoa',
    ],
  });

  const marketSourcesEvaluatedWhenEmptyConfig = searchMarketSurveyListings([], {
    latitude: 12.0065,
    longitude: 108.9432,
    radiusMeters: 1500,
    streetName: 'Lê Duẩn',
    configuredSourceUrls: [],
  });

  assert(
    idxMarket227 < idxOpenSourceLink227 &&
      idxOpenSourceLink227 < idxEmptyMarket227 &&
      !parcelCardSrc227.includes('Tìm kiếm giá thị trường trên web') &&
      !parcelCardSrc227.includes('Nguồn dữ liệu thị trường Admin đã cấu hình') &&
      parcelCardSrc227.includes('{src.reason}') &&
      marketSourcesEvaluatedWithZeroListings.configuredSourceStatuses.length === 3 &&
      marketSourcesEvaluatedWithZeroListings.configuredSourceStatuses.every(
        (s) =>
          s.status === 'browser_crawl_restricted' &&
          s.sourceLabel.length > 0 &&
          s.statusLabel.length > 0 &&
          s.reason.length > 0
      ) &&
      marketSourcesEvaluatedWhenEmptyConfig.configuredSourceStatuses.length === 0,
    '2.2.7-4 & 2.2.8-4 Phần GIÁ THỊ TRƯỜNG (THAM KHẢO): giữ danh sách nguồn Admin đã cấu hình, nút Mở nguồn, trạng thái nguồn và empty state; bỏ chức năng tìm kiếm giá thị trường trên web'
  );

  // ---------------------------------------------------------------------------
  // 21. GATE 2.2.8 — QUICK LOOKUP & ADMIN UI REFINEMENT (TASKS 1–7)
  // ---------------------------------------------------------------------------
  console.log('\n21. Gate 2.2.8 — Quick Lookup & Admin UI Refinement (Tasks 1–7):');

  // 2.2.8-T1: Mobile Photo Input Refinement & No Direct Camera / No Device GPS
  const hasSavedPhotoAccept =
    PHOTO_FILE_INPUT_ACCEPT === 'image/*' &&
    quickLookupSrc227.includes('accept={PHOTO_FILE_INPUT_ACCEPT}') &&
    !quickLookupSrc227.includes('capture=');
  const hasNoNavigatorGeolocation = !quickLookupSrc227.includes('navigator.geolocation');
  const photoValidationWorks =
    isSupportedPhotoFile({ name: 'IMG_2026.HEIC', type: 'image/heic' }) &&
    isSupportedPhotoFile({ name: 'land_photo.jpg', type: 'image/jpeg' }) &&
    isSupportedPhotoFile({ name: 'iphone_photo.HEIF', type: '' }) &&
    !isSupportedPhotoFile({ name: 'document.pdf', type: 'application/pdf' }) &&
    !isSupportedPhotoFile({ name: 'video.mp4', type: 'video/mp4' });

  assert(
    hasSavedPhotoAccept &&
      hasNoCaptureAttr &&
      hasNoGetUserMedia &&
      hasNoNavigatorGeolocation &&
      photoValidationWorks &&
      NO_GPS_INFO_MESSAGE ===
        'Ảnh chưa có thông tin GPS. Vui lòng xác nhận vị trí hoặc nhập địa chỉ đất.',
    '2.2.8-1 Luồng chọn ảnh: sử dụng PHOTO_FILE_INPUT_ACCEPT="image/*" không có capture (mở Photo Picker chọn ảnh có sẵn trên Android/Desktop), kiểm tra định dạng file ảnh hợp lệ (isSupportedPhotoFile), không có capture/getUserMedia/navigator.geolocation, giữ nguyên EXIF GPS + OCR + thông báo NO_GPS_INFO_MESSAGE'
  );

  // 2.2.8-T2: Manual Address Forward Geocoding -> Map Display, Failure Guard, & Race-Condition Safety
  const sampleSegKey = buildSegmentKey({
    canonicalDistrict: 'Huyện Khánh Sơn',
    canonicalWard: 'Thị trấn Tô Hạp',
    streetName: 'Lê Duẩn',
    startPoint: 'Cầu Tô Hạp',
    endPoint: 'đường Ngô Quyền',
    rawRoadSegment: 'Từ giáp Cầu Tô Hạp đến giáp đường Ngô Quyền',
  });
  const sampleGeocoderAnchors: VerifiedSegmentAnchor[] = [
    {
      segmentKey: sampleSegKey,
      anchorHash: computeAnchorHash(sampleSegKey),
      startLat: 12.0052,
      startLng: 108.9401,
      endLat: 12.0068,
      endLng: 108.9425,
      verifiedAt: '2026-11-30T00:00:00.000Z',
      verifiedBy: 'linhnk2013@gmail.com',
    },
  ];
  const sampleGeocoderDatasetRecords = [
    {
      districtCity: 'Thành phố Nha Trang',
      wardCommune: 'Phường Lộc Thọ',
      streetName: 'Trần Phú',
      roadSegment: 'Từ cầu Trần Phú đến Hoàng Diệu',
      latitude: 12.2388,
      longitude: 109.1967,
    },
  ];

  // 2A. Strict Nominatim geocoding: NEVER infers from local anchors/dataset records and NEVER mixes legacy into current address queries
  const capturedCurrentQueries: string[] = [];
  const geocodeCurrentStrict = await geocodeManualAddressInKhanhHoa(
    {
      streetName: 'Lê Duẩn',
      wardCommune: 'Thị trấn Tô Hạp',
      districtCity: 'Huyện Khánh Sơn',
      currentAdminUnit: 'Xã Khánh Sơn',
    },
    {
      verifiedAnchors: sampleGeocoderAnchors,
      datasetRecords: sampleGeocoderDatasetRecords,
      nominatimSearchFn: async (q) => {
        capturedCurrentQueries.push(q);
        return {
          ok: true,
          errorMessage: null,
          fromCache: false,
          candidates: [
            {
              id: 'nom_ks_leduan_1',
              lat: 12.006,
              lng: 108.9413,
              label: q,
              detail: 'Xã Khánh Sơn, Tỉnh Khánh Hòa',
              source: 'nominatim_poi',
              confidence: 'high',
            },
          ],
        };
      },
    }
  );

  // 2B. Resolve legacy address strictly from user-entered legacy fields when currentAdminUnit is empty
  const capturedLegacyQueries: string[] = [];
  const geocodeFromNominatim = await geocodeManualAddressInKhanhHoa(
    {
      streetName: 'Thái Nguyên',
      wardCommune: 'Phường Phước Tân',
      districtCity: 'Thành phố Nha Trang',
      currentAdminUnit: '',
    },
    {
      verifiedAnchors: sampleGeocoderAnchors,
      datasetRecords: sampleGeocoderDatasetRecords,
      nominatimSearchFn: async (q) => {
        capturedLegacyQueries.push(q);
        return {
          ok: true,
          errorMessage: null,
          fromCache: false,
          candidates: [
            {
              id: 'nom_nt_thainguyen_1',
              lat: 12.24512,
              lng: 109.19123,
              label:
                'Đường Thái Nguyên, Phường Phước Tân, Thành phố Nha Trang, Tỉnh Khánh Hòa, Việt Nam',
              detail: 'Phường Phước Tân, Thành phố Nha Trang, Tỉnh Khánh Hòa',
              source: 'nominatim_poi',
              confidence: 'medium',
            },
          ],
        };
      },
    }
  );

  // 2C. Not found -> must NEVER fabricate coordinates
  const geocodeNotFound = await geocodeManualAddressInKhanhHoa(
    {
      streetName: 'Đường Không Tồn Tại XYZ 9999',
      wardCommune: 'Phường Lộc Thọ',
      districtCity: 'Thành phố Nha Trang',
    },
    {
      verifiedAnchors: [],
      datasetRecords: [],
      nominatimSearchFn: async () => ({
        ok: true,
        errorMessage: null,
        fromCache: false,
        candidates: [],
      }),
    }
  );

  // 2D. Pre-aborted signal (race-condition cancellation when user types new address)
  const preAbortedController = new AbortController();
  preAbortedController.abort();
  const geocodeAborted = await geocodeManualAddressInKhanhHoa(
    {
      streetName: 'Trần Phú',
      districtCity: 'Thành phố Nha Trang',
    },
    {
      signal: preAbortedController.signal,
    }
  );

  const geocodeQueriesCurrentOnly = buildManualAddressGeocodeQueries({
    currentAdminUnit: 'Xã Khánh Sơn',
    streetName: 'Lê Duẩn',
    wardCommune: 'Thị trấn Tô Hạp',
    districtCity: 'Huyện Khánh Sơn',
  });
  const geocodeQueriesLegacyOnly = buildManualAddressGeocodeQueries({
    currentAdminUnit: '',
    streetName: 'Thái Nguyên',
    wardCommune: 'Phường Phước Tân',
    districtCity: 'Thành phố Nha Trang',
  });
  const manualAddressKeyStable =
    buildManualAddressKey({
      streetName: 'Lê Duẩn',
      wardCommune: 'Thị trấn Tô Hạp',
      districtCity: 'Huyện Khánh Sơn',
    }) ===
    buildManualAddressKey({
      streetName: '  Lê Duẩn ',
      wardCommune: 'Thị trấn Tô Hạp',
      districtCity: 'Huyện Khánh Sơn',
    });

  assert(
    geocodeCurrentStrict.status === 'resolved' &&
      geocodeCurrentStrict.provider === 'nominatim_osm' &&
      capturedCurrentQueries.length === 1 &&
      capturedCurrentQueries[0] === 'Lê Duẩn, Xã Khánh Sơn, Tỉnh Khánh Hòa' &&
      geocodeQueriesCurrentOnly.every(
        (q) => !q.includes('Thị trấn Tô Hạp') && !q.includes('Huyện Khánh Sơn')
      ) &&
      geocodeFromNominatim.status === 'resolved' &&
      geocodeFromNominatim.provider === 'nominatim_osm' &&
      capturedLegacyQueries[0] === 'Thái Nguyên, Phường Phước Tân, Thành phố Nha Trang, Tỉnh Khánh Hòa' &&
      geocodeQueriesLegacyOnly.every((q) => q.includes('Phường Phước Tân') && q.includes('Thành phố Nha Trang')) &&
      geocodeFromNominatim.latitude === 12.24512 &&
      geocodeFromNominatim.longitude === 109.19123 &&
      geocodeNotFound.status === 'not_found' &&
      geocodeNotFound.latitude === null &&
      geocodeNotFound.longitude === null &&
      geocodeAborted.status === 'error' &&
      geocodeAborted.latitude === null &&
      geocodeAborted.longitude === null &&
      manualAddressKeyStable,
    '2.2.8-2 Nhập địa chỉ thủ công -> Geocoding & Bản đồ: chỉ dùng đúng tên đường & xã/phường người dùng nhập gửi OSM Nominatim (không suy diễn từ anchor/dataset, không trộn địa chỉ cũ vào địa chỉ mới), không tạo tọa độ giả và hủy request cũ bằng AbortController'
  );


  // 2.2.8-T3 (Updated by Gate 2.2.9 — Task 2): Legacy Address Auto-Fill Strictly Disabled
  const autoFillKhanhSonWithStreet = resolveLegacyAutoFillFromCurrentUnit({
    currentAdminUnit: 'Xã Khánh Sơn',
    existingLegacyDistrict: '',
    existingLegacyWard: '',
    userConfirmedLegacyDistrict: false,
    userConfirmedLegacyWard: false,
    streetName: 'Lê Duẩn',
    datasetRecords: [
      {
        districtCity: 'Huyện Khánh Sơn',
        wardCommune: 'Thị trấn Tô Hạp',
        streetName: 'Lê Duẩn',
      },
    ],
  });

  const autoFillNhaTrangWithHint = resolveLegacyAutoFillFromCurrentUnit({
    currentAdminUnit: 'Phường Nha Trang',
    existingLegacyDistrict: '',
    existingLegacyWard: '',
    userConfirmedLegacyDistrict: false,
    userConfirmedLegacyWard: false,
    hintLegacyWard: 'Phường Lộc Thọ',
  });

  const autoFillRespectsUserConfirmed = resolveLegacyAutoFillFromCurrentUnit({
    currentAdminUnit: 'Xã Khánh Sơn',
    existingLegacyDistrict: 'Thành phố Cam Ranh',
    existingLegacyWard: 'Phường Cam Nghĩa',
    userConfirmedLegacyDistrict: true,
    userConfirmedLegacyWard: true,
    hintLegacyWard: 'Thị trấn Tô Hạp',
  });

  assert(
    autoFillKhanhSonWithStreet.nextDistrictCity === '' &&
      autoFillKhanhSonWithStreet.nextWardCommune === '' &&
      !autoFillKhanhSonWithStreet.autoFilledDistrict &&
      !autoFillKhanhSonWithStreet.autoFilledWard &&
      autoFillNhaTrangWithHint.nextDistrictCity === '' &&
      autoFillNhaTrangWithHint.nextWardCommune === '' &&
      !autoFillNhaTrangWithHint.autoFilledDistrict &&
      !autoFillNhaTrangWithHint.autoFilledWard &&
      autoFillRespectsUserConfirmed.nextDistrictCity === 'Thành phố Cam Ranh' &&
      autoFillRespectsUserConfirmed.nextWardCommune === 'Phường Cam Nghĩa' &&
      !autoFillRespectsUserConfirmed.autoFilledDistrict &&
      !autoFillRespectsUserConfirmed.autoFilledWard,
    '2.2.9-T2 Không tự động điền địa chỉ cũ từ địa chỉ hiện hành, tên đường, OCR hoặc reverse geocoding; giữ nguyên giá trị nếu người dùng tự nhập'
  );

  // 2.2.8-T5, T6, T7: Admin UI Simplification, Version Scroll Container, & Short Locality Names
  const dataMgmtSrc228 = fs.readFileSync(
    new URL('../src/components/modules/DataManagementModule.tsx', import.meta.url),
    'utf8'
  );

  // Task 5.1: No canonicalDistrict subtitle inside Step 1 region selector buttons
  const hasNoCanonicalDistrictSubtitle = !dataMgmtSrc228.includes('{region.canonicalDistrict}');
  // Task 5.3: Tab renamed from "Nhập lẻ / Thị trường & Hệ số K" to "Giá thị trường"
  const hasMarketPriceTabName =
    !dataMgmtSrc228.includes('Nhập lẻ / Thị trường') &&
    dataMgmtSrc228.includes('Giá thị trường');
  // Task 5.2 & 5.4: Single dataset tab no longer renders 4 dataset buttons, version metadata form, or file upload picker
  const hasNoSingleDatasetFormInMarketTab =
    !dataMgmtSrc228.includes('id="adm-ver-label"') &&
    !dataMgmtSrc228.includes('id="adm-source-doc"') &&
    !dataMgmtSrc228.includes('Chọn tệp để kiểm lỗi') &&
    dataMgmtSrc228.includes('id="adm-market-source-url"') &&
    dataMgmtSrc228.includes('Lưu đường dẫn nguồn');

  assert(
    hasNoCanonicalDistrictSubtitle &&
      hasMarketPriceTabName &&
      hasNoSingleDatasetFormInMarketTab,
    '2.2.8-5 Đơn giản hóa giao diện Nhập dữ liệu: bỏ chú thích loại địa danh dưới 8 địa bàn, đổi tên tab thành "Giá thị trường", bỏ nút Nhà nước/ECOVIS/Hệ số K và bỏ form tạo phiên bản/tải tệp khỏi tab Giá thị trường nhưng giữ nguyên cấu hình URL nguồn thị trường và Nhập Excel theo địa bàn'
  );

  // Task 6: Dedicated scrollable container for "Phiên bản" matching "Nhật ký cập nhật"
  const hasVersionScrollContainer =
    dataMgmtSrc228.includes(
      'className="space-y-4 max-h-[420px] sm:max-h-[480px] lg:max-h-[540px] overflow-y-auto pr-1.5"'
    ) &&
    !dataMgmtSrc228.includes('scrollbar-none') &&
    !dataMgmtSrc228.includes('no-scrollbar');

  assert(
    hasVersionScrollContainer,
    '2.2.8-6 Mục "Phiên bản" có vùng cuộn riêng (max-h responsive + overflow-y-auto), giữ cố định tiêu đề bên ngoài và không ẩn thanh cuộn trên desktop'
  );

  // Task 7: Short locality names in "Phiên bản" and "Nhật ký cập nhật" (UI display only)
  const shortLocalityChecks =
    formatShortLocalityLabel('Xã Cam Lâm') === 'Cam Lâm' &&
    formatShortLocalityLabel('Huyện Cam Lâm') === 'Cam Lâm' &&
    formatShortLocalityLabel('Thành phố Nha Trang') === 'Nha Trang' &&
    formatShortLocalityLabel('Thành phố Cam Ranh') === 'Cam Ranh' &&
    formatShortLocalityLabel('Huyện Diên Khánh') === 'Diên Khánh' &&
    formatShortLocalityLabel('Huyện Khánh Sơn') === 'Khánh Sơn' &&
    formatShortLocalityLabel('Huyện Vạn Ninh') === 'Vạn Ninh' &&
    formatShortLocalityLabel('Thị xã Ninh Hòa') === 'Ninh Hòa' &&
    formatShortLocalityLabel('Huyện Khánh Vĩnh') === 'Khánh Vĩnh' &&
    formatShortLocalityLabel('Toàn tỉnh Khánh Hòa') === 'Toàn tỉnh Khánh Hòa' &&
    formatShortLocalityText(
      'Khôi phục phiên bản theo địa bàn Huyện Khánh Sơn (giữ nguyên Thành phố Nha Trang, Xã Cam Lâm, Thị xã Ninh Hòa)'
    ) ===
      'Khôi phục phiên bản theo địa bàn Khánh Sơn (giữ nguyên Nha Trang, Cam Lâm, Ninh Hòa)';

  assert(
    shortLocalityChecks &&
      dataMgmtSrc228.includes('formatShortLocalityLabel(metaDetails.regionLabel)') &&
      dataMgmtSrc228.includes('formatShortLocalityText(evt.reason)'),
    '2.2.8-7 Rút gọn tên địa danh hiển thị trong "Phiên bản" và "Nhật ký cập nhật" (bỏ tiền tố Xã/Huyện/Thành phố/Thị xã trên UI mà không sửa dữ liệu gốc Firestore hay khóa ActiveMap)'
  );

  // ===========================================================================
  // 22. GATE 2.2.9 — CURRENT ADDRESS PRIORITY, REMOVE LEGACY AUTO-FILL & GOOGLE MAPS REFERENCE LINK
  // ===========================================================================
  console.log(
    '\n22. Gate 2.2.9 — Current Address Priority, Remove Legacy Auto-Fill & Google Maps Reference Link (Tests 1–11):'
  );

  const quickLookupSrc229 = fs.readFileSync(
    new URL('../src/components/modules/QuickLookupModule.tsx', import.meta.url),
    'utf8'
  );
  const parcelCardSrc229 = fs.readFileSync(
    new URL('../src/components/modules/ParcelMapAndSegmentCard.tsx', import.meta.url),
    'utf8'
  );
  const osmMapSrc229 = fs.readFileSync(
    new URL('../src/components/ui/OsmInteractiveMap.tsx', import.meta.url),
    'utf8'
  );

  // TEST 1: Current Address Only (Post-01/07/2025 unit + street name, legacy fields left empty)
  const test1Queries = buildManualAddressGeocodeQueries({
    currentAdminUnit: 'Phường Nha Trang',
    streetName: 'Trần Phú',
    districtCity: '',
    wardCommune: '',
  });
  const test1Geocode = await geocodeManualAddressInKhanhHoa(
    {
      currentAdminUnit: 'Phường Nha Trang',
      streetName: 'Trần Phú',
      districtCity: '',
      wardCommune: '',
    },
    {
      verifiedAnchors: [],
      datasetRecords: [],
      nominatimSearchFn: async (q) => ({
        ok: true,
        errorMessage: null,
        fromCache: false,
        candidates: [
          {
            id: 'nom_test1',
            lat: 12.2388,
            lng: 109.1967,
            label: q,
            detail: 'Phường Nha Trang, Tỉnh Khánh Hòa',
            source: 'nominatim_poi',
            confidence: 'high',
          },
        ],
      }),
    }
  );
  const test1Lookup = runUnifiedLandPriceLookup({
    query: {
      latitude: test1Geocode.latitude,
      longitude: test1Geocode.longitude,
      currentAdminUnit: 'Phường Nha Trang',
      districtCity: '',
      wardCommune: '',
      streetName: 'Trần Phú',
      radiusMeters: 1000,
    },
    stateRecords: [
      {
        id: 'st-nt-tp-1',
        recordCode: 'ST-NT-TP-1',
        legalDocumentName: 'NQ 15/2025/NQ-HĐND',
        districtCity: 'Thành phố Nha Trang',
        wardCommune: 'Phường Lộc Thọ',
        streetName: 'Trần Phú',
        roadSegment: 'Từ Cầu Trần Phú đến Hoàng Diệu',
        startPoint: 'Cầu Trần Phú',
        endPoint: 'Hoàng Diệu',
        landType: 'Đất ở tại đô thị (ODT)',
        position: 'Vị trí 1',
        unitPrice: 75_600_000,
        unit: 'đ/m²',
        sourcePageOrAppendix: 'Phụ lục',
        effectiveDate: '2025-01-01',
        importedAt: '2025-01-01',
        versionId: 'v1',
      },
    ],
    ecovisRecords: [],
    marketListings: [],
  });
  assert(
    test1Queries[0] === 'Trần Phú, Phường Nha Trang, Tỉnh Khánh Hòa' &&
      !test1Queries.some((q) => q.includes('Thành phố Nha Trang') || q.includes('Phường Lộc Thọ')) &&
      test1Geocode.status === 'resolved' &&
      test1Geocode.latitude === 12.2388 &&
      test1Lookup.statePrice.exactMatches.length === 1 &&
      test1Lookup.statePrice.exactMatches[0].record.id === 'st-nt-tp-1',
    '2.2.9-Test 1 Current Address Only: geocodes directly by current unit + street without converting to legacy district/ward, updates OSM coordinates, and looks up matching price records while legacy fields remain empty'
  );

  // TEST 2: Clear Legacy Address (User clears legacy fields -> stay empty, never auto-restore)
  const handleDistrictBlock =
    quickLookupSrc229.split('const handleDistrictChange')[1]?.split('const handleWardChange')[0] || '';
  const handleWardBlock =
    quickLookupSrc229.split('const handleWardChange')[1]?.split('const handleStreetChange')[0] || '';
  const handleCurrentBlock =
    quickLookupSrc229.split('const handleCurrentUnitChange')[1]?.split('const handleDistrictChange')[0] || '';
  const handleStreetBlock =
    quickLookupSrc229.split('const handleStreetChange')[1]?.split('const parsedLat')[0] || '';
  const applyReconciledBlock =
    quickLookupSrc229.split('const applyReconciledLocationToForm')[1]?.split('const runReverseGeocode')[0] || '';
  const handleSelectSegBlock =
    quickLookupSrc229.split('const handleSelectRoadSegment')[1]?.split('const lookupResult')[0] || '';

  assert(
    !handleCurrentBlock.includes('setDistrictCity') &&
      !handleCurrentBlock.includes('setWardCommune') &&
      !handleStreetBlock.includes('setDistrictCity') &&
      !handleStreetBlock.includes('setWardCommune') &&
      !handleWardBlock.includes('setDistrictCity') &&
      !applyReconciledBlock.includes('setDistrictCity') &&
      !applyReconciledBlock.includes('setWardCommune') &&
      !handleSelectSegBlock.includes('setDistrictCity') &&
      !handleSelectSegBlock.includes('setWardCommune') &&
      handleDistrictBlock.includes('setDistrictCity(nextDistrict)'),
    '2.2.9-Test 2 Clear Legacy Address: clearing legacy address fields keeps them empty and no handler (currentUnit, street, OCR, reverseGeocode, segment selection) ever auto-restores legacy fields'
  );

  // TEST 3: Change Current Address Repeatedly (Address A -> Address B -> legacy fields remain empty, marker updates to B)
  const geocodeAddrA = await geocodeManualAddressInKhanhHoa(
    {
      currentAdminUnit: 'Xã Khánh Sơn',
      streetName: 'Lê Duẩn',
      districtCity: '',
      wardCommune: '',
    },
    {
      nominatimSearchFn: async (q) => ({
        ok: true,
        errorMessage: null,
        fromCache: false,
        candidates: [
          {
            id: 'nom_addr_a',
            lat: 12.006,
            lng: 108.9413,
            label: q,
            detail: 'Xã Khánh Sơn, Tỉnh Khánh Hòa',
            source: 'nominatim_poi',
            confidence: 'high',
          },
        ],
      }),
    }
  );
  const geocodeAddrB = await geocodeManualAddressInKhanhHoa(
    {
      currentAdminUnit: 'Phường Nha Trang',
      streetName: 'Trần Phú',
      districtCity: '',
      wardCommune: '',
    },
    {
      nominatimSearchFn: async (q) => ({
        ok: true,
        errorMessage: null,
        fromCache: false,
        candidates: [
          {
            id: 'nom_addr_b',
            lat: 12.2388,
            lng: 109.1967,
            label: q,
            detail: 'Phường Nha Trang, Tỉnh Khánh Hòa',
            source: 'nominatim_poi',
            confidence: 'high',
          },
        ],
      }),
    }
  );
  const keyA = buildManualAddressKey({
    currentAdminUnit: 'Xã Khánh Sơn',
    streetName: 'Lê Duẩn',
  });
  const keyB = buildManualAddressKey({
    currentAdminUnit: 'Phường Nha Trang',
    streetName: 'Trần Phú',
  });
  assert(
    keyA !== keyB &&
      geocodeAddrA.status === 'resolved' &&
      geocodeAddrB.status === 'resolved' &&
      geocodeAddrA.queryUsed === 'Lê Duẩn, Xã Khánh Sơn, Tỉnh Khánh Hòa' &&
      geocodeAddrB.queryUsed === 'Trần Phú, Phường Nha Trang, Tỉnh Khánh Hòa' &&
      geocodeAddrA.latitude !== geocodeAddrB.latitude &&
      geocodeAddrB.latitude === 12.2388 &&
      geocodeAddrB.longitude === 109.1967,
    '2.2.9-Test 3 Change Current Address Repeatedly: changing from Current Address A to Current Address B invalidates Address A key and updates coordinates to Address B strictly via user-entered address with zero legacy field auto-fill'
  );

  // TEST 4: Street Name Exists in Multiple Areas (Must NOT match wrong locality or auto-fill legacy locality)
  const multiAreaStateRecords: StateLandPriceRecord[] = [
    {
      id: 'st-ks-ld',
      recordCode: 'ST-KS-LD',
      legalDocumentName: 'NQ 15/2025/NQ-HĐND',
      districtCity: 'Huyện Khánh Sơn',
      wardCommune: 'Thị trấn Tô Hạp',
      streetName: 'Lê Duẩn',
      roadSegment: 'Từ Cầu Tô Hạp đến Ngô Quyền',
      startPoint: 'Cầu Tô Hạp',
      endPoint: 'Ngô Quyền',
      landType: 'Đất ở tại đô thị (ODT)',
      position: 'Vị trí 1',
      unitPrice: 7_200_000,
      unit: 'đ/m²',
      sourcePageOrAppendix: 'PL',
      effectiveDate: '2025-01-01',
      importedAt: '2025-01-01',
      versionId: 'v1',
    },
    {
      id: 'st-cr-ld',
      recordCode: 'ST-CR-LD',
      legalDocumentName: 'NQ 15/2025/NQ-HĐND',
      districtCity: 'Thành phố Cam Ranh',
      wardCommune: 'Phường Cam Phú',
      streetName: 'Lê Duẩn',
      roadSegment: 'Đoạn qua Phường Cam Phú',
      startPoint: 'Đầu tuyến',
      endPoint: 'Cuối tuyến',
      landType: 'Đất ở tại đô thị (ODT)',
      position: 'Vị trí 1',
      unitPrice: 16_500_000,
      unit: 'đ/m²',
      sourcePageOrAppendix: 'PL',
      effectiveDate: '2025-01-01',
      importedAt: '2025-01-01',
      versionId: 'v1',
    },
  ];

  const lookupCamRanhLeDuan = runUnifiedLandPriceLookup({
    query: {
      latitude: null,
      longitude: null,
      currentAdminUnit: 'Phường Cam Ranh',
      districtCity: '',
      wardCommune: '',
      streetName: 'Lê Duẩn',
      radiusMeters: 1000,
    },
    stateRecords: multiAreaStateRecords,
    ecovisRecords: [],
    marketListings: [],
  });
  const geocodeCamRanhDoesNotPickKhanhSonAnchor = await geocodeManualAddressInKhanhHoa(
    {
      currentAdminUnit: 'Phường Cam Ranh',
      streetName: 'Lê Duẩn',
      districtCity: '',
      wardCommune: '',
    },
    {
      verifiedAnchors: sampleGeocoderAnchors, // Anchor belongs to Khánh Sơn!
      datasetRecords: [],
      nominatimSearchFn: async () => ({
        ok: true,
        errorMessage: null,
        fromCache: false,
        candidates: [
          {
            id: 'nom_cr_ld',
            lat: 11.9214,
            lng: 109.1592,
            label: 'Đường Lê Duẩn, Phường Cam Ranh, Tỉnh Khánh Hòa',
            detail: 'Phường Cam Ranh, Tỉnh Khánh Hòa',
            source: 'nominatim_poi',
            confidence: 'high',
          },
        ],
      }),
    }
  );
  assert(
    lookupCamRanhLeDuan.statePrice.exactMatches.length === 1 &&
      lookupCamRanhLeDuan.statePrice.exactMatches[0].record.id === 'st-cr-ld' &&
      geocodeCamRanhDoesNotPickKhanhSonAnchor.provider === 'nominatim_osm' &&
      geocodeCamRanhDoesNotPickKhanhSonAnchor.latitude === 11.9214,
    '2.2.9-Test 4 Street Name Exists in Multiple Areas: selecting Phường Cam Ranh + Lê Duẩn strictly rejects Khánh Sơn anchor/records and only matches Phường Cam Ranh'
  );

  // TEST 5: Current Address Not Found in OSM (No fake marker, no Google Maps link, no legacy fallback)
  const test5NotFound = await geocodeManualAddressInKhanhHoa(
    {
      currentAdminUnit: 'Xã Cam Lâm',
      streetName: 'Đường Chưa Có Trên Bản Đồ 2026',
      districtCity: '',
      wardCommune: '',
    },
    {
      verifiedAnchors: sampleGeocoderAnchors,
      datasetRecords: sampleGeocoderDatasetRecords,
      nominatimSearchFn: async () => ({
        ok: true,
        errorMessage: null,
        fromCache: false,
        candidates: [],
      }),
    }
  );
  const test5GoogleMapsUrl = buildGoogleMapsLocationCheckUrl(
    test5NotFound.latitude,
    test5NotFound.longitude
  );
  assert(
    test5NotFound.status === 'not_found' &&
      test5NotFound.latitude === null &&
      test5NotFound.longitude === null &&
      test5GoogleMapsUrl === null,
    '2.2.9-Test 5 Current Address Not Found in OSM: returns null coordinates, hides Google Maps link, and never falls back to legacy address'
  );

  // TEST 6: Current Address Not Matched to Price Dataset (No wrong-area price returned)
  const lookupUnmatchedCurrentArea = runUnifiedLandPriceLookup({
    query: {
      latitude: null,
      longitude: null,
      currentAdminUnit: 'Phường Phan Rang',
      districtCity: '',
      wardCommune: '',
      streetName: 'Lê Duẩn',
      radiusMeters: 1000,
    },
    stateRecords: multiAreaStateRecords,
    ecovisRecords: [],
    marketListings: [],
  });
  const lookupBareStreetWithoutScope = runUnifiedLandPriceLookup({
    query: {
      latitude: null,
      longitude: null,
      currentAdminUnit: '',
      districtCity: '',
      wardCommune: '',
      streetName: 'Lê Duẩn',
      radiusMeters: 1000,
    },
    stateRecords: multiAreaStateRecords,
    ecovisRecords: [],
    marketListings: [],
  });
  assert(
    lookupUnmatchedCurrentArea.statePrice.exactMatches.length === 0 &&
      lookupUnmatchedCurrentArea.statePrice.nearbyMatches.length === 0 &&
      lookupBareStreetWithoutScope.statePrice.exactMatches.length === 0,
    '2.2.9-Test 6 Current Address Not Matched to Price Dataset: returns 0 matches and never pulls prices from another locality with the same street name'
  );

  // TEST 7: Google Maps Check Link with Valid Coordinates
  const test7Url = buildGoogleMapsLocationCheckUrl(12.2388, 109.1967);
  assert(
    test7Url === 'https://www.google.com/maps/search/?api=1&query=12.2388,109.1967' &&
      parcelCardSrc229.includes('Kiểm tra vị trí trên Google Maps') &&
      parcelCardSrc229.includes('target="_blank"') &&
      parcelCardSrc229.includes('rel="noopener noreferrer"') &&
      osmMapSrc229.includes('buildGoogleMapsLocationCheckUrl'),
    '2.2.9-Test 7 Google Maps Check Link with Valid Coordinates: renders external link https://www.google.com/maps/search/?api=1&query={lat},{lng} with target="_blank" rel="noopener noreferrer"'
  );

  // TEST 8: Google Maps Check Link Without Coordinates
  assert(
    buildGoogleMapsLocationCheckUrl(null, null) === null &&
      buildGoogleMapsLocationCheckUrl(undefined, undefined) === null &&
      buildGoogleMapsLocationCheckUrl(0, 0) === null &&
      buildGoogleMapsLocationCheckUrl(Number.NaN, 109.19) === null &&
      buildGoogleMapsLocationCheckUrl(95, 109.19) === null,
    '2.2.9-Test 8 Google Maps Check Link Without Coordinates: returns null so link is not rendered when coordinates are missing or invalid'
  );

  // TEST 9: Photo EXIF / OCR Regression (Photo upload & OCR never auto-fill legacy address fields)
  assert(
    !applyReconciledBlock.includes('setDistrictCity') &&
      !applyReconciledBlock.includes('setWardCommune') &&
      applyReconciledBlock.includes('setCurrentAdminUnit') &&
      quickLookupSrc229.includes('extractValidatedExifGps'),
    '2.2.9-Test 9 Photo EXIF / OCR Regression: photo EXIF GPS and OCR populate coordinates / current unit / street without auto-filling legacy address fields'
  );

  // TEST 10: Manual Coordinates Regression (Manual lat/lng works with OSM map and Google Maps check link without auto-filling legacy address)
  const handleManualCoordBlock =
    quickLookupSrc229.split('const handleManualCoordEdit')[1]?.split('const handleSelectRoadSegment')[0] || '';
  const manualCoordCheck = validateCoordinateForKhanhHoa(11.56789, 108.98765);
  const manualCoordGmapsUrl = buildGoogleMapsLocationCheckUrl(11.56789, 108.98765);
  assert(
    !handleManualCoordBlock.includes('setDistrictCity') &&
      !handleManualCoordBlock.includes('setWardCommune') &&
      manualCoordCheck.inKhanhHoa === true &&
      manualCoordGmapsUrl === 'https://www.google.com/maps/search/?api=1&query=11.56789,108.98765',
    '2.2.9-Test 10 Manual Coordinates Regression: manual LAT/LON updates OSM map and Google Maps check link across full current Khánh Hòa bounds without auto-filling legacy address fields'
  );

  // TEST 11: Rapid Input / Stale Request Protection
  const abortCtrl11 = new AbortController();
  const stalePromise = geocodeManualAddressInKhanhHoa(
    {
      currentAdminUnit: 'Xã Khánh Sơn',
      streetName: 'Lê Duẩn',
    },
    {
      signal: abortCtrl11.signal,
      nominatimSearchFn: async (_q, opts) =>
        new Promise((resolve) => {
          opts?.signal?.addEventListener('abort', () => {
            resolve({
              ok: false,
              errorType: 'timeout',
              errorMessage: 'Yêu cầu đã bị hủy.',
              fromCache: false,
              candidates: [],
            });
          });

        }),
    }
  );
  abortCtrl11.abort();
  const staleResult = await stalePromise;

  assert(
    staleResult.status === 'error' &&
      staleResult.latitude === null &&
      staleResult.longitude === null &&
      quickLookupSrc229.includes('manualGeocodeAbortRef.current?.abort()') &&
      quickLookupSrc229.includes('manualGeocodeReqIdRef.current') &&
      quickLookupSrc229.includes('manualGeocodeState.addressKey === currentManualAddressKey'),
    '2.2.9-Test 11 Rapid Input / Stale Request Protection: aborts in-flight geocode request on input change and guards state against stale addressKey'
  );

  // TEST 12: 5 Requested UI & Strict Geocoding Refinements
  const closeManualCount = (quickLookupSrc229.match(/Đóng nhập thủ công/g) ?? []).length;
  const legacyOnlyWardQueries = buildManualAddressGeocodeQueries({
    wardCommune: 'Thị trấn Tô Hạp',
    streetName: 'Lê Duẩn',
  });
  const legacyOnlyDistrictQueries = buildManualAddressGeocodeQueries({
    districtCity: 'Huyện Diên Khánh',
  });
  assert(
    closeManualCount === 1 &&
      !parcelCardSrc229.includes('Tìm kiếm giá thị trường trên web') &&
      LAND_POSITION_EXPLANATION.title === 'Giải thích vị trí đất' &&
      !parcelCardSrc229.includes('Thuyết minh nguyên tắc xác định vị trí đất') &&
      quickLookupSrc229.includes('const [showLegacyAddressInputs, setShowLegacyAddressInputs] = useState(false);') &&
      quickLookupSrc229.includes('aria-controls="lookup-legacy-address-panel"') &&
      quickLookupSrc229.includes('Nhập địa chỉ cũ (trước 01/07/2025)') &&
      legacyOnlyWardQueries[0] === 'Lê Duẩn, Thị trấn Tô Hạp, Tỉnh Khánh Hòa' &&
      legacyOnlyDistrictQueries[0] === 'Huyện Diên Khánh, Tỉnh Khánh Hòa',
    '2.2.9-Test 12 UI & Strict Geocoding Refinements: bỏ nút Đóng nhập thủ công dư cạnh Định vị bản đồ, bỏ Tìm kiếm giá thị trường trên web, đổi thành Giải thích vị trí đất, ẩn mặc định khung địa chỉ cũ dưới nút mũi tên xổ xuống và chỉ geocode đúng nội dung người dùng nhập'
  );

  // TEST 13: 4 New Refinements (Skip OCR on no-overlay photos, UI text cleanups, strictly GPS/manual route & ward, automatic Google land price search with links)
  // 13.1 Skip OCR when photo has no text overlay (default camera app photo)
  const plainCameraSig = detectOverlayAppSignature({
    cameraModel: 'Apple iPhone 15 Pro',
    software: '17.4.1',
    fileName: 'IMG_1234.JPG',
  });
  const overlayCameraSig = detectOverlayAppSignature({
    software: 'GPS Map Camera',
    fileName: 'GPSMapCamera_2026.jpg',
  });
  // Synthetic 240x180 natural gradient image without any text overlay
  const naturalRgba = new Uint8ClampedArray(240 * 180 * 4);
  for (let y = 0; y < 180; y += 1) {
    for (let x = 0; x < 240; x += 1) {
      const idx = (y * 240 + x) * 4;
      const lum = Math.min(255, Math.floor((y / 180) * 140 + (x / 240) * 60));
      naturalRgba[idx] = lum;
      naturalRgba[idx + 1] = lum;
      naturalRgba[idx + 2] = lum;
      naturalRgba[idx + 3] = 255;
    }
  }
  const naturalVisualCheck = detectVisualTextOverlayInRgba(naturalRgba, 240, 180);

  // Synthetic 240x180 image with a dark bottom banner and white digital text glyph strokes
  const overlayRgba = new Uint8ClampedArray(naturalRgba);
  for (let y = 130; y < 175; y += 1) {
    for (let x = 10; x < 230; x += 1) {
      const idx = (y * 240 + x) * 4;
      const isTextRow = (y >= 138 && y <= 146) || (y >= 154 && y <= 162);
      const isGlyphStroke = isTextRow && x >= 24 && x <= 210 && x % 4 < 2;
      const val = isGlyphStroke ? 250 : 20;
      overlayRgba[idx] = val;
      overlayRgba[idx + 1] = val;
      overlayRgba[idx + 2] = val;
      overlayRgba[idx + 3] = 255;
    }
  }
  const overlayVisualCheck = detectVisualTextOverlayInRgba(overlayRgba, 240, 180);
  const meaninglessNoiseOcr = parseImageOcrText('w m v x 1 9 .. // == ~~~');
  assert(
    plainCameraSig === 'default_camera' &&
      overlayCameraSig === 'overlay_app' &&
      naturalVisualCheck.hasTextOverlay === false &&
      overlayVisualCheck.hasTextOverlay === true &&
      hasMeaningfulOcrOverlayText('w m v x 1 9 .. // == ~~~', meaninglessNoiseOcr) === false &&
      quickLookupSrc229.includes('setOcrRunning(false);') &&
      quickLookupSrc229.includes('if (ocrOutcome.skippedNoOverlay)'),
    '2.2.9-Test 13.1 Skip OCR on plain camera photos without text overlay: detects default camera & no visual text overlay, skips OCR and avoids meaningless OCR noise'
  );

  // 13.2 Exact 3 UI text cleanups in ParcelMapAndSegmentCard.tsx
  assert(
    !parcelCardSrc229.includes('Đang chọn "Tất cả loại đất"') &&
      !parcelCardSrc229.includes('Đoạn đường người dùng đã chọn') &&
      parcelCardSrc229.includes('Đoạn đường đã chọn: ') &&
      !parcelCardSrc229.includes('Định vị từ địa chỉ nhập thủ công (OpenStreetMap)') &&
      parcelCardSrc229.includes("return 'Định vị từ địa chỉ nhập thủ công';"),
    '2.2.9-Test 13.2 UI Text Cleanups: bỏ dòng Đang chọn "Tất cả loại đất - ...", đổi thành "Đoạn đường đã chọn", và bỏ "(OpenStreetMap)" sau Định vị từ địa chỉ nhập thủ công'
  );

  // 13.3 "Tuyến đường & Địa bàn" only shows street & ward/commune from GPS or manual input
  const gpsRecognizedRouteAndWard = resolveRecognizedOrManualRouteAndWard({
    coordSource: 'exif',
    streetName: '',
    currentUnitName: '',
    wardCommune: '',
    ocrStreetName: null,
    ocrWardCommune: null,
    gpsStreetName: 'Đường Lê Duẩn',
    gpsWardCommune: 'Xã Khánh Sơn',
  });
  const manualRouteAndWard = resolveRecognizedOrManualRouteAndWard({
    coordSource: 'manual_address',
    streetName: 'Đường Trần Phú',
    currentUnitName: 'Phường Nha Trang',
    wardCommune: 'Phường Lộc Thọ',
    ocrStreetName: 'Đường Khác',
    ocrWardCommune: 'Xã Khác',
    gpsStreetName: 'Đường GPS Khác',
    gpsWardCommune: 'Xã GPS Khác',
  });
  assert(
    gpsRecognizedRouteAndWard.streetLabel === 'Đường Lê Duẩn' &&
      gpsRecognizedRouteAndWard.wardLabel === 'Xã Khánh Sơn' &&
      manualRouteAndWard.streetLabel === 'Đường Trần Phú' &&
      manualRouteAndWard.wardLabel === 'Phường Nha Trang' &&
      !parcelCardSrc229.includes('{segment.canonicalStreet} — {segment.canonicalWard}, {segment.canonicalDistrict}'),
    '2.2.9-Test 13.3 Tuyến đường & Địa bàn: chỉ hiển thị tên đường, xã/phường ghi nhận từ GPS hoặc từ nhập thủ công, không hiển thị địa bàn cố định từ dataset'
  );

  // 13.4 Automatic Google land price search with extracted prices and detail links
  const googleQueryOcrGps = buildGoogleLandPriceSearchQuery({
    sourceType: 'ocr_gps',
    streetName: 'Đường Lê Duẩn',
    wardOrUnitName: 'Xã Khánh Sơn',
    latitude: 12.00586,
    longitude: 108.940467,
  });
  const mockedGoogleSearchResponse = await searchGoogleLandPricesByLocation(
    {
      sourceType: 'manual',
      streetName: 'Đường Trần Phú',
      wardOrUnitName: 'Phường Nha Trang',
      latitude: 12.2388,
      longitude: 109.1967,
    },
    {
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            ok: true,
            query: 'giá bán đất "Đường Trần Phú" "Phường Nha Trang" Khánh Hòa',
            searchMode: 'google_web_live',
            items: [
              normalizeGoogleLandPriceItem(
                {
                  id: 'g-test-1',
                  title: 'Bán đất mặt tiền Đường Trần Phú, Phường Nha Trang - 100m2 giá 18,5 tỷ',
                  url: 'https://batdongsan.com.vn/ban-dat-duong-tran-phu-nha-trang-pr123456',
                  snippet:
                    'Chính chủ bán lô đất Đường Trần Phú, Phường Nha Trang, diện tích 100 m2, giá bán 18,5 tỷ (185 triệu/m2).',
                },
                'Đường Trần Phú, Phường Nha Trang',
                'https://www.google.com/search?q=test',
                0
              ),
            ],
          }),
          { status: 200 }
        )) as unknown as typeof fetch,
    }
  );
  assert(
    googleQueryOcrGps.queryUsed.includes('Đường Lê Duẩn') &&
      googleQueryOcrGps.queryUsed.includes('Xã Khánh Sơn') &&
      mockedGoogleSearchResponse.ok === true &&
      mockedGoogleSearchResponse.sourceLabel === 'Thông tin địa chỉ nhập thủ công' &&
      mockedGoogleSearchResponse.items.length === 1 &&
      mockedGoogleSearchResponse.items[0].askingPriceVnd === 18_500_000_000 &&
      mockedGoogleSearchResponse.items[0].unitPricePerSqm === 185_000_000 &&
      mockedGoogleSearchResponse.items[0].url ===
        'https://batdongsan.com.vn/ban-dat-duong-tran-phu-nha-trang-pr123456' &&
      mockedGoogleSearchResponse.directPortalLinks.length >= 4 &&
      parcelCardSrc229.includes('Tra cứu giá đất tự động trên Google'),
    '2.2.9-Test 13.4 Google Land Price Search: tự động lấy thông tin OCR-GPS hoặc nhập thủ công để tra cứu giá đất trên Google và trả về kết quả giá đất kèm link chi tiết'
  );

  // 13.5 Regional Excel import activation_history.reason <= 400 chars & live server pointer read (prevents permission-denied)
  const eightRegionNotes = formatRegionalImportNotes(
    {
      regionLabel: 'Huyện Khánh Vĩnh',
      modeLabel: 'Thay thế địa bàn',
      newCount: 120,
      updatedCount: 15,
      unchangedCount: 0,
      preservedOtherRegionsCount: 1527,
      stateCount: 135,
      ecovisCount: 150,
      activeRegionVersionMap: {
        dien_khanh: 'state_price_20261129120000_abcd',
        nha_trang: 'state_price_20261129120500_efgh',
        cam_lam: 'state_price_20261129121000_ijkl',
        cam_ranh: 'state_price_20261129121500_mnop',
        khanh_son: 'state_price_20261129122000_qrst',
        van_ninh: 'state_price_20261129122500_uvwx',
        ninh_hoa: 'state_price_20261129123000_yz12',
      },
    },
    'Ghi chú bổ sung rất dài để kiểm tra không làm cắt cụt ActiveMap và không vượt giới hạn 400 ký tự của activation_history.reason trên Firestore Rules'
  );
  const activationReasonForEightRegions = buildActivationEventReason(
    eightRegionNotes,
    'Nạp và kích hoạt phiên bản'
  );
  const parsedBackActiveMap = parseActiveRegionMapFromNotes(eightRegionNotes);
  const firestoreStoreSrc = fs.readFileSync(
    new URL('../src/services/firestoreDatasetStore.ts', import.meta.url),
    'utf8'
  );
  assert(
    eightRegionNotes.length <= 600 &&
      Object.keys(parsedBackActiveMap).length === 7 &&
      activationReasonForEightRegions.length > 0 &&
      activationReasonForEightRegions.length <= 400 &&
      !activationReasonForEightRegions.includes('[ActiveMap:') &&
      firestoreStoreSrc.includes('const existingActiveSnap = await getDocFromServer(activeRef);') &&
      firestoreStoreSrc.includes('const activationReason = buildActivationEventReason('),
    '2.2.9-Test 13.5 Regional Import Firestore Rules Compliance: notes <= 600 giữ nguyên ActiveMap, activation_history.reason <= 400 ký tự và đọc active_versions từ server để tránh lỗi permission-denied'
  );

  // 13.6 No duplicated road segments between State Price & ECOVIS (e.g. Lê Duẩn in Khánh Sơn) + Sole active version deletion
  const ksWorkbook = parsedByRegion.get('khanh_son')!;
  const ksUnifiedSegments = extractUniquePriceSegments(
    ksWorkbook.statePrice.validRecords,
    ksWorkbook.ecovis.validRecords,
    []
  );
  const leDuanSegments = ksUnifiedSegments.filter((s) => s.streetName === 'Lê Duẩn');
  const hF = makeMockDeleteHarness();
  const delSoleActiveRes = await deleteDatasetVersionSafely(
    {
      datasetKind: 'ecovis',
      versionId: 'eco_v1',
      allowDeactivateIfNoFallback: true,
    },
    { adapter: hF.adapter }
  );
  assert(
    leDuanSegments.length === 2 &&
      leDuanSegments.every(
        (seg) =>
          seg.stateRecords.length === 3 &&
          seg.ecovisRecords.length === 3 &&
          seg.landTypes.length === 1
      ) &&
      delSoleActiveRes.deactivatedActivePointer === true &&
      delSoleActiveRes.deletedRecordCount === 1 &&
      !hF.active.has('ecovis') &&
      !hF.versions.has('eco_v1') &&
      !hF.records.has('eco_v1_r1') &&
      dataMgmtSource229.includes('Xóa sạch tất cả phiên bản'),
    '2.2.9-Test 13.6 Không nhân đôi đoạn đường giữa Giá Nhà nước & ECOVIS (Lê Duẩn gom chuẩn 2 đoạn, mỗi đoạn đủ 3 dòng NQ15 + 3 dòng ECOVIS, 1 nhãn loại đất) và cho phép xóa sạch phiên bản đang kích hoạt duy nhất'
  );

  // 13.7 Group and merge Giá Nhà nước & ECOVIS versions by locality in "Phiên bản"
  const groupedLocalityVersions = groupRegionalVersionsByLocality(
    [
      {
        versionId: 'state_ks_v1',
        datasetKind: 'state_price',
        versionLabel: 'Giá Nhà nước · Khánh Sơn (2026-01-01)',
        sourceDocumentName: 'Nghị quyết 15/2025/NQ-HĐND tỉnh Khánh Hòa',
        sourceFileName: 'bang_gia_dat_khanh_son.xlsx',
        effectiveDate: '2026-01-01',
        importedAt: '2026-12-02T06:00:00.000Z',
        committedAt: '2026-12-02T06:00:01.000Z',
        importedByUid: 'uid1',
        importedByEmail: 'linhnk2013@gmail.com',
        rowCount: 93,
        expectedRowCount: 93,
        verifiedRowCount: 93,
        spatialRecordsCount: 0,
        commitState: 'committed',
        isActive: true,
        payloadChecksum: 'abc',
        notes: '[Địa bàn: Huyện Khánh Sơn | Chế độ: Thay thế địa bàn]',
      },
      {
        versionId: 'state_nt_v1',
        datasetKind: 'state_price',
        versionLabel: 'Giá Nhà nước · Nha Trang (2026-01-01)',
        sourceDocumentName: 'Nghị quyết 15/2025/NQ-HĐND tỉnh Khánh Hòa',
        sourceFileName: 'bang_gia_dat_nha_trang.xlsx',
        effectiveDate: '2026-01-01',
        importedAt: '2026-12-02T05:00:00.000Z',
        committedAt: '2026-12-02T05:00:01.000Z',
        importedByUid: 'uid1',
        importedByEmail: 'linhnk2013@gmail.com',
        rowCount: 1500,
        expectedRowCount: 1500,
        verifiedRowCount: 1500,
        spatialRecordsCount: 0,
        commitState: 'committed',
        isActive: true,
        payloadChecksum: 'def',
        notes: '[Địa bàn: Thành phố Nha Trang | Chế độ: Thay thế địa bàn]',
      },
    ],
    [
      {
        versionId: 'eco_ks_v1',
        datasetKind: 'ecovis',
        versionLabel: 'ECOVIS · Khánh Sơn (2026-01-01)',
        sourceDocumentName: 'Báo cáo khảo sát giá đất ECOVIS (187/2025/39/BC-E.AFA)',
        sourceFileName: 'bang_gia_dat_khanh_son.xlsx',
        effectiveDate: '2026-01-01',
        importedAt: '2026-12-02T06:00:05.000Z',
        committedAt: '2026-12-02T06:00:06.000Z',
        importedByUid: 'uid1',
        importedByEmail: 'linhnk2013@gmail.com',
        rowCount: 93,
        expectedRowCount: 93,
        verifiedRowCount: 93,
        spatialRecordsCount: 0,
        commitState: 'committed',
        isActive: true,
        payloadChecksum: 'ghi',
        notes: '[Địa bàn: Huyện Khánh Sơn | Chế độ: Thay thế địa bàn]',
      },
      {
        versionId: 'eco_nt_v1',
        datasetKind: 'ecovis',
        versionLabel: 'ECOVIS · Nha Trang (2026-01-01)',
        sourceDocumentName: 'Báo cáo khảo sát giá đất ECOVIS (187/2025/39/BC-E.AFA)',
        sourceFileName: 'bang_gia_dat_nha_trang.xlsx',
        effectiveDate: '2026-01-01',
        importedAt: '2026-12-02T05:00:04.000Z',
        committedAt: '2026-12-02T05:00:05.000Z',
        importedByUid: 'uid1',
        importedByEmail: 'linhnk2013@gmail.com',
        rowCount: 1500,
        expectedRowCount: 1500,
        verifiedRowCount: 1500,
        spatialRecordsCount: 0,
        commitState: 'committed',
        isActive: true,
        payloadChecksum: 'jkl',
        notes: '[Địa bàn: Thành phố Nha Trang | Chế độ: Thay thế địa bàn]',
      },
    ]
  );
  const ntGroup = groupedLocalityVersions.find((g) => g.regionId === 'nha_trang');
  const ksGroup = groupedLocalityVersions.find((g) => g.regionId === 'khanh_son');
  assert(
    groupedLocalityVersions.length === 2 &&
      ntGroup?.shortRegionLabel === 'Nha Trang' &&
      ntGroup?.bundles.length === 1 &&
      ntGroup?.bundles[0].stateVersion?.versionId === 'state_nt_v1' &&
      ntGroup?.bundles[0].ecovisVersion?.versionId === 'eco_nt_v1' &&
      ksGroup?.shortRegionLabel === 'Khánh Sơn' &&
      ksGroup?.bundles.length === 1 &&
      ksGroup?.bundles[0].stateVersion?.versionId === 'state_ks_v1' &&
      ksGroup?.bundles[0].ecovisVersion?.versionId === 'eco_ks_v1' &&
      dataMgmtSource229.includes('groupRegionalVersionsByLocality'),
    '2.2.9-Test 13.7 Gom chung phiên bản Giá Nhà nước & ECOVIS theo từng địa bàn trong mục "Phiên bản" (không tách bảng Giá Nhà nước riêng, ECOVIS riêng)'
  );

  // 13.8 Record data deletion events in "Nhật ký dữ liệu" (/activation_history with action: 'delete')
  const hDeleteLog = makeMockDeleteHarness();
  const capturedDeleteHistoryEvents: Array<{
    datasetKind: string;
    deletedVersionId: string;
    toVersionId: string;
    reason: string;
  }> = [];
  hDeleteLog.adapter.appendDeleteHistoryEvent = async (evt) => {
    capturedDeleteHistoryEvents.push(evt);
    return `evt_delete_${evt.datasetKind}_test`;
  };
  const delWithHistoryRes = await deleteDatasetVersionSafely(
    {
      datasetKind: 'state_price',
      versionId: 'sp_v1',
    },
    { adapter: hDeleteLog.adapter }
  );
  assert(
    delWithHistoryRes.deleteEventId === 'evt_delete_state_price_test' &&
      capturedDeleteHistoryEvents.length === 1 &&
      capturedDeleteHistoryEvents[0].datasetKind === 'state_price' &&
      capturedDeleteHistoryEvents[0].deletedVersionId === 'sp_v1' &&
      capturedDeleteHistoryEvents[0].reason.includes('Xóa dữ liệu địa bàn') &&
      dataMgmtSource229.includes("'XÓA DỮ LIỆU'") &&
      dataMgmtSource229.includes('Chưa có sự kiện kích hoạt, khôi phục hoặc xóa dữ liệu nào.'),
    '2.2.9-Test 13.8 Ghi nhận và hiển thị lịch sử xóa dữ liệu ([XÓA DỮ LIỆU]) trong mục "Nhật ký dữ liệu"'
  );

  console.log('\n==================================================================');
  console.log(`TOTAL PASSED: ${passedCount} | TOTAL FAILED: ${failedCount}`);
  console.log('==================================================================');

  if (failedCount > 0) {
    process.exit(1);
  }
}

void runGate22Verification();

