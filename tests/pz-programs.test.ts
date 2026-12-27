import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PROFILES, DEFAULT_WORKOUTS, buildPresetRoutes } from '../src/data/presets';
import {
  PZ_PROGRAMS,
  applyProgramFtpUpdate,
  buildProgramSlotLaunchPayload,
  computeProgramFtpProgression,
  computeProgramProgress,
  createProgramEnrollment,
  getProgramSlotById,
  getProgramSlotStackDurationSec,
  getPzProgramById,
  isWeek4FtpTestSlot,
  markProgramSlotCompleted,
  mergeProgramEnrollmentsForImport,
  resolveProgramSlotWorkouts,
  toggleProgramSlotCompletion,
} from '../src/engine/pzPrograms';
import { getStackedClassNames, getWorkoutDurationSec } from '../src/engine/workoutSteps';
import { buildWorkoutProfileSvg } from '../src/ui/charts';
import type { AppSettings, ProgramEnrollment, WorldBake } from '../src/types';

function memoryLocalStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => (map.has(key) ? map.get(key)! : null),
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
    clear: () => map.clear(),
    key: (index: number) => [...map.keys()][index] ?? null,
    get length() {
      return map.size;
    },
  };
}

describe('4-Week Power Zone Program definitions & preset integrity', () => {
  const presetById = new Map(DEFAULT_WORKOUTS.map((w) => [w.id, w] as const));

  it('defines Discover Your Power Zones and Build Your Power Zones with real preset workouts', () => {
    expect(PZ_PROGRAMS).toHaveLength(2);
    const discover = getPzProgramById('discover-pz');
    const build = getPzProgramById('build-pz');
    expect(discover).toBeDefined();
    expect(build).toBeDefined();

    // Discover: 3-4 rides/week (15 rides total); Build: 4 rides/week (16 rides total)
    expect(discover!.slots.length).toBe(15);
    expect(build!.slots.length).toBe(16);
    expect([1, 2, 3, 4].map((w) => discover!.slots.filter((s) => s.week === w).length)).toEqual([4, 4, 4, 3]);
    expect([1, 2, 3, 4].map((w) => build!.slots.filter((s) => s.week === w).length)).toEqual([4, 4, 4, 4]);

    for (const prog of PZ_PROGRAMS) {
      expect(prog.weeks).toBe(4);
      expect(prog.weekMeta.map((w) => w.week)).toEqual([1, 2, 3, 4]);

      const seenSlotIds = new Set<string>();
      for (const slot of prog.slots) {
        expect(seenSlotIds.has(slot.id)).toBe(false);
        seenSlotIds.add(slot.id);
        expect([1, 2, 3, 4]).toContain(slot.week);
        expect(slot.dayIndex).toBeGreaterThanOrEqual(1);
        expect(slot.focusNote.trim().length).toBeGreaterThan(10);

        const mainWk = presetById.get(slot.workoutId);
        expect(mainWk, `missing main workout ${slot.workoutId} for ${slot.id}`).toBeDefined();
        expect(mainWk!.steps.length).toBeGreaterThan(0);
        // Every program slot renders a valid 7-zone SVG thumbnail
        const svg = buildWorkoutProfileSvg(mainWk!.steps, 215);
        expect(svg).toContain('<svg');
        expect(svg).toContain('<rect');

        if (slot.recommendedWarmupId) {
          const wu = presetById.get(slot.recommendedWarmupId);
          expect(wu, `missing warmup ${slot.recommendedWarmupId} for ${slot.id}`).toBeDefined();
          expect(wu!.steps.length).toBeGreaterThan(0);
        }
        if (slot.recommendedCooldownId) {
          const cd = presetById.get(slot.recommendedCooldownId);
          expect(cd, `missing cooldown ${slot.recommendedCooldownId} for ${slot.id}`).toBeDefined();
          expect(cd!.steps.length).toBeGreaterThan(0);
        }
      }

      // Both programs conclude Week 4 with an FTP re-test
      const lastSlot = prog.slots[prog.slots.length - 1];
      expect(lastSlot.week).toBe(4);
      expect(lastSlot.isFtpTest).toBe(true);
      expect(isWeek4FtpTestSlot(prog.id, lastSlot.id)).toBe(true);
    }

    // Discover also includes a Week 1 baseline FTP test
    expect(discover!.slots.some((s) => s.week === 1 && s.isFtpTest)).toBe(true);
  });
});

