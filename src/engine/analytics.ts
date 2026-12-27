import { Ride, RideSample, RideSummary, RideTotals, Route } from '../types';
import { isDemoRide } from './ghost';
import { localDayKey } from '../data/presets';

/** Peloton-style standard duration PR buckets in minutes. */
export const STANDARD_PR_DURATIONS_MIN = [10, 15, 20, 30, 45, 60] as const;
export type StandardPrMinutes = (typeof STANDARD_PR_DURATIONS_MIN)[number];

/**
 * 1-second tolerance for standard duration PR buckets so a 10:00 or 20:00 ride stopped
 * a fraction of a second before the final 1 Hz tick (599 or 1199 samples) still qualifies.
 */
export const DURATION_PR_TOLERANCE_SEC = 1;

/**
 * Computes total elevation gain (ascent in meters) from recorded samples,
 * skipping artificial elevation jumps when a looped point-to-point route wraps
 * from finish back to start.
 */
export function computeRideAscentM(
  samples: Pick<RideSample, 'elevationM' | 'distanceM'>[],
  routeLengthM = 0,
  loopRoute = false
): number {
  let ascentM = 0;
  for (let i = 1; i < samples.length; i++) {
    if (loopRoute && routeLengthM > 0) {
      const prevLap = Math.floor(Math.max(0, samples[i - 1].distanceM) / routeLengthM);
      const currLap = Math.floor(Math.max(0, samples[i].distanceM) / routeLengthM);
      if (currLap > prevLap) continue;
    }
    const de = samples[i].elevationM - samples[i - 1].elevationM;
    if (de > 0) ascentM += de;
  }
  return ascentM;
}

/**
 * Returns the valid single-lap route completion time (seconds) for Route Time PRs,
 * or null if the ride did not complete a valid single lap.
 *
 * Multi-lap looped rides either credit their recorded `firstLapDurationSec` split
 * or are excluded so a 45-minute, 3-lap workout never overwrites a single-lap PR.
 */
export function getRouteCompletionTimeSec(
  ride: Pick<RideTotals, 'distanceM' | 'durationSec' | 'loopRoute' | 'firstLapDurationSec'>,
  routeLen: number
): number | null {
  if (routeLen <= 0 || ride.durationSec < 10) return null;

  if (
    typeof ride.firstLapDurationSec === 'number' &&
    Number.isFinite(ride.firstLapDurationSec) &&
    ride.firstLapDurationSec >= 10
  ) {
    return Math.round(ride.firstLapDurationSec);
  }

  // Multi-lap rides without an explicit first-lap split must not claim a single-lap Route Time PR.
  const isMultiLap =
    ride.distanceM > routeLen * 1.15 || (Boolean(ride.loopRoute) && ride.distanceM > routeLen * 1.05);
  if (isMultiLap) return null;

  if (ride.distanceM >= routeLen * 0.98) {
    return ride.durationSec;
  }
  return null;
}

export interface RideAnalytics {
  totalOutputKj: number;
  caloriesKcal: number;
  normalizedPowerW: number;
  intensityFactor: number;
  tss: number;
}

export interface RoutePrEntry {
  routeId: string;
  routeName: string;
  bestTimeSec: number | null;
  bestTimeRideId: string | null;
  bestTimeDate: string | null;
  bestOutputKj: number;
  bestOutputRideId: string;
  bestOutputDate: string;
}

export interface DurationPrEntry {
  minutes: StandardPrMinutes;
  outputKj: number;
  avgWatts: number;
  rideId: string;
  date: string;
  routeName: string;
}

export interface ProfilePrSummary {
  routePrs: Record<string, RoutePrEntry>;
  durationPrs: Partial<Record<StandardPrMinutes, DurationPrEntry>>;
}

export interface NewPrAchievement {
  kind: 'route-time' | 'route-output' | 'duration-output';
  title: string;
  detail: string;
  durationMin?: StandardPrMinutes;
  routeId?: string;
}

export interface CalendarDayCell {
  dateKey: string; // YYYY-MM-DD
  dayOfMonth: number;
  inCurrentMonth: boolean;
  isToday: boolean;
  rides: RideSummary[];
  totalDurationSec: number;
  totalOutputKj: number;
  totalDistanceM: number;
}

