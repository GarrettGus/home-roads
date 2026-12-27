import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AudioCueSink, AudioCueTracker, DEFAULT_AUDIO_SETTINGS, formatStepAnnouncement } from '../src/audio';
import {
  buildPrCumulativeKjCurve,
  computeIntervalSplits,
  computeLivePrPaceDelta,
  computeLiveSessionAverages,
  computeWeeklyTrends,
  computeWorkoutAdherencePct,
  isPowerInStepTarget,
  matchStandardPrDurationMin,
} from '../src/engine/analytics';
import { computeWorkoutCue } from '../src/engine/physics';
import { LearnedResistanceMap } from '../src/engine/resistanceMap';
import {
  adjustWorkoutBiasPct,
  buildStackedWorkout,
  clampWorkoutBiasPct,
  computeWorkoutStepJumpOffset,
  formatUpNextStepPreview,
  getEffectiveStepTargetWatts,
  getStackedClassNames,
  getWorkoutStepAtElapsed,
} from '../src/engine/workoutSteps';
import {
  buildElevationTelemetrySvg,
  buildLongitudinalTrendSvg,
  buildMetricTelemetrySvg,
  buildPowerTelemetrySvg,
  buildTelemetryScrubReadoutHtml,
  findNearestSampleByTime,
  wireTelemetryCrosshairs,
} from '../src/ui/charts';
import { ActiveRideCheckpoint } from '../src/storage/db';
import { AppSettings, Profile, RideSample, RideSummary, Workout, WorkoutStep } from '../src/types';

const testProfile: Profile = {
  id: 'garrett',
  name: 'Garrett',
  riderMassKg: 80,
  bikeMassKg: 9,
  cdaPreset: 'hoods',
  crr: 0.005,
  ftpW: 200,
  lthrBpm: 190,
  kidMode: false,
  units: 'imperial',
  avatarColor: '#e88c30',
};

function makeSamples(count: number, overrides: (i: number) => Partial<RideSample> = () => ({})): RideSample[] {
  return Array.from({ length: count }, (_, i) => ({
    t: i,
    power: 180,
    cadence: 86,
    hr: 152,
    resistance: 52,
    speedMps: 8.2,
    distanceM: i * 8.2,
    lat: 45.0 + i * 0.00005,
    lon: -93.2,
    elevationM: 250 + i * 0.05,
    gradePct: 1.5,
    ...overrides(i),
  }));
}

