import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_PROFILES, buildPresetRoutes } from '../src/data/presets';
import { RideController } from '../src/ui/rideController';
import { FramePacer, IDLE_FRAME_MS, IDLE_SETTLE_SEC } from '../src/world/framePacer';

/** Runs display frames through the pacer and returns the times that were drawn. */
function run(p: FramePacer, fromMs: number, frames: number, paused: boolean, stepMs = 1000 / 60): number[] {
  const drawn: number[] = [];
  for (let i = 0; i < frames; i++) {
    const t = fromMs + i * stepMs;
    if (p.shouldDraw(t, Math.min(0.1, stepMs / 1000), paused)) drawn.push(t);
  }
  return drawn;
}

describe('Frame pacing while paused', () => {
  it('draws every frame while riding', () => {
    expect(run(new FramePacer(), 0, 600, false)).toHaveLength(600);
  });

  it('settles at full rate, then ticks over slowly', () => {
    const p = new FramePacer();
    run(p, 0, 60, false);
    const settle = run(p, 1000, 170, true);
    expect(settle).toHaveLength(170); // under IDLE_SETTLE_SEC: not one frame skipped
    run(p, 1000 + (170 * 1000) / 60, 60, true);
    expect(p.idle).toBe(true);
    const rest = run(p, 5000, 600, true);
    expect(rest.length).toBeGreaterThanOrEqual(18);
    expect(rest.length).toBeLessThanOrEqual(10000 / IDLE_FRAME_MS);
  });

  it('settles by scene time, so a slow device still finishes the camera move', () => {
    const drawn = run(new FramePacer(), 0, 100, true, 400); // 0.4 s frames, clamped to 0.1 s of scene time
    const full = drawn.findIndex((t, i) => i > 0 && t - drawn[i - 1] > 400);
    expect(full).toBeGreaterThanOrEqual(IDLE_SETTLE_SEC / 0.1 - 1);
  });

  it('draws the very next frame on pedalling or on a change', () => {
    const p = new FramePacer();
    run(p, 0, 400, true);
    expect(p.idle).toBe(true);
    expect(p.shouldDraw(6700, 0.016, true)).toBe(false);
    expect(p.shouldDraw(6716, 0.016, false)).toBe(true);
    expect(p.idle).toBe(false);

    run(p, 6733, 400, true);
    expect(p.idle).toBe(true);
    p.wake();
    expect(run(p, 13400, 60, true)).toHaveLength(60);
  });
});

describe('Ride loop around a pause', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** A ride controller with stand-ins for the page and the renderer, stepped at 50 fps. */
  function fakeRide() {
    const clock = { now: 0 };
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('performance', { now: () => clock.now });
    const paused: boolean[] = [];
    const c = Object.create(RideController.prototype);
    Object.assign(c, {
      isActive: true, isFlyThroughOnly: false, manualPause: false, lastTickMs: 0,
      profile: DEFAULT_PROFILES[0], route: buildPresetRoutes()[0], settings: { difficultyPct: 100 },
      workout: { steps: [] }, ghost: { enabled: false },
      ble: { telemetry: { stale: false, bridgeConnected: true, powerW: 180, cadenceRpm: 85, hrBpm: null, resistancePct: null } },
      physicsState: { speedMps: 0, distanceM: 0, paused: true },
      elapsedActiveSec: 0, sampleAccumSec: 0, samples: [], hrZoneSeconds: {}, powerZoneSeconds: {},
      lastCheckpointSec: 0, hudRenderAccum: 0, updateLiveHud: () => {},
      renderer: { updateRiderPosition: (...a: unknown[]) => paused.push(a[4] as boolean) },
    });
    const step = (frames: number) => {
      for (let i = 0; i < frames; i++) {
        clock.now += 20;
        c.loop();
      }
      return paused.splice(0);
    };
    return { c, step };
  }

  it('tells the renderer when it is paused, from the first frame and to the last', () => {
    const { c, step } = fakeRide();
    expect(step(100).every((p) => !p)).toBe(true);
    c.manualPause = true;
    const idle = step(1000);
    expect(idle).toHaveLength(1000); // still called every frame: the renderer needs the clock
    expect(idle.every((p) => p)).toBe(true);
    c.manualPause = false;
    expect(step(1)).toEqual([false]);
  });

  it('records the same ride with and without a pause in the middle', () => {
    const straight = fakeRide();
    straight.step(600);
    const broken = fakeRide();
    broken.step(275);
    broken.c.manualPause = true;
    broken.step(1000);
    broken.c.manualPause = false;
    broken.step(325);
    expect(broken.c.samples.length).toBeGreaterThan(9);
    expect(broken.c.samples).toEqual(straight.c.samples);
    expect(broken.c.elapsedActiveSec).toBeCloseTo(straight.c.elapsedActiveSec, 6);
    expect(broken.c.physicsState.distanceM).toBeCloseTo(straight.c.physicsState.distanceM, 6);
  });
});