export interface MonthlyCalendarData {
  year: number;
  monthIndex: number; // 0..11
  monthLabel: string;
  cells: CalendarDayCell[]; // always multiple of 7, Mon..Sun
  riddenDaysCount: number;
  totalRides: number;
  totalMinutes: number;
  totalOutputKj: number;
  totalDistanceM: number;
}

/**
 * Integrates total mechanical work in kilojoules (watts * dt / 1000) from 1 Hz samples.
 */
export function computeTotalOutputKjFromSamples(samples: RideSample[]): number {
  if (samples.length === 0) return 0;
  let joules = 0;
  for (let i = 0; i < samples.length; i++) {
    const p = Math.max(0, samples[i].power);
    let dt = 1;
    if (i > 0) {
      const diff = samples[i].t - samples[i - 1].t;
      if (diff > 0 && diff <= 5) dt = diff;
    }
    joules += p * dt;
  }
  return Number((joules / 1000).toFixed(1));
}

/**
 * Total output (kJ) for a ride or ride summary, preserving backward compatibility
 * with stored rides saved before `totalOutputKj` was persisted.
 */
export function getRideOutputKj(ride: Pick<RideTotals, 'avgPowerW' | 'durationSec' | 'totalOutputKj'> & { samples?: RideSample[] }): number {
  if (typeof ride.totalOutputKj === 'number' && Number.isFinite(ride.totalOutputKj)) {
    return Number(ride.totalOutputKj.toFixed(1));
  }
  if (ride.samples && ride.samples.length > 0 && ride.samples.length >= ride.durationSec * 0.5) {
    return computeTotalOutputKjFromSamples(ride.samples);
  }
  return Number(((Math.max(0, ride.avgPowerW) * Math.max(0, ride.durationSec)) / 1000).toFixed(1));
}

/**
 * Power-meter calorie estimate: at ~23.9% human gross metabolic efficiency,
 * 1 kJ mechanical work ≈ 1.0 kcal burned (industry standard used by Peloton/Garmin/Strava).
 */
export function estimateCaloriesKcal(totalOutputKj: number): number {
  return Math.round(Math.max(0, totalOutputKj) / (4.184 * 0.239));
}

/**
 * Standard Coggan Normalized Power (NP) from 1 Hz power samples:
 * 1) 30-second rolling average of power
 * 2) 4th power of each rolling value
 * 3) mean of 4th powers
 * 4) 4th root of the mean
 * Falls back gracefully to simple average power on rides shorter than 30 samples.
 */
export function computeNormalizedPower(samples: Pick<RideSample, 'power'>[]): number {
  const n = samples.length;
  if (n === 0) return 0;
  if (n < 30) {
    const avg = samples.reduce((s, x) => s + Math.max(0, x.power), 0) / n;
    return Math.round(avg);
  }

  let rollingSum = 0;
  for (let i = 0; i < 30; i++) {
    rollingSum += Math.max(0, samples[i].power);
  }
  let fourthSum = Math.pow(rollingSum / 30, 4);
  let count = 1;

  for (let i = 30; i < n; i++) {
    rollingSum += Math.max(0, samples[i].power) - Math.max(0, samples[i - 30].power);
    fourthSum += Math.pow(rollingSum / 30, 4);
    count++;
  }

  return Math.round(Math.pow(fourthSum / count, 0.25));
}

export function computeIntensityFactor(normalizedPowerW: number, ftpW: number): number {
  const ftp = Math.max(50, ftpW);
  return Number((Math.max(0, normalizedPowerW) / ftp).toFixed(2));
}

export function computeTss(
  durationSec: number,
  normalizedPowerW: number,
  intensityFactor: number,
  ftpW: number
): number {
  const ftp = Math.max(50, ftpW);
  if (durationSec <= 0 || normalizedPowerW <= 0) return 0;
  return Math.round(((durationSec * normalizedPowerW * intensityFactor) / (ftp * 3600)) * 100);
}

/**
 * Computes the complete Peloton / Coggan analytics block for a full ride.
 */
