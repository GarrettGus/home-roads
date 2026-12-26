import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RideSample, ResistanceSample, Route, WorldBake } from '../src/types';
import type { ActiveRideCheckpoint } from '../src/storage/db';

// A fresh database and a fresh LocalStore singleton for each test.
async function freshStore() {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.resetModules();
  return (await import('../src/storage/db')).localStore;
}

const fakeBake = (routeId: string) => ({ routeId, bakeVersion: 6 }) as unknown as WorldBake;

describe('Built-in presets stay in sync with the app', () => {
  beforeEach(() => vi.unstubAllGlobals());

  it('replaces an outdated preset route, drops its stale bake, and leaves user data alone', async () => {
    const store = await freshStore();
    await store.init();
    const routes = await store.getRoutes();
    const commute = routes.find((r) => r.id === 'st-anthony-commute')!;
    const kidLoop = routes.find((r) => r.id === 'st-anthony-kid-loop')!;

    // Simulate an install made by an older version: different geometry and an old ramp test.
    const oldCommute: Route = { ...commute, name: 'Old name', points: commute.points.slice(0, 10), createdAt: '2025-01-01T00:00:00.000Z' };
    const custom: Route = { ...kidLoop, id: 'gpx-1', name: 'My import', source: 'gpx' };
    await store.saveRoute(oldCommute);
    await store.saveRoute(custom);
    await store.saveBake(fakeBake('st-anthony-commute'));
    await store.saveBake(fakeBake('st-anthony-kid-loop'));
    const ramp = (await store.getWorkouts()).find((w) => w.id === 'ramp-test')!;
    await store.saveWorkout({ ...ramp, steps: ramp.steps.slice(0, 5) });

    await store.init();

    const after = await store.getRoutes();
    const synced = after.find((r) => r.id === 'st-anthony-commute')!;
    expect(synced.name).toBe(commute.name);
    expect(synced.points.length).toBe(commute.points.length);
    expect(synced.createdAt).toBe('2025-01-01T00:00:00.000Z');
    expect(after.find((r) => r.id === 'gpx-1')?.name).toBe('My import');
    expect(await store.getBake('st-anthony-commute')).toBeUndefined();
    expect(await store.getBake('st-anthony-kid-loop')).toBeDefined();
    const syncedRamp = (await store.getWorkouts()).find((w) => w.id === 'ramp-test')!;
    expect(syncedRamp.steps.length).toBe(ramp.steps.length);
    // The ramp now outlasts a rider whose FTP is set too low.
    expect(Math.max(...syncedRamp.steps.map((s) => s.targetFtpPct))).toBeGreaterThanOrEqual(2.5);
  });
});

describe('Learned resistance samples', () => {
  it('keeps only the newest MAX_RESISTANCE_SAMPLES', async () => {
    const store = await freshStore();
    const { MAX_RESISTANCE_SAMPLES } = await import('../src/storage/db');
    const batch = (from: number, n: number): ResistanceSample[] =>
      Array.from({ length: n }, (_, i) => ({ resistancePct: 50, cadenceRpm: 85, powerW: 150, timestamp: from + i }));

    await store.addResistanceSamples(batch(0, MAX_RESISTANCE_SAMPLES - 100));
    await store.addResistanceSamples(batch(100000, 600));

    const kept = await store.getResistanceSamples();
    expect(kept.length).toBe(MAX_RESISTANCE_SAMPLES);
    expect(kept[0].timestamp).toBe(500);
    expect(kept[kept.length - 1].timestamp).toBe(100599);
  });
});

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

function rideSample(t: number): RideSample {
  return {
    t,
    power: 180,
    cadence: 88,
    hr: 152,
    resistance: 55,
    speedMps: 8.123,
    distanceM: Number((t * 8.1).toFixed(2)),
    lat: 45.1234567,
    lon: -93.1234567,
    elevationM: 256.7,
    gradePct: 3.45,
  };
}

function checkpointWithSamples(count: number, savedAt = Date.now()): ActiveRideCheckpoint {
  return {
    profileId: 'garrett',
    routeId: 'st-anthony-commute',
    workoutId: 'free-ride',
    startTime: '2026-12-23T12:00:00.000Z',
    elapsedSec: count,
    distanceM: count * 8.1,
    samples: Array.from({ length: count }, (_, i) => rideSample(i + 1)),
    savedAt,
  };
}