describe('Enrollment, completion, progress, and FTP delta tracking', () => {
  it('calculates progress, currentWeek, nextSlot, and manual toggles accurately', () => {
    const build = getPzProgramById('build-pz')!;
    let enr = createProgramEnrollment('build-pz', 215, '2026-12-01T12:00:00.000Z');
    expect(enr.active).toBe(true);
    expect(enr.startingFtp).toBe(215);

    const p0 = computeProgramProgress(build, enr);
    expect(p0.completedCount).toBe(0);
    expect(p0.totalCount).toBe(16);
    expect(p0.pct).toBe(0);
    expect(p0.currentWeek).toBe(1);
    expect(p0.nextSlot?.id).toBe('build-w1-r1');
    expect(p0.nextSlotWeekRideNumber).toBe(1);
    expect(p0.isComplete).toBe(false);

    // Complete all 4 rides in Week 1 + first 2 in Week 2
    for (const slot of build.slots.slice(0, 6)) {
      enr = markProgramSlotCompleted(enr, slot.id, {
        completedAt: '2026-12-10T12:00:00.000Z',
        rideId: `ride-${slot.id}`,
        outputKj: 310.4,
        adherencePct: 88,
      });
    }

    const p6 = computeProgramProgress(build, enr);
    expect(p6.completedCount).toBe(6);
    expect(p6.pct).toBe(38);
    expect(p6.currentWeek).toBe(2);
    expect(p6.nextSlot?.id).toBe('build-w2-r3');
    expect(p6.nextSlotWeekRideNumber).toBe(3);
    expect(p6.nextSlotOverallNumber).toBe(7);
    expect(p6.weekSummaries[0].isComplete).toBe(true);
    expect(p6.weekSummaries[1].completedCount).toBe(2);
    expect(enr.completedSlots['build-w1-r1'].rideId).toBe('ride-build-w1-r1');
    expect(enr.completedSlots['build-w1-r1'].outputKj).toBe(310.4);
    expect(enr.completedSlots['build-w1-r1'].adherencePct).toBe(88);

    // Manual toggle uncomplete & re-complete
    const toggledOff = toggleProgramSlotCompletion(enr, 'build-w1-r2');
    expect(toggledOff.completed).toBe(false);
    expect(toggledOff.enrollment.completedSlots['build-w1-r2']).toBeUndefined();
    expect(computeProgramProgress(build, toggledOff.enrollment).nextSlot?.id).toBe('build-w1-r2');

    const toggledOn = toggleProgramSlotCompletion(
      toggledOff.enrollment,
      'build-w1-r2',
      '2026-12-11T12:00:00.000Z'
    );
    expect(toggledOn.completed).toBe(true);
    expect(toggledOn.enrollment.completedSlots['build-w1-r2'].completedAt).toBe(
      '2026-12-11T12:00:00.000Z'
    );

    // Completing all 16 rides marks the program 100% complete with no remaining nextSlot
    let fullEnr = enr;
    for (const slot of build.slots) {
      fullEnr = markProgramSlotCompleted(fullEnr, slot.id, {
        completedAt: '2026-12-27T12:00:00.000Z',
      });
    }
    const pDone = computeProgramProgress(build, fullEnr);
    expect(pDone.completedCount).toBe(16);
    expect(pDone.pct).toBe(100);
    expect(pDone.isComplete).toBe(true);
    expect(pDone.nextSlot).toBeNull();
    expect(pDone.weekSummaries.every((w) => w.isComplete)).toBe(true);
  });

  it('tracks FTP progression delta from startingFtp to updated/ending FTP', () => {
    const discover = getPzProgramById('discover-pz')!;
    let enr = createProgramEnrollment('discover-pz', 200);

    // No FTP change and Week 4 test not done yet -> shouldShow false
    const initial = computeProgramFtpProgression(discover, enr, 200);
    expect(initial.startFtp).toBe(200);
    expect(initial.currentFtp).toBe(200);
    expect(initial.deltaW).toBe(0);
    expect(initial.shouldShow).toBe(false);

    // Complete Week 4 FTP test and apply updated FTP (216 W -> +16 W, +8%)
    const w4Test = discover.slots[discover.slots.length - 1];
    enr = markProgramSlotCompleted(
      enr,
      w4Test.id,
      { completedAt: '2026-12-27T12:00:00.000Z', rideId: 'ride-w4-ftp', outputKj: 390 },
      { isWeek4FtpTest: true, updatedFtpW: 216 }
    );
    expect(enr.endingFtp).toBe(216);

    const prog = computeProgramFtpProgression(discover, enr, 216);
    expect(prog.startFtp).toBe(200);
    expect(prog.currentFtp).toBe(216);
    expect(prog.deltaW).toBe(16);
    expect(prog.deltaPct).toBe(8);
    expect(prog.hasChange).toBe(true);
    expect(prog.hasWeek4RetestCompleted).toBe(true);
    expect(prog.shouldShow).toBe(true);

    // applyProgramFtpUpdate updates endingFtp cleanly
    const bumped = applyProgramFtpUpdate(enr, 224);
    expect(bumped.endingFtp).toBe(224);
    expect(computeProgramFtpProgression(discover, bumped, 224).deltaW).toBe(24);
  });
});

