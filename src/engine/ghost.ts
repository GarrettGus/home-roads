import { GhostConfig, Profile, RideSample, RideSummary } from '../types';
import { getRouteCompletionTimeSec } from './analytics';

/** Rides made by "Load sample week": 20 samples standing in for 30 minutes. */
export function isDemoRide(ride: Pick<RideSummary, 'id'>): boolean {
  return ride.id.startsWith('demo-');
}

function sampleDistanceAtTime(samples: RideSample[], targetT: number): number {
  if (targetT <= samples[0].t) {
    return samples[0].distanceM;
  }
  const last = samples[samples.length - 1];
  if (targetT >= last.t) {
    return last.distanceM;
  }

  // Binary search for the bracketing interval [lo, lo + 1]
  let lo = 0;
  let hi = samples.length - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if (samples[mid].t <= targetT) lo = mid;
    else hi = mid;
  }
  const s0 = samples[lo];
  const s1 = samples[lo + 1];
  const dt = s1.t - s0.t;
  const frac = dt > 0 ? Math.max(0, Math.min(1, (targetT - s0.t) / dt)) : 0;
  return s0.distanceM + (s1.distanceM - s0.distanceM) * frac;
}

/**
 * Interpolates a ghost rider's cumulative distance smoothly between recorded 1 Hz samples
 * using each sample's timestamp `t`, scaled by `handicapPct`.
 *
 * When `loopRoute` is true, distance is not clamped to `routeLengthM` and a finished ghost
 * seamlessly loops its replay so it keeps moving across Lap 2, 3, etc.
 */
export function interpolateGhostDistance(
  samples: RideSample[],
  elapsedSec: number,
  handicapPct: number,
  routeLengthM: number,
  loopRoute = false
): number {
  const handicap = Math.max(0.3, Math.min(1.5, handicapPct / 100));
  if (samples.length === 0) {
    const dist = Math.max(0, elapsedSec) * 7.15 * handicap;
    return loopRoute ? dist : Math.min(routeLengthM, dist);
  }
  const targetT = Math.max(0, elapsedSec * handicap);
  const first = samples[0];
  const last = samples[samples.length - 1];

  if (!loopRoute) {
    return Math.min(routeLengthM, sampleDistanceAtTime(samples, targetT));
  }

  if (targetT <= last.t) {
    return sampleDistanceAtTime(samples, targetT);
  }

  // Loop replay cleanly past the end of the recorded ghost ride
  const spanT = last.t - first.t;
  const spanDist = Math.max(0, last.distanceM - first.distanceM);
  if (spanT > 0 && spanDist > 0) {
    const extraT = targetT - last.t;
    const extraCycles = Math.floor(extraT / spanT);
    const cycleT = first.t + (extraT % spanT);
    const distInCycle = sampleDistanceAtTime(samples, cycleT) - first.distanceM;
    return last.distanceM + extraCycles * spanDist + distInCycle;
  }

  // Fallback for degenerate single-sample ghost recordings
  return last.distanceM + (targetT - last.t) * 7.15;
}

/**
 * Chooses the recorded ride a ghost replays on this route, or null for the
 * steady synthetic pacer. Only rides on the same route qualify: a ride from
 * another route has distances that mean nothing here. `rides` is newest first.
 *
 * - last-ride: this rider's latest ride on the route, else anyone's.
 * - pr-ride: this rider's fastest completed ride on the route (else highest speed
 *   on the route), falling back to anyone's if the rider has none on this route.
 * - dad-handicap: the latest ride on the route by an adult (non-kid) profile,
 *   preferring someone other than the current rider.
 */
export function pickGhostRide(
  rides: RideSummary[],
  profiles: Profile[],
  routeId: string,
  riderProfileId: string,
  source: GhostConfig['source'],
  routeLengthM?: number
): RideSummary | null {
  const onRoute = rides.filter((r) => r.routeId === routeId && !isDemoRide(r) && r.sampleCount > 0);
  if (onRoute.length === 0) return null;

  if (source === 'dad-handicap') {
    const adultIds = new Set(profiles.filter((p) => !p.kidMode).map((p) => p.id));
    const adultRides = onRoute.filter((r) => adultIds.has(r.profileId));
    return adultRides.find((r) => r.profileId !== riderProfileId) ?? adultRides[0] ?? null;
  }

  if (source === 'pr-ride') {
    const ownRides = onRoute.filter((r) => r.profileId === riderProfileId);
    const pool = ownRides.length > 0 ? ownRides : onRoute;
    const completed =
      routeLengthM && routeLengthM > 0
        ? pool
            .map((r) => ({ ride: r, timeSec: getRouteCompletionTimeSec(r, routeLengthM) }))
            .filter((x): x is { ride: RideSummary; timeSec: number } => x.timeSec !== null)
        : [];
    if (completed.length > 0) {
      return [...completed].sort(
        (a, b) => a.timeSec - b.timeSec || b.ride.avgPowerW - a.ride.avgPowerW
      )[0].ride;
    }
    // If no ride finished the full route yet, pick the fastest average speed (tie-break by output)
    return [...pool].sort((a, b) => b.avgSpeedMps - a.avgSpeedMps || b.avgPowerW * b.durationSec - a.avgPowerW * a.durationSec)[0];
  }

  return onRoute.find((r) => r.profileId === riderProfileId) ?? onRoute[0] ?? null;
}
