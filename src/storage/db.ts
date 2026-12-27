import {
  AppSettings,
  Profile,
  ProgramEnrollment,
  ProgramRideContext,
  ResistanceSample,
  Ride,
  RideSummary,
  Route,
  WorldBake,
  Workout,
  WorkoutStep,
} from '../types';
import { buildPresetRoutes, DEFAULT_PROFILES, DEFAULT_WORKOUTS } from '../data/presets';
import { mergeProgramEnrollmentsForImport } from '../engine/pzPrograms';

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
  qzWebSocketUrl: '',
  favoriteRouteIds: [],
  weather: 'clear',
  timeOfDay: 'golden',
  cameraMode: 'chase',
  difficultyPct: 100,
  hudOnlyMode: false,
  hudScenicMode: false,
  hudCollapsedPanels: [],
  audioCues: {
    muted: false,
    volume: 0.65,
    voiceEnabled: true,
    outOfZoneNudge: false,
  },
};

export const BACKUP_SCHEMA_VERSION = 'home-roads-backup-v1' as const;
export const FAVORITE_ROUTES_STORAGE_KEY = 'home-roads-favorite-routes-v1';

export interface HomeRoadsBackup {
  schema: typeof BACKUP_SCHEMA_VERSION;
  exportedAt: string;
  /** True when API tokens/secrets were stripped from settings during export. */
  credentialsRedacted?: boolean;
  profiles: Profile[];
  routes: Route[];
  rides: Ride[];
  workouts: Workout[];
  resistanceSamples: ResistanceSample[];
  settings: AppSettings;
  /** Per-profile Power Zone training program enrollments (keyed by profileId). */
  programEnrollments?: Record<string, ProgramEnrollment>;
}

export interface BackupImportSummary {
  profiles: number;
  routes: number;
  rides: number;
  workouts: number;
  resistanceSamples: number;
  programEnrollments: number;
}

function cloneSettings(settings: AppSettings): AppSettings {
  const copy: AppSettings = {
    ...DEFAULT_SETTINGS,
    ...settings,
    favoriteRouteIds: Array.isArray(settings.favoriteRouteIds) ? [...settings.favoriteRouteIds] : [],
    hudCollapsedPanels: Array.isArray(settings.hudCollapsedPanels) ? [...settings.hudCollapsedPanels] : [],
    audioCues: {
      ...DEFAULT_SETTINGS.audioCues!,
      ...(settings.audioCues || {}),
    },
  };
  if (settings.stravaLocalOAuth) {
    copy.stravaLocalOAuth = { ...settings.stravaLocalOAuth };
  }
  if (settings.intervalsIcu) {
    copy.intervalsIcu = { ...settings.intervalsIcu };
  }
  return copy;
}

/**
 * Returns a deep copy of `settings` with sensitive API secrets stripped for safe backup export.
 * Never mutates the caller's live settings object.
 */
export function sanitizeSettingsForBackup(settings: AppSettings): AppSettings {
  const copy = cloneSettings(settings);
  copy.stravaAccessToken = '';
  delete copy.stravaLocalOAuth;
  delete copy.intervalsIcu;
  return copy;
}

/**
 * Computes resulting settings when importing a backup in 'merge' or 'replace' mode.
 * - 'merge' preserves existing preferences and credentials, unioning favorite routes and
 *   filling in missing credentials/URLs only when not already configured locally.
 * - 'replace' adopts incoming settings, while preserving existing local credentials if the
 *   backup was exported with credentials redacted.
 */
export function mergeSettingsForImport(
  existing: AppSettings,
  incoming: AppSettings,
  mode: 'merge' | 'replace',
  credentialsRedacted?: boolean
): AppSettings {
  const cur = cloneSettings(existing);
  const inc = cloneSettings(incoming);

  if (mode === 'merge') {
    const mergedFavs = [...new Set([...(cur.favoriteRouteIds || []), ...(inc.favoriteRouteIds || [])])];
    const merged: AppSettings = {
      ...cur,
      favoriteRouteIds: mergedFavs,
      qzWebSocketUrl: cur.qzWebSocketUrl || inc.qzWebSocketUrl || '',
      stravaAccessToken: cur.stravaAccessToken || inc.stravaAccessToken || '',
    };
    if (!cur.stravaLocalOAuth && inc.stravaLocalOAuth) {
      merged.stravaLocalOAuth = { ...inc.stravaLocalOAuth };
    }
    if (!cur.intervalsIcu && inc.intervalsIcu) {
      merged.intervalsIcu = { ...inc.intervalsIcu };
    }
    return merged;
  }

  // Replace mode: adopt incoming settings, but do not wipe existing local API credentials
  // when restoring a redacted backup.
  if (credentialsRedacted) {
    if (!inc.stravaAccessToken && cur.stravaAccessToken) {
      inc.stravaAccessToken = cur.stravaAccessToken;
    }
    if (!inc.stravaLocalOAuth && cur.stravaLocalOAuth) {
      inc.stravaLocalOAuth = { ...cur.stravaLocalOAuth };
    }
    if (!inc.intervalsIcu && cur.intervalsIcu) {
      inc.intervalsIcu = { ...cur.intervalsIcu };
    }
  }
  return inc;
}