function makeSummary(overrides: Partial<RideSummary> = {}): RideSummary {
  return {
    id: overrides.id ?? `ride-${Math.random().toString(36).slice(2, 7)}`,
    profileId: overrides.profileId ?? 'garrett',
    routeId: overrides.routeId ?? 'st-anthony-commute',
    routeName: overrides.routeName ?? 'Saint Anthony Commute',
    startTime: overrides.startTime ?? '2026-12-20T12:00:00.000Z',
    durationSec: overrides.durationSec ?? 1800,
    distanceM: overrides.distanceM ?? 14000,
    ascentM: overrides.ascentM ?? 80,
    avgPowerW: overrides.avgPowerW ?? 180,
    maxPowerW: overrides.maxPowerW ?? 260,
    avgCadenceRpm: overrides.avgCadenceRpm ?? 86,
    avgHrBpm: overrides.avgHrBpm ?? 150,
    avgSpeedMps: overrides.avgSpeedMps ?? 7.8,
    workoutId: overrides.workoutId ?? null,
    workoutName: overrides.workoutName ?? null,
    difficultyPct: overrides.difficultyPct ?? 100,
    exportedTo: overrides.exportedTo ?? {},
    hrZoneSeconds: overrides.hrZoneSeconds ?? {},
    powerZoneSeconds: overrides.powerZoneSeconds ?? {},
    sampleCount: overrides.sampleCount ?? 1800,
    totalOutputKj: overrides.totalOutputKj,
    tss: overrides.tss,
    normalizedPowerW: overrides.normalizedPowerW,
    ftpW: overrides.ftpW,
    workoutAdherencePct: overrides.workoutAdherencePct,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Priority #2: In-Ride Workout Ergonomics & Class Stacking', () => {
  const steps: WorkoutStep[] = [
    { label: 'Warmup', durationSec: 180, targetFtpPct: 0.55, cadenceTarget: 85 },
    { label: 'Threshold', durationSec: 180, targetFtpPct: 0.98, cadenceTarget: 90 },
    { label: 'Cooldown', durationSec: 300, targetFtpPct: 0.45, cadenceTarget: 80 },
  ];

  it('formats clean "Up Next" step previews including zone prefix, warm/cool labels, class transitions, and Final interval', () => {
    expect(formatUpNextStepPreview(steps[1], 200)).toBe('Next: Z4 Threshold · 3:00');
    expect(formatUpNextStepPreview(steps[2], 200)).toBe('Next: Cooldown · 5:00');
    expect(formatUpNextStepPreview(null, 200)).toBe('Final interval');

    // Bias scaling can push a step into a higher zone on the preview
    expect(formatUpNextStepPreview(steps[1], 200, undefined, 115)).toBe('Next: Z5 Threshold · 3:00');

    // Stacked class transition callout
    const nextClassStep: WorkoutStep = {
      label: 'Warmup',
      durationSec: 120,
      targetFtpPct: 0.5,
      classTitle: '5m Cool Down',
      classIndex: 2,
      classTotal: 3,
    };
    expect(formatUpNextStepPreview(nextClassStep, 200, undefined, 100, '20m PZE')).toBe(
      'Next class: 5m Cool Down · Warmup · 2:00'
    );
  });

  it('skips forward and backward between steps via workout offset without altering elapsed ride time or breaking audio cues', () => {
    // At elapsed = 40s (step 0 Warmup), skip Next -> jumps to step 1 (starts at 180s)
    const nextJump = computeWorkoutStepJumpOffset(steps, 40, 0, 'next');
    expect(nextJump).toEqual({ offsetSec: 140, targetStepIdx: 1 });

    // Elapsed ride clock stays 40s, while effective workout clock is 180s (step 1)
    const activeAfterNext = getWorkoutStepAtElapsed(steps, 40 + nextJump!.offsetSec);
    expect(activeAfterNext?.stepIdx).toBe(1);
    expect(activeAfterNext?.step.label).toBe('Threshold');
    expect(activeAfterNext?.remainingSec).toBe(180);

    // Skip Next again at elapsed = 50s -> step 2 (starts at 360s)
    const nextJump2 = computeWorkoutStepJumpOffset(steps, 50, nextJump!.offsetSec, 'next');
    expect(nextJump2).toEqual({ offsetSec: 310, targetStepIdx: 2 });

    // On final step, Next returns null (cannot skip past last interval)
    expect(computeWorkoutStepJumpOffset(steps, 55, nextJump2!.offsetSec, 'next')).toBeNull();

    // Skip Prev from step 2 -> back to step 1 (starts at 180s)
    const prevJump = computeWorkoutStepJumpOffset(steps, 60, nextJump2!.offsetSec, 'prev');
    expect(prevJump).toEqual({ offsetSec: 120, targetStepIdx: 1 });

    // Skip Prev on step 0 restarts step 0 cleanly
    const restartJump = computeWorkoutStepJumpOffset(steps, 35, 0, 'prev');
    expect(restartJump).toEqual({ offsetSec: -35, targetStepIdx: 0 });

    // AudioCueTracker handles skip + revisit without losing 3-2-1 countdowns or announcements
    const events: string[] = [];
    const sink: AudioCueSink = {
      playCountdownTick: (n) => events.push(`count:${n}`),
      playTransitionChime: (d) => events.push(`trans:${d}`),
      playOutOfZoneNudge: (d) => events.push(`nudge:${d}`),
      announce: (t) => events.push(`say:${t}`),
    };
    const tracker = new AudioCueTracker();

    // Enter step 0
    tracker.tick(
      {
        elapsedSec: 1,
        paused: false,
        powerW: 110,
        ftpW: 200,
        step: steps[0],
        stepIndex: 0,
        stepRemainingSec: 179,
        targetRemainingSec: 659,
        targetFinished: false,
        isStructuredWorkout: true,
        biasPct: 100,
      },
      DEFAULT_AUDIO_SETTINGS,
      sink
    );
    expect(events[0]).toBe('trans:steady');

    // Countdown tick 3 on step 0
    events.length = 0;
    tracker.tick(
      {
        elapsedSec: 177,
        paused: false,
        powerW: 110,
        ftpW: 200,
        step: steps[0],
        stepIndex: 0,
        stepRemainingSec: 3,
        targetRemainingSec: 483,
        targetFinished: false,
        isStructuredWorkout: true,
        biasPct: 100,
      },
      DEFAULT_AUDIO_SETTINGS,
      sink
    );
    expect(events).toEqual(['count:3']);

    // Jump to step 1, then jump back to step 0 and verify countdown 3 re-fires cleanly
    events.length = 0;
    tracker.notifyStepJump(false);
    tracker.tick(
      {
        elapsedSec: 178,
        paused: false,
        powerW: 200,
        ftpW: 200,
        step: steps[1],
        stepIndex: 1,
        stepRemainingSec: 180,
        targetRemainingSec: 480,
        targetFinished: false,
        isStructuredWorkout: true,
        biasPct: 110,
      },
      DEFAULT_AUDIO_SETTINGS,
      sink
    );
    expect(events[0]).toBe('trans:up');
    expect(events[1]).toContain('216 watts'); // 200 * 0.98 * 1.10 = 216 W

    events.length = 0;
    tracker.notifyStepJump(false);
    tracker.tick(
      {
        elapsedSec: 180,
        paused: false,
        powerW: 110,
        ftpW: 200,
        step: steps[0],
        stepIndex: 0,
        stepRemainingSec: 3,
        targetRemainingSec: 483,
        targetFinished: false,
        isStructuredWorkout: true,
        biasPct: 100,
      },
      DEFAULT_AUDIO_SETTINGS,
      sink
    );
    expect(events).toContain('trans:down');
    expect(events).toContain('count:3');
  });

  it('scales target watts, workout shift cues, and spoken announcements with live intensity bias (70%–130%)', () => {
    expect(clampWorkoutBiasPct(50)).toBe(70);
    expect(clampWorkoutBiasPct(160)).toBe(130);
    expect(adjustWorkoutBiasPct(100, 5)).toBe(105);
    expect(adjustWorkoutBiasPct(70, -5)).toBe(70);
    expect(adjustWorkoutBiasPct(130, 5)).toBe(130);

    const step: WorkoutStep = { label: 'Tempo', durationSec: 300, targetFtpPct: 0.85, cadenceTarget: 88 };
    // Base target = 200 * 0.85 = 170 W
    expect(getEffectiveStepTargetWatts(step, 200, 100)).toBe(170);
    expect(getEffectiveStepTargetWatts(step, 200, 110)).toBe(187);
    expect(getEffectiveStepTargetWatts(step, 200, 80)).toBe(136);

    const resMap = new LearnedResistanceMap([
      { resistancePct: 50, cadenceRpm: 90, powerW: 136, timestamp: 1 },
      { resistancePct: 50, cadenceRpm: 90, powerW: 138, timestamp: 2 },
      { resistancePct: 50, cadenceRpm: 90, powerW: 135, timestamp: 3 },
      { resistancePct: 60, cadenceRpm: 90, powerW: 186, timestamp: 4 },
      { resistancePct: 60, cadenceRpm: 90, powerW: 188, timestamp: 5 },
      { resistancePct: 60, cadenceRpm: 90, powerW: 187, timestamp: 6 },
    ]);

    const cueLow = computeWorkoutCue(step, 136, 200, 88, (w, c) => resMap.lookup(w, c), 80);
    const cueHigh = computeWorkoutCue(step, 150, 200, 88, (w, c) => resMap.lookup(w, c), 110);

    expect(cueLow.targetW).toBe(136);
    expect(cueLow.action).toBe('hold');
    expect(cueLow.learnedAdvice).toContain('50%');

    expect(cueHigh.targetW).toBe(187);
    expect(cueHigh.action).toBe('add');
    expect(cueHigh.learnedAdvice).toContain('60%');

    expect(formatStepAnnouncement(step, 200, 110)).toContain('187 watts');
  });

  it('tracks Time-in-Target-Zone adherence using either matching Power Zone or ±10% of target watts', () => {
    // FTP = 200 W. Target = 160 W (80% FTP -> Z3: 76–90%, i.e., 152–180 W; ±10% = 144–176 W)
    expect(isPowerInStepTarget(160, 160, 200)).toBe(true); // exact
    expect(isPowerInStepTarget(145, 160, 200)).toBe(true); // within -10% (even though 145W is Z2)
    expect(isPowerInStepTarget(179, 160, 200)).toBe(true); // within Z3 (even though > +10%)
    expect(isPowerInStepTarget(135, 160, 200)).toBe(false); // below both Z3 and -10%
    expect(isPowerInStepTarget(195, 160, 200)).toBe(false); // Z4 and > +10%

    expect(computeWorkoutAdherencePct(0, 0)).toBeNull();
    expect(computeWorkoutAdherencePct(45, 60)).toBe(75);
    expect(computeWorkoutAdherencePct(65, 60)).toBe(100);
  });

  it('flattens a Warmup -> Main -> Cooldown class stack into one continuous workout with class transition cues', () => {
    const warmup: Workout = {
      id: 'wu-5',
      name: '5m Warmup',
      description: 'Easy spin',
      category: 'warmup-cooldown',
      steps: [{ label: 'Easy Spin', durationSec: 300, targetFtpPct: 0.55 }],
    };
    const main: Workout = {
      id: 'pz-20',
      name: '20m PZ',
      description: 'Main block',
      category: 'pz',
      steps: [
        { label: 'Z3 Tempo', durationSec: 600, targetFtpPct: 0.84 },
        { label: 'Z4 Threshold', durationSec: 600, targetFtpPct: 0.98 },
      ],
    };
    const cooldown: Workout = {
      id: 'cd-5',
      name: '5m Cooldown',
      description: 'Flush legs',
      category: 'warmup-cooldown',
      steps: [{ label: 'Cooldown', durationSec: 300, targetFtpPct: 0.45 }],
    };

    const stacked = buildStackedWorkout([warmup, main, cooldown]);
    expect(stacked.steps).toHaveLength(4);
    expect(stacked.steps.reduce((s, st) => s + st.durationSec, 0)).toBe(1800);
    expect(stacked.name).toContain('30m');
    expect(stacked.name).toContain('5m Warmup → 20m PZ → 5m Cooldown');
    expect(getStackedClassNames(stacked.steps)).toEqual(['5m Warmup', '20m PZ', '5m Cooldown']);
    expect(stacked.steps[0]).toMatchObject({ classTitle: '5m Warmup', classIndex: 0, classTotal: 3 });
    expect(stacked.steps[1]).toMatchObject({ classTitle: '20m PZ', classIndex: 1, classTotal: 3 });
    expect(stacked.steps[3]).toMatchObject({ classTitle: '5m Cooldown', classIndex: 2, classTotal: 3 });

    // AudioCueTracker announces the new stacked class name upon crossing class boundaries
    const announcements: string[] = [];
    const sink: AudioCueSink = {
      playCountdownTick: () => {},
      playTransitionChime: () => {},
      playOutOfZoneNudge: () => {},
      announce: (t) => announcements.push(t),
    };
    const tracker = new AudioCueTracker();
    tracker.tick(
      {
        elapsedSec: 1,
        paused: false,
        powerW: 110,
        ftpW: 200,
        step: stacked.steps[0],
        stepIndex: 0,
        stepRemainingSec: 299,
        targetRemainingSec: 1799,
        targetFinished: false,
        isStructuredWorkout: true,
      },
      DEFAULT_AUDIO_SETTINGS,
      sink
    );
    tracker.tick(
      {
        elapsedSec: 301,
        paused: false,
        powerW: 168,
        ftpW: 200,
        step: stacked.steps[1],
        stepIndex: 1,
        stepRemainingSec: 599,
        targetRemainingSec: 1499,
        targetFinished: false,
        isStructuredWorkout: true,
      },
      DEFAULT_AUDIO_SETTINGS,
      sink
    );
    expect(announcements[1]).toContain('Starting 20m PZ.');
  });

  it('persists workoutOffsetSec, workoutBiasPct, and stacked workoutSteps through crash-recovery checkpoints', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.resetModules();
    const { localStore } = await import('../src/storage/db');

    const cp: ActiveRideCheckpoint = {
      profileId: 'garrett',
      routeId: 'st-anthony-commute',
      workoutId: 'stack-wu__main',
      workoutName: 'Stack (25m): Warmup → Main',
      workoutSteps: [
        { label: 'Warmup', durationSec: 300, targetFtpPct: 0.55, classTitle: 'Warmup', classIndex: 0, classTotal: 2 },
        { label: 'Main', durationSec: 1200, targetFtpPct: 0.85, classTitle: 'Main', classIndex: 1, classTotal: 2 },
      ],
      stackedWorkoutNames: ['Warmup', 'Main'],
      workoutOffsetSec: 240,
      workoutBiasPct: 105,
      startTime: '2026-12-26T12:00:00.000Z',
      elapsedSec: 60,
      distanceM: 500,
      samples: makeSamples(10, (i) => ({ workoutStepIdx: 1, workoutTargetW: 179, t: i })),
      savedAt: Date.now(),
      loopRoute: true,
    };

    await localStore.saveActiveRideCheckpoint(cp);
    const loaded = await localStore.loadActiveRideCheckpoint();
    expect(loaded?.workoutOffsetSec).toBe(240);
    expect(loaded?.workoutBiasPct).toBe(105);
    expect(loaded?.workoutSteps).toHaveLength(2);
    expect(loaded?.stackedWorkoutNames).toEqual(['Warmup', 'Main']);
    expect(loaded?.samples[0].workoutStepIdx).toBe(1);
    expect(loaded?.samples[0].workoutTargetW).toBe(179);
  });
});

