import {
  ProgramEnrollment,
  ProgramRideContext,
  ProgramSlotCompletion,
  Workout,
} from '../types';
import { buildStackedWorkout, getWorkoutDurationSec } from './workoutSteps';

export interface PzProgramSlot {
  id: string;
  week: 1 | 2 | 3 | 4;
  dayIndex: number;
  title: string;
  workoutId: string;
  focusNote: string;
  recommendedWarmupId?: string;
  recommendedCooldownId?: string;
  isFtpTest?: boolean;
  ftpTestRole?: 'baseline' | 'retest';
}

export interface PzProgramWeekMeta {
  week: 1 | 2 | 3 | 4;
  title: string;
  summary: string;
}

export interface PzProgram {
  id: string;
  name: string;
  tagline: string;
  description: string;
  level: string;
  weeks: 4;
  ridesPerWeekLabel: string;
  weekMeta: PzProgramWeekMeta[];
  slots: PzProgramSlot[];
}

export interface ProgramWeekProgress {
  week: 1 | 2 | 3 | 4;
  title: string;
  summary: string;
  slots: PzProgramSlot[];
  completedCount: number;
  totalCount: number;
  isComplete: boolean;
}

export interface ProgramProgressSummary {
  program: PzProgram;
  completedCount: number;
  totalCount: number;
  pct: number;
  isComplete: boolean;
  currentWeek: 1 | 2 | 3 | 4;
  nextSlot: PzProgramSlot | null;
  /** 1-based ride index within its week (e.g., Week 2 · Ride 3). */
  nextSlotWeekRideNumber: number | null;
  /** 1-based overall ride index across the 4-week program. */
  nextSlotOverallNumber: number | null;
  weekSummaries: ProgramWeekProgress[];
}

export interface ProgramFtpProgression {
  startFtp: number;
  currentFtp: number;
  deltaW: number;
  deltaPct: number;
  hasChange: boolean;
  hasWeek4RetestCompleted: boolean;
  shouldShow: boolean;
}

