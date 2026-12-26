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

describe('Checkpoints store only the new samples', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryLocalStorage());
  });

  // A tab or a reloaded page: its own LocalStore over the same database.
  async function openTab() {
    vi.resetModules();
    return import('../src/storage/db');
  }
  async function firstTab() {
    vi.stubGlobal('indexedDB', new IDBFactory());
    return openTab();
  }
  const ride = (count: number, startTime = '2026-12-23T12:00:00.000Z', power = 180): ActiveRideCheckpoint => {
    const cp = checkpointWithSamples(count);
    return { ...cp, startTime, samples: cp.samples.map((s) => ({ ...s, power })) };
  };
  async function rawMeta(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest | void) {
    const db = await new Promise<IDBDatabase>((resolve) => {
      const req = indexedDB.open('home-roads-db');
      req.onsuccess = () => resolve(req.result);
    });
    const tx = db.transaction('meta', mode);
    const req = run(tx.objectStore('meta'));
    await new Promise((resolve) => (tx.oncomplete = resolve));
    db.close();
    return req?.result;
  }
  const checkpointKeys = async () =>
    ((await rawMeta('readonly', (s) => s.getAllKeys())) as string[]).filter((k) => k.startsWith('activeRide'));

  it('writes each sample at most twice, in few records, and recovers the whole ride', async () => {
    const { localStore, newCheckpointSession } = await firstTab();
    const session = newCheckpointSession();
    const put = vi.spyOn(IDBObjectStore.prototype, 'put');
    for (let n = 10; n <= 700; n += 10) await localStore.saveActiveRideCheckpoint(ride(n), session);
    const written = put.mock.calls.reduce((sum, [v]) => sum + (v.samples?.length ?? 0), 0);
    put.mockRestore();
    // Merges at 310 and 610 samples store 290 earlier samples again each.
    expect(written).toBe(700 + 2 * 290);
    // The head, the first save, two merged chunks and nine small ones.
    expect((await checkpointKeys()).length).toBe(1 + 1 + 2 + 9);

    const cp = ride(700);
    const back = await (await openTab()).localStore.loadActiveRideCheckpoint();
    expect(JSON.stringify(back?.samples)).toBe(JSON.stringify(cp.samples));
    expect({ ...back, savedAt: 0 }).toEqual({ ...cp, savedAt: 0 });
  });

  it('retries the samples of a failed save, and keeps the last good checkpoint meanwhile', async () => {
    const { localStore, newCheckpointSession } = await firstTab();
    const session = newCheckpointSession();
    await localStore.saveActiveRideCheckpoint(ride(10), session);

    // Fail between the two records of a save, as a full disk or a crash would.
    const original = IDBObjectStore.prototype.put;
    const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, v) {
      const req = original.call(this, v);
      if (v.samples) this.transaction.abort();
      return req;
    });
    await expect(localStore.saveActiveRideCheckpoint(ride(20), session)).rejects.toBeTruthy();
    // Also when the failed save was merging (300 samples not merged yet).
    await expect(localStore.saveActiveRideCheckpoint(ride(310), session)).rejects.toBeTruthy();
    put.mockRestore();
    const kept = await localStore.loadActiveRideCheckpoint();
    expect(kept?.elapsedSec).toBe(10);
    expect(kept?.samples).toEqual(ride(10).samples);

    for (const n of [30, 320, 330]) {
      await localStore.saveActiveRideCheckpoint(ride(n), session);
      expect((await localStore.loadActiveRideCheckpoint())?.samples).toEqual(ride(n).samples);
    }
  });

  it('resumes, continues and recovers again, leaving nothing of the first session', async () => {
    const a = await firstTab();
    const s1 = a.newCheckpointSession();
    await a.localStore.saveActiveRideCheckpoint(ride(10), s1);
    await a.localStore.saveActiveRideCheckpoint(ride(640), s1);

    const b = await openTab();
    expect((await b.localStore.loadActiveRideCheckpoint())?.samples.length).toBe(640);
    const s2 = b.newCheckpointSession();
    await b.localStore.saveActiveRideCheckpoint(ride(650), s2);
    await b.localStore.saveActiveRideCheckpoint(ride(660), s2);
    expect((await checkpointKeys()).some((k) => k.includes(s1.id))).toBe(false);

    const c = await openTab();
    expect((await c.localStore.loadActiveRideCheckpoint())?.samples).toEqual(ride(660).samples);
    await c.localStore.clearActiveRideCheckpoint();
    expect(await checkpointKeys()).toEqual([]);
  });

  it('never mixes the rides of two tabs, and one ending does not leave a hole in the other', async () => {
    const a = await firstTab();
    const b = await openTab();
    const sa = a.newCheckpointSession();
    const sb = b.newCheckpointSession();
    const rideA = (n: number) => ride(n, '2026-12-23T12:00:00.000Z', 100);
    const rideB = (n: number) => ride(n, '2026-12-23T13:00:00.000Z', 300);

    await a.localStore.saveActiveRideCheckpoint(rideA(10), sa);
    await b.localStore.saveActiveRideCheckpoint(rideB(10), sb);
    await a.localStore.saveActiveRideCheckpoint(rideA(20), sa);
    expect((await a.localStore.loadActiveRideCheckpoint())?.samples).toEqual(rideA(20).samples);
    // Storing A again must not push B out in turn: B only adds its new samples.
    const put = vi.spyOn(IDBObjectStore.prototype, 'put');
    await b.localStore.saveActiveRideCheckpoint(rideB(20), sb);
    expect(put.mock.calls.find(([v]) => v.samples)?.[0].samples.length).toBe(10);
    put.mockRestore();
    expect((await a.localStore.loadActiveRideCheckpoint())?.samples).toEqual(rideB(20).samples);

    await a.localStore.clearActiveRideCheckpoint();
    await b.localStore.saveActiveRideCheckpoint(rideB(30), sb);
    expect((await a.localStore.loadActiveRideCheckpoint())?.samples).toEqual(rideB(30).samples);
  });

  it('resumes a checkpoint from the previous version, then replaces it', async () => {
    const { localStore } = await firstTab();
    await localStore.init();
    const old = ride(25);
    await rawMeta('readwrite', (s) => s.put({ key: 'activeRideCheckpoint', value: old }));
    expect(await localStore.loadActiveRideCheckpoint()).toEqual(old);
    await localStore.saveActiveRideCheckpoint(ride(35));
    expect(await checkpointKeys()).not.toContain('activeRideCheckpoint');
    expect((await localStore.loadActiveRideCheckpoint())?.samples.length).toBe(35);
  });

  it('hides the chunked ride from the previous version and prefers the later of both', async () => {
    const { localStore } = await firstTab();
    await localStore.saveActiveRideCheckpoint({ ...ride(10), savedAt: Date.now() - 1000 });
    expect(await rawMeta('readonly', (s) => s.get('activeRideCheckpoint'))).toBeUndefined();
    const later = ride(5, '2026-12-23T14:00:00.000Z');
    await rawMeta('readwrite', (s) => s.put({ key: 'activeRideCheckpoint', value: later }));
    expect(await localStore.loadActiveRideCheckpoint()).toEqual(later);
  });

  it('stops at a gap in damaged storage instead of joining across it', async () => {
    const { localStore, newCheckpointSession } = await firstTab();
    const session = newCheckpointSession();
    await localStore.saveActiveRideCheckpoint(ride(10), session);
    await localStore.saveActiveRideCheckpoint(ride(20), session);
    const middle = session.lastChunkKey!;
    await localStore.saveActiveRideCheckpoint(ride(30), session);
    await rawMeta('readwrite', (s) => s.delete(middle));
    const back = await localStore.loadActiveRideCheckpoint();
    expect(back?.samples).toEqual(ride(10).samples);
    expect(back?.elapsedSec).toBe(10);
  });
});