describe('Priority #3: Collapsible HUD, Live Session Averages & Live PR Pacemaker', () => {
  it('computes live session averages and projected total kJ for timed rides', () => {
    const timed = computeLiveSessionAverages({
      sampleCount: 600,
      sumPowerW: 120_000, // 200 W avg
      sumCadenceRpm: 52_800, // 88 rpm avg
      sumResistancePct: 31_800, // 53% avg
      resistanceCount: 600,
      elapsedActiveSec: 600, // 10 min elapsed
      totalOutputKj: 120,
      targetDurationSec: 1800, // 30 min ride
    });
    expect(timed).toEqual({
      avgPowerW: 200,
      avgCadenceRpm: 88,
      avgResistancePct: 53,
      projectedTotalKj: 360,
    });

    // Open ride or early (<10s) has null projectedTotalKj; missing resistance returns null avgResistancePct
    const open = computeLiveSessionAverages({
      sampleCount: 5,
      sumPowerW: 750,
      sumCadenceRpm: 400,
      sumResistancePct: 0,
      resistanceCount: 0,
      elapsedActiveSec: 5,
      totalOutputKj: 0.75,
      targetDurationSec: null,
    });
    expect(open).toEqual({
      avgPowerW: 150,
      avgCadenceRpm: 80,
      avgResistancePct: null,
      projectedTotalKj: null,
    });
  });

  it('matches standard PR buckets and computes Live PR Pacemaker (±kJ) using proportional and exact sample curves', () => {
    expect(matchStandardPrDurationMin(1800)).toBe(30);
    expect(matchStandardPrDurationMin(1815)).toBe(30); // within ±30s
    expect(matchStandardPrDurationMin(1200)).toBe(20);
    expect(matchStandardPrDurationMin(600)).toBe(10);
    expect(matchStandardPrDurationMin(1500)).toBeNull(); // 25m is not a standard bucket
    expect(matchStandardPrDurationMin(null)).toBeNull();

    // Proportional interpolation against 30m PR of 360 kJ (12 kJ/min = 180 kJ at 15 min)
    const ahead = computeLivePrPaceDelta({
      elapsedSec: 900,
      currentOutputKj: 188,
      prMinutes: 30,
      prOutputKj: 360,
    });
    expect(ahead.ahead).toBe(true);
    expect(ahead.deltaKj).toBe(8);
    expect(ahead.label).toBe('+8.0 kJ ahead of 30m PR');

    const behind = computeLivePrPaceDelta({
      elapsedSec: 900,
      currentOutputKj: 165,
      prMinutes: 30,
      prOutputKj: 360,
    });
    expect(behind.ahead).toBe(false);
    expect(behind.deltaKj).toBe(-15);
    expect(behind.label).toBe('-15 kJ behind 30m PR');

    // Exact cumulative kJ curve from a PR ride that started easy (100 W for first 5 min) then went hard (300 W for next 5 min)
    const prSamples = makeSamples(600, (i) => ({ power: i < 300 ? 100 : 300 }));
    const curve = buildPrCumulativeKjCurve(prSamples, 10);
    expect(curve).not.toBeNull();
    expect(curve![300]).toBeCloseTo(30, 1); // 100W * 300s = 30 kJ
    expect(curve![600]).toBeCloseTo(120, 1); // 30 + 90 = 120 kJ

    // Rider at 45 kJ at 5 min is +15 kJ ahead of the PR ride's actual split (even though proportional would say 60 kJ!)
    const exactDelta = computeLivePrPaceDelta({
      elapsedSec: 300,
      currentOutputKj: 45,
      prMinutes: 10,
      prOutputKj: 120,
      prCumulativeKj: curve,
    });
    expect(exactDelta.expectedKj).toBe(30);
    expect(exactDelta.deltaKj).toBe(15);
    expect(exactDelta.label).toBe('+15 kJ ahead of 10m PR');
  });

  it('toggles Scenic HUD mode and collapsible HUD panels and persists preferences cleanly', async () => {
    const { RideController } = await import('../src/ui/rideController');
    const savedSettings: AppSettings[] = [];
    const stageClasses = new Set<string>();
    const panelClasses = new Set<string>();

    const c = Object.create(RideController.prototype);
    Object.assign(c, {
      profile: testProfile,
      hudOnlyMode: false,
      hudScenicMode: false,
      hudCollapsedPanels: new Set<string>(),
      settings: {
        activeProfileId: 'garrett',
        garminStravaAutoSync: true,
        stravaAccessToken: '',
        weather: 'clear',
        timeOfDay: 'golden',
        cameraMode: 'chase',
        difficultyPct: 100,
        hudScenicMode: false,
        hudCollapsedPanels: [],
      } as AppSettings,
      stageEl: {
        classList: {
          toggle: (cls: string, force?: boolean) => {
            if (force) stageClasses.add(cls);
            else stageClasses.delete(cls);
          },
        },
      },
      hudEl: {
        querySelector: (sel: string) => {
          if (sel === '[data-hud-panel="elevation"]') {
            return {
              classList: {
                toggle: (cls: string, force?: boolean) => {
                  if (force) panelClasses.add(cls);
                  else panelClasses.delete(cls);
                },
              },
              querySelector: () => ({ setAttribute: vi.fn() }),
            };
          }
          return null;
        },
      },
      onSettingsChangedCb: (s: AppSettings) => savedSettings.push({ ...s }),
    });

    c.toggleScenicHud();
    expect(c.hudScenicMode).toBe(true);
    expect(stageClasses.has('hud-scenic-mode')).toBe(true);
    expect(savedSettings[savedSettings.length - 1].hudScenicMode).toBe(true);

    c.toggleHudPanel('elevation');
    expect(panelClasses.has('collapsed')).toBe(true);
    expect(savedSettings[savedSettings.length - 1].hudCollapsedPanels).toEqual(['elevation']);

    c.toggleHudPanel('elevation');
    expect(panelClasses.has('collapsed')).toBe(false);
    expect(savedSettings[savedSettings.length - 1].hudCollapsedPanels).toEqual([]);
  });
});