/**
 * Deduplicates resistance samples and retains at most the newest MAX_RESISTANCE_SAMPLES.
 */
export function dedupeAndCapResistanceSamples(samples: ResistanceSample[]): ResistanceSample[] {
  const seen = new Set<string>();
  const valid: ResistanceSample[] = [];
  for (const s of samples) {
    if (
      !s ||
      typeof s.powerW !== 'number' ||
      typeof s.cadenceRpm !== 'number' ||
      typeof s.resistancePct !== 'number'
    ) {
      continue;
    }
    const ts = typeof s.timestamp === 'number' && Number.isFinite(s.timestamp) ? s.timestamp : 0;
    const key = `${ts}:${s.resistancePct}:${s.cadenceRpm}:${s.powerW}`;
    if (seen.has(key)) continue;
    seen.add(key);
    valid.push({ ...s, timestamp: ts });
  }
  valid.sort((a, b) => a.timestamp - b.timestamp);
  return valid.slice(-MAX_RESISTANCE_SAMPLES);
}

/** Synchronizes the legacy localStorage favorite-routes cache with IndexedDB settings. */
export function syncFavoriteRoutesLocalStorage(favoriteIds: string[] | undefined): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const list = Array.isArray(favoriteIds) ? favoriteIds : [];
    if (list.length === 0) {
      localStorage.removeItem(FAVORITE_ROUTES_STORAGE_KEY);
    } else {
      localStorage.setItem(FAVORITE_ROUTES_STORAGE_KEY, JSON.stringify(list));
    }
  } catch {
    // localStorage is best-effort
  }
}

/**
 * Validates and parses a JSON backup string or object created by localStore.exportBackup().
 */
export function parseBackupPayload(input: string | unknown): HomeRoadsBackup {
  const raw: unknown = typeof input === 'string' ? JSON.parse(input) : input;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Backup file must be a JSON object.');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schema !== BACKUP_SCHEMA_VERSION) {
    throw new Error(`Unsupported backup schema "${String(obj.schema ?? 'unknown')}". Expected "${BACKUP_SCHEMA_VERSION}".`);
  }
  if (!Array.isArray(obj.profiles) || !Array.isArray(obj.routes) || !Array.isArray(obj.rides) || !Array.isArray(obj.workouts)) {
    throw new Error('Backup file is missing required profiles, routes, rides, or workouts arrays.');
  }
  const resistanceSamples = Array.isArray(obj.resistanceSamples) ? (obj.resistanceSamples as ResistanceSample[]) : [];
  const settings =
    obj.settings && typeof obj.settings === 'object'
      ? {
          ...DEFAULT_SETTINGS,
          ...(obj.settings as Partial<AppSettings>),
          audioCues: {
            ...DEFAULT_SETTINGS.audioCues!,
            ...((obj.settings as Partial<AppSettings>).audioCues || {}),
          },
        }
      : { ...DEFAULT_SETTINGS };

  const programEnrollments: Record<string, ProgramEnrollment> = {};
  if (obj.programEnrollments && typeof obj.programEnrollments === 'object' && !Array.isArray(obj.programEnrollments)) {
    for (const [profileId, rawVal] of Object.entries(obj.programEnrollments as Record<string, unknown>)) {
      if (isProgramEnrollment(rawVal)) {
        programEnrollments[profileId] = {
          programId: rawVal.programId,
          enrolledAt: rawVal.enrolledAt,
          startingFtp: rawVal.startingFtp,
          ...(typeof rawVal.endingFtp === 'number' ? { endingFtp: rawVal.endingFtp } : {}),
          completedSlots: { ...(rawVal.completedSlots || {}) },
          active: Boolean(rawVal.active),
        };
      }
    }
  }

  return {
    schema: BACKUP_SCHEMA_VERSION,
    exportedAt: typeof obj.exportedAt === 'string' ? obj.exportedAt : new Date().toISOString(),
    ...(typeof obj.credentialsRedacted === 'boolean'
      ? { credentialsRedacted: obj.credentialsRedacted }
      : {}),
    profiles: obj.profiles as Profile[],
    routes: obj.routes as Route[],
    rides: obj.rides as Ride[],
    workouts: obj.workouts as Workout[],
    resistanceSamples,
    settings,
    ...(Object.keys(programEnrollments).length > 0 ? { programEnrollments } : {}),
  };
}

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

