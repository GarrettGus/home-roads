import { Decoder, Encoder, Profile, Stream, Utils } from '@garmin/fitsdk';
import { Ride, RideSample, Route } from '../types';
import { haversineM, processRawRoute, RawWaypoint } from './routeProcessor';

const DEG_TO_SEMICIRCLES = 2147483648 / 180;
const SEMICIRCLES_TO_DEG = 180 / 2147483648;

/**
 * Detects a GPS wrap teleport between consecutive samples (e.g. a looped point-to-point
 * route wrapping from the finish back to the start in a single second).
 */
export function isGpsLapTeleport(prev: RideSample, curr: RideSample): boolean {
  const geoJumpM = haversineM(prev.lat, prev.lon, curr.lat, curr.lon);
  const dDist = Math.abs(curr.distanceM - prev.distanceM);
  return Number.isFinite(geoJumpM) && geoJumpM > Math.max(150, dDist * 3 + 50);
}

/** Splits ride samples into contiguous GPS segments at lap-wrap teleports. */
export function splitGpsLapSegments(samples: RideSample[]): RideSample[][] {
  if (samples.length === 0) return [];
  const segments: RideSample[][] = [[samples[0]]];
  for (let i = 1; i < samples.length; i++) {
    if (isGpsLapTeleport(samples[i - 1], samples[i])) {
      segments.push([samples[i]]);
    } else {
      segments[segments.length - 1].push(samples[i]);
    }
  }
  return segments;
}

type FitMesgPayload = Parameters<Encoder['writeMesg']>[0];

function writeFitMesg(encoder: Encoder, mesg: Record<string, unknown> & { mesgNum: number }): void {
  encoder.writeMesg(mesg as unknown as FitMesgPayload);
}

const hasHeartRate = (s: RideSample): boolean => s.hr != null && s.hr > 0;

function recordMesg(s: RideSample, startMs: number): Record<string, unknown> & { mesgNum: number } {
  const rec: Record<string, unknown> & { mesgNum: number } = {
    mesgNum: Profile.MesgNum.RECORD,
    timestamp: Utils.convertDateToDateTime(new Date(startMs + Math.round(s.t * 1000))),
    positionLat: Math.round(s.lat * DEG_TO_SEMICIRCLES),
    positionLong: Math.round(s.lon * DEG_TO_SEMICIRCLES),
    distance: Number(s.distanceM.toFixed(2)),
    speed: Number(s.speedMps.toFixed(3)),
    enhancedSpeed: Number(s.speedMps.toFixed(3)),
    altitude: Number(s.elevationM.toFixed(1)),
    enhancedAltitude: Number(s.elevationM.toFixed(1)),
    power: Math.max(0, Math.round(s.power)),
    cadence: Math.max(0, Math.min(254, Math.round(s.cadence))),
    grade: Number(s.gradePct.toFixed(2)),
  };
  if (hasHeartRate(s)) {
    rec.heartRate = Math.min(254, Math.round(s.hr as number));
  }
  return rec;
}

/** How the SDK stores the fields of recordMesg(), in order: name, bytes, scale, offset. */
const RECORD_LAYOUT: Array<[name: string, bytes: 1 | 2 | 4, scale: number, offset: number]> = [
  ['timestamp', 4, 1, 0],
  ['positionLat', 4, 1, 0],
  ['positionLong', 4, 1, 0],
  ['distance', 4, 100, 0],
  ['speed', 2, 1000, 0],
  ['enhancedSpeed', 4, 1000, 0],
  ['altitude', 2, 5, 500],
  ['enhancedAltitude', 4, 5, 500],
  ['power', 2, 1, 0],
  ['cadence', 1, 1, 0],
  ['grade', 2, 100, 0],
  ['heartRate', 1, 1, 0],
];
const MAX_RECORD_BYTES = RECORD_LAYOUT.reduce((sum, [, bytes]) => sum + bytes, 1);