describe('Priority #4: Scrubbable Crosshairs, Interval Splits & 8–12 Week Trends', () => {
  it('emits scrub metadata and synchronizes crosshairs + exact tooltip readout across all 5 telemetry SVGs', () => {
    const samples = makeSamples(120, (i) => ({
      t: i,
      power: 150 + i,
      cadence: 80 + (i % 15),
      resistance: 45 + Math.floor(i / 10),
      hr: 140 + Math.floor(i / 4),
      elevationM: 250 + i * 0.2,
      gradePct: 2.5,
    }));

    const powerSvg = buildPowerTelemetrySvg(samples, 200, 210);
    const cadSvg = buildMetricTelemetrySvg(samples, {
      metricKey: 'cadence',
      label: 'Cadence',
      unit: 'rpm',
      color: '#38bdf8',
      getValue: (s) => s.cadence,
    });
    const resSvg = buildMetricTelemetrySvg(samples, {
      metricKey: 'resistance',
      label: 'Resistance',
      unit: '%',
      color: '#f59e0b',
      getValue: (s) => s.resistance,
    });
    const hrSvg = buildMetricTelemetrySvg(samples, {
      metricKey: 'hr',
      label: 'Heart Rate',
      unit: 'bpm',
      color: '#ef5350',
      getValue: (s) => s.hr,
    });
    const eleSvg = buildElevationTelemetrySvg(samples, 'imperial');

    for (const svg of [powerSvg, cadSvg, resSvg, hrSvg, eleSvg]) {
      expect(svg).toContain('telemetry-scrub-svg');
      expect(svg).toContain('telemetry-crosshair');
      expect(svg).toContain('telemetry-hover-dot');
      expect(svg).toContain('telemetry-hit-area');
    }

    // Binary search nearest sample
    expect(findNearestSampleByTime(samples, 59.6)?.t).toBe(60);
    expect(findNearestSampleByTime(samples, -5)?.t).toBe(0);
    expect(findNearestSampleByTime(samples, 999)?.t).toBe(119);

    // Exact tooltip readout includes timestamp, Watts + Zone, Cadence, Resistance, HR, Elevation & Grade
    const midSample = samples[60]; // power = 210W (105% FTP -> Z4 Threshold)
    const readout = buildTelemetryScrubReadoutHtml(midSample, 200, 'metric');
    expect(readout).toContain('01:00');
    expect(readout).toContain('210 W');
    expect(readout).toContain('Z4 Threshold');
    expect(readout).toContain(`${midSample.cadence} rpm`);
    expect(readout).toContain(`${midSample.resistance}%`);
    expect(readout).toContain(`${midSample.hr} bpm`);
    expect(readout).toContain('+2.5%');

    // Interactive pointer scrub syncs crosshairs across mocked SVG nodes
    const makeFakeSvg = (metric: string, minV: number, maxV: number) => {
      const listeners = new Map<string, (e: unknown) => void>();
      const lineAttrs: Record<string, string> = {};
      const dotAttrs: Record<string, string> = {};
      const line = {
        style: { display: 'none' },
        setAttribute: (k: string, v: string) => (lineAttrs[k] = v),
        attrs: lineAttrs,
      };
      const dot = {
        style: { display: 'none' },
        setAttribute: (k: string, v: string) => (dotAttrs[k] = v),
        attrs: dotAttrs,
      };
      return {
        dataset: {
          chartMetric: metric,
          t0: '0',
          tSpan: '119',
          padL: '44',
          padR: '14',
          padT: '10',
          padB: '22',
          w: '760',
          h: '122',
          minV: String(minV),
          maxV: String(maxV),
        },
        line,
        dot,
        getBoundingClientRect: () => ({ left: 0, width: 760 }),
        querySelector: (s: string) => (s === '.telemetry-crosshair' ? line : s === '.telemetry-hover-dot' ? dot : null),
        addEventListener: (ev: string, fn: (e: unknown) => void) => listeners.set(ev, fn),
        trigger: (ev: string, payload: unknown) => listeners.get(ev)?.(payload),
      };
    };

    const fakePower = makeFakeSvg('power', 0, 300);
    const fakeHr = makeFakeSvg('hr', 120, 190);
    const fakeReadout = {
      innerHTML: '',
      active: false,
      getAttribute: () => 'default',
      classList: {
        add: () => (fakeReadout.active = true),
        remove: () => (fakeReadout.active = false),
      },
    };
    const fakeContainer = {
      querySelectorAll: () => [fakePower, fakeHr],
      querySelector: () => fakeReadout,
    } as unknown as Element;

    wireTelemetryCrosshairs(fakeContainer, samples, { ftpW: 200, units: 'imperial' });

    // Scrub horizontally to t = 60s (x = 44 + (60 / 119) * 702 ≈ 398)
    fakePower.trigger('pointerdown', { pointerId: 1, pointerType: 'touch', clientX: 398 });
    expect(fakeReadout.active).toBe(true);
    expect(fakeReadout.innerHTML).toContain('01:00');
    expect(fakePower.line.style.display).toBe('');
    expect(fakeHr.line.style.display).toBe('');
    expect(fakePower.line.attrs.x1).toBe(fakeHr.line.attrs.x1);
    expect(fakeHr.dot.style.display).toBe('');
  });

  it('computes per-interval Target vs. Actual splits with biased targets, skipped steps, and legacy timestamp fallback', () => {
    const steps: WorkoutStep[] = [
      { label: 'Warmup', durationSec: 60, targetFtpPct: 0.55 },     // base 110 W
      { label: 'Skipped Block', durationSec: 60, targetFtpPct: 0.9 }, // base 180 W
      { label: 'Threshold', durationSec: 60, targetFtpPct: 1.0 },   // base 200 W (220 W at 110% bias)
    ];

    // Tagged samples: 30s in step 0 (on target), step 1 skipped, 40s in step 2 with 110% bias (220 W target)
    const taggedSamples: RideSample[] = [
      ...makeSamples(30, (i) => ({
        t: i,
        power: 112,
        cadence: 84,
        hr: 132,
        workoutStepIdx: 0,
        workoutTargetW: 110,
      })),
      ...makeSamples(40, (i) => ({
        t: 30 + i,
        power: i < 30 ? 218 : 170, // 30/40 in zone/±10% = 75% adherence
        cadence: 92,
        hr: 172,
        workoutStepIdx: 2,
        workoutTargetW: 220,
      })),
    ];

    const splits = computeIntervalSplits(taggedSamples, steps, 200);
    expect(splits).toHaveLength(3);
    expect(splits[0]).toMatchObject({
      label: 'Warmup',
      actualDurationSec: 30,
      targetW: 110,
      actualAvgW: 112,
      deltaW: 2,
      avgCadenceRpm: 84,
      avgHrBpm: 132,
      adherencePct: 100,
      skipped: false,
    });
    expect(splits[1]).toMatchObject({
      label: 'Skipped Block',
      actualDurationSec: 0,
      skipped: true,
    });
    expect(splits[2]).toMatchObject({
      label: 'Threshold',
      actualDurationSec: 40,
      targetW: 220,
      actualAvgW: 206, // (30*218 + 10*170) / 40 = 206
      deltaW: -14,
      avgCadenceRpm: 92,
      avgHrBpm: 172,
      adherencePct: 75,
      skipped: false,
    });

    // Legacy ride without workoutStepIdx falls back cleanly to timestamp windows
    const legacySamples = makeSamples(120, (i) => ({
      t: i,
      power: i < 60 ? 110 : 180,
      cadence: 86,
      hr: 150,
    }));
    const legacySplits = computeIntervalSplits(legacySamples, steps.slice(0, 2), 200);
    expect(legacySplits[0]).toMatchObject({ actualDurationSec: 60, actualAvgW: 110, adherencePct: 100 });
    expect(legacySplits[1]).toMatchObject({ actualDurationSec: 60, actualAvgW: 180, adherencePct: 100 });
  });

  it('aggregates 8–12 week longitudinal kJ, TSS, ride count, and FTP progression and renders SVG charts', () => {
    const now = new Date('2026-12-23T15:00:00.000Z'); // Wednesday
    const profileWithHistory: Profile = {
      ...testProfile,
      ftpW: 220,
      ftpHistory: [
        { date: '2026-10-05T12:00:00.000Z', ftpW: 195 },
        { date: '2026-11-12T12:00:00.000Z', ftpW: 208 },
        { date: '2026-12-18T12:00:00.000Z', ftpW: 220 },
      ],
    };

    const rides: RideSummary[] = [
      // Current week (Dec 21..27): 2 rides
      makeSummary({ id: 'r1', startTime: '2026-12-21T16:00:00.000Z', durationSec: 1800, avgPowerW: 200, totalOutputKj: 360, tss: 45, ftpW: 220 }),
      makeSummary({ id: 'r2', startTime: '2026-12-22T16:00:00.000Z', durationSec: 2700, avgPowerW: 190, totalOutputKj: 513, tss: 60, ftpW: 220 }),
      // 2 weeks ago (Dec 7..13): 1 legacy ride without persisted tss (estimated from avgPower/duration/ftp)
      makeSummary({ id: 'r3', startTime: '2026-12-09T16:00:00.000Z', durationSec: 3600, avgPowerW: 208, totalOutputKj: 748.8 }),
      // 10 weeks ago (Oct 12..18): 1 ride
      makeSummary({ id: 'r4', startTime: '2026-10-14T16:00:00.000Z', durationSec: 1800, avgPowerW: 180, totalOutputKj: 324, tss: 43, ftpW: 195 }),
      // Other profile (must be ignored)
      makeSummary({ id: 'other', profileId: 'kid-1', startTime: '2026-12-22T16:00:00.000Z', totalOutputKj: 999, tss: 99 }),
    ];

    const trend12 = computeWeeklyTrends(rides, profileWithHistory, 12, now);
    expect(trend12).toHaveLength(12);

    const currentWeek = trend12[11];
    expect(currentWeek.rideCount).toBe(2);
    expect(currentWeek.totalOutputKj).toBeCloseTo(873, 1);
    expect(currentWeek.totalTss).toBe(105);
    expect(currentWeek.ftpW).toBe(220);

    // 2 weeks ago (index 9): legacy 1h @ 208W with carried FTP 208W -> IF=1.0, TSS=100
    const twoWeeksAgo = trend12[9];
    expect(twoWeeksAgo.rideCount).toBe(1);
    expect(twoWeeksAgo.totalTss).toBe(100);
    expect(twoWeeksAgo.ftpW).toBe(208);

    // 10 weeks ago (index 1): FTP was 195 W
    expect(trend12[1].rideCount).toBe(1);
    expect(trend12[1].ftpW).toBe(195);

    // 8-week span works too
    const trend8 = computeWeeklyTrends(rides, profileWithHistory, 8, now);
    expect(trend8).toHaveLength(8);

    // SVG rendering for all three metric toggles
    const kjSvg = buildLongitudinalTrendSvg(trend12, 'kj');
    const tssSvg = buildLongitudinalTrendSvg(trend12, 'tss');
    const ftpSvg = buildLongitudinalTrendSvg(trend12, 'ftp');

    expect(kjSvg).toContain('<rect');
    expect(kjSvg).toContain('873');
    expect(kjSvg).toContain('2r');
    expect(tssSvg).toContain('<rect');
    expect(tssSvg).toContain('105');
    expect(ftpSvg).toContain('<path');
    expect(ftpSvg).toContain('195W');
    expect(ftpSvg).toContain('208W');
    expect(ftpSvg).toContain('220W');
  });

  it('updates live session averages, PR pacemaker, Up Next preview, Step Skip, and Bias scaling in RideController HUD', async () => {
    const { RideController } = await import('../src/ui/rideController');
    const { processRawRoute } = await import('../src/engine/routeProcessor');

    const route = processRawRoute(
      [
        { lat: 45.0, lon: -93.0, ele: 250 },
        { lat: 45.02, lon: -93.0, ele: 255 },
      ],
      { id: 'r-test', name: 'Flat Loop', region: 'MN', description: '', source: 'drawn' }
    );

    const textMap = new Map<string, string>();
    const prClasses = new Set<string>();
    const prEl = {
      style: { display: 'none' },
      textContent: '',
      classList: {
        toggle: (cls: string, force?: boolean) => {
          if (force) prClasses.add(cls);
          else prClasses.delete(cls);
        },
      },
    };
    let wkHtml = '';
    const wkSlot = {
      get innerHTML() {
        return wkHtml;
      },
      set innerHTML(v: string) {
        wkHtml = v;
      },
      querySelector: () => null,
    };
    let pzHtml = '';
    const pzSlot = {
      get innerHTML() {
        return pzHtml;
      },
      set innerHTML(v: string) {
        pzHtml = v;
      },
      querySelector: () => null,
    };

    const c = Object.create(RideController.prototype);
    Object.assign(c, {
      profile: testProfile,
      route,
      settings: { difficultyPct: 100 },
      workout: {
        id: 'wk-live',
        name: '30m PZ',
        description: '',
        category: 'pz',
        steps: [
          { label: 'Warmup', durationSec: 300, targetFtpPct: 0.55 },
          { label: 'Threshold', durationSec: 1200, targetFtpPct: 0.98 },
          { label: 'Cooldown', durationSec: 300, targetFtpPct: 0.45 },
        ],
      },
      ghost: { enabled: false },
      ble: { simEnabled: false },
      resistanceMap: new LearnedResistanceMap(),
      physicsState: { speedMps: 8.5, distanceM: 1000, paused: false },
      elapsedActiveSec: 600,
      totalOutputKj: 130,
      samples: makeSamples(600),
      sumPowerW: 120_000,
      sumCadenceRpm: 51_600,
      sumResistancePct: 31_200,
      resistanceSampleCount: 600,
      workoutOffsetSec: 0,
      workoutBiasPct: 100,
      workoutInZoneSec: 45,
      workoutTargetSec: 50,
      prPace: { minutes: 30, outputKj: 360, cumulativeKj: null },
      currentLap: 1,
      loopRoute: true,
      targetDurationSec: null,
      manualPause: false,
      checkpointSaveFailed: false,
      recentPowerPoints: [{ t: 599, power: 200, targetW: 196 }],
      hudEl: {
        querySelector: (sel: string) => {
          if (sel === '#hud-workout-slot') return wkSlot;
          if (sel === '#hud-pz-bar-slot') return pzSlot;
          if (sel === '#hud-pr-pacemaker') return prEl;
          if (sel === '#hud-spark-slot' || sel === '#hud-power-spark-slot' || sel === '#hud-banner-slot') {
            return null;
          }
          if (sel.startsWith('#hud-')) {
            return {
              set textContent(v: string) {
                textMap.set(sel, v);
              },
              get textContent() {
                return textMap.get(sel) ?? '';
              },
              style: {},
              classList: { add: vi.fn(), remove: vi.fn(), toggle: vi.fn() },
            };
          }
          return null;
        },
      },
    });

    const pos = { routeDistM: 1000, progress: 0.5, grade: 0, lat: 45, lon: -93, ele: 250, x: 0, z: 0, heading: 0 };
    const tel = { powerW: 200, cadenceRpm: 88, resistancePct: 54, hrBpm: 155, bridgeConnected: true, stale: false, reconnecting: false };

    c.updateLiveHud(tel, pos, null, false);

    // Live session averages & projected kJ
    expect(textMap.get('#hud-avg-watts')).toBe('avg 200W');
    expect(textMap.get('#hud-avg-cadence')).toBe('avg 86');
    expect(textMap.get('#hud-avg-resistance')).toBe('avg 52%');
    expect(textMap.get('#hud-proj-kj')).toBe('proj 390 kJ');

    // Live PR pacemaker (30m PR 360 kJ -> 120 kJ expected at 10m; rider has 130 kJ -> +10 kJ ahead)
    expect(prEl.style.display).toBe('inline-flex');
    expect(prEl.textContent).toContain('+10 kJ ahead of 30m PR');
    expect(prClasses.has('ahead')).toBe(true);

    // Workout HUD shows Up Next, Prev/Next/±5% buttons, and 90% adherence
    expect(wkHtml).toContain('Next: Cooldown · 5:00');
    expect(wkHtml).toContain('data-wk-prev');
    expect(wkHtml).toContain('data-wk-next');
    expect(wkHtml).toContain('data-wk-bias-dec');
    expect(wkHtml).toContain('data-wk-bias-inc');
    expect(wkHtml).toContain('In-Zone 90%');

    // Increase bias by +5% -> updates target watts (196 -> 206 W), badge, PZ target pin, and sparkline target
    expect(c.adjustWorkoutBias(5)).toBe(105);
    expect(c.recentPowerPoints[0].targetW).toBe(206);
    c.updateLiveHud(tel, pos, null, false);
    expect(wkHtml).toContain('Bias 105%');
    expect(wkHtml).toContain('206 W');
    expect(pzHtml).toContain('Workout target 206 W');

    // Skip to final step -> elapsedActiveSec untouched (still 600), preview shows Final interval
    expect(c.skipWorkoutStep('next')).toBe(true);
    expect(c.elapsedActiveSec).toBe(600);
    c.updateLiveHud(tel, pos, null, false);
    expect(wkHtml).toContain('Cooldown (3/3)');
    expect(wkHtml).toContain('Final interval');
  });
});