export const PZ_PROGRAMS: PzProgram[] = [
  {
    id: 'discover-pz',
    name: 'Discover Your Power Zones',
    tagline: 'Learn all 7 zones, establish your FTP, and build your aerobic base.',
    description:
      'A classic 4-week Peloton-style introduction to Power Zone training. Establish your baseline FTP in Week 1, build durable aerobic fitness in Week 2, tackle Zone 4 threshold in Week 3, and taper into a Week 4 FTP Re-Test.',
    level: 'Beginner – Intermediate',
    weeks: 4,
    ridesPerWeekLabel: '3–4 rides/week',
    weekMeta: [
      {
        week: 1,
        title: 'Meet Your Zones & Baseline FTP',
        summary: 'Learn smooth cadence control, preview Z2/Z3 pacing, and set your starting FTP.',
      },
      {
        week: 2,
        title: 'Aerobic Base & Endurance (PZE)',
        summary: 'Build cardiovascular efficiency with steady Zone 2 and Zone 3 endurance blocks.',
      },
      {
        week: 3,
        title: 'Power Zone & Threshold Intervals',
        summary: 'Step up into Zone 4 threshold, Sweet Spot, and brief Zone 5 finishes.',
      },
      {
        week: 4,
        title: 'Taper & FTP Re-Test',
        summary: 'Shed fatigue with crisp openers and re-test your 20-minute FTP to unlock new zones.',
      },
    ],
    slots: [
      // Week 1 (4 rides)
      {
        id: 'discover-w1-r1',
        week: 1,
        dayIndex: 1,
        title: '20m Low Impact Ride',
        workoutId: 'low-impact-20',
        focusNote: 'Dial in smooth seated cadence and feel the jump from Zone 1 recovery to Zone 2 base.',
        recommendedWarmupId: 'warmup-5',
        recommendedCooldownId: 'cooldown-5',
      },
      {
        id: 'discover-w1-r2',
        week: 1,
        dayIndex: 3,
        title: '20m Power Zone Endurance',
        workoutId: 'pze-20',
        focusNote: 'Practice holding steady Z2 & Z3 output by cadence and resistance ahead of testing.',
        recommendedWarmupId: 'warmup-5',
        recommendedCooldownId: 'cooldown-5',
      },
      {
        id: 'discover-w1-r3',
        week: 1,
        dayIndex: 5,
        title: '20-Minute FTP Test',
        workoutId: 'ftp-test-20',
        focusNote: 'Establish your baseline FTP: pace the first 10 minutes controlled, then build to the finish.',
        recommendedWarmupId: 'warmup-10',
        recommendedCooldownId: 'cooldown-10',
        isFtpTest: true,
        ftpTestRole: 'baseline',
      },
      {
        id: 'discover-w1-r4',
        week: 1,
        dayIndex: 7,
        title: '20m Low Impact Recovery',
        workoutId: 'low-impact-20',
        focusNote: 'Flush the legs after your FTP test with relaxed, knee-friendly Zone 1–2 spinning.',
        recommendedWarmupId: 'warmup-5',
        recommendedCooldownId: 'cooldown-5',
      },
      // Week 2 (4 rides)
      {
        id: 'discover-w2-r1',
        week: 2,
        dayIndex: 1,
        title: '30m Aerobic Base (Z2)',
        workoutId: 'z2-aerobic-30',
        focusNote: 'Settle into your calibrated Zone 2—conversational effort that builds aerobic durability.',
        recommendedWarmupId: 'warmup-5',
        recommendedCooldownId: 'cooldown-5',
      },
      {
        id: 'discover-w2-r2',
        week: 2,
        dayIndex: 3,
        title: '30m Power Zone Endurance (Z2/Z3)',
        workoutId: 'pze-30',
        focusNote: 'Alternate 4-min Zone 3 tempo and 3-min Zone 2 base without drifting into Zone 4.',
        recommendedWarmupId: 'warmup-5',
        recommendedCooldownId: 'cooldown-5',
      },
      {
        id: 'discover-w2-r3',
        week: 2,
        dayIndex: 5,
        title: '30m Low Impact Ride',
        workoutId: 'low-impact-30',
        focusNote: 'Active recovery with smooth seated cadence drills and controlled aerobic work.',
        recommendedWarmupId: 'warmup-5',
        recommendedCooldownId: 'cooldown-5',
      },
      {
        id: 'discover-w2-r4',
        week: 2,
        dayIndex: 7,
        title: '45m Power Zone Endurance',
        workoutId: 'pze-45',
        focusNote: 'Weekend endurance builder: lock into steady Z2/Z3 pacing and hydrate early.',
        recommendedWarmupId: 'warmup-5',
        recommendedCooldownId: 'cooldown-10',
      },
      // Week 3 (4 rides)
      {
        id: 'discover-w3-r1',
        week: 3,
        dayIndex: 1,
        title: '20m Power Zone Ride',
        workoutId: 'pz-20',
        focusNote: 'First focused taste of Zone 4 threshold plus a 60-second Z5 kick—trust your zones.',
        recommendedWarmupId: 'warmup-10',
        recommendedCooldownId: 'cooldown-5',
      },
      {
        id: 'discover-w3-r2',
        week: 3,
        dayIndex: 3,
        title: '30m Power Zone Endurance (Z2/Z3)',
        workoutId: 'pze-30',
        focusNote: 'Aerobic consolidation between harder days—keep the pedal stroke light in Z2/Z3.',
        recommendedWarmupId: 'warmup-5',
        recommendedCooldownId: 'cooldown-5',
      },
      {
        id: 'discover-w3-r3',
        week: 3,
        dayIndex: 5,
        title: '30m Power Zone Ride',
        workoutId: 'pz-30',
        focusNote: 'Three Zone 4 threshold blocks with Z5 pushes—focus on relaxed shoulders and breathing.',
        recommendedWarmupId: 'warmup-10',
        recommendedCooldownId: 'cooldown-5',
      },
      {
        id: 'discover-w3-r4',
        week: 3,
        dayIndex: 7,
        title: '36m Sweet Spot (3×6m)',
        workoutId: 'sweet-spot-36',
        focusNote: 'High-return 88–92% FTP sweet spot blocks to push your sustainable ceiling upward.',
        recommendedWarmupId: 'warmup-5',
        recommendedCooldownId: 'cooldown-10',
      },
      // Week 4 (3 rides)
      {
        id: 'discover-w4-r1',
        week: 4,
        dayIndex: 1,
        title: '30m Power Zone Ride',
        workoutId: 'pz-30',
        focusNote: 'Final sharpening ride—hit Zone 4 cleanly without digging a deep fatigue hole.',
        recommendedWarmupId: 'warmup-5',
        recommendedCooldownId: 'cooldown-5',
      },
      {
        id: 'discover-w4-r2',
        week: 4,
        dayIndex: 4,
        title: '15m Power Zone Endurance',
        workoutId: 'pze-15',
        focusNote: 'Short pre-test opener to keep legs crisp and fresh heading into your re-test.',
        recommendedWarmupId: 'warmup-5',
        recommendedCooldownId: 'cooldown-5',
      },
      {
        id: 'discover-w4-r3',
        week: 4,
        dayIndex: 6,
        title: '20-Minute FTP Re-Test',
        workoutId: 'ftp-test-20',
        focusNote: 'Week 4 FTP Re-Test: start near your old FTP, build every 5 minutes, and unlock new zones.',
        recommendedWarmupId: 'warmup-10',
        recommendedCooldownId: 'cooldown-10',
        isFtpTest: true,
        ftpTestRole: 'retest',
      },
    ],
  },
  {
    id: 'build-pz',
    name: 'Build Your Power Zones',
    tagline: 'Progressive overload across PZE, Threshold, and PZ Max to raise your FTP.',
    description:
      'A structured 4-week progressive-overload training block (4 rides/week). Stack aerobic volume with sustained Zone 4 threshold ladders and Zone 5–7 PZ Max bursts, then deload in Week 4 for a breakthrough FTP Re-Test.',
    level: 'Intermediate – Advanced',
    weeks: 4,
    ridesPerWeekLabel: '4 rides/week',
    weekMeta: [
      {
        week: 1,
        title: 'Foundation & Speed Primer',
        summary: 'Re-anchor Z2/Z3 efficiency while waking up threshold and anaerobic snap.',
      },
      {
        week: 2,
        title: 'Volume & Sweet Spot Build',
        summary: 'Extend time at Sweet Spot and threshold and stretch weekend endurance to 60 minutes.',
      },
      {
        week: 3,
        title: 'Peak Overload (Threshold + PZ Max)',
        summary: 'Highest training stress week: 60m Z4 threshold, 45m PZ Max, and a 60m PZE closer.',
      },
      {
        week: 4,
        title: 'Deload, Openers & FTP Re-Test',
        summary: 'Shed cumulative fatigue with low-impact spinning and short openers before testing.',
      },
    ],
    slots: [
      // Week 1 (4 rides)
      {
        id: 'build-w1-r1',
        week: 1,
        dayIndex: 1,
        title: '30m Power Zone Endurance (Z2/Z3)',
        workoutId: 'pze-30',
        focusNote: 'Reset into Zone 2/3 rhythm and check heart-rate stability at steady wattage.',
        recommendedWarmupId: 'warmup-5',
        recommendedCooldownId: 'cooldown-5',
      },
      {
        id: 'build-w1-r2',
        week: 1,
        dayIndex: 3,
        title: '30m Power Zone Ride',
        workoutId: 'pz-30',
        focusNote: 'Sharpen Zone 4 threshold feel with controlled Zone 5 kicks at the end of sets.',
        recommendedWarmupId: 'warmup-10',
        recommendedCooldownId: 'cooldown-5',
      },
      {
        id: 'build-w1-r3',
        week: 1,
        dayIndex: 5,
        title: '20m Power Zone Max',
        workoutId: 'pz-max-20',
        focusNote: 'Wake up fast-twitch power with 4×60s Zone 6 anaerobic surges and full Z1 recoveries.',
        recommendedWarmupId: 'warmup-10',
        recommendedCooldownId: 'cooldown-5',
      },
      {
        id: 'build-w1-r4',
        week: 1,
        dayIndex: 7,
        title: '45m Power Zone Endurance',
        workoutId: 'pze-45',
        focusNote: 'Build aerobic durability—hold exact Z3/Z2 targets cleanly through the final block.',
        recommendedWarmupId: 'warmup-5',
        recommendedCooldownId: 'cooldown-10',
      },
      // Week 2 (4 rides)
      {
        id: 'build-w2-r1',
        week: 2,
        dayIndex: 1,
        title: '36m Sweet Spot (3×6m)',
        workoutId: 'sweet-spot-36',
        focusNote: 'Accumulate 18 minutes at 88–92% FTP with crisp 88–92 rpm cadence.',
        recommendedWarmupId: 'warmup-5',
        recommendedCooldownId: 'cooldown-5',
      },
      {
        id: 'build-w2-r2',
        week: 2,
        dayIndex: 3,
        title: '45m Power Zone Ride',
        workoutId: 'pz-45',
        focusNote: 'Climb through Zones 3, 4, and 5—stay composed and smooth on the threshold ladders.',
        recommendedWarmupId: 'warmup-10',
        recommendedCooldownId: 'cooldown-5',
      },
      {
        id: 'build-w2-r3',
        week: 2,
        dayIndex: 5,
        title: '30m Power Zone Max (Z5/Z6/Z7)',
        workoutId: 'pz-max-30',
        focusNote: 'VO2 Max builds followed by neuromuscular Z7 sprints—take the full Z1 recovery.',
        recommendedWarmupId: 'warmup-10',
        recommendedCooldownId: 'cooldown-10',
      },
      {
        id: 'build-w2-r4',
        week: 2,
        dayIndex: 7,
        title: '60m Power Zone Endurance',
        workoutId: 'pze-60',
        focusNote: 'Full hour of Z2/Z3 endurance—stay fueled and relaxed through the last 15 minutes.',
        recommendedWarmupId: 'warmup-5',
        recommendedCooldownId: 'cooldown-10',
      },
      // Week 3 (4 rides)
      {
        id: 'build-w3-r1',
        week: 3,
        dayIndex: 1,
        title: '45m Power Zone Endurance',
        workoutId: 'pze-45',
        focusNote: 'Steady aerobic volume to prime your legs for peak-overload week.',
        recommendedWarmupId: 'warmup-5',
        recommendedCooldownId: 'cooldown-5',
      },
      {
        id: 'build-w3-r2',
        week: 3,
        dayIndex: 3,
        title: '60m Power Zone Threshold',
        workoutId: 'pz-60',
        focusNote: 'Keystone session: 4×7m Zone 4 threshold blocks—pace the first two smartly.',
        recommendedWarmupId: 'warmup-10',
        recommendedCooldownId: 'cooldown-10',
      },
      {
        id: 'build-w3-r3',
        week: 3,
        dayIndex: 5,
        title: '45m Power Zone Max',
        workoutId: 'pz-max-45',
        focusNote: 'Peak VO2 & anaerobic capacity: nail the Z5 intervals and punch hard in Z6.',
        recommendedWarmupId: 'warmup-10',
        recommendedCooldownId: 'cooldown-10',
      },
      {
        id: 'build-w3-r4',
        week: 3,
        dayIndex: 7,
        title: '60m Power Zone Endurance',
        workoutId: 'pze-60',
        focusNote: 'Deep aerobic endurance on tired legs—resist creeping into Zone 4.',
        recommendedWarmupId: 'warmup-5',
        recommendedCooldownId: 'cooldown-10',
      },
      // Week 4 (4 rides)
      {
        id: 'build-w4-r1',
        week: 4,
        dayIndex: 1,
        title: '30m Low Impact Deload',
        workoutId: 'low-impact-30',
        focusNote: 'Deload begins: flush Week 3 fatigue with light seated spinning and easy cadence.',
        recommendedWarmupId: 'warmup-5',
        recommendedCooldownId: 'cooldown-5',
      },
      {
        id: 'build-w4-r2',
        week: 4,
        dayIndex: 3,
        title: '20m Power Zone Ride',
        workoutId: 'pz-20',
        focusNote: 'Short Z3/Z4 reminder to keep leg tension snappy while shedding fatigue.',
        recommendedWarmupId: 'warmup-5',
        recommendedCooldownId: 'cooldown-5',
      },
      {
        id: 'build-w4-r3',
        week: 4,
        dayIndex: 5,
        title: '15m Power Zone Endurance',
        workoutId: 'pze-15',
        focusNote: 'Crisp pre-test opener—stay calm, spin easy, and save matches for test day.',
        recommendedWarmupId: 'warmup-5',
        recommendedCooldownId: 'cooldown-5',
      },
      {
        id: 'build-w4-r4',
        week: 4,
        dayIndex: 7,
        title: '20-Minute FTP Re-Test',
        workoutId: 'ftp-test-20',
        focusNote: 'Week 4 FTP Re-Test: cash in 4 weeks of progressive overload and raise your zones!',
        recommendedWarmupId: 'warmup-10',
        recommendedCooldownId: 'cooldown-10',
        isFtpTest: true,
        ftpTestRole: 'retest',
      },
    ],
  },
];