/** Writes one record message at `pos` and returns the position after it. */
function putRecord(view: DataView, pos: number, localNum: number, mesg: Record<string, unknown>): number {
  view.setUint8(pos++, localNum);
  for (const [name, bytes, scale, offset] of RECORD_LAYOUT) {
    const value = mesg[name];
    if (value === undefined) continue;
    if (!Number.isFinite(value)) throw new Error(`${name} is not a finite number`);
    const raw = scale === 1 ? (value as number) : Math.round(((value as number) + offset) * scale);
    // The setters wrap, so negative numbers get their two's complement bytes.
    if (bytes === 4) view.setUint32(pos, raw, true);
    else if (bytes === 2) view.setUint16(pos, raw, true);
    else view.setUint8(pos, raw);
    pos += bytes;
  }
  return pos;
}

const CRC_TABLE = [
  0x0000, 0xcc01, 0xd801, 0x1400, 0xf001, 0x3c00, 0x2800, 0xe401,
  0xa001, 0x6c00, 0x7800, 0xb401, 0x5000, 0x9c01, 0x8801, 0x4400,
];

function fitCrc(bytes: Uint8Array, end: number): number {
  let crc = 0;
  for (let i = 0; i < end; i++) {
    crc = (crc >> 4) ^ CRC_TABLE[crc & 15] ^ CRC_TABLE[bytes[i] & 15];
    crc = (crc >> 4) ^ CRC_TABLE[crc & 15] ^ CRC_TABLE[bytes[i] >> 4];
  }
  return crc;
}

/** Finds the record messages of a FIT file: where each one ends and its local message number. */
function findRecords(bytes: Uint8Array): Array<{ end: number; localNum: number }> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const definitions: Array<{ mesgNum: number; size: number }> = [];
  const records: Array<{ end: number; localNum: number }> = [];
  let pos = bytes[0];
  while (pos < bytes.length - 2) {
    const localNum = bytes[pos] & 15;
    if (bytes[pos] & 0x40) {
      const fieldCount = bytes[pos + 5];
      let size = 1;
      for (let f = 0; f < fieldCount; f++) size += bytes[pos + 7 + f * 3];
      definitions[localNum] = { mesgNum: view.getUint16(pos + 3, true), size };
      pos += 6 + fieldCount * 3;
    } else {
      pos += definitions[localNum].size;
      if (definitions[localNum].mesgNum === Profile.MesgNum.RECORD) records.push({ end: pos, localNum });
    }
  }
  return records;
}

/**
 * Has the SDK encode the ride with only the first sample of each shape (with and without
 * heart rate), then writes the other samples into the gaps and redoes the length and CRCs.
 */
function encodeRideDirect(ride: Ride): Uint8Array {
  const { samples } = ride;
  const firsts = [samples.findIndex(hasHeartRate), samples.findIndex((s) => !hasHeartRate(s))]
    .filter((i) => i >= 0)
    .sort((a, b) => a - b);
  const frame = encodeRideWithSdk({ ...ride, samples: firsts.map((i) => samples[i]) });
  const records = findRecords(frame);
  if (records.length !== firsts.length) throw new Error('Unexpected FIT records');

  const out = new Uint8Array(frame.length + samples.length * MAX_RECORD_BYTES);
  const view = new DataView(out.buffer);
  const startMs = new Date(ride.startTime).getTime();
  let pos = 0;
  let copied = 0;
  const copyFrame = (end: number) => {
    out.set(frame.subarray(copied, end), pos);
    pos += end - copied;
    copied = end;
  };
  samples.forEach((s, i) => {
    const first = firsts.indexOf(i);
    if (first >= 0) {
      copyFrame(records[first].end);
    } else {
      const { localNum } = records[hasHeartRate(s) === hasHeartRate(samples[0]) ? 0 : 1];
      pos = putRecord(view, pos, localNum, recordMesg(s, startMs));
    }
  });
  copyFrame(frame.length);

  view.setUint32(4, pos - frame[0] - 2, true);
  view.setUint16(12, fitCrc(out, 12), true);
  view.setUint16(pos - 2, fitCrc(out, pos - 2), true);
  return out.slice(0, pos);
}

