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

function repeatSteps(count: number, make: (index: number) => WorkoutStep[]): WorkoutStep[] {
  const out: WorkoutStep[] = [];
  for (let i = 0; i < count; i++) out.push(...make(i));
  return out;
}

export const DEFAULT_WORKOUTS: Workout[] = [
  {
    id: 'free-ride',
    name: 'Free Ride',
    description: 'Ride at your own pace with honest read-only grade cues from the terrain.',
    category: 'free',
    steps: [],
  },

  // --- Warmup & Cooldown ---
  {
    id: 'warmup-5',
    name: '5m Warmup Ride',
    description: 'Progressive spin from Z1 into Z2 with two short cadence spin-ups to prep your legs.',
    category: 'warmup-cooldown',
    steps: [
      { label: 'Easy Spin (Z1)', durationSec: 90, targetFtpPct: 0.48, cadenceTarget: 82 },
      { label: 'Build to Z2', durationSec: 90, targetFtpPct: 0.65, cadenceTarget: 88 },
      { label: 'Spin-Up #1', durationSec: 30, targetFtpPct: 0.85, cadenceTarget: 100 },
      { label: 'Settle (Z2)', durationSec: 30, targetFtpPct: 0.62, cadenceTarget: 85 },
      { label: 'Spin-Up #2', durationSec: 30, targetFtpPct: 0.90, cadenceTarget: 102 },
      { label: 'Ready to Ride', durationSec: 30, targetFtpPct: 0.55, cadenceTarget: 84 },
    ],
  },
  {
    id: 'warmup-10',
    name: '10m Power Zone Warmup',
    description: 'Classic Peloton warmup: flat road, spin-ups, and a short Z3 build before a main class.',
    category: 'warmup-cooldown',
    steps: [
      { label: 'Flat Road (Z1)', durationSec: 180, targetFtpPct: 0.50, cadenceTarget: 82 },
      ...repeatSteps(3, (i) => [
        { label: `Spin-Up #${i + 1}`, durationSec: 30, targetFtpPct: 0.78, cadenceTarget: 102 },
        { label: `Easy Spin #${i + 1}`, durationSec: 30, targetFtpPct: 0.52, cadenceTarget: 84 },
      ]),
      { label: 'Endurance Build (Z2)', durationSec: 120, targetFtpPct: 0.68, cadenceTarget: 88 },
      { label: 'Tempo Opener (Z3)', durationSec: 60, targetFtpPct: 0.84, cadenceTarget: 92 },
      { label: 'Easy Reset (Z1)', durationSec: 60, targetFtpPct: 0.50, cadenceTarget: 82 },
    ],
  },
  {
    id: 'cooldown-5',
    name: '5m Cool Down Ride',
    description: 'Gradually flush the legs and bring heart rate down after a hard effort.',
    category: 'warmup-cooldown',
    steps: [
      { label: 'Flush Spin (Z2)', durationSec: 120, targetFtpPct: 0.60, cadenceTarget: 85 },
      { label: 'Easy Recovery (Z1)', durationSec: 120, targetFtpPct: 0.48, cadenceTarget: 78 },
      { label: 'Feather Light Spin', durationSec: 60, targetFtpPct: 0.38, cadenceTarget: 72 },
    ],
  },
  {
    id: 'cooldown-10',
    name: '10m Recovery Cool Down',
    description: 'Extended gentle spin-down from low Z2 into relaxed Z1 recovery.',
    category: 'warmup-cooldown',
    steps: [
      { label: 'Gentle Aerobic Flush', durationSec: 240, targetFtpPct: 0.60, cadenceTarget: 84 },
      { label: 'Relaxed Z1 Spin', durationSec: 240, targetFtpPct: 0.48, cadenceTarget: 78 },
      { label: 'Final Easy Spin', durationSec: 120, targetFtpPct: 0.38, cadenceTarget: 72 },
    ],
  },

  // --- Low Impact ---
  {
    id: 'low-impact-20',
    name: '20m Low Impact Ride',
    description: 'Seated, knee-friendly cadence drills and smooth Z1–Z2 endurance with zero out-of-the-saddle spikes.',
    category: 'low-impact',
    steps: [
      { label: 'Easy Warmup (Z1)', durationSec: 240, targetFtpPct: 0.50, cadenceTarget: 82 },
      { label: 'Smooth Pedal Stroke (Z2)', durationSec: 300, targetFtpPct: 0.65, cadenceTarget: 86 },
      { label: 'Cadence Focus (Z2)', durationSec: 240, targetFtpPct: 0.70, cadenceTarget: 92 },
      { label: 'Steady Seated Spin (Z2)', durationSec: 240, targetFtpPct: 0.64, cadenceTarget: 84 },
      { label: 'Cool Down (Z1)', durationSec: 180, targetFtpPct: 0.46, cadenceTarget: 78 },
    ],
  },
  {
    id: 'low-impact-30',
    name: '30m Low Impact Ride',
    description: '30 minutes of seated aerobic work staying below 50% resistance feel with steady Z2/low-Z3 cadence blocks.',
    category: 'low-impact',
    steps: [
      { label: 'Warmup (Z1)', durationSec: 300, targetFtpPct: 0.50, cadenceTarget: 82 },
      { label: 'Endurance Block #1 (Z2)', durationSec: 420, targetFtpPct: 0.66, cadenceTarget: 88 },
      { label: 'Light Tempo Seated (Z3)', durationSec: 240, targetFtpPct: 0.78, cadenceTarget: 90 },
      { label: 'Easy Recovery (Z1)', durationSec: 120, targetFtpPct: 0.52, cadenceTarget: 82 },
      { label: 'Endurance Block #2 (Z2)', durationSec: 480, targetFtpPct: 0.68, cadenceTarget: 88 },
      { label: 'Cool Down (Z1)', durationSec: 240, targetFtpPct: 0.45, cadenceTarget: 76 },
    ],
  },

  // --- Power Zone Endurance (PZE) ---
  {
    id: 'pze-15',
    name: '15m Power Zone Endurance',
    description: 'Compact Z2/Z3 aerobic maintenance session ideal for stacking or busy mornings.',
    category: 'pze',
    steps: [
      { label: 'Warmup (Z1)', durationSec: 180, targetFtpPct: 0.52, cadenceTarget: 84 },
      { label: 'Endurance (Z2)', durationSec: 240, targetFtpPct: 0.68, cadenceTarget: 88 },
      { label: 'Tempo (Z3)', durationSec: 180, targetFtpPct: 0.82, cadenceTarget: 90 },
      { label: 'Endurance (Z2)', durationSec: 180, targetFtpPct: 0.68, cadenceTarget: 86 },
      { label: 'Cool Down (Z1)', durationSec: 120, targetFtpPct: 0.48, cadenceTarget: 80 },
    ],
  },
  {
    id: 'pze-20',
    name: '20m Power Zone Endurance',
    description: 'Alternating Zone 2 and Zone 3 endurance blocks to build aerobic efficiency.',
    category: 'pze',
    steps: [
      { label: 'Warmup (Z1)', durationSec: 240, targetFtpPct: 0.52, cadenceTarget: 84 },
      { label: 'Endurance (Z2)', durationSec: 240, targetFtpPct: 0.68, cadenceTarget: 88 },
      { label: 'Tempo (Z3)', durationSec: 240, targetFtpPct: 0.83, cadenceTarget: 90 },
      { label: 'Endurance (Z2)', durationSec: 180, targetFtpPct: 0.68, cadenceTarget: 86 },
      { label: 'Tempo (Z3)', durationSec: 180, targetFtpPct: 0.83, cadenceTarget: 90 },
      { label: 'Cool Down (Z1)', durationSec: 120, targetFtpPct: 0.48, cadenceTarget: 80 },
    ],
  },
  {
    id: 'z2-aerobic-30',
    name: '30m Aerobic Base (Z2)',
    description: 'Steady Zone 2 endurance spin for weight loss, aerobic base, and general fitness.',
    category: 'pze',
    steps: [
      { label: 'Easy Warmup', durationSec: 300, targetFtpPct: 0.55, cadenceTarget: 85 },
      { label: 'Steady Aerobic Z2', durationSec: 1200, targetFtpPct: 0.70, cadenceTarget: 88 },
      { label: 'Cool Down', durationSec: 300, targetFtpPct: 0.50, cadenceTarget: 80 },
    ],
  },
  {
    id: 'pze-30',
    name: '30m Power Zone Endurance (Z2/Z3)',
    description: 'Classic Peloton 30-min PZE alternating 4-min Zone 3 tempo and 3-min Zone 2 base blocks.',
    category: 'pze',
    steps: [
      { label: 'Warmup (Z1–Z2)', durationSec: 360, targetFtpPct: 0.56, cadenceTarget: 85 },
      { label: 'Tempo #1 (Z3)', durationSec: 240, targetFtpPct: 0.83, cadenceTarget: 90 },
      { label: 'Endurance #1 (Z2)', durationSec: 180, targetFtpPct: 0.68, cadenceTarget: 86 },
      { label: 'Tempo #2 (Z3)', durationSec: 240, targetFtpPct: 0.84, cadenceTarget: 90 },
      { label: 'Endurance #2 (Z2)', durationSec: 180, targetFtpPct: 0.68, cadenceTarget: 86 },
      { label: 'Tempo #3 (Z3)', durationSec: 240, targetFtpPct: 0.84, cadenceTarget: 90 },
      { label: 'Endurance #3 (Z2)', durationSec: 180, targetFtpPct: 0.68, cadenceTarget: 86 },
      { label: 'Cool Down (Z1)', durationSec: 180, targetFtpPct: 0.48, cadenceTarget: 80 },
    ],
  },
  {
    id: 'pze-45',
    name: '45m Power Zone Endurance',
    description: '45 minutes of sustained Zone 2 and Zone 3 intervals for deep aerobic endurance.',
    category: 'pze',
    steps: [
      { label: 'Warmup (Z1–Z2)', durationSec: 480, targetFtpPct: 0.56, cadenceTarget: 85 },
      { label: 'Tempo #1 (Z3)', durationSec: 360, targetFtpPct: 0.83, cadenceTarget: 90 },
      { label: 'Endurance #1 (Z2)', durationSec: 240, targetFtpPct: 0.68, cadenceTarget: 86 },
      { label: 'Tempo #2 (Z3)', durationSec: 360, targetFtpPct: 0.84, cadenceTarget: 90 },
      { label: 'Endurance #2 (Z2)', durationSec: 240, targetFtpPct: 0.68, cadenceTarget: 86 },
      { label: 'Tempo #3 (Z3)', durationSec: 420, targetFtpPct: 0.84, cadenceTarget: 90 },
      { label: 'Endurance #3 (Z2)', durationSec: 300, targetFtpPct: 0.68, cadenceTarget: 86 },
      { label: 'Cool Down (Z1)', durationSec: 300, targetFtpPct: 0.48, cadenceTarget: 80 },
    ],
  },
  {
    id: 'pze-60',
    name: '60m Power Zone Endurance',
    description: 'Full 60-minute weekend endurance builder staying strictly inside Zones 2 & 3.',
    category: 'pze',
    steps: [
      { label: 'Warmup (Z1–Z2)', durationSec: 600, targetFtpPct: 0.56, cadenceTarget: 85 },
      { label: 'Endurance Base (Z2)', durationSec: 360, targetFtpPct: 0.68, cadenceTarget: 86 },
      { label: 'Tempo #1 (Z3)', durationSec: 480, targetFtpPct: 0.83, cadenceTarget: 90 },
      { label: 'Endurance #2 (Z2)', durationSec: 300, targetFtpPct: 0.68, cadenceTarget: 86 },
      { label: 'Tempo #2 (Z3)', durationSec: 480, targetFtpPct: 0.84, cadenceTarget: 90 },
      { label: 'Endurance #3 (Z2)', durationSec: 300, targetFtpPct: 0.68, cadenceTarget: 86 },
      { label: 'Tempo #3 (Z3)', durationSec: 480, targetFtpPct: 0.83, cadenceTarget: 90 },
      { label: 'Endurance Finish (Z2)', durationSec: 300, targetFtpPct: 0.68, cadenceTarget: 86 },
      { label: 'Cool Down (Z1)', durationSec: 300, targetFtpPct: 0.48, cadenceTarget: 80 },
    ],
  },

  // --- Power Zone (PZ) ---
  {
    id: 'pz-20',
    name: '20m Power Zone Ride',
    description: 'Focused Zone 3/Zone 4 threshold progression in 20 minutes.',
    category: 'pz',
    steps: [
      { label: 'Warmup (Z1–Z2)', durationSec: 240, targetFtpPct: 0.56, cadenceTarget: 85 },
      { label: 'Tempo (Z3)', durationSec: 180, targetFtpPct: 0.84, cadenceTarget: 88 },
      { label: 'Threshold #1 (Z4)', durationSec: 180, targetFtpPct: 0.98, cadenceTarget: 90 },
      { label: 'Recovery (Z1)', durationSec: 120, targetFtpPct: 0.50, cadenceTarget: 80 },
      { label: 'Threshold #2 (Z4)', durationSec: 240, targetFtpPct: 1.00, cadenceTarget: 90 },
      { label: 'VO2 Finisher (Z5)', durationSec: 60, targetFtpPct: 1.12, cadenceTarget: 94 },
      { label: 'Cool Down (Z1)', durationSec: 180, targetFtpPct: 0.48, cadenceTarget: 80 },
    ],
  },
  {
    id: 'pz-30',
    name: '30m Power Zone Ride',
    description: 'Peloton staple 30-min PZ ride with Zone 4 threshold intervals and Zone 5 kicks.',
    category: 'pz',
    steps: [
      { label: 'Warmup (Z1–Z2)', durationSec: 360, targetFtpPct: 0.56, cadenceTarget: 85 },
      { label: 'Tempo Opener (Z3)', durationSec: 180, targetFtpPct: 0.85, cadenceTarget: 88 },
      { label: 'Threshold #1 (Z4)', durationSec: 240, targetFtpPct: 0.98, cadenceTarget: 90 },
      { label: 'Recovery #1 (Z1)', durationSec: 120, targetFtpPct: 0.50, cadenceTarget: 80 },
      { label: 'Threshold #2 (Z4)', durationSec: 240, targetFtpPct: 1.00, cadenceTarget: 90 },
      { label: 'VO2 Push (Z5)', durationSec: 60, targetFtpPct: 1.12, cadenceTarget: 95 },
      { label: 'Recovery #2 (Z1)', durationSec: 120, targetFtpPct: 0.50, cadenceTarget: 80 },
      { label: 'Threshold #3 (Z4)', durationSec: 240, targetFtpPct: 1.00, cadenceTarget: 90 },
      { label: 'VO2 Kick (Z5)', durationSec: 60, targetFtpPct: 1.14, cadenceTarget: 95 },
      { label: 'Cool Down (Z1)', durationSec: 180, targetFtpPct: 0.48, cadenceTarget: 80 },
    ],
  },
  {
    id: 'sweet-spot-36',
    name: '36m Sweet Spot (3×6m)',
    description: 'Three sub-threshold blocks at 88–92% FTP with 3-minute recoveries.',
    category: 'pz',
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
    id: 'pz-45',
    name: '45m Power Zone Ride',
    description: 'Classic 45-min Power Zone ladder climbing through Zones 3, 4, and 5.',
    category: 'pz',
    steps: [
      { label: 'Warmup (Z1–Z2)', durationSec: 480, targetFtpPct: 0.56, cadenceTarget: 85 },
      { label: 'Tempo (Z3)', durationSec: 240, targetFtpPct: 0.85, cadenceTarget: 88 },
      { label: 'Threshold #1 (Z4)', durationSec: 300, targetFtpPct: 0.98, cadenceTarget: 90 },
      { label: 'Recovery #1 (Z1)', durationSec: 180, targetFtpPct: 0.50, cadenceTarget: 80 },
      { label: 'Threshold #2 (Z4)', durationSec: 300, targetFtpPct: 1.00, cadenceTarget: 90 },
      { label: 'VO2 Max #1 (Z5)', durationSec: 120, targetFtpPct: 1.13, cadenceTarget: 94 },
      { label: 'Recovery #2 (Z1)', durationSec: 180, targetFtpPct: 0.50, cadenceTarget: 80 },
      { label: 'Threshold #3 (Z4)', durationSec: 360, targetFtpPct: 0.99, cadenceTarget: 90 },
      { label: 'VO2 Max #2 (Z5)', durationSec: 120, targetFtpPct: 1.15, cadenceTarget: 95 },
      { label: 'Recovery #3 (Z1)', durationSec: 120, targetFtpPct: 0.50, cadenceTarget: 80 },
      { label: 'Cool Down (Z1)', durationSec: 300, targetFtpPct: 0.46, cadenceTarget: 78 },
    ],
  },
  {
    id: 'pz-60',
    name: '60m Power Zone Threshold',
    description: 'Four 7-minute Zone 4 threshold blocks anchored by steady Zone 2 recoveries.',
    category: 'pz',
    steps: [
      { label: 'Warmup (Z1–Z2)', durationSec: 600, targetFtpPct: 0.58, cadenceTarget: 85 },
      ...repeatSteps(4, (i) => [
        { label: `Threshold #${i + 1} (Z4)`, durationSec: 420, targetFtpPct: 0.98, cadenceTarget: 90 },
        { label: `Active Recovery #${i + 1} (Z2)`, durationSec: 240, targetFtpPct: 0.62, cadenceTarget: 84 },
      ]),
      { label: 'Cool Down (Z1)', durationSec: 360, targetFtpPct: 0.46, cadenceTarget: 78 },
    ],
  },

  // --- Power Zone Max (PZ Max) ---
  {
    id: 'pz-max-20',
    name: '20m Power Zone Max',
    description: 'High-intensity Zone 5 & Zone 6 anaerobic intervals with full Zone 1 recoveries.',
    category: 'pz-max',
    steps: [
      { label: 'Warmup (Z1–Z2)', durationSec: 300, targetFtpPct: 0.58, cadenceTarget: 86 },
      ...repeatSteps(4, (i) => [
        { label: `Anaerobic Surge #${i + 1} (Z6)`, durationSec: 60, targetFtpPct: 1.32, cadenceTarget: 96 },
        { label: `Recovery #${i + 1} (Z1)`, durationSec: 120, targetFtpPct: 0.48, cadenceTarget: 80 },
      ]),
      { label: 'Cool Down (Z1)', durationSec: 180, targetFtpPct: 0.45, cadenceTarget: 78 },
    ],
  },
  {
    id: 'pz-max-30',
    name: '30m Power Zone Max (Z5/Z6/Z7)',
    description: 'Top-end VO2, anaerobic capacity, and neuromuscular sprint intervals.',
    category: 'pz-max',
    steps: [
      { label: 'Warmup (Z1–Z2)', durationSec: 420, targetFtpPct: 0.58, cadenceTarget: 86 },
      ...repeatSteps(3, (i) => [
        { label: `VO2 Max #${i + 1} (Z5)`, durationSec: 120, targetFtpPct: 1.15, cadenceTarget: 94 },
        { label: `Recovery #${i + 1} (Z1)`, durationSec: 120, targetFtpPct: 0.48, cadenceTarget: 80 },
      ]),
      ...repeatSteps(4, (i) => [
        { label: `Max Sprint #${i + 1} (Z7)`, durationSec: 30, targetFtpPct: 1.60, cadenceTarget: 105 },
        { label: `Spin Recovery #${i + 1} (Z1)`, durationSec: 90, targetFtpPct: 0.46, cadenceTarget: 78 },
      ]),
      { label: 'Cool Down (Z1)', durationSec: 180, targetFtpPct: 0.45, cadenceTarget: 78 },
    ],
  },
  {
    id: 'pz-max-45',
    name: '45m Power Zone Max',
    description: 'Two hard anaerobic sets combining Z5 VO2 builds and Z6 punches with generous recovery.',
    category: 'pz-max',
    steps: [
      { label: 'Warmup (Z1–Z2)', durationSec: 540, targetFtpPct: 0.58, cadenceTarget: 86 },
      ...repeatSteps(4, (i) => [
        { label: `VO2 Block #${i + 1} (Z5)`, durationSec: 150, targetFtpPct: 1.14, cadenceTarget: 94 },
        { label: `Recovery #${i + 1} (Z1)`, durationSec: 150, targetFtpPct: 0.48, cadenceTarget: 80 },
      ]),
      ...repeatSteps(4, (i) => [
        { label: `Anaerobic Punch #${i + 1} (Z6)`, durationSec: 60, targetFtpPct: 1.35, cadenceTarget: 98 },
        { label: `Easy Flush #${i + 1} (Z1)`, durationSec: 120, targetFtpPct: 0.46, cadenceTarget: 80 },
      ]),
      { label: 'Cool Down (Z1)', durationSec: 240, targetFtpPct: 0.45, cadenceTarget: 78 },
    ],
  },

  // --- Tabata / HIIT ---
  {
    id: 'tabata-15',
    name: '15m Tabata Ride (20s/10s)',
    description: 'Two classic 4-minute Tabata blocks (8× 20s all-out / 10s rest) with warmup and cooldown.',
    category: 'hiit',
    steps: [
      { label: 'Warmup (Z1–Z2)', durationSec: 240, targetFtpPct: 0.58, cadenceTarget: 86 },
      ...repeatSteps(8, (i) => [
        { label: `Tabata 1 · Effort ${i + 1}`, durationSec: 20, targetFtpPct: 1.40, cadenceTarget: 100 },
        { label: `Tabata 1 · Rest ${i + 1}`, durationSec: 10, targetFtpPct: 0.42, cadenceTarget: 75 },
      ]),
      { label: 'Mid-Ride Recovery', durationSec: 60, targetFtpPct: 0.48, cadenceTarget: 80 },
      ...repeatSteps(8, (i) => [
        { label: `Tabata 2 · Effort ${i + 1}`, durationSec: 20, targetFtpPct: 1.42, cadenceTarget: 100 },
        { label: `Tabata 2 · Rest ${i + 1}`, durationSec: 10, targetFtpPct: 0.42, cadenceTarget: 75 },
      ]),
      { label: 'Cool Down (Z1)', durationSec: 120, targetFtpPct: 0.45, cadenceTarget: 76 },
    ],
  },
  {
    id: 'tabata-20',
    name: '20m Tabata Ride (3 Blocks)',
    description: 'Three 4-minute Tabata rounds (20s on / 10s off) separated by 1-minute flushes.',
    category: 'hiit',
    steps: [
      { label: 'Warmup (Z1–Z2)', durationSec: 240, targetFtpPct: 0.58, cadenceTarget: 86 },
      ...repeatSteps(8, (i) => [
        { label: `Set 1 · Sprint ${i + 1}`, durationSec: 20, targetFtpPct: 1.38, cadenceTarget: 100 },
        { label: `Set 1 · Rest ${i + 1}`, durationSec: 10, targetFtpPct: 0.42, cadenceTarget: 75 },
      ]),
      { label: 'Recovery Between Sets', durationSec: 60, targetFtpPct: 0.48, cadenceTarget: 80 },
      ...repeatSteps(8, (i) => [
        { label: `Set 2 · Sprint ${i + 1}`, durationSec: 20, targetFtpPct: 1.40, cadenceTarget: 100 },
        { label: `Set 2 · Rest ${i + 1}`, durationSec: 10, targetFtpPct: 0.42, cadenceTarget: 75 },
      ]),
      { label: 'Recovery Between Sets', durationSec: 60, targetFtpPct: 0.48, cadenceTarget: 80 },
      ...repeatSteps(8, (i) => [
        { label: `Set 3 · Sprint ${i + 1}`, durationSec: 20, targetFtpPct: 1.44, cadenceTarget: 102 },
        { label: `Set 3 · Rest ${i + 1}`, durationSec: 10, targetFtpPct: 0.42, cadenceTarget: 75 },
      ]),
      { label: 'Cool Down (Z1)', durationSec: 120, targetFtpPct: 0.45, cadenceTarget: 76 },
    ],
  },
  {
    id: 'hiit-hills-30',
    name: '30m HIIT & Hills',
    description: '15 minutes of sharp 45s/45s HIIT surges followed by heavy cadence-drop climbs.',
    category: 'hiit',
    steps: [
      { label: 'Warmup (Z1–Z2)', durationSec: 300, targetFtpPct: 0.56, cadenceTarget: 85 },
      ...repeatSteps(6, (i) => [
        { label: `HIIT Push #${i + 1} (Z6)`, durationSec: 45, targetFtpPct: 1.28, cadenceTarget: 98 },
        { label: `HIIT Rest #${i + 1} (Z1)`, durationSec: 45, targetFtpPct: 0.48, cadenceTarget: 80 },
      ]),
      { label: 'Transition Flush (Z2)', durationSec: 120, targetFtpPct: 0.60, cadenceTarget: 84 },
      { label: 'Heavy Hill #1 (Z4)', durationSec: 180, targetFtpPct: 0.96, cadenceTarget: 72 },
      { label: 'Crest Recovery (Z1)', durationSec: 90, targetFtpPct: 0.50, cadenceTarget: 82 },
      { label: 'Heavy Hill #2 (Z4–Z5)', durationSec: 180, targetFtpPct: 1.05, cadenceTarget: 70 },
      { label: 'Crest Recovery (Z1)', durationSec: 90, targetFtpPct: 0.50, cadenceTarget: 82 },
      { label: 'Final Summit Push (Z5)', durationSec: 120, targetFtpPct: 1.12, cadenceTarget: 74 },
      { label: 'Cool Down (Z1)', durationSec: 180, targetFtpPct: 0.45, cadenceTarget: 78 },
    ],
  },

  // --- Climb Rides ---
  {
    id: 'climb-20',
    name: '20m Climb Ride',
    description: 'Progressive resistance climb stepping from Z3 tempo to a standing Z5 summit push.',
    category: 'climb',
    steps: [
      { label: 'Approach Warmup (Z2)', durationSec: 240, targetFtpPct: 0.60, cadenceTarget: 84 },
      { label: 'Lower Slopes (Z3)', durationSec: 240, targetFtpPct: 0.84, cadenceTarget: 76 },
      { label: 'Mid-Mountain Grind (Z4)', durationSec: 240, targetFtpPct: 0.96, cadenceTarget: 72 },
      { label: 'Switchback Pitch (Z4)', durationSec: 180, targetFtpPct: 1.02, cadenceTarget: 68 },
      { label: 'Summit Attack (Z5)', durationSec: 120, targetFtpPct: 1.14, cadenceTarget: 70 },
      { label: 'Descent Spin (Z1)', durationSec: 180, targetFtpPct: 0.46, cadenceTarget: 82 },
    ],
  },
  {
    id: 'climb-30',
    name: '30m Climb Ride',
    description: 'Two sustained low-cadence mountain ascents with a brief valley recovery in between.',
    category: 'climb',
    steps: [
      { label: 'Warmup Spin (Z1–Z2)', durationSec: 300, targetFtpPct: 0.58, cadenceTarget: 85 },
      { label: 'Climb 1 · Base (Z3)', durationSec: 240, targetFtpPct: 0.84, cadenceTarget: 76 },
      { label: 'Climb 1 · Steep Pitch (Z4)', durationSec: 240, targetFtpPct: 0.98, cadenceTarget: 70 },
      { label: 'Climb 1 · Crest (Z5)', durationSec: 60, targetFtpPct: 1.12, cadenceTarget: 72 },
      { label: 'Valley Recovery (Z1)', durationSec: 180, targetFtpPct: 0.50, cadenceTarget: 84 },
      { label: 'Climb 2 · Base (Z3)', durationSec: 180, targetFtpPct: 0.86, cadenceTarget: 76 },
      { label: 'Climb 2 · Threshold Grind (Z4)', durationSec: 300, targetFtpPct: 1.00, cadenceTarget: 68 },
      { label: 'Summit Kick (Z5)', durationSec: 120, targetFtpPct: 1.15, cadenceTarget: 72 },
      { label: 'Cool Down Descent (Z1)', durationSec: 180, targetFtpPct: 0.45, cadenceTarget: 80 },
    ],
  },
  {
    id: 'climb-45',
    name: '45m Alpine Climb',
    description: 'Long hors-catégorie mountain pass with steady torque blocks and out-of-the-saddle surges.',
    category: 'climb',
    steps: [
      { label: 'Valley Warmup (Z1–Z2)', durationSec: 420, targetFtpPct: 0.58, cadenceTarget: 85 },
      { label: 'Foothills (Z3)', durationSec: 360, targetFtpPct: 0.83, cadenceTarget: 78 },
      { label: 'Mid-Pass Grind (Z4)', durationSec: 360, targetFtpPct: 0.96, cadenceTarget: 72 },
      { label: 'False Flat Recovery (Z2)', durationSec: 180, targetFtpPct: 0.66, cadenceTarget: 84 },
      { label: 'Hairpin Pitch #1 (Z4)', durationSec: 360, targetFtpPct: 1.00, cadenceTarget: 70 },
      { label: 'Hairpin Surge (Z5)', durationSec: 120, targetFtpPct: 1.12, cadenceTarget: 74 },
      { label: 'Brief Catch-Breath (Z2)', durationSec: 180, targetFtpPct: 0.64, cadenceTarget: 84 },
      { label: 'Final Ascent (Z4)', durationSec: 300, targetFtpPct: 1.02, cadenceTarget: 68 },
      { label: 'Summit Sprint (Z5–Z6)', durationSec: 120, targetFtpPct: 1.20, cadenceTarget: 76 },
      { label: 'Cool Down Spin (Z1)', durationSec: 300, targetFtpPct: 0.46, cadenceTarget: 80 },
    ],
  },

  // --- FTP Tests ---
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
