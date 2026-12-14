import { BadgeDef, Profile, Ride, Route, Workout } from '../types';
import { processRawRoute, RawWaypoint } from '../engine/routeProcessor';
import { startOfWeekMonday } from '../engine/zones';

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
    description: '1-minute steps climbing +10% FTP each minute until exhaustion. FTP ≈ 75% of best minute.',
    category: 'ftp-test',
    steps: [
      { label: 'Easy Warmup', durationSec: 240, targetFtpPct: 0.50, cadenceTarget: 85 },
      { label: 'Step 1 (60%)', durationSec: 60, targetFtpPct: 0.60, isFtpTestBlock: true },
      { label: 'Step 2 (70%)', durationSec: 60, targetFtpPct: 0.70, isFtpTestBlock: true },
      { label: 'Step 3 (80%)', durationSec: 60, targetFtpPct: 0.80, isFtpTestBlock: true },
      { label: 'Step 4 (90%)', durationSec: 60, targetFtpPct: 0.90, isFtpTestBlock: true },
      { label: 'Step 5 (100%)', durationSec: 60, targetFtpPct: 1.00, isFtpTestBlock: true },
      { label: 'Step 6 (110%)', durationSec: 60, targetFtpPct: 1.10, isFtpTestBlock: true },
      { label: 'Step 7 (120%)', durationSec: 60, targetFtpPct: 1.20, isFtpTestBlock: true },
      { label: 'Step 8 (130%)', durationSec: 60, targetFtpPct: 1.30, isFtpTestBlock: true },
      { label: 'Step 9 (140%)', durationSec: 60, targetFtpPct: 1.40, isFtpTestBlock: true },
      { label: 'Step 10 (150%)', durationSec: 60, targetFtpPct: 1.50, isFtpTestBlock: true },
      { label: 'Cool Down', durationSec: 300, targetFtpPct: 0.45 },
    ],
  },
];

/**
 * Curated real-world routes tailored directly to the Home Roads spec:
 * - Saint Anthony 8-mile commute (Minnesota)
 * - Saint Anthony Park & School Loop (Kid route)
 * - Boston Charles River & Back Bay
 * - Manasquan Coastal Loop (New Jersey)
 * - Oregon Cascade Ski Road (Mt. Hood approach)
 */