export function getPzProgramById(programId: string): PzProgram | undefined {
  return PZ_PROGRAMS.find((p) => p.id === programId);
}

export function getProgramSlotById(
  programId: string,
  slotId: string
): PzProgramSlot | undefined {
  const prog = getPzProgramById(programId);
  return prog?.slots.find((s) => s.id === slotId);
}

export function isWeek4FtpTestSlot(programId: string, slotId: string): boolean {
  const slot = getProgramSlotById(programId, slotId);
  return Boolean(slot && slot.week === 4 && slot.isFtpTest);
}

export function createProgramEnrollment(
  programId: string,
  startingFtp: number,
  enrolledAt = new Date().toISOString()
): ProgramEnrollment {
  return {
    programId,
    enrolledAt,
    startingFtp: Math.max(40, Math.round(startingFtp)),
    completedSlots: {},
    active: true,
  };
}

export function computeProgramProgress(
  program: PzProgram,
  enrollment: ProgramEnrollment
): ProgramProgressSummary {
  const completedSlots = enrollment.completedSlots || {};
  const totalCount = program.slots.length;
  let completedCount = 0;
  let nextSlot: PzProgramSlot | null = null;
  let nextSlotWeekRideNumber: number | null = null;
  let nextSlotOverallNumber: number | null = null;

  const weekSummaries: ProgramWeekProgress[] = ([1, 2, 3, 4] as const).map((weekNum) => {
    const meta = program.weekMeta.find((m) => m.week === weekNum) ?? {
      week: weekNum,
      title: `Week ${weekNum}`,
      summary: '',
    };
    const weekSlots = program.slots.filter((s) => s.week === weekNum);
    let weekDone = 0;
    weekSlots.forEach((slot, idx) => {
      if (completedSlots[slot.id]) {
        weekDone++;
      } else if (!nextSlot) {
        nextSlot = slot;
        nextSlotWeekRideNumber = idx + 1;
      }
    });
    completedCount += weekDone;
    return {
      week: weekNum,
      title: meta.title,
      summary: meta.summary,
      slots: weekSlots,
      completedCount: weekDone,
      totalCount: weekSlots.length,
      isComplete: weekSlots.length > 0 && weekDone === weekSlots.length,
    };
  });

  if (nextSlot) {
    const idx = program.slots.findIndex((s) => s.id === nextSlot!.id);
    nextSlotOverallNumber = idx >= 0 ? idx + 1 : null;
  }

  const pct = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0;
  const currentWeek: 1 | 2 | 3 | 4 = nextSlot ? (nextSlot as PzProgramSlot).week : 4;

  return {
    program,
    completedCount,
    totalCount,
    pct,
    isComplete: totalCount > 0 && completedCount >= totalCount,
    currentWeek,
    nextSlot,
    nextSlotWeekRideNumber,
    nextSlotOverallNumber,
    weekSummaries,
  };
}

