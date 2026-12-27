import { HRZoneBand, PowerZoneBand, RideTotals } from '../types';

/**
 * Standard 7-zone Coggan / Peloton Power Zone model (% of FTP):
 * Z1 Active Recovery (0-55%), Z2 Endurance (56-75%), Z3 Tempo (76-90%),
 * Z4 Threshold (91-105%), Z5 VO2 Max (106-120%), Z6 Anaerobic Capacity (121-150%),
 * Z7 Neuromuscular (>150%).
 */
export const DEFAULT_POWER_ZONES: PowerZoneBand[] = [
  { zone: 1, name: 'Active Recovery', minPct: 0, maxPct: 55, color: '#64748b' },
  { zone: 2, name: 'Endurance', minPct: 56, maxPct: 75, color: '#38bdf8' },
  { zone: 3, name: 'Tempo', minPct: 76, maxPct: 90, color: '#34a86e' },
  { zone: 4, name: 'Threshold', minPct: 91, maxPct: 105, color: '#e88c30' },
  { zone: 5, name: 'VO2 Max', minPct: 106, maxPct: 120, color: '#f97316' },
  { zone: 6, name: 'Anaerobic Capacity', minPct: 121, maxPct: 150, color: '#ef5350' },
  { zone: 7, name: 'Neuromuscular', minPct: 151, maxPct: 999, color: '#c026d3' },
];

/**
 * Friel cycling heart rate zones derived from LTHR (default 190 bpm per spec).
 * Percent bands match the Friel table. BPM edges that rounding would leave
 * uncovered (170, 178, 189, 195 at LTHR 190) are closed into the lower zone
 * so every heart rate maps to exactly one band.
 */
export function buildFrielHrZones(lthrBpm: number): HRZoneBand[] {
  const l = Math.max(110, Math.round(lthrBpm));
  const zones: HRZoneBand[] = [
    {
      zone: '1',
      name: 'Recovery',
      minPct: 0,
      maxPct: 80.99,
      minBpm: 0,
      maxBpm: Math.round(l * 0.81) - 1,
      color: '#64748b',
    },
    {
      zone: '2',
      name: 'Aerobic',
      minPct: 81,
      maxPct: 89,
      minBpm: Math.round(l * 0.81),
      maxBpm: Math.round(l * 0.89),
      color: '#38bdf8',
    },
    {
      zone: '3',
      name: 'Tempo',
      minPct: 90,
      maxPct: 93,
      minBpm: Math.round(l * 0.90),
      maxBpm: Math.round(l * 0.93),
      color: '#34a86e',
    },
    {
      zone: '4',
      name: 'Sub-threshold',
      minPct: 94,
      maxPct: 99,
      minBpm: Math.round(l * 0.94),
      maxBpm: Math.round(l * 0.99),
      color: '#e88c30',
    },
    {
      zone: '5a',
      name: 'Super-threshold',
      minPct: 100,
      maxPct: 102,
      minBpm: Math.round(l * 1.00),
      maxBpm: Math.round(l * 1.02),
      color: '#f97316',
    },
    {
      zone: '5b',
      name: 'Aerobic capacity',
      minPct: 103,
      maxPct: 106,
      minBpm: Math.round(l * 1.03),
      maxBpm: Math.round(l * 1.06),
      color: '#ef5350',
    },
    {
      zone: '5c',
      name: 'Anaerobic capacity',
      minPct: 106.01,
      maxPct: 200,
      minBpm: Math.round(l * 1.06) + 1,
      maxBpm: 250,
      color: '#b91c1c',
    },
  ];
  for (let i = 0; i < zones.length - 1; i++) {
    zones[i].maxBpm = zones[i + 1].minBpm - 1;
  }
  return zones;
}

/**
 * FTP suggestion from a recorded test.
 * Ramp: 75% of the best complete 1-minute block.
 * Twenty-minute (and any other test): 95% of the whole block average.
 */
export function suggestFtpFromTest(
  workoutId: string,
  samples: number[],
  samplesPerMinute = 60
): number | null {
  if (samples.length < samplesPerMinute || samplesPerMinute < 1) return null;
  if (workoutId === 'ramp-test') {
    let best = 0;
    let found = false;
    for (let i = 0; i + samplesPerMinute <= samples.length; i += samplesPerMinute) {
      let sum = 0;
      for (let j = 0; j < samplesPerMinute; j++) sum += samples[i + j];
      const avg = sum / samplesPerMinute;
      if (avg > best) best = avg;
      found = true;
    }
    return found ? Math.round(best * 0.75) : null;
  }
  const avg = samples.reduce((sum, w) => sum + w, 0) / samples.length;
  return Math.round(avg * 0.95);
}

export function getHrZone(hrBpm: number | null, lthrBpm: number): HRZoneBand | null {
  if (hrBpm == null || hrBpm <= 0) return null;
  const zones = buildFrielHrZones(lthrBpm);
  for (let i = zones.length - 1; i >= 0; i--) {
    if (hrBpm >= zones[i].minBpm) {
      return zones[i];
    }
  }
  return zones[0];
}