describe('Active ride crash-recovery checkpoints', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryLocalStorage());
  });

  it('saves, restores, and clears a checkpoint in IndexedDB', async () => {
    const store = await freshStore();
    const { ACTIVE_RIDE_CHECKPOINT_KEY } = await import('../src/storage/db');
    const cp = checkpointWithSamples(12);

    await store.saveActiveRideCheckpoint(cp);

    expect(localStorage.getItem(ACTIVE_RIDE_CHECKPOINT_KEY)).toBeNull();
    expect(await store.loadActiveRideCheckpoint()).toEqual(cp);

    await store.clearActiveRideCheckpoint();
    expect(await store.loadActiveRideCheckpoint()).toBeNull();
  });

  it('persists and restores a multi-hour 1 Hz sample set without using localStorage', async () => {
    const store = await freshStore();
    const { ACTIVE_RIDE_CHECKPOINT_KEY } = await import('../src/storage/db');
    // 3 hours at 1 Hz: large enough that rewriting this JSON into localStorage
    // every 10 s is both quota-risky and expensive on the ride loop.
    const cp = checkpointWithSamples(3 * 3600);
    const jsonChars = JSON.stringify(cp).length;
    expect(jsonChars).toBeGreaterThan(1_500_000);

    const setItem = vi.spyOn(localStorage, 'setItem');
    await store.saveActiveRideCheckpoint(cp);

    expect(setItem).not.toHaveBeenCalled();
    expect(localStorage.getItem(ACTIVE_RIDE_CHECKPOINT_KEY)).toBeNull();

    const restored = await store.loadActiveRideCheckpoint();
    expect(restored?.samples.length).toBe(10800);
    expect(restored?.samples[0]).toEqual(cp.samples[0]);
    expect(restored?.samples[10799]).toEqual(cp.samples[10799]);
    expect(restored?.elapsedSec).toBe(10800);
  });

  it('migrates a legacy localStorage checkpoint into IndexedDB', async () => {
    const store = await freshStore();
    const { ACTIVE_RIDE_CHECKPOINT_KEY } = await import('../src/storage/db');
    const cp = checkpointWithSamples(25);
    localStorage.setItem(ACTIVE_RIDE_CHECKPOINT_KEY, JSON.stringify(cp));

    const loaded = await store.loadActiveRideCheckpoint();
    expect(loaded).toEqual(cp);
    expect(localStorage.getItem(ACTIVE_RIDE_CHECKPOINT_KEY)).toBeNull();

    // A second load must come from IndexedDB after the legacy key is gone.
    expect(await store.loadActiveRideCheckpoint()).toEqual(cp);
  });

  it('still restores a legacy checkpoint when localStorage quota would block a rewrite', async () => {
    const store = await freshStore();
    const { ACTIVE_RIDE_CHECKPOINT_KEY } = await import('../src/storage/db');
    const cp = checkpointWithSamples(40);
    localStorage.setItem(ACTIVE_RIDE_CHECKPOINT_KEY, JSON.stringify(cp));
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    });

    expect(await store.loadActiveRideCheckpoint()).toEqual(cp);
    await store.saveActiveRideCheckpoint(checkpointWithSamples(50));
    expect((await store.loadActiveRideCheckpoint())?.samples.length).toBe(50);
  });

  it('expires checkpoints older than 12 hours and ignores corrupt legacy data', async () => {
    const store = await freshStore();
    const { ACTIVE_RIDE_CHECKPOINT_KEY } = await import('../src/storage/db');

    await store.saveActiveRideCheckpoint(checkpointWithSamples(8, Date.now() - 13 * 3600 * 1000));
    expect(await store.loadActiveRideCheckpoint()).toBeNull();

    localStorage.setItem(ACTIVE_RIDE_CHECKPOINT_KEY, '{not json');
    expect(await store.loadActiveRideCheckpoint()).toBeNull();
  });

  it('rejects when IndexedDB cannot store the checkpoint', async () => {
    vi.stubGlobal('indexedDB', {
      open: () => {
        const req = {
          error: new DOMException('The user denied permission', 'NotAllowedError'),
          result: null,
          onupgradeneeded: null as ((ev: Event) => void) | null,
          onsuccess: null as ((ev: Event) => void) | null,
          onerror: null as ((ev: Event) => void) | null,
        };
        queueMicrotask(() => req.onerror?.(new Event('error')));
        return req;
      },
    });
    vi.resetModules();
    const { localStore } = await import('../src/storage/db');
    await expect(localStore.saveActiveRideCheckpoint(checkpointWithSamples(3))).rejects.toBeTruthy();
  });
});
