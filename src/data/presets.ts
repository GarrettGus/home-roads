import { BadgeDef, CinematicWorldId, Profile, RideTotals, Route, Workout, WorkoutStep } from '../types';
import { localXZToLatLon, processRawRoute, RawWaypoint } from '../engine/routeProcessor';
import { startOfWeekMonday } from '../engine/zones';
// Single source for the curated routes' waypoints; scripts/fetch-corridor-osm.mjs reads it too.
import PRESET_WAYPOINTS_JSON from './preset-waypoints.json';
import { CINEMATIC_DATA } from './cinematic';

const PRESET_WAYPOINTS = PRESET_WAYPOINTS_JSON as Record<string, { summary: string; waypoints: RawWaypoint[] }>;

export const DEFAULT_PROFILES: Profile[] = [
  {
    id: 'garrett',
    name: 'Garrett',
    riderMassKg: 81,
    bikeMassKg: 9,
    cdaPreset: 'hoods',
    crr: 0.005,
    ftpW: 215,
    lthrBpm: 190,
    kidMode: false,
    units: 'imperial',
    avatarColor: '#e88c30',
  },
  {
    id: 'brynn',
    name: 'Brynn',
    riderMassKg: 30,
    bikeMassKg: 10,
    cdaPreset: 'kid',
    crr: 0.005,
    ftpW: 90,
    lthrBpm: 190,
    kidMode: true,
    units: 'imperial',
    avatarColor: '#38bdf8',
    requireParentStart: false,
  },
  {
    id: 'sibling',
    name: 'Little Sibling',
    riderMassKg: 24,
    bikeMassKg: 9,
    cdaPreset: 'kid',
    crr: 0.005,
    ftpW: 70,
    lthrBpm: 190,
    kidMode: true,
    units: 'imperial',
    avatarColor: '#34a86e',
    requireParentStart: false,
  },
];

/**
 * Ramp steps from 60% to 250% FTP. The test ends when the rider can't hold a step
 * (they press Finish), so the ramp must outlast anyone whose FTP is set too low:
 * stopping at 150% capped the result at about 1.1 × the old FTP.
 */
const RAMP_TEST_STEPS: WorkoutStep[] = Array.from({ length: 20 }, (_, i) => {
  const pct = 60 + i * 10;
  return {
    label: `Step ${i + 1} (${pct}%)`,
    durationSec: 60,
    targetFtpPct: pct / 100,
    isFtpTestBlock: true,
  };
});

export const DEFAULT_WORKOUTS: Workout[] = [
  {
    id: 'free-ride',
    name: 'Free Ride',
    description: 'Ride at your own pace with honest read-only grade cues from the terrain.',
    category: 'free',
    steps: [],
  },
  {
    id: 'z2-aerobic-30',
    name: '30m Aerobic Base (Z2)',
    description: 'Steady Zone 2 endurance spin for weight loss, aerobic base, and general fitness.',
    category: 'endurance',
    steps: [
      { label: 'Easy Warmup', durationSec: 300, targetFtpPct: 0.55, cadenceTarget: 85 },
      { label: 'Steady Aerobic Z2', durationSec: 1200, targetFtpPct: 0.70, cadenceTarget: 88 },
      { label: 'Cool Down', durationSec: 300, targetFtpPct: 0.50, cadenceTarget: 80 },
    ],
  },
  {
    id: 'sweet-spot-36',
    name: '36m Sweet Spot (3×6m)',
    description: 'Three sub-threshold blocks at 88–92% FTP with 3-minute recoveries.',
    category: 'intervals',
    steps: [
      { label: 'Warmup Spin', durationSec: 360, targetFtpPct: 0.58, cadenceTarget: 85 },
      { label: 'Sweet Spot #1', durationSec: 360, targetFtpPct: 0.90, cadenceTarget: 90 },
      { label: 'Recovery #1', durationSec: 180, targetFtpPct: 0.52, cadenceTarget: 80 },
      { label: 'Sweet Spot #2', durationSec: 360, targetFtpPct: 0.90, cadenceTarget: 90 },
      { label: 'Recovery #2', durationSec: 180, targetFtpPct: 0.52, cadenceTarget: 80 },
      { label: 'Sweet Spot #3', durationSec: 360, targetFtpPct: 0.92, cadenceTarget: 90 },
      { label: 'Cool Down', durationSec: 360, targetFtpPct: 0.48, cadenceTarget: 80 },
    ],
  },
  {
    id: 'ftp-test-20',
    name: '20-Minute FTP Test',
    description: 'Hold your highest sustainable effort for 20 minutes. New FTP = 95% of your 20-min average watts.',
    category: 'ftp-test',
    steps: [
      { label: 'Warmup', durationSec: 300, targetFtpPct: 0.60, cadenceTarget: 85 },
      { label: 'Openers', durationSec: 120, targetFtpPct: 0.95, cadenceTarget: 95 },
      { label: 'Easy Reset', durationSec: 180, targetFtpPct: 0.50, cadenceTarget: 80 },
      { label: '20-Min FTP Effort', durationSec: 1200, targetFtpPct: 1.05, cadenceTarget: 90, isFtpTestBlock: true },
      { label: 'Cool Down', durationSec: 300, targetFtpPct: 0.45, cadenceTarget: 80 },
    ],
  },
  {
    id: 'ramp-test',
    name: 'Ramp Test (FTP Estimate)',
    description: '1-minute steps climbing +10% FTP each minute until exhaustion — press Finish when you can no longer hold the step. FTP ≈ 75% of best minute.',
    category: 'ftp-test',
    steps: [
      { label: 'Easy Warmup', durationSec: 240, targetFtpPct: 0.50, cadenceTarget: 85 },
      ...RAMP_TEST_STEPS,
      { label: 'Cool Down', durationSec: 300, targetFtpPct: 0.45 },
    ],
  },
];