export function getPowerZone(
  powerW: number,
  ftpW: number,
  customBands?: PowerZoneBand[]
): PowerZoneBand {
  const bands = customBands && customBands.length > 0 ? customBands : DEFAULT_POWER_ZONES;
  const pct = (Math.max(0, powerW) / Math.max(50, ftpW)) * 100;
  for (let i = bands.length - 1; i >= 0; i--) {
    const prevMax = i > 0 ? bands[i - 1].maxPct : -1;
    if (pct >= bands[i].minPct - 1e-6 || (i > 0 && pct > prevMax + 1e-6)) return bands[i];
  }
  return bands[0];
}

/**
 * Computes the continuous 0..1 position of a given wattage across the 7-segment
 * Power Zone bar (each segment occupies 1/N of the bar width, with linear
 * interpolation inside the active segment).
 */
export function computePowerZoneBarPosition(
  powerW: number,
  ftpW: number,
  customBands?: PowerZoneBand[]
): { zone: PowerZoneBand; segmentIndex: number; segmentFraction: number; barFraction: number } {
  const bands = customBands && customBands.length > 0 ? customBands : DEFAULT_POWER_ZONES;
  const pct = (Math.max(0, powerW) / Math.max(50, ftpW)) * 100;
  const zone = getPowerZone(powerW, ftpW, bands);
  const idx = Math.max(0, bands.findIndex((b) => b.zone === zone.zone));
  const lo = idx === 0 ? 0 : bands[idx - 1].maxPct;
  const hi = idx === bands.length - 1 ? lo + 50 : zone.maxPct;
  const span = Math.max(1, hi - lo);
  const segmentFraction = Math.max(0, Math.min(1, (pct - lo) / span));
  const barFraction = Math.max(0, Math.min(1, (idx + segmentFraction) / bands.length));
  return { zone, segmentIndex: idx, segmentFraction, barFraction };
}

export interface WeeklySummary {
  weekStart: Date;
  ridesCount: number;
  minutes: number;
  distanceM: number;
  avgPowerW: number;
  hrZoneSeconds: Record<string, number>;
  powerZoneSeconds: Record<number, number>;
  deltaRides: number;
  deltaMinutes: number;
  deltaDistanceM: number;
  deltaAvgPowerW: number;
}

export function startOfWeekMonday(date: Date): Date {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  const day = d.getDay(); // 0 Sun .. 6 Sat
  const diff = day === 0 ? -6 : 1 - day;
  d.setDate(d.getDate() + diff);
  return d;
}

export function computeWeeklySummary(
  rides: RideTotals[],
  profileId: string,
  now = new Date()
): WeeklySummary {
  const thisWeekStart = startOfWeekMonday(now);
  const lastWeekStart = new Date(thisWeekStart);
  lastWeekStart.setDate(lastWeekStart.getDate() - 7);

  const profileRides = rides.filter((r) => r.profileId === profileId);

  const inRange = (start: Date, end: Date) =>
    profileRides.filter((r) => {
      const t = new Date(r.startTime).getTime();
      return t >= start.getTime() && t < end.getTime();
    });

  const nextWeekStart = new Date(thisWeekStart);
  nextWeekStart.setDate(nextWeekStart.getDate() + 7);

  const cur = inRange(thisWeekStart, nextWeekStart);
  const prev = inRange(lastWeekStart, thisWeekStart);

  const aggregate = (list: RideTotals[]) => {
    const totalSec = list.reduce((s, r) => s + r.durationSec, 0);
    const totalDist = list.reduce((s, r) => s + r.distanceM, 0);
    const weightedPower = list.reduce((s, r) => s + r.avgPowerW * r.durationSec, 0);
    const avgPowerW = totalSec > 0 ? Math.round(weightedPower / totalSec) : 0;
    const hrZoneSeconds: Record<string, number> = {};
    const powerZoneSeconds: Record<number, number> = {};
    for (const r of list) {
      for (const [k, v] of Object.entries(r.hrZoneSeconds || {})) {
        hrZoneSeconds[k] = (hrZoneSeconds[k] || 0) + v;
      }
      for (const [k, v] of Object.entries(r.powerZoneSeconds || {})) {
        const kn = Number(k);
        powerZoneSeconds[kn] = (powerZoneSeconds[kn] || 0) + v;
      }
    }
    return {
      count: list.length,
      minutes: Math.round(totalSec / 60),
      distanceM: totalDist,
      avgPowerW,
      hrZoneSeconds,
      powerZoneSeconds,
    };
  };

  const a = aggregate(cur);
  const b = aggregate(prev);

  return {
    weekStart: thisWeekStart,
    ridesCount: a.count,
    minutes: a.minutes,
    distanceM: a.distanceM,
    avgPowerW: a.avgPowerW,
    hrZoneSeconds: a.hrZoneSeconds,
    powerZoneSeconds: a.powerZoneSeconds,
    deltaRides: a.count - b.count,
    deltaMinutes: a.minutes - b.minutes,
    deltaDistanceM: a.distanceM - b.distanceM,
    deltaAvgPowerW: a.avgPowerW - b.avgPowerW,
  };
}
