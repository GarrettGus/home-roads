import { describe, expect, it, vi } from 'vitest';
import {
  computePowerZoneBarPosition,
  computeWeeklySummary,
  DEFAULT_POWER_ZONES,
  getPowerZone,
} from '../src/engine/zones';
import {
  computeWorkoutCue,
  resolveRouteDistance,
  shouldDefaultLoopRoute,
} from '../src/engine/physics';
import { LearnedResistanceMap } from '../src/engine/resistanceMap';
import { pickGhostRide } from '../src/engine/ghost';
import {
  AudioCueSink,
  AudioCueTracker,
  DEFAULT_AUDIO_SETTINGS,
  formatStepAnnouncement,
  OfflineAudioEngine,
} from '../src/audio';
import {
  buildMonthlyCalendar,
  computeBestDurationOutputsKj,
  computeIntensityFactor,
  computeNormalizedPower,
  computeProfilePrs,
  computeRideAnalytics,
  computeTotalOutputKjFromSamples,
  computeTss,
  detectNewRidePrs,
  estimateCaloriesKcal,
  getPrBadgesForRide,
} from '../src/engine/analytics';
import {
  buildLivePowerSparklineSvg,
  buildMetricTelemetrySvg,
  buildPowerTelemetrySvg,
  buildPowerZoneBarHtml,
} from '../src/ui/charts';
import { PowerZoneBand, Profile, Ride, RideSample, RideSummary, Workout } from '../src/types';

function makeSamples(count: number, powerFn: (t: number) => number, extra: Partial<RideSample> = {}): RideSample[] {
  return Array.from({ length: count }, (_, t) => ({
    t,
    power: powerFn(t),
    cadence: 86,
    hr: 156,
    resistance: 55,
    speedMps: 8,
    distanceM: t * 8,
    lat: 45.0,
    lon: -93.2,
    elevationM: 250 + Math.sin(t / 30) * 5,
    gradePct: 1.0,
    ...extra,
  }));
}

function makeRide(overrides: Partial<Ride> = {}): Ride {
  const samples = overrides.samples ?? makeSamples(600, () => 200);
  const durationSec = overrides.durationSec ?? samples.length;
  const avgPowerW =
    overrides.avgPowerW ??
    (samples.length > 0 ? Math.round(samples.reduce((s, x) => s + x.power, 0) / samples.length) : 0);
  return {
    id: overrides.id ?? 'ride-1',
    profileId: overrides.profileId ?? 'garrett',
    routeId: overrides.routeId ?? 'loop',
    routeName: overrides.routeName ?? 'Test Loop',
    startTime: overrides.startTime ?? new Date(2026, 11, 10, 17, 30).toISOString(),
    durationSec,
    distanceM: overrides.distanceM ?? durationSec * 8,
    ascentM: overrides.ascentM ?? 50,
    avgPowerW,
    maxPowerW: overrides.maxPowerW ?? Math.max(avgPowerW, 240),
    avgCadenceRpm: overrides.avgCadenceRpm ?? 86,
    avgHrBpm: overrides.avgHrBpm ?? 156,
    avgSpeedMps: overrides.avgSpeedMps ?? (durationSec > 0 ? (overrides.distanceM ?? durationSec * 8) / durationSec : 0),
    workoutId: overrides.workoutId ?? null,
    workoutName: overrides.workoutName ?? null,
    difficultyPct: overrides.difficultyPct ?? 100,
    samples,
    exportedTo: overrides.exportedTo ?? {},
    hrZoneSeconds: overrides.hrZoneSeconds ?? {},
    powerZoneSeconds: overrides.powerZoneSeconds ?? {},
    totalOutputKj: overrides.totalOutputKj,
    bestDurationKj: overrides.bestDurationKj,
  };
}

function toSummary(ride: Ride): RideSummary {
  const { samples, ...rest } = ride;
  return { ...rest, sampleCount: samples.length };
}