/**
 * Ride summaries live in the meta store, one record per ride. They are a copy: the
 * full ride in the rides store stays the source of truth. A new object store would
 * need a higher DB_VERSION, which an older build of the app cannot open at all.
 */
const RIDE_SUMMARY_PREFIX = 'rideSummary:';
/** Per-profile Power Zone program enrollments live in the meta store so DB_VERSION stays 1. */
const PROGRAM_ENROLLMENT_PREFIX = 'programEnrollment:';
/** Raise this when the summary's shape changes: records of another version are rebuilt. */
const RIDE_SUMMARY_VERSION = 1;
const RIDES_PER_BATCH = 10;

interface ProgramEnrollmentRecord {
  key: string;
  value: ProgramEnrollment;
}

function isProgramEnrollment(value: unknown): value is ProgramEnrollment {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const e = value as ProgramEnrollment;
  return (
    typeof e.programId === 'string' &&
    e.programId.length > 0 &&
    typeof e.enrolledAt === 'string' &&
    typeof e.startingFtp === 'number' &&
    Number.isFinite(e.startingFtp) &&
    (e.endingFtp === undefined || (typeof e.endingFtp === 'number' && Number.isFinite(e.endingFtp))) &&
    typeof e.active === 'boolean' &&
    Boolean(e.completedSlots) &&
    typeof e.completedSlots === 'object' &&
    !Array.isArray(e.completedSlots)
  );
}

function isProgramRideContext(value: unknown): value is ProgramRideContext {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const c = value as ProgramRideContext;
  return (
    typeof c.programId === 'string' &&
    c.programId.length > 0 &&
    typeof c.slotId === 'string' &&
    c.slotId.length > 0
  );
}

interface RideSummaryRecord {
  key: string;
  version: number;
  value: RideSummary;
}

export function summarizeRide(ride: Ride): RideSummary {
  const { samples, ...totals } = ride;
  return { ...totals, sampleCount: samples?.length ?? 0 };
}

function rideSummaryRecord(ride: Ride): RideSummaryRecord {
  return { key: RIDE_SUMMARY_PREFIX + ride.id, version: RIDE_SUMMARY_VERSION, value: summarizeRide(ride) };
}

export function newestFirst(a: RideSummary, b: RideSummary): number {
  return new Date(b.startTime).getTime() - new Date(a.startTime).getTime();
}

