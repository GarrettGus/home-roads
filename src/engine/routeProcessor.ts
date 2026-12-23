import { Route, RoutePoint } from '../types';

const EARTH_RADIUS_M = 6371000;

export interface RawWaypoint {
  lat: number;
  lon: number;
  ele?: number;
  isBridge?: boolean;
  isTunnel?: boolean;
}

export function haversineM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * Projects lat/lon to local ENU meters relative to originLat/originLon.
 * Three.js coordinate convention: +X = East, +Z = South, +Y = Up.
 */
export function latLonToLocalXZ(
  lat: number,
  lon: number,
  originLat: number,
  originLon: number
): { x: number; z: number } {
  const toRad = Math.PI / 180;
  const metersPerDegLat = 111132.92;
  const metersPerDegLon = 111319.49 * Math.cos(originLat * toRad);
  const x = (lon - originLon) * metersPerDegLon;
  const z = -(lat - originLat) * metersPerDegLat;
  return { x, z };
}

export function localXZToLatLon(
  x: number,
  z: number,
  originLat: number,
  originLon: number
): { lat: number; lon: number } {
  const toRad = Math.PI / 180;
  const metersPerDegLat = 111132.92;
  const metersPerDegLon = 111319.49 * Math.cos(originLat * toRad);
  return {
    lat: originLat - z / metersPerDegLat,
    lon: originLon + x / metersPerDegLon,
  };
}

/**
 * Resamples raw lat/lon/ele waypoints to ~10 m spacing, smooths elevation & grade over ~50 m,
 * preserves bridge flat-deck heights, and builds a full Route object.
 */
export function processRawRoute(
  rawPoints: RawWaypoint[],
  meta: {
    id: string;
    name: string;
    region: string;
    description: string;
    source: Route['source'];
    kidFriendly?: boolean;
    finishLandmark?: string;
    theme?: Route['theme'];
    cinematic?: Route['cinematic'];
  },
  stepM = 10
): Route {
  if (rawPoints.length < 2) {
    throw new Error('Route must contain at least 2 points.');
  }

  const originLat = rawPoints[0].lat;
  const originLon = rawPoints[0].lon;

  // 1. Resample along polyline every ~stepM meters
  const resampled: RawWaypoint[] = [];
  let accumDist = 0;

  for (let i = 0; i < rawPoints.length - 1; i++) {
    const p0 = rawPoints[i];
    const p1 = rawPoints[i + 1];
    const segLen = haversineM(p0.lat, p0.lon, p1.lat, p1.lon);
    if (segLen < 0.1) continue;

    const e0 = p0.ele ?? 250;
    const e1 = p1.ele ?? e0;
    const steps = Math.max(1, Math.round(segLen / stepM));

    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      resampled.push({
        lat: p0.lat + (p1.lat - p0.lat) * t,
        lon: p0.lon + (p1.lon - p0.lon) * t,
        ele: e0 + (e1 - e0) * t,
        isBridge: Boolean(p0.isBridge && p1.isBridge),
        isTunnel: Boolean(p0.isTunnel && p1.isTunnel),
      });
    }
  }
  const last = rawPoints[rawPoints.length - 1];
  resampled.push({
    lat: last.lat,
    lon: last.lon,
    ele: last.ele ?? resampled[resampled.length - 1]?.ele ?? 250,
    isBridge: last.isBridge,
    isTunnel: last.isTunnel,
  });

  // 2. Compute cumulative distances & smooth elevation with a ~50m centered moving window
  const dists: number[] = [0];
  for (let i = 1; i < resampled.length; i++) {
    accumDist += haversineM(
      resampled[i - 1].lat,
      resampled[i - 1].lon,
      resampled[i].lat,
      resampled[i].lon
    );
    dists.push(accumDist);
  }

  const halfWindow = Math.max(1, Math.round(25 / stepM)); // ~50m window
  const smoothedEle: number[] = resampled.map((pt, idx) => {
    // Hold bridge elevation linearly between entry and exit so bridges never dip into river valleys
    if (pt.isBridge) {
      let startIdx = idx;
      while (startIdx > 0 && resampled[startIdx - 1].isBridge) startIdx--;
      let endIdx = idx;
      while (endIdx < resampled.length - 1 && resampled[endIdx + 1].isBridge) endIdx++;
      const eStart = resampled[Math.max(0, startIdx - 1)].ele ?? pt.ele ?? 250;
      const eEnd = resampled[Math.min(resampled.length - 1, endIdx + 1)].ele ?? pt.ele ?? 250;
      const span = Math.max(1, endIdx - startIdx);
      const frac = (idx - startIdx) / span;
      return eStart + (eEnd - eStart) * frac;
    }

    let sum = 0;
    let count = 0;
    const lo = Math.max(0, idx - halfWindow);
    const hi = Math.min(resampled.length - 1, idx + halfWindow);
    for (let j = lo; j <= hi; j++) {
      sum += resampled[j].ele ?? 250;
      count++;
    }
    return sum / count;
  });

  // 3. Build RoutePoints with ~50m smoothed grades and local ENU coordinates
  const points: RoutePoint[] = [];
  let ascentM = 0;

  for (let i = 0; i < resampled.length; i++) {
    const pt = resampled[i];
    const lo = Math.max(0, i - halfWindow);
    const hi = Math.min(resampled.length - 1, i + halfWindow);
    const dDist = Math.max(1, dists[hi] - dists[lo]);
    const dEle = smoothedEle[hi] - smoothedEle[lo];
    const grade = Math.max(-0.18, Math.min(0.18, dEle / dDist));

    if (i > 0) {
      const stepAscent = smoothedEle[i] - smoothedEle[i - 1];
      if (stepAscent > 0) ascentM += stepAscent;
    }

    const { x, z } = latLonToLocalXZ(pt.lat, pt.lon, originLat, originLon);
    points.push({
      lat: pt.lat,
      lon: pt.lon,
      ele: smoothedEle[i],
      distM: dists[i],
      grade,
      x,
      z,
      isBridge: pt.isBridge,
      isTunnel: pt.isTunnel,
    });
  }

  return {
    id: meta.id,
    name: meta.name,
    region: meta.region,
    description: meta.description,
    source: meta.source,
    points,
    lengthM: dists[dists.length - 1] ?? 0,
    ascentM: Math.round(ascentM),
    originLat,
    originLon,
    kidFriendly: meta.kidFriendly,
    finishLandmark: meta.finishLandmark,
    theme: meta.theme ?? 'midwest',
    ...(meta.cinematic ? { cinematic: meta.cinematic } : {}),
    createdAt: new Date().toISOString(),
  };
}