export function computeRideAnalytics(ride: Ride, ftpW: number): RideAnalytics {
  const totalOutputKj = getRideOutputKj(ride);
  const caloriesKcal = estimateCaloriesKcal(totalOutputKj);
  const hasFullSamples = ride.samples.length >= Math.min(30, Math.max(1, ride.durationSec * 0.5));
  const normalizedPowerW = hasFullSamples
    ? computeNormalizedPower(ride.samples)
    : Math.round(ride.avgPowerW);
  const intensityFactor = computeIntensityFactor(normalizedPowerW, ftpW);
  const tss = computeTss(ride.durationSec, normalizedPowerW, intensityFactor, ftpW);

  return {
    totalOutputKj,
    caloriesKcal,
    normalizedPowerW,
    intensityFactor,
    tss,
  };
}

/**
 * Computes the best rolling output (kJ) over each Peloton standard duration
 * (10, 15, 20, 30, 45, 60 minutes) from 1 Hz samples using O(N) prefix sums.
 * Allows up to DURATION_PR_TOLERANCE_SEC (1s) tolerance for boundary sample counts
 * (e.g. 599 samples on a 10:00 ride).
 */
export function computeBestDurationOutputsKj(
  samples: Pick<RideSample, 'power'>[]
): Record<number, number> {
  const out: Record<number, number> = {};
  const n = samples.length;
  if (n === 0) return out;

  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    prefix[i + 1] = prefix[i] + Math.max(0, samples[i].power);
  }

  for (const mins of STANDARD_PR_DURATIONS_MIN) {
    const win = mins * 60;
    if (n < win - DURATION_PR_TOLERANCE_SEC) continue;
    let bestJ = 0;
    if (n < win) {
      bestJ = prefix[n];
    } else {
      for (let i = win; i <= n; i++) {
        const windowJ = prefix[i] - prefix[i - win];
        if (windowJ > bestJ) bestJ = windowJ;
      }
    }
    if (bestJ > 0) {
      out[mins] = Number((bestJ / 1000).toFixed(1));
    }
  }

  return out;
}

/**
 * Derives a ride's standard duration outputs: uses persisted `bestDurationKj`
 * when available, or falls back for legacy summaries whose total duration matches
 * a standard bucket (e.g. a legacy 30-min ride contributes to the 30-min bucket).
 */
export function getRideDurationOutputsKj(
  ride: Pick<RideTotals, 'durationSec' | 'avgPowerW' | 'totalOutputKj' | 'bestDurationKj'> & {
    samples?: RideSample[];
  }
): Record<number, number> {
  if (ride.bestDurationKj && Object.keys(ride.bestDurationKj).length > 0) {
    return ride.bestDurationKj;
  }
  const minSamples = STANDARD_PR_DURATIONS_MIN[0] * 60 - DURATION_PR_TOLERANCE_SEC;
  if (ride.samples && ride.samples.length >= minSamples) {
    return computeBestDurationOutputsKj(ride.samples);
  }
  // Legacy summary fallback: estimate only for buckets <= ride duration (within 1s tolerance) using avgPower
  const out: Record<number, number> = {};
  if (ride.avgPowerW <= 0) return out;
  for (const mins of STANDARD_PR_DURATIONS_MIN) {
    const sec = mins * 60;
    if (ride.durationSec >= sec - DURATION_PR_TOLERANCE_SEC) {
      const effectiveSec = Math.min(ride.durationSec, sec);
      out[mins] = Number(((ride.avgPowerW * effectiveSec) / 1000).toFixed(1));
    }
  }
  return out;
}

/**
 * Derives Route PRs (best completion time + highest kJ output) and Peloton-style
 * Standard Duration PRs (10, 15, 20, 30, 45, 60 min output in kJ) for a profile.
 * Excludes demo rides.
 */
