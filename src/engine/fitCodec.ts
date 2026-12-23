import { Decoder, Encoder, Profile, Stream, Utils } from '@garmin/fitsdk';
import { Ride, Route } from '../types';
import { processRawRoute, RawWaypoint } from './routeProcessor';

const DEG_TO_SEMICIRCLES = 2147483648 / 180;
const SEMICIRCLES_TO_DEG = 180 / 2147483648;

type FitMesgPayload = Parameters<Encoder['writeMesg']>[0];

function writeFitMesg(encoder: Encoder, mesg: Record<string, unknown> & { mesgNum: number }): void {
  encoder.writeMesg(mesg as unknown as FitMesgPayload);
}

/**
 * Encodes a recorded Home Roads Ride into a standard binary Garmin FIT file (.fit)
 * at 1 Hz with sport=cycling, subSport=virtual_activity, virtual GPS coordinates,
 * elevation, virtual speed, distance, power, cadence, and heart rate.
 */
export function encodeRideToFit(ride: Ride): Uint8Array {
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

  // 2. Timer start event
  writeFitMesg(encoder, {
    mesgNum: Profile.MesgNum.EVENT,
    timestamp: startFitTime,
    event: 'timer',
    eventType: 'start',
  });

  // 3. 1 Hz Record messages
  for (const s of ride.samples) {
    const sampleDate = new Date(startDate.getTime() + Math.round(s.t * 1000));
    const rec: Record<string, unknown> & { mesgNum: number } = {
      mesgNum: Profile.MesgNum.RECORD,
      timestamp: Utils.convertDateToDateTime(sampleDate),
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
    if (s.hr != null && s.hr > 0) {
      rec.heartRate = Math.min(254, Math.round(s.hr));
    }
    writeFitMesg(encoder, rec);
  }

  // 4. Timer stop event
  writeFitMesg(encoder, {
    mesgNum: Profile.MesgNum.EVENT,
    timestamp: endFitTime,
    event: 'timer',
    eventType: 'stopAll',
  });

  // 5. Lap message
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
    numLaps: 1,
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
 */
export function encodeRideToGpx(ride: Ride): string {
  const startMs = new Date(ride.startTime).getTime();
  const esc = (s: string) =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const trkpts = ride.samples
    .map((s) => {
      const iso = new Date(startMs + Math.round(s.t * 1000)).toISOString();
      const hrTag = s.hr != null ? `<gpxtpx:hr>${Math.round(s.hr)}</gpxtpx:hr>` : '';
      return `      <trkpt lat="${s.lat.toFixed(6)}" lon="${s.lon.toFixed(6)}"><ele>${s.elevationM.toFixed(1)}</ele><time>${iso}</time><extensions><power>${Math.round(s.power)}</power><gpxtpx:TrackPointExtension>${hrTag}<gpxtpx:cad>${Math.round(s.cadence)}</gpxtpx:cad></gpxtpx:TrackPointExtension></extensions></trkpt>`;
    })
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
    <trkseg>
${trkpts}
    </trkseg>
  </trk>
</gpx>`;
}