/** Every field differs, both shapes repeat, and the last two samples overflow or go negative. */
const PROBE_RIDE = {
  startTime: '2026-01-02T03:04:05.678Z',
  durationSec: 4,
  distanceM: 40,
  ascentM: 3,
  avgPowerW: 200,
  maxPowerW: 300,
  avgCadenceRpm: 80,
  avgHrBpm: 140,
  avgSpeedMps: 8,
  samples: [
    { t: 0, power: 201, cadence: 81, hr: null, speedMps: 7.123, distanceM: 7.12, lat: 45.1, lon: -93.2, elevationM: 256.4, gradePct: 1.25 },
    { t: 1, power: 212, cadence: 82, hr: 141, speedMps: 8.234, distanceM: 15.35, lat: 45.2, lon: -93.3, elevationM: 267.6, gradePct: 2.36 },
    { t: 2.3, power: 70123, cadence: 300, hr: null, speedMps: 71.345, distanceM: 5e7, lat: -45.3, lon: 193.4, elevationM: 13579.8, gradePct: 456.78 },
    { t: 3.4, power: -5, cadence: -6, hr: 299, speedMps: -1.234, distanceM: -5.67, lat: 45.4, lon: -93.5, elevationM: -678.9, gradePct: -3.47 },
  ],
} as unknown as Ride;

/** Whether encodeRideDirect() still writes exactly what the installed SDK writes. */
function directMatchesSdk(): boolean {
  const expected = encodeRideWithSdk(PROBE_RIDE);
  const actual = encodeRideDirect(PROBE_RIDE);
  return actual.length === expected.length && actual.every((byte, i) => byte === expected[i]);
}

/**
 * Encodes a recorded Home Roads Ride into a standard binary Garmin FIT file (.fit).
 * The SDK searches its whole profile for every field of every sample, which freezes the
 * page for seconds on a long ride, so the samples are written directly. Whenever that
 * might not give the SDK's exact bytes, the SDK encodes the whole ride: slow but right.
 */
export function encodeRideToFit(ride: Ride): Uint8Array {
  const hasLoopTeleports =
    Boolean(ride.loopRoute) && splitGpsLapSegments(ride.samples).length > 1;
  if (!hasLoopTeleports) {
    try {
      if (directMatchesSdk()) return encodeRideDirect(ride);
    } catch {
      // Not encodable directly; the SDK decides whether it is encodable at all.
    }
  }
  return encodeRideWithSdk(ride);
}

/**
 * Encodes a ride with the Garmin SDK alone,
 * at 1 Hz with sport=cycling, subSport=virtual_activity, virtual GPS coordinates,
 * elevation, virtual speed, distance, power, cadence, and heart rate.
 */