export function markProgramSlotCompleted(
  enrollment: ProgramEnrollment,
  slotId: string,
  completion: ProgramSlotCompletion,
  options?: { updatedFtpW?: number; isWeek4FtpTest?: boolean }
): ProgramEnrollment {
  const next: ProgramEnrollment = {
    ...enrollment,
    completedSlots: {
      ...(enrollment.completedSlots || {}),
      [slotId]: {
        completedAt: completion.completedAt,
        ...(completion.rideId ? { rideId: completion.rideId } : {}),
        ...(typeof completion.outputKj === 'number' && Number.isFinite(completion.outputKj)
          ? { outputKj: Math.round(completion.outputKj * 10) / 10 }
          : {}),
        ...(typeof completion.adherencePct === 'number' && Number.isFinite(completion.adherencePct)
          ? { adherencePct: Math.round(completion.adherencePct) }
          : {}),
      },
    },
  };
  if (
    options?.isWeek4FtpTest &&
    typeof options.updatedFtpW === 'number' &&
    Number.isFinite(options.updatedFtpW) &&
    options.updatedFtpW >= 40
  ) {
    next.endingFtp = Math.round(options.updatedFtpW);
  }
  return next;
}

export function toggleProgramSlotCompletion(
  enrollment: ProgramEnrollment,
  slotId: string,
  nowIso = new Date().toISOString()
): { enrollment: ProgramEnrollment; completed: boolean } {
  const existing = enrollment.completedSlots || {};
  if (existing[slotId]) {
    const nextSlots = { ...existing };
    delete nextSlots[slotId];
    return {
      enrollment: {
        ...enrollment,
        completedSlots: nextSlots,
      },
      completed: false,
    };
  }
  return {
    enrollment: markProgramSlotCompleted(enrollment, slotId, { completedAt: nowIso }),
    completed: true,
  };
}