export function buildPresetRoutes(): Route[] {
  // 1. Saint Anthony 8-Mile Commute (Saint Anthony Village -> St. Anthony Pkwy -> Mississippi River -> Downtown Minneapolis)
  const stAnthonyCommuteRaw: RawWaypoint[] = [
    { lat: 45.0245, lon: -93.2185, ele: 263 },
    { lat: 45.0210, lon: -93.2245, ele: 266 },
    { lat: 45.0175, lon: -93.2315, ele: 269 },
    { lat: 45.0145, lon: -93.2390, ele: 274 }, // St Anthony Pkwy rise
    { lat: 45.0128, lon: -93.2470, ele: 271 },
    { lat: 45.0110, lon: -93.2545, ele: 264 },
    { lat: 45.0068, lon: -93.2580, ele: 259 },
    { lat: 45.0015, lon: -93.2575, ele: 255 },
    { lat: 44.9960, lon: -93.2562, ele: 252 },
    { lat: 44.9905, lon: -93.2548, ele: 249 },
    { lat: 44.9862, lon: -93.2538, ele: 248 },
    { lat: 44.9830, lon: -93.2535, ele: 248, isBridge: true }, // Mississippi River bridge entry
    { lat: 44.9806, lon: -93.2544, ele: 248, isBridge: true }, // Flat bridge span over river
    { lat: 44.9785, lon: -93.2558, ele: 248, isBridge: true },
    { lat: 44.9765, lon: -93.2588, ele: 253 }, // West bank climb into Minneapolis
    { lat: 44.9752, lon: -93.2645, ele: 259 },
    { lat: 44.9768, lon: -93.2712, ele: 262 },
    { lat: 44.9802, lon: -93.2762, ele: 264 },
    { lat: 44.9852, lon: -93.2765, ele: 260 },
    { lat: 44.9905, lon: -93.2738, ele: 254 },
    { lat: 44.9958, lon: -93.2695, ele: 251 },
    { lat: 45.0015, lon: -93.2660, ele: 254 },
    { lat: 45.0075, lon: -93.2625, ele: 260 },
    { lat: 45.0135, lon: -93.2575, ele: 266 },
    { lat: 45.0185, lon: -93.2495, ele: 270 },
    { lat: 45.0220, lon: -93.2385, ele: 268 },
    { lat: 45.0242, lon: -93.2275, ele: 265 },
    { lat: 45.0245, lon: -93.2185, ele: 263 },
  ];

  // 2. Saint Anthony Park & School Loop (Kid-friendly ~2.1 miles around Silverwood Park & neighborhood)
  const stAnthonyKidRaw: RawWaypoint[] = [
    { lat: 45.0242, lon: -93.2188, ele: 262 },
    { lat: 45.0268, lon: -93.2185, ele: 264 },
    { lat: 45.0298, lon: -93.2202, ele: 265 },
    { lat: 45.0322, lon: -93.2238, ele: 263 },
    { lat: 45.0328, lon: -93.2286, ele: 261 },
    { lat: 45.0308, lon: -93.2320, ele: 261, isBridge: true }, // Silver Lake boardwalk bridge
    { lat: 45.0285, lon: -93.2326, ele: 261, isBridge: true },
    { lat: 45.0258, lon: -93.2305, ele: 264 },
    { lat: 45.0235, lon: -93.2268, ele: 265 },
    { lat: 45.0232, lon: -93.2225, ele: 263 },
    { lat: 45.0242, lon: -93.2188, ele: 262 },
  ];

  // 3. Boston Charles River & Back Bay (~4.6 miles)
  const bostonRaw: RawWaypoint[] = [
    { lat: 42.3519, lon: -71.0765, ele: 6 }, // Commonwealth Ave / Back Bay
    { lat: 42.3502, lon: -71.0848, ele: 7 },
    { lat: 42.3490, lon: -71.0912, ele: 8 },
    { lat: 42.3522, lon: -71.0928, ele: 10, isBridge: true }, // Harvard Bridge over Charles River
    { lat: 42.3558, lon: -71.0922, ele: 10, isBridge: true },
    { lat: 42.3584, lon: -71.0918, ele: 9 }, // Memorial Drive Cambridge
    { lat: 42.3612, lon: -71.0835, ele: 7 },
    { lat: 42.3638, lon: -71.0745, ele: 8 },
    { lat: 42.3662, lon: -71.0668, ele: 10, isBridge: true }, // Longfellow Bridge return
    { lat: 42.3612, lon: -71.0695, ele: 10, isBridge: true },
    { lat: 42.3580, lon: -71.0725, ele: 9 }, // Beacon Hill edge
    { lat: 42.3552, lon: -71.0748, ele: 12 },
    { lat: 42.3519, lon: -71.0765, ele: 6 },
  ];

  // 4. Manasquan Coastal Loop (~4.1 miles, NJ Shore)
  const manasquanRaw: RawWaypoint[] = [
    { lat: 40.1188, lon: -74.0348, ele: 4 }, // Manasquan Beachfront
    { lat: 40.1135, lon: -74.0354, ele: 4 },
    { lat: 40.1072, lon: -74.0365, ele: 3 }, // Manasquan Inlet
    { lat: 40.1068, lon: -74.0432, ele: 5 },
    { lat: 40.1092, lon: -74.0498, ele: 8 },
    { lat: 40.1140, lon: -74.0532, ele: 10 },
    { lat: 40.1195, lon: -74.0518, ele: 9 },
    { lat: 40.1245, lon: -74.0472, ele: 7 },
    { lat: 40.1275, lon: -74.0405, ele: 5 },
    { lat: 40.1248, lon: -74.0342, ele: 4 },
    { lat: 40.1188, lon: -74.0348, ele: 4 },
  ];

  // 5. Oregon Cascade Ski Approach (~5.2 miles, Mt. Hood Timberline Road)
  const oregonRaw: RawWaypoint[] = [
    { lat: 45.3025, lon: -121.7440, ele: 1185 }, // Government Camp
    { lat: 45.3065, lon: -121.7375, ele: 1218 },
    { lat: 45.3112, lon: -121.7315, ele: 1260 },
    { lat: 45.3168, lon: -121.7270, ele: 1312 },
    { lat: 45.3218, lon: -121.7222, ele: 1368 },
    { lat: 45.3260, lon: -121.7175, ele: 1418 },
    { lat: 45.3302, lon: -121.7142, ele: 1472 },
    { lat: 45.3340, lon: -121.7115, ele: 1525 },
    { lat: 45.3372, lon: -121.7095, ele: 1570 }, // Timberline Lodge approach
    { lat: 45.3398, lon: -121.7082, ele: 1612 },
    { lat: 45.3432, lon: -121.7098, ele: 1664 },
    { lat: 45.3468, lon: -121.7105, ele: 1715 },
    { lat: 45.3510, lon: -121.7112, ele: 1765 }, // Alpine Vista Finish
  ];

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
export function hasThreeRideDaysInOneWeek(rides: Ride[]): boolean {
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
export function computeStreakDays(rides: Ride[], now = new Date()): number {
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