const sampleProfile: Profile = {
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

describe('7-Zone Coggan / Peloton Power Zone Model', () => {
  it('defines all 7 standard power zones including Z6 Anaerobic Capacity and Z7 Neuromuscular', () => {
    expect(DEFAULT_POWER_ZONES).toHaveLength(7);
    expect(DEFAULT_POWER_ZONES[5]).toMatchObject({ zone: 6, name: 'Anaerobic Capacity', minPct: 121, maxPct: 150 });
    expect(DEFAULT_POWER_ZONES[6]).toMatchObject({ zone: 7, name: 'Neuromuscular', minPct: 151 });

    // FTP = 200 W
    expect(getPowerZone(100, 200).zone).toBe(1); // 50%
    expect(getPowerZone(110, 200).zone).toBe(1); // 55%
    expect(getPowerZone(112, 200).zone).toBe(2); // 56%
    expect(getPowerZone(150, 200).zone).toBe(2); // 75%
    expect(getPowerZone(170, 200).zone).toBe(3); // 85%
    expect(getPowerZone(200, 200).zone).toBe(4); // 100%
    expect(getPowerZone(230, 200).zone).toBe(5); // 115%
    expect(getPowerZone(240, 200).zone).toBe(5); // 120%
    expect(getPowerZone(242, 200).zone).toBe(6); // 121%
    expect(getPowerZone(300, 200).zone).toBe(6); // 150%
    expect(getPowerZone(301, 200).zone).toBe(7); // 150.5% (>150%)
    expect(getPowerZone(400, 200).zone).toBe(7); // 200%
  });

  it('preserves backward compatibility with legacy 6-zone custom profiles and rides lacking Z7', () => {
    const legacy6: PowerZoneBand[] = DEFAULT_POWER_ZONES.slice(0, 6).map((z, i) =>
      i === 5 ? { ...z, maxPct: 999 } : z
    );
    expect(getPowerZone(350, 200, legacy6).zone).toBe(6);

    const legacyRide = toSummary(
      makeRide({
        startTime: new Date().toISOString(),
        powerZoneSeconds: { 1: 60, 2: 300, 6: 30 },
      })
    );
    const weekly = computeWeeklySummary([legacyRide], 'garrett', new Date());
    expect(weekly.powerZoneSeconds[2]).toBe(300);
    expect(weekly.powerZoneSeconds[7] ?? 0).toBe(0);
  });

  it('computes monotonic 7-segment Power Zone bar positions', () => {
    const p1 = computePowerZoneBarPosition(80, 200);
    const p4 = computePowerZoneBarPosition(200, 200);
    const p6 = computePowerZoneBarPosition(270, 200);
    const p7 = computePowerZoneBarPosition(360, 200);
    expect(p1.segmentIndex).toBe(0);
    expect(p4.segmentIndex).toBe(3);
    expect(p6.segmentIndex).toBe(5);
    expect(p7.segmentIndex).toBe(6);
    expect(p1.barFraction).toBeLessThan(p4.barFraction);
    expect(p4.barFraction).toBeLessThan(p6.barFraction);
    expect(p6.barFraction).toBeLessThan(p7.barFraction);
  });
});

describe('Workout-Mode Cue Harmony & Route Looping', () => {
  it('passes workout targetW into resistanceMap.lookup instead of terrain speed target', () => {
    const map = new LearnedResistanceMap();
    for (let i = 0; i < 6; i++) {
      map.addSample(40, 85, 110);
      map.addSample(58, 90, 180);
      map.addSample(72, 90, 260);
    }

    const step = { label: 'Sweet Spot #1', durationSec: 360, targetFtpPct: 0.9, cadenceTarget: 90 };
    const cueLow = computeWorkoutCue(step, 140, 200, 82, (w, c) => map.lookup(w, c));
    expect(cueLow.targetW).toBe(180);
    expect(cueLow.action).toBe('add');
    expect(cueLow.headline).toContain('Sweet Spot #1');
    expect(cueLow.learnedAdvice).toContain('60%'); // 58 rounds to 60% bucket
    expect(cueLow.learnedAdvice).toContain('90 rpm');

    const cueHold = computeWorkoutCue(step, 180, 200, 90, (w, c) => map.lookup(w, c));
    expect(cueHold.action).toBe('hold');

    const cueHigh = computeWorkoutCue(step, 240, 200, 90, (w, c) => map.lookup(w, c));
    expect(cueHigh.action).toBe('ease');
  });

  it('wraps route distance seamlessly when loopRoute is enabled and finishes when disabled', () => {
    expect(resolveRouteDistance(1500, 1000, false)).toEqual({
      routeDistM: 1000,
      lap: 1,
      finished: true,
    });
    expect(resolveRouteDistance(1500, 1000, true)).toEqual({
      routeDistM: 500,
      lap: 2,
      finished: false,
    });
    expect(resolveRouteDistance(2250, 1000, true)).toEqual({
      routeDistM: 250,
      lap: 3,
      finished: false,
    });
  });

  it('defaults loopRoute ON when a structured workout is longer than the route', () => {
    const longWorkout: Workout = {
      id: 'z2-30',
      name: '30m Z2',
      description: '',
      category: 'endurance',
      steps: [{ label: 'Steady', durationSec: 1800, targetFtpPct: 0.7 }],
    };
    const freeRide: Workout = { id: 'free', name: 'Free', description: '', category: 'free', steps: [] };

    expect(shouldDefaultLoopRoute({ lengthM: 3400 }, longWorkout, sampleProfile)).toBe(true);
    expect(shouldDefaultLoopRoute({ lengthM: 50000 }, longWorkout, sampleProfile)).toBe(false);
    expect(shouldDefaultLoopRoute({ lengthM: 3400 }, freeRide, sampleProfile)).toBe(false);
  });
});

describe('Offline Audio Cue Engine & Tracker', () => {
  const makeSink = () => {
    const events: string[] = [];
    const sink: AudioCueSink = {
      playCountdownTick: (n) => events.push(`count:${n}`),
      playTransitionChime: (dir) => events.push(`trans:${dir}`),
      playOutOfZoneNudge: (dir) => events.push(`nudge:${dir}`),
      announce: (text) => events.push(`say:${text}`),
    };
    return { sink, events };
  };

  it('fires transition chimes, voice step announcements, and 3-2-1 countdown once per second', () => {
    const tracker = new AudioCueTracker();
    const { sink, events } = makeSink();
    const warmup = { label: 'Warmup', durationSec: 60, targetFtpPct: 0.55, cadenceTarget: 85 };
    const interval = { label: 'Threshold', durationSec: 120, targetFtpPct: 1.0, cadenceTarget: 90 };
    const cooldown = { label: 'Cooldown', durationSec: 60, targetFtpPct: 0.45 };

    // Enter step 0
    tracker.tick(
      { elapsedSec: 0.5, paused: false, powerW: 110, ftpW: 200, step: warmup, stepIndex: 0, stepRemainingSec: 59.5, targetRemainingSec: 239.5, targetFinished: false },
      DEFAULT_AUDIO_SETTINGS,
      sink
    );
    expect(events).toEqual([
      'trans:steady',
      `say:${formatStepAnnouncement(warmup, 200)}`,
    ]);

    // 3-2-1 countdown (multiple frames within same second should only chime once)
    events.length = 0;
    tracker.tick({ elapsedSec: 57.1, paused: false, powerW: 110, ftpW: 200, step: warmup, stepIndex: 0, stepRemainingSec: 2.9, targetRemainingSec: 182.9, targetFinished: false }, DEFAULT_AUDIO_SETTINGS, sink);
    tracker.tick({ elapsedSec: 57.5, paused: false, powerW: 110, ftpW: 200, step: warmup, stepIndex: 0, stepRemainingSec: 2.5, targetRemainingSec: 182.5, targetFinished: false }, DEFAULT_AUDIO_SETTINGS, sink);
    tracker.tick({ elapsedSec: 58.2, paused: false, powerW: 110, ftpW: 200, step: warmup, stepIndex: 0, stepRemainingSec: 1.8, targetRemainingSec: 181.8, targetFinished: false }, DEFAULT_AUDIO_SETTINGS, sink);
    tracker.tick({ elapsedSec: 59.3, paused: false, powerW: 110, ftpW: 200, step: warmup, stepIndex: 0, stepRemainingSec: 0.7, targetRemainingSec: 180.7, targetFinished: false }, DEFAULT_AUDIO_SETTINGS, sink);
    expect(events).toEqual(['count:3', 'count:2', 'count:1']);

    // Transition UP to step 1
    events.length = 0;
    tracker.tick({ elapsedSec: 60.1, paused: false, powerW: 200, ftpW: 200, step: interval, stepIndex: 1, stepRemainingSec: 119.9, targetRemainingSec: 179.9, targetFinished: false }, DEFAULT_AUDIO_SETTINGS, sink);
    expect(events[0]).toBe('trans:up');
    expect(events[1]).toContain('Threshold');
    expect(events[1]).toContain('200 watts');

    // Transition DOWN to step 2
    events.length = 0;
    tracker.tick({ elapsedSec: 180.1, paused: false, powerW: 90, ftpW: 200, step: cooldown, stepIndex: 2, stepRemainingSec: 59.9, targetRemainingSec: 59.9, targetFinished: false }, DEFAULT_AUDIO_SETTINGS, sink);
    expect(events[0]).toBe('trans:down');

    // Completion fanfare fires once
    events.length = 0;
    tracker.tick({ elapsedSec: 240.1, paused: false, powerW: 90, ftpW: 200, step: null, stepIndex: -1, stepRemainingSec: 0, targetRemainingSec: 0, targetFinished: true }, DEFAULT_AUDIO_SETTINGS, sink);
    tracker.tick({ elapsedSec: 241.0, paused: false, powerW: 90, ftpW: 200, step: null, stepIndex: -1, stepRemainingSec: 0, targetRemainingSec: 0, targetFinished: true }, DEFAULT_AUDIO_SETTINGS, sink);
    expect(events).toEqual(['trans:complete', 'say:Workout complete. Great ride.']);
  });

  it('respects mute, voice toggle, and out-of-zone grace + cooldown', () => {
    const tracker = new AudioCueTracker();
    const { sink, events } = makeSink();
    const step = { label: 'Tempo', durationSec: 300, targetFtpPct: 0.85 }; // 170 W at 200 FTP
    const nudgeOn = { ...DEFAULT_AUDIO_SETTINGS, voiceEnabled: false, outOfZoneNudge: true };

    // Step entry -> chime only (voice disabled)
    tracker.tick({ elapsedSec: 0, paused: false, powerW: 100, ftpW: 200, step, stepIndex: 0, stepRemainingSec: 300, targetRemainingSec: 300, targetFinished: false }, nudgeOn, sink);
    expect(events).toEqual(['trans:steady']);
    events.length = 0;

    // During 10s grace period -> no nudge even when far below target
    tracker.tick({ elapsedSec: 9, paused: false, powerW: 100, ftpW: 200, step, stepIndex: 0, stepRemainingSec: 291, targetRemainingSec: 291, targetFinished: false }, nudgeOn, sink);
    expect(events).toEqual([]);

    // Drift starts at t=11, triggers after 8s sustained (t=19)
    tracker.tick({ elapsedSec: 11, paused: false, powerW: 100, ftpW: 200, step, stepIndex: 0, stepRemainingSec: 289, targetRemainingSec: 289, targetFinished: false }, nudgeOn, sink);
    tracker.tick({ elapsedSec: 18, paused: false, powerW: 100, ftpW: 200, step, stepIndex: 0, stepRemainingSec: 282, targetRemainingSec: 282, targetFinished: false }, nudgeOn, sink);
    expect(events).toEqual([]);
    tracker.tick({ elapsedSec: 19, paused: false, powerW: 100, ftpW: 200, step, stepIndex: 0, stepRemainingSec: 281, targetRemainingSec: 281, targetFinished: false }, nudgeOn, sink);
    expect(events).toEqual(['nudge:low']);

    // Suppressed during 20s cooldown
    events.length = 0;
    tracker.tick({ elapsedSec: 30, paused: false, powerW: 100, ftpW: 200, step, stepIndex: 0, stepRemainingSec: 270, targetRemainingSec: 270, targetFinished: false }, nudgeOn, sink);
    expect(events).toEqual([]);

    // Muted suppresses everything
    const muted = { ...nudgeOn, muted: true };
    tracker.tick({ elapsedSec: 299, paused: false, powerW: 100, ftpW: 200, step, stepIndex: 0, stepRemainingSec: 1, targetRemainingSec: 1, targetFinished: false }, muted, sink);
    expect(events).toEqual([]);
  });

  it('degrades gracefully in Node without Web Audio or speechSynthesis', () => {
    const engine = new OfflineAudioEngine();
    expect(() => {
      engine.unlock();
      engine.playCountdownTick(3);
      engine.playTransitionChime('up');
      engine.playOutOfZoneNudge('low');
      engine.announce('Test announcement');
    }).not.toThrow();
  });
});

describe('Post-Ride Analytics (kJ, Calories, NP, IF, TSS)', () => {
  it('computes exact kJ, calories, NP, IF, and TSS (1h at FTP => IF=1.00, TSS=100)', () => {
    const oneHourAtFtp = makeRide({
      durationSec: 3600,
      avgPowerW: 200,
      samples: makeSamples(3600, () => 200),
    });

    expect(computeTotalOutputKjFromSamples(oneHourAtFtp.samples)).toBe(720);
    expect(estimateCaloriesKcal(720)).toBe(720);
    expect(computeNormalizedPower(oneHourAtFtp.samples)).toBe(200);
    expect(computeIntensityFactor(200, 200)).toBe(1);
    expect(computeTss(3600, 200, 1, 200)).toBe(100);

    const analytics = computeRideAnalytics(oneHourAtFtp, 200);
    expect(analytics).toEqual({
      totalOutputKj: 720,
      caloriesKcal: 720,
      normalizedPowerW: 200,
      intensityFactor: 1,
      tss: 100,
    });
  });

  it('gives higher Normalized Power than average power for variable intervals', () => {
    // 60s at 300 W alternating with 60s at 100 W -> avg = 200 W, NP > 200 W
    const samples = makeSamples(240, (t) => (Math.floor(t / 60) % 2 === 0 ? 300 : 100));
    const np = computeNormalizedPower(samples);
    expect(np).toBeGreaterThan(225);
    expect(np).toBeLessThan(260);
  });

  it('computes best rolling output (kJ) for 10/15/20/30/45/60-min windows', () => {
    // 25-minute ride (1500s): minutes 0..5 at 100W, minutes 5..15 at 250W, minutes 15..25 at 150W
    const samples = makeSamples(1500, (t) => {
      if (t < 300) return 100;
      if (t < 900) return 250;
      return 150;
    });
    const best = computeBestDurationOutputsKj(samples);
    // Best 10-min (600s) window is t=300..900 at 250W => 150 kJ
    expect(best[10]).toBe(150);
    // Best 15-min (900s) window is 600s@250W + 300s@150W => 150 + 45 = 195 kJ
    expect(best[15]).toBe(195);
    // Best 20-min (1200s) window is 600s@250W + 600s@150W => 150 + 90 = 240 kJ
    expect(best[20]).toBe(240);
    // Ride is < 30 min so 30/45/60 are omitted
    expect(best[30]).toBeUndefined();
    expect(best[45]).toBeUndefined();
    expect(best[60]).toBeUndefined();
  });
});

describe('PR Engine & PR Ghost Selection', () => {
  const routes = [{ id: 'loop', lengthM: 5000 }];

  it('tracks Route PRs (completed best time + highest kJ) and Standard Duration PRs while ignoring demo & incomplete rides', () => {
    const demo = makeRide({
      id: 'demo-1',
      durationSec: 120,
      distanceM: 5000,
      avgPowerW: 400,
      totalOutputKj: 999,
      samples: makeSamples(20, () => 400),
    });
    const incompleteFast = makeRide({
      id: 'ride-short',
      durationSec: 200,
      distanceM: 2000, // < 98% of 5000m -> must NOT win Best Time PR
      avgPowerW: 260,
      totalOutputKj: 52,
      samples: makeSamples(200, () => 260),
    });
    const slowHighOutput = makeRide({
      id: 'ride-1',
      durationSec: 900,
      distanceM: 5050,
      avgPowerW: 220,
      totalOutputKj: 198,
      bestDurationKj: { 10: 135, 15: 198 },
      samples: makeSamples(900, () => 220),
    });
    const fastCompleted = makeRide({
      id: 'ride-2',
      durationSec: 720,
      distanceM: 5020,
      avgPowerW: 250,
      totalOutputKj: 180,
      bestDurationKj: { 10: 155 },
      samples: makeSamples(720, () => 250),
    });

    const summaries = [demo, incompleteFast, slowHighOutput, fastCompleted].map(toSummary);
    const prs = computeProfilePrs(summaries, routes, 'garrett');

    expect(prs.routePrs.loop.bestTimeRideId).toBe('ride-2');
    expect(prs.routePrs.loop.bestTimeSec).toBe(720);
    expect(prs.routePrs.loop.bestOutputRideId).toBe('ride-1');
    expect(prs.routePrs.loop.bestOutputKj).toBe(198);
    expect(prs.durationPrs[10]?.rideId).toBe('ride-2');
    expect(prs.durationPrs[10]?.outputKj).toBe(155);
    expect(prs.durationPrs[15]?.rideId).toBe('ride-1');
    expect(getPrBadgesForRide('ride-2', prs)).toEqual(['Route Time PR', '10-Min PR']);

    // New faster + higher-output ride breaks PRs
    const breakthrough = makeRide({
      id: 'ride-3',
      durationSec: 680,
      distanceM: 5010,
      avgPowerW: 310,
      totalOutputKj: 210.8,
      bestDurationKj: { 10: 190 },
      samples: makeSamples(680, () => 310),
    });
    const newPrs = detectNewRidePrs(breakthrough, summaries, routes);
    expect(newPrs.map((a) => a.kind)).toEqual(['route-time', 'route-output', 'duration-output']);
    expect(newPrs[0].detail).toContain('40s');
    expect(newPrs[2].durationMin).toBe(10);

    // PR Ghost picks fastest completed ride on the route
    const prGhost = pickGhostRide(summaries, [sampleProfile], 'loop', 'garrett', 'pr-ride', 5000);
    expect(prGhost?.id).toBe('ride-2');
  });
});

describe('Monthly Workout Calendar & SVG Chart Renderers', () => {
  it('builds a Monday-start monthly calendar aggregating multi-ride days and monthly totals', () => {
    const rides: RideSummary[] = [
      toSummary(
        makeRide({
          id: 'r1',
          startTime: new Date(2026, 11, 10, 8, 0).toISOString(),
          durationSec: 1200,
          avgPowerW: 150,
          totalOutputKj: 180,
        })
      ),
      toSummary(
        makeRide({
          id: 'r2',
          startTime: new Date(2026, 11, 10, 18, 0).toISOString(),
          durationSec: 600,
          avgPowerW: 200,
          totalOutputKj: 120,
        })
      ),
      toSummary(
        makeRide({
          id: 'r3',
          startTime: new Date(2026, 11, 15, 12, 0).toISOString(),
          durationSec: 1800,
          avgPowerW: 180,
          totalOutputKj: 324,
        })
      ),
      toSummary(
        makeRide({
          id: 'other-profile',
          profileId: 'brynn',
          startTime: new Date(2026, 11, 12, 12, 0).toISOString(),
          durationSec: 600,
          totalOutputKj: 50,
        })
      ),
    ];

    const cal = buildMonthlyCalendar(rides, 'garrett', 2026, 11, new Date(2026, 11, 15, 10, 0));
    expect(cal.cells.length % 7).toBe(0);
    expect(cal.riddenDaysCount).toBe(2);
    expect(cal.totalRides).toBe(3);
    expect(cal.totalMinutes).toBe(60);
    expect(cal.totalOutputKj).toBe(624);

    const dec10 = cal.cells.find((c) => c.dateKey === '2026-12-10')!;
    expect(dec10.rides).toHaveLength(2);
    expect(dec10.totalDurationSec).toBe(1800);
    expect(dec10.totalOutputKj).toBe(300);

    const dec15 = cal.cells.find((c) => c.dateKey === '2026-12-15')!;
    expect(dec15.isToday).toBe(true);
  });

  it('renders 7-segment Power Zone bar, 2-min live sparkline, and post-ride SVG telemetry charts', () => {
    const pzHtml = buildPowerZoneBarHtml(265, 200, 180);
    expect(pzHtml).toContain('Z6 · Anaerobic Capacity');
    expect(pzHtml).toContain('Z7');
    expect(pzHtml).toContain('pz-target-pin');

    const spark = buildLivePowerSparklineSvg(
      [
        { t: 0, power: 150, targetW: 180 },
        { t: 30, power: 182, targetW: 180 },
        { t: 60, power: 195, targetW: 180 },
      ],
      200
    );
    expect(spark).toContain('<svg');
    expect(spark).toContain('stroke-dasharray="5 3"');

    const samples = makeSamples(120, (t) => 160 + (t % 40) * 3); // 160..277 W (reaches Z6)
    const powerSvg = buildPowerTelemetrySvg(samples, 200, 215);
    expect(powerSvg).toContain('NP 215 W');
    expect(powerSvg).toContain('Z6');

    const cadSvg = buildMetricTelemetrySvg(samples, {
      label: 'Cadence',
      unit: 'rpm',
      color: '#38bdf8',
      getValue: (s) => s.cadence,
    });
    expect(cadSvg).toContain('<svg');

    // Empty HR samples handled cleanly
    const noHr = buildMetricTelemetrySvg(
      makeSamples(10, () => 150, { hr: null }),
      { label: 'Heart Rate', unit: 'bpm', color: '#ef5350', getValue: (s) => s.hr }
    );
    expect(noHr).toContain('No heart rate data');
  });
});

describe('RideController HUD-Only Mode, Live kJ & Route Looping Integration', () => {
  it('skips WebGL renderer updates in HUD-Only mode while recording 1 Hz samples, kJ, resistance, and looping laps', async () => {
    const { RideController } = await import('../src/ui/rideController');
    const { processRawRoute } = await import('../src/engine/routeProcessor');

    // Short ~55m route so riding at 200W (~9 m/s) crosses multiple laps in 10 seconds
    const shortRoute = processRawRoute(
      [
        { lat: 45.0, lon: -93.0, ele: 250 },
        { lat: 45.0005, lon: -93.0, ele: 250 },
      ],
      { id: 'short-loop', name: 'Short Loop', region: 'Test', description: '', source: 'drawn' }
    );

    const clock = { now: 0 };
    vi.stubGlobal('performance', { now: () => clock.now });
    const renderCalls: unknown[] = [];
    const resMap = new LearnedResistanceMap();

    const c = Object.create(RideController.prototype);
    Object.assign(c, {
      isActive: true,
      isFlyThroughOnly: false,
      manualPause: false,
      hudOnlyMode: true,
      loopRoute: true,
      currentLap: 1,
      lastTickMs: 0,
      profile: sampleProfile,
      route: shortRoute,
      settings: { difficultyPct: 100 },
      workout: { id: 'free-ride', name: 'Free Ride', description: '', category: 'free', steps: [] },
      ghost: { enabled: false },
      resistanceMap: resMap,
      ble: {
        telemetry: {
          stale: false,
          bridgeConnected: true,
          powerW: 200,
          cadenceRpm: 88,
          hrBpm: 155,
          resistancePct: 55,
        },
      },
      physicsState: { speedMps: 8, distanceM: 0, paused: false },
      elapsedActiveSec: 0,
      totalOutputKj: 0,
      sampleAccumSec: 0,
      samples: [],
      recentPowerPoints: [],
      newResistanceSamples: [],
      hrZoneSeconds: {},
      powerZoneSeconds: {},
      ftpTestPowerSamples: [],
      lastCheckpointSec: 0,
      hudRenderAccum: 0,
      checkpointPersistEnabled: false,
      updateLiveHud: () => {},
      finishRide: vi.fn(),
      renderer: { updateRiderPosition: (...args: unknown[]) => renderCalls.push(args) },
    });

    try {
      // Simulate 10 seconds in 250ms ticks (40 ticks)
      for (let i = 0; i < 40; i++) {
        clock.now += 250;
        c.tick();
      }
      // Heavy 3D WebGL renderer was never called in HUD-Only mode
      expect(renderCalls).toHaveLength(0);
      // 1 Hz samples recorded, live kJ integrated (200W * 10s / 1000 = 2.0 kJ)
      expect(c.samples.length).toBe(10);
      expect(c.totalOutputKj).toBeCloseTo(2.0, 1);
      // Learned resistance table still populated
      expect(resMap.totalSamples).toBe(10);
      // Route looped past Lap 1 and did NOT auto-terminate
      expect(c.currentLap).toBeGreaterThan(1);
      expect(c.finishRide).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