export interface ActiveRideCheckpoint {
  profileId: string;
  routeId: string;
  workoutId: string | null;
  startTime: string;
  elapsedSec: number;
  distanceM: number;
  samples: Ride['samples'];
  savedAt: number;
  targetDurationSec?: number | null;
  loopRoute?: boolean;
  firstLapDurationSec?: number | null;
  /** Workout timeline offset in seconds created by Step Skip / Prev controls. */
  workoutOffsetSec?: number;
  /** Live workout intensity bias % (70..130). */
  workoutBiasPct?: number;
  /** Snapshot of workout name & steps (preserves stacked classes across crash recovery). */
  workoutName?: string | null;
  workoutSteps?: WorkoutStep[];
  stackedWorkoutNames?: string[];
  /** Optional Power Zone training program slot associated with this in-progress ride. */
  programContext?: ProgramRideContext | null;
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
    typeof cp.savedAt === 'number' &&
    (cp.targetDurationSec === undefined ||
      cp.targetDurationSec === null ||
      typeof cp.targetDurationSec === 'number') &&
    (cp.loopRoute === undefined || typeof cp.loopRoute === 'boolean') &&
    (cp.firstLapDurationSec === undefined ||
      cp.firstLapDurationSec === null ||
      typeof cp.firstLapDurationSec === 'number') &&
    (cp.workoutOffsetSec === undefined || typeof cp.workoutOffsetSec === 'number') &&
    (cp.workoutBiasPct === undefined || typeof cp.workoutBiasPct === 'number') &&
    (cp.workoutName === undefined || cp.workoutName === null || typeof cp.workoutName === 'string') &&
    (cp.workoutSteps === undefined || Array.isArray(cp.workoutSteps)) &&
    (cp.stackedWorkoutNames === undefined || Array.isArray(cp.stackedWorkoutNames)) &&
    (cp.programContext === undefined || cp.programContext === null || isProgramRideContext(cp.programContext))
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
  /**
   * Every ride without its samples, newest first. `missing` lists rides that have no
   * usable summary yet (saved by an older version of the app): pass it to indexRides.
   */
  async getRideSummaries(): Promise<{ rides: RideSummary[]; missing: string[] }> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([STORES.rides, STORES.meta], 'readonly');
      const idsReq = tx.objectStore(STORES.rides).getAllKeys();
      const recordsReq = tx
        .objectStore(STORES.meta)
        .getAll(IDBKeyRange.bound(RIDE_SUMMARY_PREFIX, `${RIDE_SUMMARY_PREFIX}\uffff`));
      tx.oncomplete = () => {
        const missing = new Set(idsReq.result as string[]);
        const rides = (recordsReq.result as RideSummaryRecord[])
          .filter((rec) => rec.version === RIDE_SUMMARY_VERSION && missing.delete(rec.value.id))
          .map((rec) => rec.value)
          .sort(newestFirst);
        // Ride ids start with their time, so this is roughly newest first.
        resolve({ rides, missing: [...missing].reverse() });
      };
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  /**
   * Builds missing summaries a few rides at a time, so an old device with years of
   * rides stays usable. Each batch commits on its own: closing the app halfway only
   * leaves the rest for next time. Never rejects, and never writes to the rides store.
   */
  async indexRides(ids: string[], onBatch: (rides: RideSummary[]) => void): Promise<void> {
    let canWrite = true;
    for (let i = 0; i < ids.length; i += RIDES_PER_BATCH) {
      const batch = ids.slice(i, i + RIDES_PER_BATCH);
      const done = new Map<string, RideSummary>();
      try {
        await this.indexBatch(batch, canWrite, done);
      } catch (err) {
        // Usually storage quota: show the rides this session, try to store them next time.
        console.warn('Could not store ride summaries', err);
        canWrite = false;
        await this.indexBatch(batch.filter((id) => !done.has(id)), false, done).catch(() => {});
      }
      onBatch([...done.values()]);
      await new Promise((resolve) => setTimeout(resolve));
    }
  }

