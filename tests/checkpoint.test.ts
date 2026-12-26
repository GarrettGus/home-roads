import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RideSample } from '../src/types';
import type { ActiveRideCheckpoint } from '../src/storage/db';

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