/**
 * Interpolates rider position, heading, elevation, and grade at any distance along the route.
 */
export function sampleRouteAtDistance(
  route: Route,
  distanceM: number
): {
  lat: number;
  lon: number;
  ele: number;
  grade: number;
  x: number;
  z: number;
  headingRad: number;
  isBridge: boolean;
  progress: number;
  finished: boolean;
} {
  const pts = route.points;
  const clamped = Math.max(0, Math.min(distanceM, route.lengthM));
  const finished = distanceM >= route.lengthM && route.lengthM > 0;

  // Binary search segment
  let lo = 0;
  let hi = pts.length - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (pts[mid].distM <= clamped) lo = mid;
    else hi = mid;
  }

  const p0 = pts[lo];
  const p1 = pts[Math.min(pts.length - 1, lo + 1)];
  const span = Math.max(0.001, p1.distM - p0.distM);
  const t = Math.max(0, Math.min(1, (clamped - p0.distM) / span));

  const x = p0.x + (p1.x - p0.x) * t;
  const z = p0.z + (p1.z - p0.z) * t;
  const ele = p0.ele + (p1.ele - p0.ele) * t;
  const lat = p0.lat + (p1.lat - p0.lat) * t;
  const lon = p0.lon + (p1.lon - p0.lon) * t;
  const grade = p0.grade + (p1.grade - p0.grade) * t;

  // Look slightly ahead for smooth camera heading; at the end of the route, look back
  const aheadIdx = Math.min(pts.length - 1, lo + 2);
  let dx = pts[aheadIdx].x - p0.x;
  let dz = pts[aheadIdx].z - p0.z;
  if (Math.hypot(dx, dz) < 1e-6 && lo > 0) {
    const behindIdx = Math.max(0, lo - 2);
    dx = p0.x - pts[behindIdx].x;
    dz = p0.z - pts[behindIdx].z;
  }
  const headingRad = Math.atan2(dx, dz);

  return {
    lat,
    lon,
    ele,
    grade,
    x,
    z,
    headingRad,
    isBridge: Boolean(p0.isBridge || p1.isBridge),
    progress: route.lengthM > 0 ? clamped / route.lengthM : 0,
    finished,
  };
}