/**
 * An invented route. The app stores routes as lat/lon, so these are pinned to empty
 * ocean, where no map data can be mistaken for them.
 */
function cinematicRoute(id: CinematicWorldId, origin: { lat: number; lon: number }, meta: Pick<Route, 'name' | 'region' | 'description' | 'finishLandmark' | 'theme'>): Route {
  const { road, bridges } = CINEMATIC_DATA[id];
  const raw: RawWaypoint[] = [];
  for (let i = 0; i < road.length / 3; i++) {
    raw.push({
      ...localXZToLatLon(road[i * 3], road[i * 3 + 1], origin.lat, origin.lon),
      ele: road[i * 3 + 2],
      isBridge: bridges.some(([a, b]) => i >= a && i <= b),
    });
  }
  // The road line is already evenly spaced: keep every point.
  return processRawRoute(raw, { id, source: 'preset', cinematic: id, ...meta }, 4);
}

/**
 * Curated real-world routes tailored directly to the Home Roads spec:
 * - Saint Anthony 8-mile commute (Minnesota)
 * - Saint Anthony Park & School Loop (Kid route)
 * - Boston Charles River & Back Bay
 * - Manasquan Coastal Loop (New Jersey)
 * - Oregon Cascade Ski Road (Mt. Hood approach)
 * plus two invented places: Aurelia Pass and Celestra Coast.
 */
export function buildPresetRoutes(): Route[] {
  // 1. Saint Anthony 8-Mile Commute (Saint Anthony Village -> St. Anthony Pkwy -> Mississippi River -> Downtown Minneapolis)
  const stAnthonyCommuteRaw: RawWaypoint[] = PRESET_WAYPOINTS['st-anthony-commute'].waypoints;

  // 2. Saint Anthony Park & School Loop (Kid-friendly ~2.1 miles around Silverwood Park & neighborhood)
  const stAnthonyKidRaw: RawWaypoint[] = PRESET_WAYPOINTS['st-anthony-kid-loop'].waypoints;

  // 3. Boston Charles River & Back Bay (~4.6 miles)
  const bostonRaw: RawWaypoint[] = PRESET_WAYPOINTS['boston-charles-backbay'].waypoints;

  // 4. Manasquan Coastal Loop (~4.1 miles, NJ Shore)
  const manasquanRaw: RawWaypoint[] = PRESET_WAYPOINTS['manasquan-coastal-loop'].waypoints;

  // 5. Oregon Cascade Ski Approach (~5.2 miles, Mt. Hood Timberline Road)
  const oregonRaw: RawWaypoint[] = PRESET_WAYPOINTS['oregon-cascade-ski'].waypoints;

  return [
    processRawRoute(stAnthonyCommuteRaw, {
      id: 'st-anthony-commute',
      name: 'Saint Anthony 8-Mile Commute',
      region: 'Saint Anthony / Minneapolis, MN',
      description: 'Your winter commute loop from Saint Anthony Village across the Mississippi River and back.',
      source: 'preset',
      finishLandmark: 'Home Driveway — Saint Anthony',
      theme: 'midwest',
    }),
    processRawRoute(stAnthonyKidRaw, {
      id: 'st-anthony-kid-loop',
      name: 'Saint Anthony Park & School Loop',
      region: 'Saint Anthony Village, MN',
      description: 'Short, friendly neighborhood loop past Silverwood Park and the lake boardwalk.',
      source: 'preset',
      kidFriendly: true,
      finishLandmark: 'Silverwood Park Ice Cream Stop!',
      theme: 'midwest',
    }),
    processRawRoute(bostonRaw, {
      id: 'boston-charles-backbay',
      name: 'Boston Charles River & Back Bay',
      region: 'Boston / Cambridge, MA',
      description: 'Brownstones on Comm Ave, Harvard Bridge across the Charles, Memorial Drive, and Longfellow Bridge.',
      source: 'preset',
      finishLandmark: 'Newbury Street Coffee',
      theme: 'boston',
    }),
    processRawRoute(manasquanRaw, {
      id: 'manasquan-coastal-loop',
      name: 'Manasquan Coastal Loop',
      region: 'Manasquan, NJ',
      description: 'Fast oceanfront cruise along Manasquan Beach, the inlet, and quiet shore streets.',
      source: 'preset',
      kidFriendly: true,
      finishLandmark: 'Manasquan Inlet Boardwalk',
      theme: 'coastal',
    }),
    processRawRoute(oregonRaw, {
      id: 'oregon-cascade-ski',
      name: 'Oregon Cascade Ski Road',
      region: 'Mt. Hood, OR',
      description: 'Steady alpine climb up Timberline Highway from Government Camp through towering evergreens.',
      source: 'preset',
      finishLandmark: 'Timberline Alpine Lodge',
      theme: 'alpine',
    }),
    cinematicRoute('aurelia-pass', { lat: 46.8, lon: -38.2 }, {
      name: 'Aurelia Pass',
      region: 'Imagined world · Alpine lake',
      description: 'Golden aspens along a mirror lake, a stone viaduct over the water, then hairpins to a balcony road beneath snow peaks.',
      finishLandmark: 'The Aurelia Refuge',
      theme: 'alpine',
    }),
    cinematicRoute('celestra-coast', { lat: 30.2, lon: -128.6 }, {
      name: 'Celestra Coast',
      region: 'Imagined world · Ocean cliffs',
      description: 'A cliff road above turquoise coves and sea stacks, over a great arch bridge and past a beach village to the lighthouse.',
      finishLandmark: 'Celestra Light',
      theme: 'coastal',
    }),
  ];
}