export function computeProfilePrs(
  rides: Array<RideTotals & { samples?: RideSample[] }>,
  routes: Pick<Route, 'id' | 'lengthM'>[],
  profileId: string
): ProfilePrSummary {
  const routeLenMap = new Map(routes.map((r) => [r.id, r.lengthM]));
  const routePrs: Record<string, RoutePrEntry> = {};
  const durationPrs: Partial<Record<StandardPrMinutes, DurationPrEntry>> = {};

  const realRides = rides.filter((r) => r.profileId === profileId && !isDemoRide(r));

  for (const r of realRides) {
    const outputKj = getRideOutputKj(r);
    const routeLen = routeLenMap.get(r.routeId) ?? 0;
    const lapTimeSec = getRouteCompletionTimeSec(r, routeLen);

    const existing = routePrs[r.routeId];
    if (!existing) {
      routePrs[r.routeId] = {
        routeId: r.routeId,
        routeName: r.routeName,
        bestTimeSec: lapTimeSec,
        bestTimeRideId: lapTimeSec !== null ? r.id : null,
        bestTimeDate: lapTimeSec !== null ? r.startTime : null,
        bestOutputKj: outputKj,
        bestOutputRideId: r.id,
        bestOutputDate: r.startTime,
      };
    } else {
      if (
        lapTimeSec !== null &&
        (existing.bestTimeSec === null || lapTimeSec < existing.bestTimeSec)
      ) {
        existing.bestTimeSec = lapTimeSec;
        existing.bestTimeRideId = r.id;
        existing.bestTimeDate = r.startTime;
      }
      if (outputKj > existing.bestOutputKj) {
        existing.bestOutputKj = outputKj;
        existing.bestOutputRideId = r.id;
        existing.bestOutputDate = r.startTime;
      }
    }

    const durMap = getRideDurationOutputsKj(r);
    for (const mins of STANDARD_PR_DURATIONS_MIN) {
      const kj = durMap[mins];
      if (!kj || kj <= 0) continue;
      const prev = durationPrs[mins];
      if (!prev || kj > prev.outputKj) {
        durationPrs[mins] = {
          minutes: mins,
          outputKj: kj,
          avgWatts: Math.round((kj * 1000) / (mins * 60)),
          rideId: r.id,
          date: r.startTime,
          routeName: r.routeName,
        };
      }
    }
  }

  return { routePrs, durationPrs };
}

/**
 * Compares a newly finished ride against prior rides by the same profile to list
 * every Route PR and Standard Duration PR just broken (or newly set).
 */
export function detectNewRidePrs(
  newRide: Ride,
  allRides: Array<RideTotals & { samples?: RideSample[] }>,
  routes: Pick<Route, 'id' | 'lengthM'>[]
): NewPrAchievement[] {
  if (isDemoRide(newRide)) return [];
  const prior = allRides.filter((r) => r.id !== newRide.id && r.profileId === newRide.profileId && !isDemoRide(r));
  const priorPrs = computeProfilePrs(prior, routes, newRide.profileId);

  const achievements: NewPrAchievement[] = [];
  const routeLen = routes.find((r) => r.id === newRide.routeId)?.lengthM ?? 0;
  const newLapTimeSec = getRouteCompletionTimeSec(newRide, routeLen);
  const newOutputKj = getRideOutputKj(newRide);
  const prevRoutePr = priorPrs.routePrs[newRide.routeId];

  // Route Best Time PR
  if (newLapTimeSec !== null) {
    if (!prevRoutePr || prevRoutePr.bestTimeSec === null) {
      achievements.push({
        kind: 'route-time',
        routeId: newRide.routeId,
        title: 'Route Time PR',
        detail: `First completed time on ${newRide.routeName}`,
      });
    } else if (newLapTimeSec < prevRoutePr.bestTimeSec) {
      const savedSec = prevRoutePr.bestTimeSec - newLapTimeSec;
      achievements.push({
        kind: 'route-time',
        routeId: newRide.routeId,
        title: 'New Route Best Time!',
        detail: `Faster by ${savedSec}s on ${newRide.routeName}`,
      });
    }
  }

  // Route Highest Output PR
  if (newOutputKj > 0) {
    if (!prevRoutePr) {
      achievements.push({
        kind: 'route-output',
        routeId: newRide.routeId,
        title: 'Route Output PR',
        detail: `${newOutputKj.toFixed(0)} kJ on ${newRide.routeName}`,
      });
    } else if (newOutputKj > prevRoutePr.bestOutputKj) {
      const gain = (newOutputKj - prevRoutePr.bestOutputKj).toFixed(0);
      achievements.push({
        kind: 'route-output',
        routeId: newRide.routeId,
        title: 'New Route Output PR!',
        detail: `${newOutputKj.toFixed(0)} kJ (+${gain} kJ over previous best)`,
      });
    }
  }

  // Peloton-style Standard Duration PRs (10, 15, 20, 30, 45, 60 min)
  const newDurMap = getRideDurationOutputsKj(newRide);
  for (const mins of STANDARD_PR_DURATIONS_MIN) {
    const kj = newDurMap[mins];
    if (!kj || kj <= 0) continue;
    const prev = priorPrs.durationPrs[mins];
    if (!prev) {
      achievements.push({
        kind: 'duration-output',
        durationMin: mins,
        title: `${mins}-Min Output PR`,
        detail: `${kj.toFixed(0)} kJ (${Math.round((kj * 1000) / (mins * 60))} W avg)`,
      });
    } else if (kj > prev.outputKj) {
      const gain = (kj - prev.outputKj).toFixed(0);
      achievements.push({
        kind: 'duration-output',
        durationMin: mins,
        title: `New ${mins}-Min Output PR!`,
        detail: `${kj.toFixed(0)} kJ (+${gain} kJ vs ${prev.outputKj.toFixed(0)} kJ)`,
      });
    }
  }

  return achievements;
}

