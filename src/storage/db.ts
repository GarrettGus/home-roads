import {
  AppSettings,
  Profile,
  ResistanceSample,
  Ride,
  Route,
  WorldBake,
  Workout,
} from '../types';
import { buildPresetRoutes, DEFAULT_PROFILES, DEFAULT_WORKOUTS } from '../data/presets';

const DB_NAME = 'home-roads-db';
const DB_VERSION = 1;

const STORES = {
  profiles: 'profiles',
  routes: 'routes',
  bakes: 'bakes',
  rides: 'rides',
  workouts: 'workouts',
  resistance: 'resistance',
  meta: 'meta',
} as const;

export const DEFAULT_SETTINGS: AppSettings = {
  activeProfileId: 'garrett',
  garminStravaAutoSync: true,
  stravaAccessToken: '',
  weather: 'clear',
  timeOfDay: 'golden',
  cameraMode: 'chase',
  difficultyPct: 100,
};

/** Each ride stores at most 600, so this keeps roughly the last 8 rides: plenty for the table, quick to load at start. */
export const MAX_RESISTANCE_SAMPLES = 5000;

/** Legacy localStorage key used before checkpoints moved to IndexedDB. */
export const ACTIVE_RIDE_CHECKPOINT_KEY = 'home-roads-active-ride-v1';
const ACTIVE_RIDE_CHECKPOINT_META_KEY = 'activeRideCheckpoint';
/**
 * The running ride is saved as one small head record plus sample chunks that are only ever
 * added, so a save costs the same at hour three as at minute one. The head has its own key:
 * versions that only know the single-record key above ignore it instead of resuming a ride
 * without its samples.
 */
const CHECKPOINT_HEAD_KEY = `${ACTIVE_RIDE_CHECKPOINT_META_KEY}:head`;
const CHECKPOINT_CHUNK_PREFIX = `${ACTIVE_RIDE_CHECKPOINT_META_KEY}:chunk:`;
/**
 * Longest chunk, so writing a whole ride at once (first save after a resume) never blocks for
 * long. Once this many samples sit in small chunks they are merged into one, because thousands
 * of tiny records would be slow to read back.
 */
const CHECKPOINT_CHUNK_MAX_SAMPLES = 300;
const CHECKPOINT_MAX_AGE_MS = 12 * 3600 * 1000;

export interface ActiveRideCheckpoint {
  profileId: string;
  routeId: string;
  workoutId: string | null;
  startTime: string;
  elapsedSec: number;
  distanceM: number;
  samples: Ride['samples'];
  savedAt: number;
}

/** What one running ride has stored so far. Every started or resumed ride needs its own. */
export interface CheckpointSession {
  readonly id: string;
  savedCount: number;
  /** Samples before this one are in merged chunks. */
  mergedCount: number;
  lastChunkKey: string | null;
}

export function newCheckpointSession(): CheckpointSession {
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return { id, savedCount: 0, mergedCount: 0, lastChunkKey: null };
}

type CheckpointHead = Omit<ActiveRideCheckpoint, 'samples'> & { sessionId: string; sampleCount: number };
interface CheckpointChunk {
  key: string;
  from: number;
  samples: Ride['samples'];
}

function chunkKey(sessionId: string, from: number): string {
  return `${CHECKPOINT_CHUNK_PREFIX}${sessionId}:${String(from).padStart(8, '0')}`;
}

/** The single-record checkpoint, the head and the chunks of every session (';' sorts right after ':'). */
function allCheckpointKeys(): IDBKeyRange {
  return IDBKeyRange.bound(ACTIVE_RIDE_CHECKPOINT_META_KEY, `${ACTIVE_RIDE_CHECKPOINT_META_KEY};`, false, true);
}

function joinCheckpoint(head: CheckpointHead, chunks: CheckpointChunk[]): ActiveRideCheckpoint | null {
  const { sessionId: _id, sampleCount, ...rest } = head;
  const samples: Ride['samples'] = [];
  for (const chunk of chunks) {
    if (chunk.from !== samples.length || !Array.isArray(chunk.samples)) break;
    for (const s of chunk.samples) samples.push(s);
  }
  const cp: ActiveRideCheckpoint = { ...rest, samples };
  if (samples.length !== sampleCount) {
    // Head and chunks are written together, so this means damaged storage. Resume from
    // the last sample before the gap rather than recording a ride with a hole in it.
    const last = samples[samples.length - 1];
    if (!last) return null;
    cp.elapsedSec = last.t;
    cp.distanceM = last.distanceM;
  }
  return isActiveRideCheckpoint(cp) ? cp : null;
}