export const BADGE_DEFINITIONS: BadgeDef[] = [
  {
    id: 'first-mile',
    title: 'First Mile',
    description: 'Ride at least 1 mile in a single session.',
    icon: '🚲',
    check: (rides) => rides.some((r) => r.distanceM >= 1609),
  },
  {
    id: 'five-mile-explorer',
    title: '5-Mile Explorer',
    description: 'Accumulate 5 miles of total riding.',
    icon: '🧭',
    check: (rides) => rides.reduce((s, r) => s + r.distanceM, 0) >= 8046,
  },
  {
    id: 'commute-finisher',
    title: 'Commute Finisher',
    description: 'Complete a ride on the Saint Anthony Commute.',
    icon: '🌉',
    check: (rides) => rides.some((r) => r.routeId === 'st-anthony-commute' && r.distanceM >= 1600),
  },
  {
    id: 'park-adventurer',
    title: 'Park Adventurer',
    description: 'Finish the Saint Anthony Park & School Loop.',
    icon: '🍦',
    check: (rides) => rides.some((r) => r.routeId === 'st-anthony-kid-loop' && r.distanceM >= 1500),
  },
  {
    id: 'climb-crusher',
    title: 'Climb Crusher',
    description: 'Climb 300+ feet in a single ride.',
    icon: '⛰️',
    check: (rides) => rides.some((r) => r.ascentM >= 91),
  },
  {
    id: 'streak-3',
    title: '3-Day Streak',
    description: 'Ride on 3 separate days in a week.',
    icon: '🔥',
    check: (rides) => hasThreeRideDaysInOneWeek(rides),
  },
  {
    id: 'twenty-mile-club',
    title: '20-Mile Club',
    description: 'Ride 20 miles total across your home roads.',
    icon: '🏆',
    check: (rides) => rides.reduce((s, r) => s + r.distanceM, 0) >= 32186,
  },
];

/** Local calendar day (YYYY-MM-DD) of a ride, so an evening ride is not filed under tomorrow's UTC date. */
export function localDayKey(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** True when some Monday-to-Sunday week holds rides on at least 3 different days. */
export function hasThreeRideDaysInOneWeek(rides: RideTotals[]): boolean {
  const daysByWeek = new Map<number, Set<string>>();
  for (const r of rides) {
    const weekStart = startOfWeekMonday(new Date(r.startTime)).getTime();
    const days = daysByWeek.get(weekStart) ?? new Set<string>();
    days.add(localDayKey(r.startTime));
    daysByWeek.set(weekStart, days);
    if (days.size >= 3) return true;
  }
  return false;
}

/**
 * Consecutive days ridden, counting back from today (or from yesterday, so the
 * streak holds until today is over). A streak that ended earlier is 0.
 */
export function computeStreakDays(rides: RideTotals[], now = new Date()): number {
  const rideDays = new Set(rides.map((r) => localDayKey(r.startTime)));
  if (rideDays.size === 0) return 0;

  const cursor = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12);
  if (!rideDays.has(localDayKey(cursor.toISOString()))) {
    cursor.setDate(cursor.getDate() - 1);
  }
  let streak = 0;
  while (rideDays.has(localDayKey(cursor.toISOString()))) {
    streak++;
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}