  private async indexBatch(ids: string[], write: boolean, done: Map<string, RideSummary>): Promise<void> {
    if (ids.length === 0) return;
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([STORES.rides, STORES.meta], write ? 'readwrite' : 'readonly');
      // One ride at a time: only one set of samples is ever in memory.
      const next = (i: number) => {
        if (i >= ids.length) return;
        const req = tx.objectStore(STORES.rides).get(ids[i]);
        req.onsuccess = () => {
          const ride = req.result as Ride | undefined;
          if (ride) {
            const rec = rideSummaryRecord(ride);
            done.set(ride.id, rec.value);
            if (write) tx.objectStore(STORES.meta).put(rec);
          }
          next(i + 1);
        };
        req.onerror = (e) => {
          // One unreadable ride must not hide the others.
          e.preventDefault();
          e.stopPropagation();
          console.warn(`Could not read ride ${ids[i]}`, req.error);
          next(i + 1);
        };
      };
      next(0);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  /** The full recording. Only load it for the one ride that needs its samples. */
  async getRide(id: string): Promise<Ride | undefined> {
    const ride = await this.getByKey<Ride>(STORES.rides, id);
    return ride && { ...ride, samples: ride.samples ?? [] };
  }

  /** Changes the ride and its summary together, or neither. */
  private async writeRide(write: (rides: IDBObjectStore, meta: IDBObjectStore) => void): Promise<void> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([STORES.rides, STORES.meta], 'readwrite');
      write(tx.objectStore(STORES.rides), tx.objectStore(STORES.meta));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      // A full disk can abort at commit without an error event on any request.
      tx.onabort = () => reject(tx.error);
    });
  }
  saveRide(ride: Ride): Promise<void> {
    return this.writeRide((rides, meta) => {
      rides.put(ride);
      meta.put(rideSummaryRecord(ride));
    });
  }
  /** Edits the stored ride in place, so callers never need (or overwrite) its samples. */
  markRideExported(id: string, exportedTo: Ride['exportedTo']): Promise<void> {
    return this.writeRide((rides, meta) => {
      const req = rides.get(id);
      req.onsuccess = () => {
        const stored = req.result as Ride | undefined;
        if (!stored) return;
        const ride = { ...stored, exportedTo: { ...stored.exportedTo, ...exportedTo } };
        rides.put(ride);
        meta.put(rideSummaryRecord(ride));
      };
    });
  }
  deleteRide(id: string): Promise<void> {
    return this.writeRide((rides, meta) => {
      rides.delete(id);
      meta.delete(RIDE_SUMMARY_PREFIX + id);
    });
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
    const stored = rec?.value;
    return {
      ...DEFAULT_SETTINGS,
      ...(stored || {}),
      hudCollapsedPanels: Array.isArray(stored?.hudCollapsedPanels) ? [...stored.hudCollapsedPanels] : [],
      audioCues: {
        ...DEFAULT_SETTINGS.audioCues!,
        ...(stored?.audioCues || {}),
      },
    };
  }
  async saveSettings(settings: AppSettings): Promise<void> {
    await this.put(STORES.meta, { key: 'settings', value: settings });
  }

  // Per-profile Power Zone training program enrollments
  async getProgramEnrollment(profileId: string): Promise<ProgramEnrollment | null> {
    const rec = await this.getByKey<ProgramEnrollmentRecord>(
      STORES.meta,
      PROGRAM_ENROLLMENT_PREFIX + profileId
    );
    return rec && isProgramEnrollment(rec.value) ? rec.value : null;
  }

  async getAllProgramEnrollments(): Promise<Record<string, ProgramEnrollment>> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORES.meta, 'readonly');
      const req = tx
        .objectStore(STORES.meta)
        .getAll(IDBKeyRange.bound(PROGRAM_ENROLLMENT_PREFIX, `${PROGRAM_ENROLLMENT_PREFIX}\uffff`));
      req.onsuccess = () => {
        const out: Record<string, ProgramEnrollment> = {};
        for (const rec of (req.result as ProgramEnrollmentRecord[]) || []) {
          if (rec && typeof rec.key === 'string' && isProgramEnrollment(rec.value)) {
            const profileId = rec.key.slice(PROGRAM_ENROLLMENT_PREFIX.length);
            if (profileId) out[profileId] = rec.value;
          }
        }
        resolve(out);
      };
      req.onerror = () => reject(req.error);
    });
  }

  async saveProgramEnrollment(profileId: string, enrollment: ProgramEnrollment): Promise<void> {
    await this.put<ProgramEnrollmentRecord>(STORES.meta, {
      key: PROGRAM_ENROLLMENT_PREFIX + profileId,
      value: enrollment,
    });
  }

  async deleteProgramEnrollment(profileId: string): Promise<void> {
    await this.del(STORES.meta, PROGRAM_ENROLLMENT_PREFIX + profileId);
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

  /**
   * Exports all user IndexedDB data (profiles, routes, full ride recordings, workouts,
   * learned resistance samples, and settings) into a portable JSON backup object.
   * Large world bakes are omitted because they regenerate automatically from routes.
   * Sensitive API credentials (Strava tokens/secrets, Intervals.icu API key) are stripped
   * by default unless `options.includeCredentials` is explicitly true.
   */
  async exportBackup(options?: { includeCredentials?: boolean }): Promise<HomeRoadsBackup> {
    const includeCredentials = Boolean(options?.includeCredentials);
    const [profiles, routes, rides, workouts, resistanceSamples, settings, programEnrollments] =
      await Promise.all([
        this.getAll<Profile>(STORES.profiles),
        this.getAll<Route>(STORES.routes),
        this.getAll<Ride>(STORES.rides),
        this.getAll<Workout>(STORES.workouts),
        this.getAll<ResistanceSample>(STORES.resistance),
        this.getSettings(),
        this.getAllProgramEnrollments(),
      ]);
    const exportedSettings = includeCredentials
      ? cloneSettings(settings)
      : sanitizeSettingsForBackup(settings);
    return {
      schema: BACKUP_SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      credentialsRedacted: !includeCredentials,
      profiles,
      routes,
      rides,
      workouts,
      resistanceSamples,
      settings: exportedSettings,
      ...(Object.keys(programEnrollments).length > 0 ? { programEnrollments } : {}),
    };
  }

  /**
   * Restores a JSON backup into IndexedDB in either 'merge' (upsert alongside existing data,
   * preserving existing preferences/credentials and deduplicating/capping resistance samples)
   * or 'replace' (wipe user stores before restoring and synchronize favorite routes cache).
   */
  async importBackup(
    input: string | HomeRoadsBackup,
    mode: 'merge' | 'replace' = 'merge'
  ): Promise<BackupImportSummary> {
    const backup = parseBackupPayload(input);
    const [existingSettings, existingResistance, existingEnrollments] = await Promise.all([
      this.getSettings(),
      mode === 'merge' ? this.getResistanceSamples() : Promise.resolve<ResistanceSample[]>([]),
      mode === 'merge'
        ? this.getAllProgramEnrollments()
        : Promise.resolve<Record<string, ProgramEnrollment>>({}),
    ]);
    const nextSettings = mergeSettingsForImport(
      existingSettings,
      backup.settings,
      mode,
      backup.credentialsRedacted
    );
    const nextResistance = dedupeAndCapResistanceSamples(
      mode === 'merge'
        ? [...existingResistance, ...backup.resistanceSamples]
        : backup.resistanceSamples
    );
    const nextEnrollments = mergeProgramEnrollmentsForImport(
      existingEnrollments,
      backup.programEnrollments,
      mode
    );
    const db = await this.open();

    await new Promise<void>((resolve, reject) => {
      const storeNames = [
        STORES.profiles,
        STORES.routes,
        STORES.rides,
        STORES.workouts,
        STORES.resistance,
        STORES.meta,
      ];
      const tx = db.transaction(storeNames, 'readwrite');
      const profilesStore = tx.objectStore(STORES.profiles);
      const routesStore = tx.objectStore(STORES.routes);
      const ridesStore = tx.objectStore(STORES.rides);
      const workoutsStore = tx.objectStore(STORES.workouts);
      const resStore = tx.objectStore(STORES.resistance);
      const metaStore = tx.objectStore(STORES.meta);

      if (mode === 'replace') {
        profilesStore.clear();
        routesStore.clear();
        ridesStore.clear();
        workoutsStore.clear();
        metaStore.delete(IDBKeyRange.bound(RIDE_SUMMARY_PREFIX, `${RIDE_SUMMARY_PREFIX}\uffff`));
        metaStore.delete(IDBKeyRange.bound('prs:', 'prs:\uffff'));
      }
      // Replace resistance store and program enrollments with the computed next state
      resStore.clear();
      metaStore.delete(
        IDBKeyRange.bound(PROGRAM_ENROLLMENT_PREFIX, `${PROGRAM_ENROLLMENT_PREFIX}\uffff`)
      );

      for (const p of backup.profiles) {
        if (p && typeof p.id === 'string') profilesStore.put(p);
      }
      for (const r of backup.routes) {
        if (r && typeof r.id === 'string' && Array.isArray(r.points)) routesStore.put(r);
      }
      for (const ride of backup.rides) {
        if (ride && typeof ride.id === 'string') {
          const normalized: Ride = { ...ride, samples: Array.isArray(ride.samples) ? ride.samples : [] };
          ridesStore.put(normalized);
          metaStore.put(rideSummaryRecord(normalized));
        }
      }
      for (const w of backup.workouts) {
        if (w && typeof w.id === 'string' && Array.isArray(w.steps)) workoutsStore.put(w);
      }
      for (const s of nextResistance) {
        resStore.add(s);
      }
      for (const [profileId, enrollment] of Object.entries(nextEnrollments)) {
        metaStore.put({
          key: PROGRAM_ENROLLMENT_PREFIX + profileId,
          value: enrollment,
        });
      }
      metaStore.put({ key: 'settings', value: nextSettings });

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('Backup import aborted'));
    });

    // Keep legacy localStorage favorite routes aligned so 'replace' clears stale favorites
    syncFavoriteRoutesLocalStorage(nextSettings.favoriteRouteIds);

    // Ensure built-in presets and default profiles remain consistent if backup omitted them.
    await this.init();

    return {
      profiles: backup.profiles.length,
      routes: backup.routes.length,
      rides: backup.rides.length,
      workouts: backup.workouts.length,
      resistanceSamples: nextResistance.length,
      programEnrollments: Object.keys(nextEnrollments).length,
    };
  }
}

export const localStore = new LocalStore();