describe('Program stack launch helper (Warmup -> Main -> Cooldown)', () => {
  it('builds single-workout and 3-class stacked launch payloads with programContext', () => {
    const slot = getProgramSlotById('build-pz', 'build-w1-r2')!;
    const single = buildProgramSlotLaunchPayload('build-pz', slot, DEFAULT_WORKOUTS, false);
    expect(single.workout.id).toBe('pz-30');
    expect(single.stackedCount).toBe(1);
    expect(single.programContext).toEqual({ programId: 'build-pz', slotId: 'build-w1-r2' });
    expect(single.totalDurationSec).toBe(1800);

    const stacked = buildProgramSlotLaunchPayload('build-pz', slot, DEFAULT_WORKOUTS, true);
    expect(stacked.stackedCount).toBe(3);
    expect(stacked.programContext).toEqual({ programId: 'build-pz', slotId: 'build-w1-r2' });
    const classNames = getStackedClassNames(stacked.workout.steps);
    expect(classNames).toEqual([
      '10m Power Zone Warmup',
      '30m Power Zone Ride',
      '5m Cool Down Ride',
    ]);
    expect(stacked.totalDurationSec).toBe(600 + 1800 + 300);
    expect(getProgramSlotStackDurationSec(slot, DEFAULT_WORKOUTS)).toBe(2700);
    expect(resolveProgramSlotWorkouts(slot, DEFAULT_WORKOUTS, true).map((w) => w.id)).toEqual([
      'warmup-10',
      'pz-30',
      'cooldown-5',
    ]);
  });

  it('preserves isFtpTestBlock on stacked Week 4 FTP re-test so FTP suggestion still works', () => {
    const slot = getProgramSlotById('discover-pz', 'discover-w4-r3')!;
    const stacked = buildProgramSlotLaunchPayload('discover-pz', slot, DEFAULT_WORKOUTS, true);
    expect(stacked.stackedCount).toBe(3);
    expect(stacked.workout.steps.some((s) => s.isFtpTestBlock)).toBe(true);
    expect(getWorkoutDurationSec(stacked.workout)).toBe(
      getWorkoutDurationSec(DEFAULT_WORKOUTS.find((w) => w.id === 'warmup-10')!) +
        getWorkoutDurationSec(DEFAULT_WORKOUTS.find((w) => w.id === 'ftp-test-20')!) +
        getWorkoutDurationSec(DEFAULT_WORKOUTS.find((w) => w.id === 'cooldown-10')!)
    );
  });
});