/**
 * Returns short badge labels for every current PR held by `rideId`.
 */
export function getPrBadgesForRide(rideId: string, prs: ProfilePrSummary): string[] {
  const badges: string[] = [];
  for (const rp of Object.values(prs.routePrs)) {
    if (rp.bestTimeRideId === rideId) badges.push('Route Time PR');
    if (rp.bestOutputRideId === rideId) badges.push('Route Output PR');
  }
  for (const mins of STANDARD_PR_DURATIONS_MIN) {
    const dp = prs.durationPrs[mins];
    if (dp && dp.rideId === rideId) badges.push(`${mins}-Min PR`);
  }
  return badges;
}

/**
 * Builds a Monday-start monthly workout calendar grid for a profile.
 */
export function buildMonthlyCalendar(
  rides: RideSummary[],
  profileId: string,
  year: number,
  monthIndex: number,
  now = new Date()
): MonthlyCalendarData {
  const pad = (n: number) => String(n).padStart(2, '0');
  const todayKey = localDayKey(now.toISOString());

  const byDay = new Map<string, RideSummary[]>();
  const profileRides = rides.filter((r) => r.profileId === profileId);

  for (const r of profileRides) {
    const key = localDayKey(r.startTime);
    const list = byDay.get(key) ?? [];
    list.push(r);
    byDay.set(key, list);
  }

  const firstOfMonth = new Date(year, monthIndex, 1, 12);
  const daysInMonth = new Date(year, monthIndex + 1, 0).getDate();
  // Monday = 0 .. Sunday = 6
  const startOffset = (firstOfMonth.getDay() + 6) % 7;
  const totalCells = Math.ceil((startOffset + daysInMonth) / 7) * 7;

  const cells: CalendarDayCell[] = [];
  let riddenDaysCount = 0;
  let totalRides = 0;
  let totalSec = 0;
  let totalOutputKj = 0;
  let totalDistanceM = 0;

  for (let i = 0; i < totalCells; i++) {
    const cellDate = new Date(year, monthIndex, 1 - startOffset + i, 12);
    const inCurrentMonth = cellDate.getMonth() === monthIndex && cellDate.getFullYear() === year;
    const dateKey = `${cellDate.getFullYear()}-${pad(cellDate.getMonth() + 1)}-${pad(cellDate.getDate())}`;
    const dayRides = byDay.get(dateKey) ?? [];

    const dayDur = dayRides.reduce((s, r) => s + r.durationSec, 0);
    const dayKj = Number(dayRides.reduce((s, r) => s + getRideOutputKj(r), 0).toFixed(1));
    const dayDist = dayRides.reduce((s, r) => s + r.distanceM, 0);

    if (inCurrentMonth && dayRides.length > 0) {
      riddenDaysCount++;
      totalRides += dayRides.length;
      totalSec += dayDur;
      totalOutputKj += dayKj;
      totalDistanceM += dayDist;
    }

    cells.push({
      dateKey,
      dayOfMonth: cellDate.getDate(),
      inCurrentMonth,
      isToday: dateKey === todayKey,
      rides: dayRides,
      totalDurationSec: dayDur,
      totalOutputKj: dayKj,
      totalDistanceM: dayDist,
    });
  }

  const monthLabel = firstOfMonth.toLocaleDateString(undefined, {
    month: 'long',
    year: 'numeric',
  });

  return {
    year,
    monthIndex,
    monthLabel,
    cells,
    riddenDaysCount,
    totalRides,
    totalMinutes: Math.round(totalSec / 60),
    totalOutputKj: Number(totalOutputKj.toFixed(1)),
    totalDistanceM,
  };
}