export function encodeRideWithSdk(ride: Ride): Uint8Array {
  const encoder = new Encoder();
  const startDate = new Date(ride.startTime);
  const startFitTime = Utils.convertDateToDateTime(startDate);
  const endDate = new Date(startDate.getTime() + Math.max(1, ride.durationSec) * 1000);
  const endFitTime = Utils.convertDateToDateTime(endDate);

  // 1. File ID
  writeFitMesg(encoder, {
    mesgNum: Profile.MesgNum.FILE_ID,
    type: 'activity',
    manufacturer: 'development',
    product: 1,
    serialNumber: 20261213,
    timeCreated: startFitTime,
  });

  writeFitMesg(encoder, {
    mesgNum: Profile.MesgNum.FILE_CREATOR,
    softwareVersion: 1,
    hardwareVersion: 1,
  });

  writeFitMesg(encoder, {
    mesgNum: Profile.MesgNum.DEVICE_INFO,
    timestamp: startFitTime,
    deviceIndex: 'creator',
    manufacturer: 'development',
    product: 1,
    productName: 'Home Roads',
    serialNumber: 20261213,
    softwareVersion: 0.1,
    sourceType: 'local',
  });

  // 2–5. Timer events, 1 Hz Record messages, and Lap message(s)
  const loopSegments = ride.loopRoute ? splitGpsLapSegments(ride.samples) : null;
  const multiLap = loopSegments != null && loopSegments.length > 1;

  if (!multiLap) {
    // Standard single-lap activity (byte-for-byte compatible with encodeRideDirect)
    writeFitMesg(encoder, {
      mesgNum: Profile.MesgNum.EVENT,
      timestamp: startFitTime,
      event: 'timer',
      eventType: 'start',
    });

    for (const s of ride.samples) {
      writeFitMesg(encoder, recordMesg(s, startDate.getTime()));
    }

    writeFitMesg(encoder, {
      mesgNum: Profile.MesgNum.EVENT,
      timestamp: endFitTime,
      event: 'timer',
      eventType: 'stopAll',
    });

    const lapMesg: Record<string, unknown> & { mesgNum: number } = {
      mesgNum: Profile.MesgNum.LAP,
      timestamp: endFitTime,
      startTime: startFitTime,
      totalElapsedTime: ride.durationSec,
      totalTimerTime: ride.durationSec,
      totalDistance: Number(ride.distanceM.toFixed(2)),
      totalAscent: Math.round(ride.ascentM),
      avgPower: Math.round(ride.avgPowerW),
      maxPower: Math.round(ride.maxPowerW),
      avgCadence: Math.round(ride.avgCadenceRpm),
      avgSpeed: Number(ride.avgSpeedMps.toFixed(3)),
      enhancedAvgSpeed: Number(ride.avgSpeedMps.toFixed(3)),
      sport: 'cycling',
      subSport: 'virtualActivity',
    };
    if (ride.avgHrBpm != null && ride.avgHrBpm > 0) {
      lapMesg.avgHeartRate = Math.round(ride.avgHrBpm);
    }
    writeFitMesg(encoder, lapMesg);
  } else {
    // Multi-lap looped ride with GPS wrap boundaries: bracket each lap with timer
    // stop/start events and individual LAP messages so downstream platforms don't
    // draw a straight teleport line across the map.
    const startMs = startDate.getTime();
    for (let segIdx = 0; segIdx < loopSegments.length; segIdx++) {
      const seg = loopSegments[segIdx];
      const segFirst = seg[0];
      const segLast = seg[seg.length - 1];
      const segStartFit =
        segIdx === 0
          ? startFitTime
          : Utils.convertDateToDateTime(new Date(startMs + Math.round(segFirst.t * 1000)));
      const segEndFit =
        segIdx === loopSegments.length - 1
          ? endFitTime
          : Utils.convertDateToDateTime(new Date(startMs + Math.round(segLast.t * 1000)));

      writeFitMesg(encoder, {
        mesgNum: Profile.MesgNum.EVENT,
        timestamp: segStartFit,
        event: 'timer',
        eventType: 'start',
      });

      for (const s of seg) {
        writeFitMesg(encoder, recordMesg(s, startMs));
      }

      writeFitMesg(encoder, {
        mesgNum: Profile.MesgNum.EVENT,
        timestamp: segEndFit,
        event: 'timer',
        eventType: segIdx === loopSegments.length - 1 ? 'stopAll' : 'stop',
      });

      const lapDur = Math.max(1, Math.round(segLast.t - segFirst.t) || seg.length);
      const lapDist = Math.max(0, segLast.distanceM - segFirst.distanceM);
      let lapAscent = 0;
      for (let i = 1; i < seg.length; i++) {
        const de = seg[i].elevationM - seg[i - 1].elevationM;
        if (de > 0) lapAscent += de;
      }
      const lapAvgPower = Math.round(seg.reduce((acc, s) => acc + s.power, 0) / seg.length);
      const lapMaxPower = Math.max(...seg.map((s) => Math.round(s.power)));
      const lapAvgCad = Math.round(seg.reduce((acc, s) => acc + s.cadence, 0) / seg.length);
      const lapSpeed = Number((lapDist / lapDur).toFixed(3));
      const lapHrSamples = seg.filter(hasHeartRate);
      const lapAvgHr =
        lapHrSamples.length > 0
          ? Math.round(lapHrSamples.reduce((acc, s) => acc + (s.hr as number), 0) / lapHrSamples.length)
          : null;

      const lapMesg: Record<string, unknown> & { mesgNum: number } = {
        mesgNum: Profile.MesgNum.LAP,
        timestamp: segEndFit,
        startTime: segStartFit,
        totalElapsedTime: lapDur,
        totalTimerTime: lapDur,
        totalDistance: Number(lapDist.toFixed(2)),
        totalAscent: Math.round(lapAscent),
        avgPower: lapAvgPower,
        maxPower: lapMaxPower,
        avgCadence: lapAvgCad,
        avgSpeed: lapSpeed,
        enhancedAvgSpeed: lapSpeed,
        sport: 'cycling',
        subSport: 'virtualActivity',
      };
      if (lapAvgHr != null && lapAvgHr > 0) {
        lapMesg.avgHeartRate = lapAvgHr;
      }
      writeFitMesg(encoder, lapMesg);
    }
  }

  // 6. Session message
  const sessionMesg: Record<string, unknown> & { mesgNum: number } = {
    mesgNum: Profile.MesgNum.SESSION,
    timestamp: endFitTime,
    startTime: startFitTime,
    totalElapsedTime: ride.durationSec,
    totalTimerTime: ride.durationSec,
    totalDistance: Number(ride.distanceM.toFixed(2)),
    totalAscent: Math.round(ride.ascentM),
    avgPower: Math.round(ride.avgPowerW),
    maxPower: Math.round(ride.maxPowerW),
    avgCadence: Math.round(ride.avgCadenceRpm),
    avgSpeed: Number(ride.avgSpeedMps.toFixed(3)),
    enhancedAvgSpeed: Number(ride.avgSpeedMps.toFixed(3)),
    sport: 'cycling',
    subSport: 'virtualActivity',
    firstLapIndex: 0,
    numLaps: multiLap ? loopSegments.length : 1,
  };
  if (ride.avgHrBpm != null && ride.avgHrBpm > 0) {
    sessionMesg.avgHeartRate = Math.round(ride.avgHrBpm);
  }
  writeFitMesg(encoder, sessionMesg);

  // 7. Activity message
  writeFitMesg(encoder, {
    mesgNum: Profile.MesgNum.ACTIVITY,
    timestamp: endFitTime,
    totalTimerTime: ride.durationSec,
    numSessions: 1,
    type: 'manual',
    event: 'activity',
    eventType: 'stop',
  });

  return encoder.close();
}