function isActiveRideCheckpoint(value: unknown): value is ActiveRideCheckpoint {
  if (!value || typeof value !== 'object') return false;
  const cp = value as ActiveRideCheckpoint;
  return (
    typeof cp.profileId === 'string' &&
    typeof cp.routeId === 'string' &&
    (cp.workoutId === null || typeof cp.workoutId === 'string') &&
    typeof cp.startTime === 'string' &&
    typeof cp.elapsedSec === 'number' &&
    typeof cp.distanceM === 'number' &&
    Array.isArray(cp.samples) &&
    typeof cp.savedAt === 'number'
  );
}

function checkpointIsFresh(cp: ActiveRideCheckpoint): boolean {
  return Date.now() - cp.savedAt <= CHECKPOINT_MAX_AGE_MS;
}

function sameGeometry(a: Route, b: Route): boolean {
  return JSON.stringify(a.points) === JSON.stringify(b.points);
}

function presetRouteUnchanged(stored: Route, preset: Route): boolean {
  const { createdAt: _a, ...s } = stored;
  const { createdAt: _b, ...p } = preset;
  return JSON.stringify(s) === JSON.stringify(p);
}

class LocalStore {
  private dbPromise: Promise<IDBDatabase> | null = null;

  private open(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORES.profiles)) {
          db.createObjectStore(STORES.profiles, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORES.routes)) {
          db.createObjectStore(STORES.routes, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORES.bakes)) {
          db.createObjectStore(STORES.bakes, { keyPath: 'routeId' });
        }
        if (!db.objectStoreNames.contains(STORES.rides)) {
          db.createObjectStore(STORES.rides, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORES.workouts)) {
          db.createObjectStore(STORES.workouts, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORES.resistance)) {
          db.createObjectStore(STORES.resistance, { autoIncrement: true });
        }
        if (!db.objectStoreNames.contains(STORES.meta)) {
          db.createObjectStore(STORES.meta, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        this.dbPromise = null;
        reject(req.error);
      };
    });
    return this.dbPromise;
  }

  private async getAll<T>(storeName: string): Promise<T[]> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve(req.result as T[]);
      req.onerror = () => reject(req.error);
    });
  }

  private async getByKey<T>(storeName: string, key: IDBValidKey): Promise<T | undefined> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve(req.result as T | undefined);
      req.onerror = () => reject(req.error);
    });
  }

  private async put<T>(storeName: string, value: T): Promise<void> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(value);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  private async del(storeName: string, key: IDBValidKey | IDBKeyRange): Promise<void> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async init(): Promise<void> {
    const existingProfiles = await this.getAll<Profile>(STORES.profiles);
    if (existingProfiles.length === 0) {
      for (const p of DEFAULT_PROFILES) {
        await this.put(STORES.profiles, p);
      }
    }

    // Built-in routes and workouts are app data, not user data: sync them on every
    // start so new or corrected presets reach existing installs, not only fresh ones.
    const storedRoutes = new Map(
      (await this.getAll<Route>(STORES.routes)).map((r) => [r.id, r] as const)
    );
    for (const preset of buildPresetRoutes()) {
      const stored = storedRoutes.get(preset.id);
      if (stored && presetRouteUnchanged(stored, preset)) continue;
      if (stored && !sameGeometry(stored, preset)) {
        // The cached world was built around the old line.
        await this.del(STORES.bakes, preset.id);
      }
      await this.put(STORES.routes, { ...preset, createdAt: stored?.createdAt ?? preset.createdAt });
    }

    const storedWorkouts = new Map(
      (await this.getAll<Workout>(STORES.workouts)).map((w) => [w.id, w] as const)
    );
    for (const w of DEFAULT_WORKOUTS) {
      const stored = storedWorkouts.get(w.id);
      if (stored && JSON.stringify(stored) === JSON.stringify(w)) continue;
      await this.put(STORES.workouts, w);
    }
  }

  // Profiles
  getProfiles(): Promise<Profile[]> {
    return this.getAll<Profile>(STORES.profiles);
  }
  saveProfile(profile: Profile): Promise<void> {
    return this.put(STORES.profiles, profile);
  }
  deleteProfile(id: string): Promise<void> {
    return this.del(STORES.profiles, id);
  }

  // Routes
  getRoutes(): Promise<Route[]> {
    return this.getAll<Route>(STORES.routes);
  }
  saveRoute(route: Route): Promise<void> {
    return this.put(STORES.routes, route);
  }
  deleteRoute(id: string): Promise<void> {
    return this.del(STORES.routes, id);
  }

  // World Bakes
  getAllBakes(): Promise<WorldBake[]> {
    return this.getAll<WorldBake>(STORES.bakes);
  }
  getBake(routeId: string): Promise<WorldBake | undefined> {
    return this.getByKey<WorldBake>(STORES.bakes, routeId);
  }
  saveBake(bake: WorldBake): Promise<void> {
    return this.put(STORES.bakes, bake);
  }
  deleteBake(routeId: string): Promise<void> {
    return this.del(STORES.bakes, routeId);
  }

  // Rides
  async getRides(): Promise<Ride[]> {
    const rides = await this.getAll<Ride>(STORES.rides);
    return rides.sort((a, b) => new Date(b.startTime).getTime() - new Date(a.startTime).getTime());
  }
  saveRide(ride: Ride): Promise<void> {
    return this.put(STORES.rides, ride);
  }
  deleteRide(id: string): Promise<void> {
    return this.del(STORES.rides, id);
  }

  // Workouts
  getWorkouts(): Promise<Workout[]> {
    return this.getAll<Workout>(STORES.workouts);
  }
  saveWorkout(workout: Workout): Promise<void> {
    return this.put(STORES.workouts, workout);
  }
  deleteWorkout(id: string): Promise<void> {
    return this.del(STORES.workouts, id);
  }

  // Learned resistance samples, capped at MAX_RESISTANCE_SAMPLES (oldest dropped first)
  async getResistanceSamples(): Promise<ResistanceSample[]> {
    return this.getAll<ResistanceSample>(STORES.resistance);
  }
  async addResistanceSamples(samples: ResistanceSample[]): Promise<void> {
    if (samples.length === 0) return;
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORES.resistance, 'readwrite');
      const store = tx.objectStore(STORES.resistance);
      for (const s of samples) {
        store.add(s);
      }
      // Keys are auto-incremented, so key order is age order.
      const countReq = store.count();
      countReq.onsuccess = () => {
        let excess = countReq.result - MAX_RESISTANCE_SAMPLES;
        if (excess <= 0) return;
        const cursorReq = store.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor || excess <= 0) return;
          cursor.delete();
          excess--;
          cursor.continue();
        };
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  // Settings
  async getSettings(): Promise<AppSettings> {
    const rec = await this.getByKey<{ key: string; value: AppSettings }>(STORES.meta, 'settings');
    return { ...DEFAULT_SETTINGS, ...(rec?.value || {}) };
  }
  async saveSettings(settings: AppSettings): Promise<void> {
    await this.put(STORES.meta, { key: 'settings', value: settings });
  }

  // Crash/reload recovery checkpoint (per spec: restore ride state after a reload).
  // Stored in IndexedDB so multi-hour 1 Hz sample arrays are not bound by localStorage quota.
  // Saves of one session must not overlap. Everything is one transaction: a crash or a
  // failed write leaves the previous checkpoint whole, and the session only advances once
  // the samples are stored, so the next save retries whatever is missing.
  async saveActiveRideCheckpoint(
    cp: ActiveRideCheckpoint,
    session: CheckpointSession = newCheckpointSession()
  ): Promise<void> {
    const { samples, ...rest } = cp;
    const count = samples.length;
    const head: CheckpointHead = { ...rest, sessionId: session.id, sampleCount: count };
    let lastChunkKey = session.lastChunkKey;
    let mergedCount = session.mergedCount;
    const db = await this.open();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORES.meta, 'readwrite');
      const store = tx.objectStore(STORES.meta);
      const writeFrom = (from: number) => {
        if (from >= count) return;
        const to = Math.min(count, from + CHECKPOINT_CHUNK_MAX_SAMPLES);
        lastChunkKey = chunkKey(session.id, from);
        const chunk: CheckpointChunk = { key: lastChunkKey, from, samples: samples.slice(from, to) };
        store.put(chunk).onsuccess = () => writeFrom(to);
      };
      if (lastChunkKey == null) {
        // A ride's first save replaces whatever checkpoint was there before.
        store.delete(allCheckpointKeys());
        mergedCount = count;
        writeFrom(0);
      } else {
        // Another tab that starts or ends a ride removes our chunks: then store them all again.
        const own = store.getKey(lastChunkKey);
        own.onsuccess = () => {
          let from = session.savedCount;
          if (own.result === undefined) {
            from = 0;
          } else if (count - mergedCount >= CHECKPOINT_CHUNK_MAX_SAMPLES) {
            from = mergedCount;
            store.delete(IDBKeyRange.bound(chunkKey(session.id, from), `${CHECKPOINT_CHUNK_PREFIX}${session.id};`));
          }
          if (from !== session.savedCount) mergedCount = count;
          writeFrom(from);
        };
      }
      store.put({ key: CHECKPOINT_HEAD_KEY, value: head });
      tx.oncomplete = () => resolve();
      // A full disk can abort the commit without an error event.
      tx.onabort = () => reject(tx.error ?? new Error('Checkpoint write was aborted'));
    });
    session.savedCount = count;
    session.mergedCount = mergedCount;
    session.lastChunkKey = lastChunkKey;
    this.removeLegacyLocalStorageCheckpoint();
  }

  private async readChunkedCheckpoint(): Promise<ActiveRideCheckpoint | null> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORES.meta, 'readonly');
      const store = tx.objectStore(STORES.meta);
      let found: ActiveRideCheckpoint | null = null;
      const headReq = store.get(CHECKPOINT_HEAD_KEY);
      headReq.onsuccess = () => {
        const head = headReq.result?.value as CheckpointHead | undefined;
        if (!head) return;
        const prefix = `${CHECKPOINT_CHUNK_PREFIX}${head.sessionId}`;
        const chunksReq = store.getAll(IDBKeyRange.bound(`${prefix}:`, `${prefix};`, false, true));
        chunksReq.onsuccess = () => {
          found = joinCheckpoint(head, chunksReq.result as CheckpointChunk[]);
        };
      };
      tx.oncomplete = () => resolve(found);
      tx.onabort = () => reject(tx.error ?? new Error('Checkpoint read was aborted'));
    });
  }

  async loadActiveRideCheckpoint(): Promise<ActiveRideCheckpoint | null> {
    let stored: ActiveRideCheckpoint | null = null;
    try {
      const rec = await this.getByKey<{ key: string; value: unknown }>(
        STORES.meta,
        ACTIVE_RIDE_CHECKPOINT_META_KEY
      );
      if (isActiveRideCheckpoint(rec?.value)) {
        stored = rec.value;
      } else if (rec?.value != null) {
        await this.del(STORES.meta, ACTIVE_RIDE_CHECKPOINT_META_KEY);
      }
      // Both can exist if an older version of the app ran in between: the latest one counts.
      const chunked = await this.readChunkedCheckpoint();
      if (chunked && (!stored || chunked.savedAt >= stored.savedAt)) stored = chunked;
    } catch (err) {
      // Fall through to the legacy localStorage checkpoint if IndexedDB cannot be read.
      console.warn('Could not read IndexedDB ride checkpoint', err);
    }

    if (!stored) {
      const legacy = this.readLegacyLocalStorageCheckpoint();
      if (legacy) {
        stored = legacy;
        try {
          await this.put(STORES.meta, { key: ACTIVE_RIDE_CHECKPOINT_META_KEY, value: legacy });
          this.removeLegacyLocalStorageCheckpoint();
        } catch (err) {
          // Keep serving the legacy copy until a later save can migrate it.
          console.warn('Could not migrate ride checkpoint to IndexedDB', err);
        }
      }
    } else {
      this.removeLegacyLocalStorageCheckpoint();
    }

    if (!stored) return null;
    if (!checkpointIsFresh(stored)) {
      await this.clearActiveRideCheckpoint();
      return null;
    }
    return stored;
  }

  async clearActiveRideCheckpoint(): Promise<void> {
    await this.del(STORES.meta, allCheckpointKeys());
    this.removeLegacyLocalStorageCheckpoint();
  }

  private readLegacyLocalStorageCheckpoint(): ActiveRideCheckpoint | null {
    try {
      if (typeof localStorage === 'undefined') return null;
      const raw = localStorage.getItem(ACTIVE_RIDE_CHECKPOINT_KEY);
      if (!raw) return null;
      const parsed: unknown = JSON.parse(raw);
      return isActiveRideCheckpoint(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  private removeLegacyLocalStorageCheckpoint(): void {
    try {
      if (typeof localStorage === 'undefined') return;
      localStorage.removeItem(ACTIVE_RIDE_CHECKPOINT_KEY);
    } catch {
      // Legacy cleanup is best-effort; IndexedDB is the source of truth.
    }
  }
}

export const localStore = new LocalStore();