export function applyProgramFtpUpdate(
  enrollment: ProgramEnrollment,
  newFtpW: number
): ProgramEnrollment {
  if (!Number.isFinite(newFtpW) || newFtpW < 40) return enrollment;
  return {
    ...enrollment,
    endingFtp: Math.round(newFtpW),
  };
}

export function computeProgramFtpProgression(
  program: PzProgram,
  enrollment: ProgramEnrollment,
  currentProfileFtpW: number
): ProgramFtpProgression {
  const startFtp = Math.max(40, Math.round(enrollment.startingFtp || currentProfileFtpW));
  const currentFtp = Math.max(
    40,
    Math.round(enrollment.endingFtp ?? currentProfileFtpW ?? startFtp)
  );
  const deltaW = currentFtp - startFtp;
  const deltaPct = startFtp > 0 ? Math.round((deltaW / startFtp) * 1000) / 10 : 0;
  const hasChange = deltaW !== 0;
  const hasWeek4RetestCompleted = program.slots.some(
    (s) => s.week === 4 && s.isFtpTest && Boolean(enrollment.completedSlots?.[s.id])
  );
  const shouldShow =
    hasChange || hasWeek4RetestCompleted || enrollment.endingFtp !== undefined;

  return {
    startFtp,
    currentFtp,
    deltaW,
    deltaPct,
    hasChange,
    hasWeek4RetestCompleted,
    shouldShow,
  };
}