describe('Automatic completion & checkpoint recovery through RideController', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('localStorage', memoryLocalStorage());
    vi.resetModules();
  });

  it('carries programContext through RideController, checkpoint, finishRide, and stacked FTP test suggestion', async () => {
    const { localStore, DEFAULT_SETTINGS } = await import('../src/storage/db');
    const { RideController } = await import('../src/ui/rideController');
    const { BluetoothManager } = await import('../src/ble/bluetooth');
    const { LearnedResistanceMap } = await import('../src/engine/resistanceMap');

    await localStore.init();

    // Minimal DOM stub for RideController in HUD-only mode
    const fakeEl = () => {
      const classes = new Set<string>();
      const el: Record<string, unknown> = {
        innerHTML: '',
        textContent: '',
        style: {},
        classList: {
          add: (...c: string[]) => c.forEach((x) => classes.add(x)),
          remove: (...c: string[]) => c.forEach((x) => classes.delete(x)),
          toggle: (c: string, force?: boolean) =>
            force === undefined
              ? classes.has(c)
                ? classes.delete(c)
                : classes.add(c)
              : force
              ? classes.add(c)
              : classes.delete(c),
          contains: (c: string) => classes.has(c),
        },
        querySelector: () => fakeEl(),
        querySelectorAll: () => [],
        addEventListener: () => {},
        getAttribute: () => null,
        setAttribute: () => {},
      };
      return el;
    };

    vi.stubGlobal('document', {
      body: { style: {} },
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    vi.stubGlobal('window', {
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout: () => 1,
      clearTimeout: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
    });

    const stage = fakeEl();
    const hudEl = fakeEl();
    const canvasEl = fakeEl();
    stage.querySelector = (sel: string) =>
      sel === '#ride-hud-layer' ? hudEl : sel === '#ride-canvas-host' ? canvasEl : fakeEl();

    const ble = new BluetoothManager();
    const resMap = new LearnedResistanceMap();
    let finishResult: import('../src/ui/rideController').RideFinishResult | null = null;

    const controller = new RideController(stage as unknown as HTMLElement, ble, resMap, {
      onFinish: (res) => {
        finishResult = res;
      },
      onExitFlyThrough: () => {},
      onSettingsChanged: () => {},
      onOpenCredits: () => {},
    });

    const route = buildPresetRoutes()[0];
    const profile = { ...DEFAULT_PROFILES[0], ftpW: 200 };
    const slot = getProgramSlotById('discover-pz', 'discover-w4-r3')!;
    const launch = buildProgramSlotLaunchPayload('discover-pz', slot, DEFAULT_WORKOUTS, true);

    // Build a resumed checkpoint carrying programContext + 60 samples inside the FTP test block
    const ftpStepIdx = launch.workout.steps.findIndex((s) => s.isFtpTestBlock);
    expect(ftpStepIdx).toBeGreaterThan(0);
    const samples = Array.from({ length: 65 }, (_, i) => ({
      t: i + 1,
      power: 240,
      cadence: 90,
      hr: 168,
      resistance: 58,
      speedMps: 9.2,
      distanceM: (i + 1) * 9.2,
      lat: route.originLat,
      lon: route.originLon,
      elevationM: 250,
      gradePct: 0,
      workoutStepIdx: ftpStepIdx,
      workoutTargetW: 210,
    }));

    // Verify checkpoint persistence round-trip preserves programContext
    await localStore.saveActiveRideCheckpoint({
      profileId: profile.id,
      routeId: route.id,
      workoutId: launch.workout.id,
      workoutName: launch.workout.name,
      workoutSteps: launch.workout.steps,
      startTime: '2026-12-27T12:00:00.000Z',
      elapsedSec: 65,
      distanceM: 598,
      samples,
      savedAt: Date.now(),
      programContext: launch.programContext,
    });
    const loadedCp = await localStore.loadActiveRideCheckpoint();
    expect(loadedCp?.programContext).toEqual({
      programId: 'discover-pz',
      slotId: 'discover-w4-r3',
    });

    controller.startRide({
      profile,
      route,
      bake: { routeId: route.id, bakeVersion: 6 } as unknown as WorldBake,
      workout: launch.workout,
      ghost: { enabled: false, source: 'last-ride', handicapPct: 100, label: 'Ghost' },
      ghostSourceRide: null,
      settings: { ...DEFAULT_SETTINGS },
      resumeCheckpoint: loadedCp!,
      hudOnlyMode: true,
    });

    await controller.finishRide(false);

    expect(finishResult).not.toBeNull();
    expect(finishResult!.programContext).toEqual({
      programId: 'discover-pz',
      slotId: 'discover-w4-r3',
    });
    expect(finishResult!.ride.programContext).toEqual({
      programId: 'discover-pz',
      slotId: 'discover-w4-r3',
    });
    // 95% of 240 W across 65 FTP-test block samples = 228 W even inside a Warmup+Test+Cooldown stack!
    expect(finishResult!.suggestedFtpW).toBe(228);

    // Apply auto-completion + FTP update as main.ts does on finish
    let enrollment = createProgramEnrollment('discover-pz', profile.ftpW);
    enrollment = markProgramSlotCompleted(
      enrollment,
      finishResult!.programContext!.slotId,
      {
        completedAt: '2026-12-27T12:25:00.000Z',
        rideId: finishResult!.ride.id,
        outputKj: finishResult!.ride.totalOutputKj,
        adherencePct: finishResult!.ride.workoutAdherencePct,
      },
      {
        isWeek4FtpTest: isWeek4FtpTestSlot(
          finishResult!.programContext!.programId,
          finishResult!.programContext!.slotId
        ),
        updatedFtpW: finishResult!.suggestedFtpW ?? undefined,
      }
    );
    await localStore.saveProgramEnrollment(profile.id, enrollment);

    const saved = await localStore.getProgramEnrollment(profile.id);
    expect(saved?.completedSlots['discover-w4-r3']?.rideId).toBe(finishResult!.ride.id);
    expect(saved?.endingFtp).toBe(228);
  });
});