/**
 * Decodes a binary FIT file (.fit) into messages (for verification and FIT route import).
 */
export function decodeFitBytes(bytes: Uint8Array): {
  messages: Record<string, Array<Record<string, unknown>>>;
  errors: unknown[];
} {
  const stream = Stream.fromByteArray(bytes);
  const decoder = new Decoder(stream);
  if (!decoder.isFIT()) {
    throw new Error('File is not a valid FIT binary.');
  }
  const result = decoder.read({
    applyScaleAndOffset: true,
    expandSubFields: true,
    expandComponents: true,
    convertTypesToStrings: true,
    convertDateTimesToDates: true,
    includeUnknownData: false,
  });
  return {
    messages: result.messages as Record<string, Array<Record<string, unknown>>>,
    errors: result.errors,
  };
}

/**
 * Imports a GPX XML string into a Home Roads Route resampled to ~10m.
 */
export function parseGpxToRoute(gpxXml: string, fallbackName = 'Imported GPX Route'): Route {
  const parser = new DOMParser();
  const doc = parser.parseFromString(gpxXml, 'application/xml');
  const parseError = doc.querySelector('parsererror');
  if (parseError) {
    throw new Error('Invalid GPX XML file.');
  }

  const nameEl = doc.querySelector('trk > name, rte > name, metadata > name');
  const routeName = nameEl?.textContent?.trim() || fallbackName;

  const ptNodes = Array.from(doc.querySelectorAll('trkpt, rtept'));
  const raw: RawWaypoint[] = [];

  for (const node of ptNodes) {
    const lat = parseFloat(node.getAttribute('lat') || '');
    const lon = parseFloat(node.getAttribute('lon') || '');
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const eleText = node.querySelector('ele')?.textContent;
    const ele = eleText != null && Number.isFinite(parseFloat(eleText)) ? parseFloat(eleText) : 250;
    raw.push({ lat, lon, ele });
  }

  if (raw.length < 2) {
    throw new Error('GPX file does not contain enough trackpoints.');
  }

  return processRawRoute(raw, {
    id: `gpx-${Date.now()}`,
    name: routeName,
    region: 'Imported GPX',
    description: `Imported from GPX (${raw.length} raw points, resampled to 10 m).`,
    source: 'gpx',
  });
}