/**
 * Resolves the ordered workout list for a program slot: either `[main]` or
 * `[warmup?, main, cooldown?]` when `includeWarmupCooldown` is true.
 */
export function resolveProgramSlotWorkouts(
  slot: PzProgramSlot,
  workouts: Workout[],
  includeWarmupCooldown: boolean
): Workout[] {
  const byId = new Map(workouts.map((w) => [w.id, w] as const));
  const main = byId.get(slot.workoutId);
  if (!main) {
    throw new Error(`Program slot "${slot.id}" references missing workout "${slot.workoutId}".`);
  }
  if (!includeWarmupCooldown) return [main];

  const list: Workout[] = [];
  if (slot.recommendedWarmupId) {
    const wu = byId.get(slot.recommendedWarmupId);
    if (wu && wu.steps.length > 0) list.push(wu);
  }
  list.push(main);
  if (slot.recommendedCooldownId) {
    const cd = byId.get(slot.recommendedCooldownId);
    if (cd && cd.steps.length > 0) list.push(cd);
  }
  return list;
}

/**
 * Builds the executable Workout (single or stacked Warmup -> Main -> Cooldown) and
 * ProgramRideContext for launching a program slot.
 */
export function buildProgramSlotLaunchPayload(
  programId: string,
  slot: PzProgramSlot,
  workouts: Workout[],
  includeWarmupCooldown: boolean
): {
  workout: Workout;
  programContext: ProgramRideContext;
  stackedCount: number;
  totalDurationSec: number;
} {
  const list = resolveProgramSlotWorkouts(slot, workouts, includeWarmupCooldown);
  const workout = list.length > 1 ? buildStackedWorkout(list) : list[0];
  return {
    workout,
    programContext: { programId, slotId: slot.id },
    stackedCount: list.length,
    totalDurationSec: getWorkoutDurationSec(workout),
  };
}

