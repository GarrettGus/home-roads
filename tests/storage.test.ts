import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResistanceSample, Route, WorldBake } from '../src/types';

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