/**
 * Imports a binary FIT route/activity file (.fit) into a Home Roads Route.
 */
export function parseFitToRoute(bytes: Uint8Array, fallbackName = 'Imported FIT Route'): Route {
  const { messages } = decodeFitBytes(bytes);
  const records = messages.recordMesgs || [];
  const raw: RawWaypoint[] = [];

  for (const r of records) {
    if (r.positionLat == null || r.positionLong == null) continue;
    const latSc = Number(r.positionLat);
    const lonSc = Number(r.positionLong);
    if (!Number.isFinite(latSc) || !Number.isFinite(lonSc)) continue;
    const lat = latSc * SEMICIRCLES_TO_DEG;
    const lon = lonSc * SEMICIRCLES_TO_DEG;
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;
    const ele =
      r.enhancedAltitude != null && Number.isFinite(Number(r.enhancedAltitude))
        ? Number(r.enhancedAltitude)
        : r.altitude != null && Number.isFinite(Number(r.altitude))
        ? Number(r.altitude)
        : 250;
    raw.push({ lat, lon, ele });
  }

  if (raw.length < 2) {
    throw new Error('FIT file does not contain GPS position records.');
  }

  return processRawRoute(raw, {
    id: `fit-${Date.now()}`,
    name: fallbackName.replace(/\.fit$/i, ''),
    region: 'Imported FIT',
    description: `Imported from FIT (${raw.length} GPS records, resampled to 10 m).`,
    source: 'fit',
  });
}

/**
 * Exports a recorded Ride to GPX XML as a lightweight secondary format.
 * Splits into separate `<trkseg>` tracks across GPS lap-wrap teleports on looped rides.
 */
export function encodeRideToGpx(ride: Ride): string {
  const startMs = new Date(ride.startTime).getTime();
  const esc = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const formatSample = (s: RideSample) => {
    const iso = new Date(startMs + Math.round(s.t * 1000)).toISOString();
    const hrTag = s.hr != null ? `<gpxtpx:hr>${Math.round(s.hr)}</gpxtpx:hr>` : '';
    return `      <trkpt lat="${s.lat.toFixed(6)}" lon="${s.lon.toFixed(6)}"><ele>${s.elevationM.toFixed(1)}</ele><time>${iso}</time><extensions><power>${Math.round(s.power)}</power><gpxtpx:TrackPointExtension>${hrTag}<gpxtpx:cad>${Math.round(s.cadence)}</gpxtpx:cad></gpxtpx:TrackPointExtension></extensions></trkpt>`;
  };
  const segments =
    ride.samples.length === 0
      ? [[]]
      : ride.loopRoute
      ? splitGpsLapSegments(ride.samples)
      : [ride.samples];
  const trksegs = segments
    .map((seg) => `    <trkseg>\n${seg.map(formatSample).join('\n')}\n    </trkseg>`)
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Home Roads (© OpenStreetMap contributors)" xmlns="http://www.topografix.com/GPX/1/1" xmlns:gpxtpx="http://www.garmin.com/xmlschemas/TrackPointExtension/v1">
  <metadata>
    <name>${esc(ride.routeName)}</name>
    <time>${ride.startTime}</time>
  </metadata>
  <trk>
    <name>${esc(ride.routeName)}</name>
    <type>Indoor Cycling</type>
${trksegs}
  </trk>
</gpx>`;
}