export function getProgramSlotStackDurationSec(
  slot: PzProgramSlot,
  workouts: Workout[]
): number {
  try {
    const list = resolveProgramSlotWorkouts(slot, workouts, true);
    return list.reduce((sum, w) => sum + getWorkoutDurationSec(w), 0);
  } catch {
    return 0;
  }
}

/**
 * Merges two per-profile enrollment maps during backup import.
 * - 'replace' returns incoming enrollments directly.
 * - 'merge' preserves existing enrollments and merges incoming enrollments per profile,
 *   unioning completedSlots when both reference the same programId.
 */
export function mergeProgramEnrollmentsForImport(
  existing: Record<string, ProgramEnrollment>,
  incoming: Record<string, ProgramEnrollment> | undefined,
  mode: 'merge' | 'replace'
): Record<string, ProgramEnrollment> {
  const cloneEnrollment = (e: ProgramEnrollment): ProgramEnrollment => ({
    programId: e.programId,
    enrolledAt: e.enrolledAt,
    startingFtp: e.startingFtp,
    ...(typeof e.endingFtp === 'number' ? { endingFtp: e.endingFtp } : {}),
    active: Boolean(e.active),
    completedSlots: Object.fromEntries(
      Object.entries(e.completedSlots || {}).map(([k, v]) => [k, { ...v }])
    ),
  });

  const normalizedIncoming: Record<string, ProgramEnrollment> = {};
  if (incoming && typeof incoming === 'object') {
    for (const [profileId, enr] of Object.entries(incoming)) {
      if (enr && typeof enr.programId === 'string') {
        normalizedIncoming[profileId] = cloneEnrollment(enr);
      }
    }
  }

  if (mode === 'replace') {
    return normalizedIncoming;
  }

  const merged: Record<string, ProgramEnrollment> = {};
  for (const [profileId, enr] of Object.entries(existing || {})) {
    if (enr && typeof enr.programId === 'string') {
      merged[profileId] = cloneEnrollment(enr);
    }
  }

  for (const [profileId, inc] of Object.entries(normalizedIncoming)) {
    const cur = merged[profileId];
    if (!cur) {
      merged[profileId] = inc;
      continue;
    }
    if (cur.programId === inc.programId) {
      const mergedSlots: Record<string, ProgramSlotCompletion> = { ...cur.completedSlots };
      for (const [slotId, incSlot] of Object.entries(inc.completedSlots)) {
        const curSlot = mergedSlots[slotId];
        if (!curSlot) {
          mergedSlots[slotId] = { ...incSlot };
        } else {
          // Prefer entry with rideId, or newer completedAt
          const curHasRide = Boolean(curSlot.rideId);
          const incHasRide = Boolean(incSlot.rideId);
          const incNewer =
            new Date(incSlot.completedAt).getTime() > new Date(curSlot.completedAt).getTime();
          if ((incHasRide && !curHasRide) || (incHasRide === curHasRide && incNewer)) {
            mergedSlots[slotId] = { ...curSlot, ...incSlot };
          }
        }
      }
      merged[profileId] = {
        ...cur,
        startingFtp: cur.startingFtp || inc.startingFtp,
        ...(cur.endingFtp !== undefined
          ? { endingFtp: cur.endingFtp }
          : inc.endingFtp !== undefined
          ? { endingFtp: inc.endingFtp }
          : {}),
        active: cur.active || inc.active,
        completedSlots: mergedSlots,
      };
    } else {
      // Different programs: keep whichever enrollment is newer if active, otherwise keep local
      const curTime = new Date(cur.enrolledAt).getTime() || 0;
      const incTime = new Date(inc.enrolledAt).getTime() || 0;
      if (inc.active && (!cur.active || incTime > curTime)) {
        merged[profileId] = inc;
      }
    }
  }

  return merged;
}