describe('Per-profile persistence & secret-safe backup/restore round-trip', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('localStorage', memoryLocalStorage());
    vi.resetModules();
  });

  it('persists per-profile enrollments and round-trips through exportBackup / importBackup (replace & merge)', async () => {
    const { localStore, parseBackupPayload } = await import('../src/storage/db');
    await localStore.init();

    // Configure secrets in settings to confirm backup remains secret-safe
    const liveSettings: AppSettings = {
      ...(await localStore.getSettings()),
      stravaAccessToken: 'top-secret-token',
      intervalsIcu: { athleteId: 'ath-1', apiKey: 'top-secret-intervals' },
    };
    await localStore.saveSettings(liveSettings);

    // Enroll Garrett in Discover and another rider in Build
    let garrettEnr: ProgramEnrollment = createProgramEnrollment(
      'discover-pz',
      215,
      '2026-12-01T10:00:00.000Z'
    );
    garrettEnr = markProgramSlotCompleted(garrettEnr, 'discover-w1-r1', {
      completedAt: '2026-12-02T10:00:00.000Z',
      rideId: 'ride-g-1',
      outputKj: 185.5,
      adherencePct: 91,
    });
    const rider2Enr = createProgramEnrollment('build-pz', 180, '2026-12-05T10:00:00.000Z');

    await localStore.saveProgramEnrollment('garrett', garrettEnr);
    await localStore.saveProgramEnrollment('rider-2', rider2Enr);

    // Default backup export is secret-safe AND includes programEnrollments
    const exported = await localStore.exportBackup();
    expect(exported.credentialsRedacted).toBe(true);
    const json = JSON.stringify(exported);
    expect(json).not.toContain('top-secret-token');
    expect(json).not.toContain('top-secret-intervals');
    expect(exported.programEnrollments?.garrett?.programId).toBe('discover-pz');
    expect(exported.programEnrollments?.['rider-2']?.programId).toBe('build-pz');

    const parsed = parseBackupPayload(json);
    expect(parsed.programEnrollments?.garrett?.completedSlots['discover-w1-r1']?.rideId).toBe(
      'ride-g-1'
    );

    // 1. Replace mode on a fresh DB restores all enrollments cleanly
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.resetModules();
    const { localStore: freshStore } = await import('../src/storage/db');
    await freshStore.init();
    const replaceSummary = await freshStore.importBackup(json, 'replace');
    expect(replaceSummary.programEnrollments).toBe(2);

    const restoredGarrett = await freshStore.getProgramEnrollment('garrett');
    expect(restoredGarrett?.programId).toBe('discover-pz');
    expect(restoredGarrett?.startingFtp).toBe(215);
    expect(restoredGarrett?.completedSlots['discover-w1-r1']?.outputKj).toBe(185.5);
    expect((await freshStore.getProgramEnrollment('rider-2'))?.programId).toBe('build-pz');

    // 2. Merge mode unions completed slots for same program and preserves local-only enrollments
    const localExtraSlot = markProgramSlotCompleted(restoredGarrett!, 'discover-w1-r2', {
      completedAt: '2026-12-04T10:00:00.000Z',
      rideId: 'ride-g-local-2',
      outputKj: 210,
      adherencePct: 86,
    });
    await freshStore.saveProgramEnrollment('garrett', localExtraSlot);

    // Incoming backup has slot 3 for Garrett (and does not have slot 2)
    const incomingWithSlot3 = {
      ...exported,
      programEnrollments: {
        garrett: markProgramSlotCompleted(garrettEnr, 'discover-w1-r3', {
          completedAt: '2026-12-06T10:00:00.000Z',
          rideId: 'ride-g-incoming-3',
          outputKj: 295,
          adherencePct: 94,
        }),
      },
    };

    const mergeSummary = await freshStore.importBackup(incomingWithSlot3, 'merge');
    expect(mergeSummary.programEnrollments).toBe(2);

    const mergedGarrett = await freshStore.getProgramEnrollment('garrett');
    expect(Object.keys(mergedGarrett?.completedSlots || {}).sort()).toEqual([
      'discover-w1-r1',
      'discover-w1-r2',
      'discover-w1-r3',
    ]);
    // Local-only rider-2 enrollment survived merge
    expect((await freshStore.getProgramEnrollment('rider-2'))?.programId).toBe('build-pz');

    // Direct helper check for mergeProgramEnrollmentsForImport replace mode
    const replacedMap = mergeProgramEnrollmentsForImport(
      { garrett: localExtraSlot, 'rider-2': rider2Enr },
      { garrett: garrettEnr },
      'replace'
    );
    expect(Object.keys(replacedMap)).toEqual(['garrett']);
    expect(Object.keys(replacedMap.garrett.completedSlots)).toEqual(['discover-w1-r1']);
  });
});
