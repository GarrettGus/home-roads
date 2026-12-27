import './styles/main.css';
import {
  AppSettings,
  BleTelemetry,
  CDA_PRESET_VALUES,
  CdAPreset,
  GhostConfig,
  Profile,
  ProgramEnrollment,
  ProgramRideContext,
  Ride,
  RideSummary,
  Route,
  TimeOfDayPreset,
  WeatherPreset,
  WorldBake,
  Workout,
  WorkoutCategory,
  WorkoutStep,
} from './types';
import {
  ActiveRideCheckpoint,
  DEFAULT_SETTINGS,
  FAVORITE_ROUTES_STORAGE_KEY,
  localStore,
  newestFirst,
  syncFavoriteRoutesLocalStorage,
} from './storage/db';
import { BluetoothManager } from './ble/bluetooth';
import { getQzMixedContentWarning } from './ble/qzAdapter';
import { LearnedResistanceMap } from './engine/resistanceMap';
import {
  BAKE_VERSION,
  BakeDownloads,
  bakeWorldForRoute,
  BakeProgress,
  repairBake,
  repairIsDue,
  startBakeDownloads,
  startRepairDownloads,
} from './world/baker';
import { preparedCinematicWorld } from './world/cinematic/assets';
import {
  buildStackedWorkout,
  filterWorkouts,
  getWorkoutDurationSec,
  parseCustomWorkoutSteps,
  parseWorkoutFile,
  WORKOUT_CATEGORY_LABELS,
  WorkoutDurationFilter,
} from './engine/workoutSteps';
import {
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
  PZ_PROGRAMS,
  PzProgram,
  PzProgramSlot,
  toggleProgramSlotCompletion,
} from './engine/pzPrograms';
import {
  filterAndSortRoutes,
  requiresParentStartGate,
  RouteFilterKind,
} from './engine/libraryFilters';
import { shouldDefaultLoopRoute } from './engine/physics';
import { pickGhostRide } from './engine/ghost';
import {
  buildMonthlyCalendar,
  buildPrCumulativeKjCurve,
  computeIntervalSplits,
  computeProfilePrs,
  computeRideAnalytics,
  computeWeeklyTrends,
  detectNewRidePrs,
  getPrBadgesForRide,
  getRideOutputKj,
  matchStandardPrDurationMin,
  NewPrAchievement,
  STANDARD_PR_DURATIONS_MIN,
} from './engine/analytics';
import { DEFAULT_AUDIO_SETTINGS } from './audio';
import {
  encodeRideToFit,
  encodeRideToGpx,
  parseFitToRoute,
  parseGpxToRoute,
} from './engine/fitCodec';
import {
  STRAVA_BROWSER_CORS_NOTE,
  uploadFitToIntervalsIcu,
  uploadFitToStrava,
  uploadFitToStravaWithAutoRefresh,
} from './engine/stravaUpload';
import {
  clearStravaOAuthReturnFromUrl,
  consumeStravaOAuthReturn,
  disconnectStravaOAuth,
  fetchStravaOAuthStatus,
  manualTokenRejectedMessage,
  settlesWithin,
  STRAVA_STATUS_WAIT_MS,
  stravaApiUrl,
  stravaOAuthErrorMessage,
  uploadFitViaStravaSession,
  type StravaOAuthReturn,
  type StravaOAuthStatus,
} from './engine/stravaAuth';
import {
  buildFrielHrZones,
  computeWeeklySummary,
  DEFAULT_POWER_ZONES,
  getPowerZone,
} from './engine/zones';
import { BADGE_DEFINITIONS, computeStreakDays, DEFAULT_WORKOUTS } from './data/presets';
import { PrPaceReference, RideController, RideFinishResult } from './ui/rideController';
import {
  MAP_REGIONS,
  MapRouteDrawer,
  NominatimResult,
  searchNominatimLocation,
} from './ui/mapDrawer';
import {
  buildElevationSparklineSvg,
  distUnit,
  escapeHtml,
  formatBytes,
  formatDistance,
  formatDuration,
  formatElevation,
  formatSpeed,
  speedUnit,
  triggerBinaryDownload,
  triggerTextDownload,
} from './ui/format';
import {
  buildElevationTelemetrySvg,
  buildLongitudinalTrendSvg,
  buildMetricTelemetrySvg,
  buildPowerTelemetrySvg,
  buildWorkoutProfileSvg,
  LongitudinalTrendMetric,
  wireTelemetryCrosshairs,
} from './ui/charts';

type TabId = 'routes' | 'preride' | 'weekly' | 'workouts' | 'profiles';

// How long a rider who pressed Ride waits for map downloads. The photo can be added while riding,
// so it gets a moment. Relief and streets cannot (the ground would move), so they get longer,
// counted from when their download began: usually over before Ride is pressed.
const PHOTO_WAIT_MS = 800;
const MAP_WAIT_MS = 3000;

class HomeRoadsApp {
  private root: HTMLElement;
  private ble = new BluetoothManager();
  private resistanceMap = new LearnedResistanceMap();
  private rideController!: RideController;
  private mapDrawer: MapRouteDrawer | null = null;

  private activeTab: TabId = 'routes';
  private profiles: Profile[] = [];
  private routes: Route[] = [];
  private bakes = new Map<string, WorldBake>();
  /** Newest first, without samples: use localStore.getRide for those. */
  private rides: RideSummary[] = [];
  /** Set while rides from an older version of the app are still being added to `rides`. */
  private rideIndexing: Promise<void> | null = null;
  private workouts: Workout[] = [];
  private programEnrollments: Record<string, ProgramEnrollment> = {};
  private settings: AppSettings = { ...DEFAULT_SETTINGS };
  private stravaOAuth: StravaOAuthStatus = {
    configured: false,
    connected: false,
    athleteName: null,
    expiresAt: null,
  };
  /** 'slow': no answer within STRAVA_STATUS_WAIT_MS. A late answer still moves it to 'known'. */
  private stravaCheck: 'checking' | 'slow' | 'known' = 'checking';
  /** Resolves when the status is known or the wait is over, whichever is first. */
  private stravaCheckSettled: Promise<void> = Promise.resolve();

  private selectedRouteId = 'st-anthony-commute';
  private selectedWorkoutId = 'free-ride';
  private workoutStackIds: string[] = [];
  private trendMetric: LongitudinalTrendMetric = 'kj';
  private trendWeeks: 8 | 12 = 12;
  private freeRideTargetMin = 0; // 0 = open (no countdown timer)
  private loopRouteOverride: boolean | null = null;
  private ghostConfig: GhostConfig = {
    enabled: false,
    source: 'last-ride',
    handicapPct: 100,
    label: 'Last Ride Ghost',
  };

  private bakingProgress: BakeProgress | null = null;
  private bakesInFlight = new Map<string, Promise<WorldBake>>();
  private bakeDownloads = new Map<string, BakeDownloads>();
  /** What the rider last asked to open; an earlier one still loading is dropped. */
  private opening: string | null = null;
  private pendingCheckpoint: ActiveRideCheckpoint | null = null;
  private lastRideFinish:
    | (RideFinishResult & {
        newPrs: NewPrAchievement[];
        programCompletion?: {
          programId: string;
          programName: string;
          slotId: string;
          slotTitle: string;
          completedCount: number;
          totalCount: number;
          pct: number;
          isProgramComplete: boolean;
          isWeek4FtpTest: boolean;
        } | null;
      })
    | null = null;
  private detailRide: Ride | null = null;
  private calendarYear = new Date().getFullYear();
  private calendarMonth = new Date().getMonth();
  private selectedCalendarDate: string | null = null;
  private showCreditsModal = false;
  private showImportDrawer = false;
  private statusToast: string | null = null;
  private toastTimer: number | null = null;

  // Routes filter / search / map drawer search
  private routeSearchQuery = '';
  private routeFilter: RouteFilterKind = 'all';
  private mapSearchResults: NominatimResult[] = [];
  private mapSearchQuery = '';
  private mapSearchBusy = false;

  // Workouts filter, Power Zone programs & visual step builder state
  private workoutsView: 'library' | 'programs' = 'library';
  private previewProgramId = 'discover-pz';
  private expandedProgramWeeks: Record<string, Record<number, boolean>> = {};
  private workoutCategoryFilter = 'all';
  private workoutDurationFilter: WorkoutDurationFilter = 'all';
  private workoutSearchQuery = '';
  private builderWorkoutId: string | null = null;
  private builderName = '';
  private builderDescription = '';
  private builderCategory: WorkoutCategory = 'custom';
  private builderTargetMode: 'pct' | 'watts' = 'pct';
  private builderSteps: WorkoutStep[] = [
    { label: 'Warmup', durationSec: 240, targetFtpPct: 0.55, cadenceTarget: 85 },
    { label: 'Tempo Block', durationSec: 720, targetFtpPct: 0.84, cadenceTarget: 90 },
    { label: 'Cool Down', durationSec: 240, targetFtpPct: 0.48, cadenceTarget: 80 },
  ];
  private showRawJsonEditor = false;

  // Parent Start Gate modal for kid profiles with requireParentStart=true
  private parentGatePending: {
    profile: Profile;
    resume?: ActiveRideCheckpoint;
    a: number;
    b: number;
    error: string | null;
  } | null = null;

  private telemetry: BleTelemetry = this.ble.telemetry;
  private signalTimer: number | null = null;

  constructor(root: HTMLElement) {
    this.root = root;
    this.registerServiceWorker();
    this.boot().catch((err) => this.renderBootError(err));
  }

  /** Without this, a failed start (e.g. storage blocked in private browsing) is a blank page. */
  private renderBootError(err: unknown): void {
    console.error('Home Roads failed to start', err);
    const message = err instanceof Error ? err.message : String(err);
    this.root.innerHTML = `
      <div class="app-shell">
        <div class="callout" style="max-width:640px;margin:48px auto;">
          <h2 style="margin-top:0;">Home Roads couldn't start</h2>
          <p>It keeps profiles, routes and rides in this browser's local storage (IndexedDB), and opening it failed:</p>
          <p class="mono">${escapeHtml(message)}</p>
          <p class="muted">Private or incognito windows, or site-data settings that block storage, often cause this. Try a normal window, then reload.</p>
          <button class="btn btn-primary" id="boot-retry-btn">Reload</button>
        </div>
      </div>
    `;
    this.root.querySelector('#boot-retry-btn')?.addEventListener('click', () => location.reload());
  }

  private registerServiceWorker(): void {
    if ('serviceWorker' in navigator) {
      // BASE_URL keeps the worker inside the app's scope on GitHub Pages (/home-roads/).
      navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => {});
    }
  }

  private async boot(): Promise<void> {
    // Starts now but is never awaited here: the first screen must not depend on it.
    const stravaStatus = fetchStravaOAuthStatus();
    await localStore.init();
    const [profiles, routes, bakes, rideList, workouts, settings, resSamples, programEnrollments] =
      await Promise.all([
        localStore.getProfiles(),
        localStore.getRoutes(),
        localStore.getAllBakes(),
        localStore.getRideSummaries(),
        localStore.getWorkouts(),
        localStore.getSettings(),
        localStore.getResistanceSamples(),
        localStore.getAllProgramEnrollments(),
      ]);

    this.profiles = profiles;
    this.routes = routes;
    this.bakes = new Map(bakes.map((b) => [b.routeId, b]));
    this.rides = rideList.rides;
    this.workouts = workouts;
    this.programEnrollments = programEnrollments;
    this.settings = settings;
    this.resistanceMap = new LearnedResistanceMap(resSamples);

    if (!this.profiles.some((p) => p.id === this.settings.activeProfileId) && this.profiles[0]) {
      this.settings.activeProfileId = this.profiles[0].id;
    }
    if (!this.routes.some((r) => r.id === this.selectedRouteId) && this.routes[0]) {
      this.selectedRouteId = this.routes[0].id;
    }

    this.pendingCheckpoint = await localStore.loadActiveRideCheckpoint();
    const oauthReturn = consumeStravaOAuthReturn();
    if (oauthReturn) clearStravaOAuthReturnFromUrl();

    // Create shell + persistent 3D ride stage
    this.root.innerHTML = `
      <div class="app-shell" id="app-shell"></div>
      <div class="ride-stage" id="ride-stage"></div>
      <div id="modal-root"></div>
    `;

    const stageEl = this.root.querySelector('#ride-stage') as HTMLElement;
    this.rideController = new RideController(stageEl, this.ble, this.resistanceMap, {
      onFinish: async (res) => {
        const priorRides = this.rides.slice();
        const newPrs = detectNewRidePrs(res.ride, priorRides, this.routes);
        await this.reloadRides();
        this.pendingCheckpoint = null;

        let programCompletion: {
          programId: string;
          programName: string;
          slotId: string;
          slotTitle: string;
          completedCount: number;
          totalCount: number;
          pct: number;
          isProgramComplete: boolean;
          isWeek4FtpTest: boolean;
        } | null = null;

        const pCtx = res.programContext ?? res.ride.programContext ?? null;
        if (pCtx) {
          const enrollment = this.programEnrollments[res.ride.profileId];
          const program = getPzProgramById(pCtx.programId);
          const slot = getProgramSlotById(pCtx.programId, pCtx.slotId);
          if (enrollment && enrollment.active && program && slot && enrollment.programId === program.id) {
            const outputKj = Math.round(getRideOutputKj(res.ride) * 10) / 10;
            const isW4Test = isWeek4FtpTestSlot(program.id, slot.id);
            const updated = markProgramSlotCompleted(
              enrollment,
              slot.id,
              {
                completedAt: new Date().toISOString(),
                rideId: res.ride.id,
                outputKj,
                ...(res.ride.workoutAdherencePct != null
                  ? { adherencePct: res.ride.workoutAdherencePct }
                  : {}),
              },
              { isWeek4FtpTest: isW4Test }
            );
            try {
              await localStore.saveProgramEnrollment(res.ride.profileId, updated);
              this.programEnrollments[res.ride.profileId] = updated;
            } catch (err) {
              console.warn('Could not save program completion', err);
            }
            const progress = computeProgramProgress(program, updated);
            programCompletion = {
              programId: program.id,
              programName: program.name,
              slotId: slot.id,
              slotTitle: slot.title,
              completedCount: progress.completedCount,
              totalCount: progress.totalCount,
              pct: progress.pct,
              isProgramComplete: progress.isComplete,
              isWeek4FtpTest: isW4Test,
            };
          }
        }

        this.lastRideFinish = { ...res, newPrs, programCompletion };
        this.render();
      },
      onExitFlyThrough: () => {
        this.render();
      },
      onSettingsChanged: (s) => {
        this.settings = { ...s };
        void localStore.saveSettings(this.settings);
      },
      onOpenCredits: () => {
        this.showCreditsModal = true;
        this.renderModal();
      },
      onSaveError: (err) => {
        void localStore
          .loadActiveRideCheckpoint()
          .then((cp) => {
            this.pendingCheckpoint = cp;
            this.render();
            this.toast(`Could not save the ride (${err.message}). It is kept as an interrupted ride: resume it to try again.`);
          })
          .catch(() => {
            this.toast(`Could not save the ride (${err.message}). Resume may be unavailable until storage recovers.`);
          });
      },
      onCheckpointError: (err) => {
        this.toast(`Could not save crash recovery (${err.message}). Keep this tab open until you finish the ride.`);
      },
    });

    this.ble.subscribe((tel) => {
      this.telemetry = tel;
      if (this.activeTab === 'preride') {
        this.updateSignalHealthPanel();
      }
    });

    // Keep last-update age counters live on Pre-Ride screen
    this.signalTimer = window.setInterval(() => {
      if (this.activeTab === 'preride') {
        this.updateSignalHealthPanel();
      }
    }, 500);

    this.indexRides(rideList.missing);
    this.render();
    if (oauthReturn?.kind === 'error') this.toast(stravaOAuthErrorMessage(oauthReturn.reason));
    this.stravaCheckSettled = this.trackStravaStatus(stravaStatus, oauthReturn);

    // Pre-bake the default route (real OSM + Esri Satellite + AWS Terrarium) in the
    // background, so the first visit shows the app instead of a blank page while
    // tiles download. A ride started meanwhile waits for this same bake.
    const defaultRoute = this.routes.find((r) => r.id === this.selectedRouteId);
    if (defaultRoute) this.bakeInBackground(defaultRoute, 'curated-offline');
  }

  private async trackStravaStatus(
    request: Promise<StravaOAuthStatus>,
    oauthReturn: StravaOAuthReturn | null
  ): Promise<void> {
    const applied = request.then((status) => {
      this.stravaOAuth = status;
      this.stravaCheck = 'known';
      this.refreshStravaPanel();
      if (oauthReturn?.kind !== 'connected' || !status.connected) return;
      // A late answer must not pop up over a ride or rebuild an open modal.
      const busy =
        this.lastRideFinish || this.detailRide || this.showCreditsModal || this.root.querySelector('#ride-stage')?.classList.contains('active');
      if (busy) return;
      const who = status.athleteName ? ` as ${status.athleteName}` : '';
      this.toast(`Connected to Strava${who}. Access tokens refresh automatically.`);
    });
    if (!(await settlesWithin(applied, STRAVA_STATUS_WAIT_MS))) {
      this.stravaCheck = 'slow';
      this.refreshStravaPanel();
    }
  }

  private get activeProfile(): Profile {
    return (
      this.profiles.find((p) => p.id === this.settings.activeProfileId) ||
      this.profiles[0]
    );
  }

  private get selectedRoute(): Route {
    return this.routes.find((r) => r.id === this.selectedRouteId) || this.routes[0];
  }

  private get selectedWorkout(): Workout {
    return this.workouts.find((w) => w.id === this.selectedWorkoutId) || this.workouts[0];
  }

  private toast(msg: string): void {
    this.statusToast = msg;
    this.renderModal();
    if (this.toastTimer) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.statusToast = null;
      this.renderModal();
    }, 3600);
  }

  private ensureBaked(route: Route, mode: 'curated-offline' | 'live-osm' | 'pmtiles' = 'curated-offline', pmtilesFile?: File): Promise<WorldBake> {
    const existing = this.bakes.get(route.id);
    if (!route.cinematic && mode === 'curated-offline' && existing && existing.bakeVersion >= BAKE_VERSION) {
      this.repairInBackground(route, existing);
      return Promise.resolve(existing);
    }
    // A ride or preview started while the same world is still baking waits for
    // that bake instead of starting a second one.
    const key = `${route.id}:${mode}`;
    const inFlight =
      this.bakesInFlight.get(key) ?? (mode === 'curated-offline' ? this.bakesInFlight.get(`${route.id}:live-osm`) : undefined);
    if (inFlight) return inFlight;
    const job = this.runBake(route, mode, pmtilesFile).finally(() => this.bakesInFlight.delete(key));
    this.bakesInFlight.set(key, job);
    return job;
  }

  private async runBake(route: Route, mode: 'curated-offline' | 'live-osm' | 'pmtiles', pmtilesFile?: File): Promise<WorldBake> {
    const ready = route.cinematic && preparedCinematicWorld(route);
    if (!ready) {
      this.bakingProgress = { stage: route.cinematic ? 'Loading the landscape…' : 'Starting real OSM + Satellite world bake…', pct: 5 };
      this.render();
    }

    let bake: WorldBake;
    let downloads: BakeDownloads | undefined;
    try {
      if (!route.cinematic) {
        // A live bake pressed while the first bake is running shares its relief and photo.
        const running = this.bakeDownloads.get(route.id);
        downloads = startBakeDownloads(route, mode, undefined, running && { relief: running.relief, tiles: running.tiles, photo: running.photo });
        this.bakeDownloads.set(route.id, downloads);
      }
      bake = await bakeWorldForRoute(route, {
        mode,
        downloads,
        pmtilesFile,
        onProgress: (p) => {
          this.bakingProgress = p;
          const bar = document.querySelector('#bake-progress-fill') as HTMLElement | null;
          const lbl = document.querySelector('#bake-progress-label');
          if (bar) bar.style.width = `${p.pct}%`;
          if (lbl) lbl.textContent = `${p.stage} (${p.pct}%)`;
        },
      });
      if (route.cinematic) {
        // Built from the app's own files each time; there is nothing to cache or credit to a map.
        this.bakingProgress = null;
        if (!ready) this.render();
        return bake;
      }
      this.bakes.set(route.id, bake);
      try {
        await localStore.saveBake(bake);
      } catch (err) {
        // Usually storage quota: the world still works for this session.
        console.warn('Could not cache world bake', err);
      }
    } catch (err) {
      this.bakingProgress = null;
      this.toast(`Could not build the 3D world for "${route.name}": ${(err as Error).message}`);
      this.render();
      throw err;
    } finally {
      if (this.bakeDownloads.get(route.id) === downloads) this.bakeDownloads.delete(route.id);
    }
    this.bakingProgress = null;
    if (this.rideController.active) return bake; // the page is drawn again when the ride ends
    const satTag = bake.realOsmCount?.hasSatellite ? ' + Esri Satellite' : '';
    this.toast(`Baked "${route.name}" (${bake.buildings.length} real OSM buildings, ${bake.crossRoads?.length ?? 0} streets${satTag})${bake.partial ? '. Some map data did not load and will be added on a later visit.' : ''}`);
    this.render();
    return bake;
  }

  /** Fetches what an earlier outage left out of a stored world, without holding anything up. */
  private repairInBackground(route: Route, bake: WorldBake): void {
    if (this.bakeDownloads.has(route.id) || !navigator.onLine || !repairIsDue(route, bake)) return;
    const downloads = startRepairDownloads(route, bake);
    this.bakeDownloads.set(route.id, downloads);
    repairBake(route, bake, downloads)
      .then(async (fixed) => {
        if (this.bakes.get(route.id) !== bake) return; // baked again meanwhile
        this.bakes.set(route.id, fixed);
        if (!this.rideController.active) this.render();
        await localStore.saveBake(fixed);
      })
      .catch((err) => console.warn('Could not complete world', err))
      .finally(() => {
        if (this.bakeDownloads.get(route.id) === downloads) this.bakeDownloads.delete(route.id);
      });
  }

  /**
   * The world for a rider who is waiting: the finished one if it is ready soon, else one built
   * from what has arrived. The full bake carries on and is kept for the next ride.
   * `photo` is set when the photo is still on its way.
   */
  private async worldToOpen(route: Route): Promise<{ bake: WorldBake; photo?: BakeDownloads['photo'] }> {
    const full = this.ensureBaked(route, 'curated-offline');
    const downloads = this.bakeDownloads.get(route.id);
    if (route.cinematic || !downloads) return { bake: await full };
    const stored = this.bakes.get(route.id);
    const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    let bake: WorldBake;
    if (stored && stored.bakeVersion >= BAKE_VERSION) {
      bake = stored;
    } else {
      const photo = wait(PHOTO_WAIT_MS);
      const map = wait(Math.max(PHOTO_WAIT_MS, downloads.startedAt + MAP_WAIT_MS - Date.now()));
      let done = false;
      const finished = full.finally(() => (done = true));
      const quick = photo.then(() =>
        done ? full : bakeWorldForRoute(route, { mode: 'curated-offline', downloads, giveUp: { photo, map } })
      );
      bake = await Promise.race([finished, quick]);
    }
    return { bake, photo: bake.terrain.satelliteDataUrl ? undefined : downloads.photo };
  }

  /**
   * Opens a ride or fly-through as soon as its world is usable. Only the latest request opens,
   * so a slow earlier one cannot replace a ride that has started.
   */
  private async openWorld<T>(
    key: string,
    route: Route,
    prepare: () => Promise<T> | T,
    start: (bake: WorldBake, prepared: T) => void
  ): Promise<void> {
    if (this.opening === key) return;
    this.opening = key;
    try {
      const { bake, photo } = await this.worldToOpen(route);
      const prepared = await prepare();
      if (this.opening !== key) return;
      start(bake, prepared);
      void photo?.then((url) => url && this.rideController.addLatePhoto(bake, url));
    } catch (err) {
      console.warn('Could not open the world', err); // runBake already told the rider
    } finally {
      if (this.opening === key) this.opening = null;
    }
  }

  /** For buttons that only start a bake: runBake already reports a failure. */
  private bakeInBackground(route: Route, mode: 'curated-offline' | 'live-osm' | 'pmtiles', pmtilesFile?: File): void {
    this.ensureBaked(route, mode, pmtilesFile).catch(() => {});
  }

  private get effectiveLoopRoute(): boolean {
    if (this.loopRouteOverride !== null) return this.loopRouteOverride;
    const wk = this.activeProfile?.kidMode ? this.workouts[0] : this.selectedWorkout;
    return shouldDefaultLoopRoute(this.selectedRoute, wk, this.activeProfile);
  }

  private static readonly BUILTIN_WORKOUT_IDS = new Set(DEFAULT_WORKOUTS.map((w) => w.id));

  private getFavoriteRouteSet(): Set<string> {
    const ids = new Set<string>(this.settings.favoriteRouteIds || []);
    if (ids.size === 0) {
      try {
        const raw = localStorage.getItem(FAVORITE_ROUTES_STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            for (const id of parsed) if (typeof id === 'string') ids.add(id);
          }
        }
      } catch {
        // ignore
      }
    }
    return ids;
  }

  private async toggleFavoriteRoute(routeId: string): Promise<void> {
    const favs = this.getFavoriteRouteSet();
    if (favs.has(routeId)) favs.delete(routeId);
    else favs.add(routeId);
    const list = [...favs];
    this.settings.favoriteRouteIds = list;
    syncFavoriteRoutesLocalStorage(list);
    await localStore.saveSettings(this.settings);
    this.render();
  }

  private getStackedWorkouts(): Workout[] {
    return this.workoutStackIds
      .map((id) => this.workouts.find((w) => w.id === id))
      .filter((w): w is Workout => Boolean(w && w.steps.length > 0));
  }

  private addToWorkoutStack(workoutId: string): void {
    const wk = this.workouts.find((w) => w.id === workoutId);
    if (!wk || wk.steps.length === 0) {
      this.toast('Pick a structured workout to add to a class stack.');
      return;
    }
    this.workoutStackIds.push(wk.id);
    this.toast(`Added "${wk.name}" to your class stack (${this.workoutStackIds.length} queued).`);
    this.render();
  }

  private renderWorkoutStackBarHtml(): string {
    const stacked = this.getStackedWorkouts();
    if (stacked.length === 0) return '';
    const totalSec = stacked.reduce((s, w) => s + getWorkoutDurationSec(w), 0);
    return `
      <div class="stack-bar" id="workout-stack-bar">
        <div class="stack-bar-header">
          <div>
            <strong>Class Stack (${stacked.length} ${stacked.length === 1 ? 'class' : 'classes'})</strong>
            <span class="mono muted" style="margin-left:8px;">Total ${formatDuration(totalSec)}</span>
          </div>
          <div class="btn-row">
            <button class="btn btn-sm" id="stack-clear-btn">Clear</button>
            <button class="btn btn-sm btn-primary" id="start-stack-btn">Start Stack →</button>
          </div>
        </div>
        <div class="stack-items">
          ${stacked
            .map(
              (w, idx) => `
              <div class="stack-chip">
                <span class="mono muted">${idx + 1}.</span>
                <strong>${escapeHtml(w.name)}</strong>
                <span class="mono muted">${formatDuration(getWorkoutDurationSec(w))}</span>
                <div class="stack-chip-actions">
                  <button type="button" class="btn btn-sm stack-mini-btn" data-stack-up="${idx}" ${idx === 0 ? 'disabled' : ''} title="Move earlier">↑</button>
                  <button type="button" class="btn btn-sm stack-mini-btn" data-stack-down="${idx}" ${idx === stacked.length - 1 ? 'disabled' : ''} title="Move later">↓</button>
                  <button type="button" class="btn btn-sm btn-danger stack-mini-btn" data-stack-remove="${idx}" title="Remove from stack">✕</button>
                </div>
              </div>
            `
            )
            .join('')}
        </div>
      </div>
    `;
  }

  private wireWorkoutStackBarEvents(shell: Element): void {
    shell.querySelector('#stack-clear-btn')?.addEventListener('click', () => {
      this.workoutStackIds = [];
      this.render();
    });
    shell.querySelector('#start-stack-btn')?.addEventListener('click', () => {
      void this.launchRide(undefined, false, true);
    });
    shell.querySelectorAll('[data-stack-up]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number((btn as HTMLElement).dataset.stackUp);
        if (idx <= 0 || idx >= this.workoutStackIds.length) return;
        const [item] = this.workoutStackIds.splice(idx, 1);
        this.workoutStackIds.splice(idx - 1, 0, item);
        this.render();
      });
    });
    shell.querySelectorAll('[data-stack-down]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number((btn as HTMLElement).dataset.stackDown);
        if (idx < 0 || idx >= this.workoutStackIds.length - 1) return;
        const [item] = this.workoutStackIds.splice(idx, 1);
        this.workoutStackIds.splice(idx + 1, 0, item);
        this.render();
      });
    });
    shell.querySelectorAll('[data-stack-remove]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number((btn as HTMLElement).dataset.stackRemove);
        if (idx < 0 || idx >= this.workoutStackIds.length) return;
        this.workoutStackIds.splice(idx, 1);
        this.render();
      });
    });
  }

  private async launchRide(
    resume?: ActiveRideCheckpoint,
    parentApproved = false,
    useStack = false,
    launchExtra?: {
      workoutOverride?: Workout;
      programContext?: ProgramRideContext | null;
    }
  ): Promise<void> {
    // Unlock Web Audio synchronously within the user gesture before any await
    this.rideController.unlockAudio();

    const route = resume
      ? this.routes.find((r) => r.id === resume.routeId) || this.selectedRoute
      : this.selectedRoute;
    const profile = resume
      ? this.profiles.find((p) => p.id === resume.profileId) || this.activeProfile
      : this.activeProfile;

    if (!parentApproved && requiresParentStartGate(profile)) {
      const a = 3 + Math.floor(Math.random() * 7);
      const b = 4 + Math.floor(Math.random() * 6);
      this.parentGatePending = { profile, resume, a, b, error: null };
      this.renderModal();
      return;
    }

    let workout: Workout;
    if (resume?.workoutSteps && resume.workoutSteps.length > 0) {
      workout = {
        id: resume.workoutId || 'resumed-workout',
        name: resume.workoutName || this.workouts.find((w) => w.id === resume.workoutId)?.name || 'Resumed Workout',
        description: 'Resumed structured workout',
        category: 'custom',
        steps: resume.workoutSteps.map((s) => ({ ...s })),
      };
    } else if (resume?.workoutId) {
      workout = this.workouts.find((w) => w.id === resume.workoutId) || this.selectedWorkout;
    } else if (launchExtra?.workoutOverride) {
      workout = launchExtra.workoutOverride;
    } else if (useStack && this.getStackedWorkouts().length > 0) {
      workout = buildStackedWorkout(this.getStackedWorkouts());
    } else {
      workout = this.selectedWorkout;
    }

    const activeWorkout = profile.kidMode ? this.workouts[0] : workout;
    const programContext = profile.kidMode
      ? null
      : resume?.programContext ?? launchExtra?.programContext ?? null;
    const loopRoute =
      resume?.loopRoute !== undefined
        ? resume.loopRoute
        : this.loopRouteOverride !== null
        ? this.loopRouteOverride
        : shouldDefaultLoopRoute(route, activeWorkout, profile);
    const targetDurationSec =
      resume?.targetDurationSec !== undefined
        ? resume.targetDurationSec
        : activeWorkout.steps.length === 0 && this.freeRideTargetMin > 0
        ? this.freeRideTargetMin * 60
        : null;

    // Auto-start desk simulator only when no real BLE bridge or QZ connection is active or in progress.
    if (this.ble.shouldAutoStartSimulator()) {
      this.ble.startSimulator(profile.kidMode ? 35 : 55, profile.kidMode ? 76 : 84);
      this.toast('Started built-in Peloton Bridge Simulator (pair real BLE bridge anytime in Pre-Ride).');
    } else if (!this.telemetry.bridgeConnected && this.ble.hasActiveOrPendingRealBridge()) {
      this.toast('Keeping your sensor connection active while it connects…');
    }

    // Pick ghost source ride + matching Duration PR pace curve if applicable
    const prepareRideContext = async (): Promise<{
      ghostSourceRide: Ride | null;
      prPace: PrPaceReference | null;
    }> => {
      let ghostSourceRide: Ride | null = null;
      if (this.ghostConfig.enabled) {
        if (this.rideIndexing) {
          this.toast('Reading your earlier rides to find the ghost…');
          await this.rideIndexing;
        }
        const pick = pickGhostRide(
          this.rides,
          this.profiles,
          route.id,
          profile.id,
          this.ghostConfig.source,
          route.lengthM
        );
        try {
          if (pick) ghostSourceRide = (await localStore.getRide(pick.id)) ?? null;
        } catch (err) {
          console.warn('Could not read the ghost ride', err);
        }
      }

      let prPace: PrPaceReference | null = null;
      if (!profile.kidMode) {
        const effectiveTargetSec =
          activeWorkout.steps.length > 0 ? getWorkoutDurationSec(activeWorkout) : targetDurationSec;
        const matchedMin = matchStandardPrDurationMin(effectiveTargetSec);
        if (matchedMin != null) {
          const prs = computeProfilePrs(this.rides, this.routes, profile.id);
          const prEntry = prs.durationPrs[matchedMin];
          if (prEntry && prEntry.outputKj > 0) {
            let cumulativeKj: number[] | null = null;
            try {
              const prRide = await localStore.getRide(prEntry.rideId);
              if (prRide && prRide.samples.length > 0) {
                cumulativeKj = buildPrCumulativeKjCurve(prRide.samples, matchedMin);
              }
            } catch {
              // Fall back cleanly to proportional kJ pacing
            }
            prPace = {
              minutes: matchedMin,
              outputKj: prEntry.outputKj,
              cumulativeKj,
            };
          }
        }
      }

      return { ghostSourceRide, prPace };
    };

    await this.openWorld(
      `ride:${resume?.startTime ?? ''}:${route.id}`,
      route,
      prepareRideContext,
      (bake, ctx) => {
        this.rideController.startRide({
          profile,
          route,
          bake,
          workout: activeWorkout,
          ghost: this.ghostConfig,
          ghostSourceRide: ctx.ghostSourceRide,
          prPace: ctx.prPace,
          settings: this.settings,
          resumeCheckpoint: resume,
          loopRoute,
          targetDurationSec,
          hudOnlyMode: Boolean(this.settings.hudOnlyMode),
          programContext,
        });
      }
    );
  }

  private render(): void {
    const shell = this.root.querySelector('#app-shell') as HTMLElement;
    if (!shell || !this.activeProfile) return;

    const p = this.activeProfile;
    const checkpointBanner = this.pendingCheckpoint
      ? `
        <div class="callout callout-sky" style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
          <div>
            <strong>Interrupted ride found</strong> — ${formatDuration(this.pendingCheckpoint.elapsedSec)} elapsed, ${formatDistance(this.pendingCheckpoint.distanceM, p.units)} ${distUnit(p.units)} saved before reload.
          </div>
          <div class="btn-row">
            <button class="btn btn-primary btn-sm" id="resume-cp-btn">Resume Ride</button>
            <button class="btn btn-sm" id="discard-cp-btn">Discard</button>
          </div>
        </div>
      `
      : '';

    shell.innerHTML = `
      <header class="topbar">
        <div class="brand">
          <img src="${import.meta.env.BASE_URL}icon.svg" alt="Home Roads" class="brand-mark" />
          <div>
            <div class="brand-title">Home Roads</div>
            <div class="brand-sub">Local-first 3D OSM Indoor Cycling</div>
          </div>
        </div>

        <nav class="nav-tabs" aria-label="Primary navigation">
          <button class="nav-tab ${this.activeTab === 'routes' ? 'active' : ''}" data-tab="routes">Routes &amp; 3D World</button>
          <button class="nav-tab ${this.activeTab === 'preride' ? 'active' : ''}" data-tab="preride">Pre-Ride &amp; Sensors</button>
          <button class="nav-tab ${this.activeTab === 'weekly' ? 'active' : ''}" data-tab="weekly">Weekly Check-In</button>
          <button class="nav-tab ${this.activeTab === 'workouts' ? 'active' : ''}" data-tab="workouts">Workouts &amp; Map</button>
          <button class="nav-tab ${this.activeTab === 'profiles' ? 'active' : ''}" data-tab="profiles">Profiles &amp; Fun</button>
        </nav>

        <div class="topbar-right">
          <div class="profile-pill" title="Switch active rider profile">
            <span class="profile-dot" style="background:${p.avatarColor};"></span>
            <select id="active-profile-select" class="profile-select" aria-label="Active rider profile">
              ${this.profiles
                .map(
                  (pr) =>
                    `<option value="${pr.id}" ${pr.id === p.id ? 'selected' : ''}>${escapeHtml(pr.name)}${pr.kidMode ? ' (Kid)' : ''}</option>`
                )
                .join('')}
            </select>
            ${p.kidMode ? '<span class="kid-tag">KID</span>' : ''}
          </div>
          <button class="btn btn-sm" id="open-credits-btn" title="OpenStreetMap & Terrain Credits">© OSM</button>
        </div>
      </header>

      <main class="main-content">
        ${checkpointBanner}
        ${this.renderTabContent()}
      </main>
    `;

    // Wire topbar
    shell.querySelectorAll('.nav-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.activeTab = (btn as HTMLElement).dataset.tab as TabId;
        this.render();
      });
    });

    shell.querySelector('#active-profile-select')?.addEventListener('change', async (e) => {
      this.settings.activeProfileId = (e.target as HTMLSelectElement).value;
      await localStore.saveSettings(this.settings);
      // If switching to Kid mode, default to kid-friendly route
      if (this.activeProfile.kidMode) {
        const kidRoute = this.routes.find((r) => r.kidFriendly);
        if (kidRoute) this.selectedRouteId = kidRoute.id;
      }
      this.render();
    });

    shell.querySelector('#open-credits-btn')?.addEventListener('click', () => {
      this.showCreditsModal = true;
      this.renderModal();
    });

    shell.querySelector('#resume-cp-btn')?.addEventListener('click', () => {
      if (this.pendingCheckpoint) void this.launchRide(this.pendingCheckpoint);
    });
    shell.querySelector('#discard-cp-btn')?.addEventListener('click', () => {
      void localStore.clearActiveRideCheckpoint().then(() => {
        this.pendingCheckpoint = null;
        this.render();
      }).catch((err) => {
        this.toast(`Could not discard the interrupted ride (${(err as Error).message}).`);
      });
    });

    this.wireTabEvents();
    this.renderModal();
  }

  private renderTabContent(): string {
    switch (this.activeTab) {
      case 'routes':
        return this.renderRoutesTab();
      case 'preride':
        return this.renderPreRideTab();
      case 'weekly':
        return this.renderWeeklyTab();
      case 'workouts':
        return this.renderWorkoutsTab();
      case 'profiles':
        return this.renderProfilesTab();
    }
  }

  /* ========================= TAB 1: ROUTES & 3D WORLD ========================= */
  private renderRoutesTab(): string {
    const p = this.activeProfile;
    const sel = this.selectedRoute;
    const selBake = this.bakes.get(sel.id);
    const favs = this.getFavoriteRouteSet();
    const visibleRoutes = filterAndSortRoutes(this.routes, {
      search: this.routeSearchQuery,
      filter: this.routeFilter,
      favoriteIds: favs,
    });

    const routeCards =
      visibleRoutes.length === 0
        ? `<div class="card" style="grid-column:1/-1;"><p class="muted" style="margin:0;">No routes match your search or filter. Try clearing the search box or switching to All Routes.</p></div>`
        : visibleRoutes
            .map((r) => {
              const bake = this.bakes.get(r.id);
              const isSel = r.id === sel.id;
              const isFav = favs.has(r.id);
              const canDelete = r.source !== 'preset';
              return `
          <div class="route-card ${isSel ? 'selected' : ''}" data-route-id="${r.id}">
            <div class="route-head">
              <div>
                <div class="route-region">${escapeHtml(r.region)}</div>
                <h3 class="route-title">${escapeHtml(r.name)}</h3>
              </div>
              <div class="btn-row" style="align-items:center;">
                <button class="fav-btn ${isFav ? 'active' : ''}" data-toggle-fav-route="${r.id}" title="${isFav ? 'Remove from favorites' : 'Add to favorites'}" aria-pressed="${isFav}">${isFav ? '★' : '☆'}</button>
                ${r.kidFriendly ? '<span class="badge badge-sky">Kid Friendly</span>' : ''}
                ${r.cinematic ? '<span class="badge badge-accent">Cinematic</span>' : bake ? `<span class="badge badge-sage">Cached · ${bake.mode === 'live-osm' ? 'Live OSM' : bake.mode === 'pmtiles' ? 'PMTiles' : 'OSM pack'}</span>` : '<span class="badge">Not Baked</span>'}
              </div>
            </div>
            <div class="muted">${escapeHtml(r.description)}</div>
            ${buildElevationSparklineSvg(r)}
            <div class="route-stats">
              <div>
                <div class="route-stat-val">${formatDistance(r.lengthM, p.units, 1)} ${distUnit(p.units)}</div>
                <div class="route-stat-lbl">Distance</div>
              </div>
              <div>
                <div class="route-stat-val">+${formatElevation(r.ascentM, p.units)}</div>
                <div class="route-stat-lbl">Ascent</div>
              </div>
              <div>
                <div class="route-stat-val">${r.points.length}</div>
                <div class="route-stat-lbl">${r.cinematic ? '4' : '10'} m pts</div>
              </div>
            </div>
            <div class="btn-row" style="margin-top:auto;">
              <button class="btn btn-sm ${isSel ? 'btn-primary' : ''}" data-select-route="${r.id}">${isSel ? 'Selected' : 'Select'}</button>
              <button class="btn btn-sm btn-sage" data-quick-ride="${r.id}">Ride Now</button>
              <button class="btn btn-sm" data-preview-route="${r.id}">Fly-Through</button>
              ${canDelete ? `<button class="btn btn-sm btn-danger" data-delete-route="${r.id}" title="Delete this custom route">Delete</button>` : ''}
            </div>
          </div>
        `;
            })
            .join('');

    const filterButtons: Array<{ id: RouteFilterKind; label: string }> = [
      { id: 'all', label: `All (${this.routes.length})` },
      { id: 'favorites', label: `★ Favorites (${favs.size})` },
      { id: 'kid', label: 'Kid Friendly' },
      { id: 'custom', label: 'Custom / Imported' },
      { id: 'real', label: 'Real Roads' },
      { id: 'cinematic', label: 'Cinematic' },
    ];

    return `
      <div class="page-header">
        <div>
          <h1>Your Home Roads</h1>
          <p>Pick a route around Saint Anthony, Boston, Manasquan, or Oregon, ride one of two imagined cinematic worlds — or import GPX/FIT or draw your own. Bake once from OpenStreetMap + AWS Terrain Tiles and ride offline.</p>
        </div>
        <div class="btn-row">
          <button class="btn" id="toggle-import-btn">${this.showImportDrawer ? 'Hide Import / Draw' : '+ Import GPX / FIT or Draw Map'}</button>
          <button class="btn btn-primary btn-lg" id="hero-ride-btn">Ride ${escapeHtml(sel.name)} →</button>
        </div>
      </div>

      ${this.showImportDrawer ? this.renderImportDrawerHtml() : ''}

      <div class="card" style="margin-bottom:20px;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:14px;flex-wrap:wrap;">
          <div>
            <div class="route-region">3D World Baker · Selected Route</div>
            <h2 style="margin:2px 0 4px;">${escapeHtml(sel.name)}</h2>
            <div class="muted">
              ${
                sel.cinematic
                  ? 'An imagined place with its own landscape: nothing to bake, and no map data involved. Try it at different times of day and in October or snow.'
                  : selBake
                  ? `Real OSM: ${selBake.buildings.length} buildings · ${selBake.crossRoads?.length ?? 0} streets · ${selBake.trees.length} trees · ${selBake.water.length} ${selBake.water.length === 1 ? 'water body' : 'water bodies'}${selBake.realOsmCount?.hasSatellite ? ' · Esri Satellite draped' : ''}${selBake.realOsmCount?.hasTerrarium ? ' · AWS 3DEP elevation' : ''} (${formatBytes(selBake.sizeBytes)})`
                  : 'Click Ride Now or Bake below to fetch real OpenStreetMap footprints + Esri Satellite aerial photos + AWS Terrain Tiles.'
              }
            </div>
          </div>
          <div class="btn-row">
            ${
              sel.cinematic
                ? ''
                : `
            <button class="btn btn-sm btn-primary" id="bake-live-btn">Re-Bake Live OSM + Satellite</button>
            <label class="btn btn-sm" style="cursor:pointer;">
              Load .pmtiles
              <input type="file" id="pmtiles-file-input" accept=".pmtiles" style="display:none;" />
            </label>`
            }
            <button class="btn btn-sm btn-sage" id="preview-selected-btn">Preview Fly-Through</button>
          </div>
        </div>
        ${
          this.bakingProgress
            ? `
            <div style="margin-top:14px;">
              <div id="bake-progress-label" class="muted" style="margin-bottom:6px;">${escapeHtml(this.bakingProgress.stage)} (${this.bakingProgress.pct}%)</div>
              <div class="progress-track"><div class="progress-fill" id="bake-progress-fill" style="width:${this.bakingProgress.pct}%;"></div></div>
            </div>
          `
            : ''
        }
      </div>

      <div class="filter-bar">
        <input id="route-search-input" class="input" style="max-width:290px;" placeholder="Search routes by name or region…" value="${escapeHtml(this.routeSearchQuery)}" />
        <div class="filter-pills">
          ${filterButtons
            .map(
              (f) =>
                `<button class="filter-pill ${this.routeFilter === f.id ? 'active' : ''}" data-route-filter="${f.id}">${escapeHtml(f.label)}</button>`
            )
            .join('')}
        </div>
      </div>

      <div class="route-list">${routeCards}</div>
    `;
  }

  private renderImportDrawerHtml(): string {
    return `
      <div class="card" style="margin-bottom:20px;">
        <div class="grid-2">
          <div>
            <h2>Import GPX or FIT File</h2>
            <p class="muted">Drop a route exported from Strava, Garmin Connect, or RideWithGPS. Home Roads automatically resamples to ~10 m points and smooths grade over ~50 m.</p>
            <div class="dropzone" id="route-dropzone">
              <div style="font-weight:700;margin-bottom:6px;">Drop .gpx or .fit file here, or click to browse</div>
              <div class="muted">Processed 100% locally in your browser — never uploaded to a server.</div>
              <input type="file" id="route-file-input" accept=".gpx,.fit" style="display:none;" />
            </div>
          </div>

          <div>
            <h2>Draw a Route on OpenStreetMap</h2>
            <div class="btn-row" style="margin-bottom:8px;">
              <input type="text" id="drawer-search-input" class="input" placeholder="Search city, park, or address (Nominatim)…" value="${escapeHtml(this.mapSearchQuery)}" style="flex:1;min-width:170px;" />
              <button class="btn btn-sm" id="drawer-search-btn" ${this.mapSearchBusy ? 'disabled' : ''}>${this.mapSearchBusy ? 'Searching…' : 'Search'}</button>
            </div>
            <div id="drawer-search-results-slot">
              ${
                this.mapSearchResults.length > 0
                  ? `<div class="map-search-results" id="drawer-search-results">
                      ${this.mapSearchResults
                        .map(
                          (res, idx) =>
                            `<button class="map-search-result-btn" data-map-search-idx="${idx}">${escapeHtml(res.displayName)}</button>`
                        )
                        .join('')}
                    </div>`
                  : ''
              }
            </div>
            <div class="btn-row" style="margin-bottom:8px;">
              <select id="drawer-region-select" class="select" style="max-width:220px;">
                ${MAP_REGIONS.map((r, i) => `<option value="${i}">${escapeHtml(r.name)}</option>`).join('')}
              </select>
              <button class="btn btn-sm" id="drawer-zoom-in" title="Zoom in">＋</button>
              <button class="btn btn-sm" id="drawer-zoom-out" title="Zoom out">－</button>
              <button class="btn btn-sm" id="drawer-pan-w" title="Pan West">←</button>
              <button class="btn btn-sm" id="drawer-pan-n" title="Pan North">↑</button>
              <button class="btn btn-sm" id="drawer-pan-s" title="Pan South">↓</button>
              <button class="btn btn-sm" id="drawer-pan-e" title="Pan East">→</button>
              <button class="btn btn-sm" id="drawer-undo-btn">Undo</button>
              <button class="btn btn-sm" id="drawer-clear-btn">Clear</button>
            </div>
            <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:8px;font-size:12px;">
              <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;">
                <input type="checkbox" id="drawer-osrm-toggle" checked />
                Snap to cycling roads (OSRM, falls back offline)
              </label>
              <span class="mono muted" id="drawer-stats">0 pts · 0.00 mi</span>
            </div>
            <canvas id="map-drawer-canvas" class="map-drawer-canvas" width="600" height="320"></canvas>
            <div class="btn-row" style="margin-top:10px;">
              <input type="text" id="drawer-route-name" class="input" placeholder="Route name (e.g. River Loop)" style="flex:1;" />
              <button class="btn btn-primary" id="drawer-save-btn">Save Drawn Route (Real Elevation)</button>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  private getActiveProgramEnrollment(profileId = this.activeProfile?.id): ProgramEnrollment | null {
    if (!profileId) return null;
    const enr = this.programEnrollments[profileId];
    return enr && enr.active ? enr : null;
  }

  private isProgramWeekExpanded(programId: string, week: number, defaultWeek: number): boolean {
    const map = this.expandedProgramWeeks[programId];
    if (map && typeof map[week] === 'boolean') return map[week];
    return week === defaultWeek;
  }

  private setProgramWeekExpanded(programId: string, week: number, expanded: boolean): void {
    if (!this.expandedProgramWeeks[programId]) {
      this.expandedProgramWeeks[programId] = {};
    }
    this.expandedProgramWeeks[programId][week] = expanded;
  }

  private async enrollInProgram(programId: string): Promise<void> {
    const p = this.activeProfile;
    const targetProg = getPzProgramById(programId);
    if (!p || !targetProg) return;
    const existing = this.getActiveProgramEnrollment(p.id);
    if (existing && existing.programId === programId) {
      this.workoutsView = 'programs';
      this.render();
      return;
    }
    if (existing && Object.keys(existing.completedSlots || {}).length > 0) {
      const existingProg = getPzProgramById(existing.programId);
      const ok = window.confirm(
        `Switch from "${existingProg?.name || existing.programId}" (${Object.keys(existing.completedSlots).length} rides logged) to "${targetProg.name}"? Your new enrollment will start fresh at your current FTP (${p.ftpW} W).`
      );
      if (!ok) return;
    }
    const enrollment = createProgramEnrollment(programId, p.ftpW);
    await localStore.saveProgramEnrollment(p.id, enrollment);
    this.programEnrollments[p.id] = enrollment;
    this.expandedProgramWeeks[programId] = { 1: true, 2: false, 3: false, 4: false };
    this.workoutsView = 'programs';
    this.toast(`Enrolled in ${targetProg.name}! Starting FTP: ${enrollment.startingFtp} W.`);
    this.render();
  }

  private async resetActiveProgram(): Promise<void> {
    const p = this.activeProfile;
    const existing = this.getActiveProgramEnrollment(p?.id);
    if (!p || !existing) return;
    const prog = getPzProgramById(existing.programId);
    const ok = window.confirm(
      `Reset all progress in "${prog?.name || existing.programId}" and restart from Week 1 at your current FTP (${p.ftpW} W)? Recorded rides stay in your ride history.`
    );
    if (!ok) return;
    const fresh = createProgramEnrollment(existing.programId, p.ftpW);
    await localStore.saveProgramEnrollment(p.id, fresh);
    this.programEnrollments[p.id] = fresh;
    this.expandedProgramWeeks[existing.programId] = { 1: true, 2: false, 3: false, 4: false };
    this.toast(`Reset ${prog?.name || 'program'} progress.`);
    this.render();
  }

  private async leaveActiveProgram(): Promise<void> {
    const p = this.activeProfile;
    const existing = this.getActiveProgramEnrollment(p?.id);
    if (!p || !existing) return;
    const prog = getPzProgramById(existing.programId);
    const ok = window.confirm(
      `Leave "${prog?.name || existing.programId}"? Your recorded rides will stay in Weekly Check-In.`
    );
    if (!ok) return;
    await localStore.deleteProgramEnrollment(p.id);
    delete this.programEnrollments[p.id];
    this.toast(`Left ${prog?.name || 'program'}.`);
    this.render();
  }

  private async toggleProgramSlot(programId: string, slotId: string): Promise<void> {
    const p = this.activeProfile;
    const existing = this.getActiveProgramEnrollment(p?.id);
    if (!p || !existing || existing.programId !== programId) return;
    const { enrollment, completed } = toggleProgramSlotCompletion(existing, slotId);
    await localStore.saveProgramEnrollment(p.id, enrollment);
    this.programEnrollments[p.id] = enrollment;
    const slot = getProgramSlotById(programId, slotId);
    this.toast(
      completed
        ? `Marked "${slot?.title || 'ride'}" complete.`
        : `Marked "${slot?.title || 'ride'}" incomplete.`
    );
    this.render();
  }

  private async launchProgramSlot(
    programId: string,
    slotId: string,
    includeWarmupCooldown: boolean
  ): Promise<void> {
    const prog = getPzProgramById(programId);
    const slot = getProgramSlotById(programId, slotId);
    if (!prog || !slot) {
      this.toast('Program workout not found.');
      return;
    }
    // Auto-enroll if the profile isn't enrolled in any program yet
    if (this.activeProfile && !this.activeProfile.kidMode && !this.getActiveProgramEnrollment(this.activeProfile.id)) {
      const autoEnr = createProgramEnrollment(programId, this.activeProfile.ftpW);
      await localStore.saveProgramEnrollment(this.activeProfile.id, autoEnr);
      this.programEnrollments[this.activeProfile.id] = autoEnr;
    }
    try {
      const payload = buildProgramSlotLaunchPayload(
        programId,
        slot,
        this.workouts,
        includeWarmupCooldown
      );
      await this.launchRide(undefined, false, false, {
        workoutOverride: payload.workout,
        programContext: payload.programContext,
      });
    } catch (err) {
      this.toast(`Could not start program ride: ${(err as Error).message}`);
    }
  }

  private wireProgramActionEvents(shell: Element): void {
    shell.querySelectorAll('[data-open-programs]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.activeTab = 'workouts';
        this.workoutsView = 'programs';
        this.render();
      });
    });

    shell.querySelectorAll('[data-prog-start]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const raw = (btn as HTMLElement).dataset.progStart || '';
        const [programId, slotId] = raw.split(':');
        if (programId && slotId) void this.launchProgramSlot(programId, slotId, false);
      });
    });

    shell.querySelectorAll('[data-prog-start-stack]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const raw = (btn as HTMLElement).dataset.progStartStack || '';
        const [programId, slotId] = raw.split(':');
        if (programId && slotId) void this.launchProgramSlot(programId, slotId, true);
      });
    });

    shell.querySelectorAll('[data-prog-enroll]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const programId = (btn as HTMLElement).dataset.progEnroll;
        if (programId) void this.enrollInProgram(programId);
      });
    });

    shell.querySelectorAll('[data-prog-preview]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const programId = (btn as HTMLElement).dataset.progPreview;
        if (programId) {
          this.previewProgramId = programId;
          this.render();
        }
      });
    });

    shell.querySelectorAll('[data-prog-toggle]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const raw = (btn as HTMLElement).dataset.progToggle || '';
        const [programId, slotId] = raw.split(':');
        if (programId && slotId) void this.toggleProgramSlot(programId, slotId);
      });
    });

    shell.querySelectorAll('[data-prog-week-toggle]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const raw = (btn as HTMLElement).dataset.progWeekToggle || '';
        const [programId, weekStr, defStr] = raw.split(':');
        const week = Number(weekStr);
        const defWeek = Number(defStr) || 1;
        if (programId && week >= 1 && week <= 4) {
          const cur = this.isProgramWeekExpanded(programId, week, defWeek);
          this.setProgramWeekExpanded(programId, week, !cur);
          this.render();
        }
      });
    });

    shell.querySelector('#prog-expand-all-btn')?.addEventListener('click', () => {
      const pid = (shell.querySelector('#prog-expand-all-btn') as HTMLElement)?.dataset.progId;
      if (!pid) return;
      this.expandedProgramWeeks[pid] = { 1: true, 2: true, 3: true, 4: true };
      this.render();
    });

    shell.querySelector('#prog-collapse-all-btn')?.addEventListener('click', () => {
      const pid = (shell.querySelector('#prog-collapse-all-btn') as HTMLElement)?.dataset.progId;
      if (!pid) return;
      this.expandedProgramWeeks[pid] = { 1: false, 2: false, 3: false, 4: false };
      this.render();
    });

    shell.querySelector('#prog-reset-btn')?.addEventListener('click', () => {
      void this.resetActiveProgram();
    });

    shell.querySelector('#prog-leave-btn')?.addEventListener('click', () => {
      void this.leaveActiveProgram();
    });

    shell.querySelectorAll('[data-open-ride]').forEach((el) => {
      el.addEventListener('click', () => {
        const id = (el as HTMLElement).dataset.openRide;
        if (id) void this.openRideDetail(id);
      });
    });
  }

  private renderProgramUpNextBannerHtml(context: 'preride' | 'workouts'): string {
    const p = this.activeProfile;
    if (!p || p.kidMode) return '';

    const enrollment = this.getActiveProgramEnrollment(p.id);
    if (!enrollment) {
      if (context !== 'preride') return '';
      return `
        <div class="program-promo-strip">
          <div>
            <strong>4-Week Power Zone Training Programs</strong>
            <span class="muted" style="margin-left:8px;">Follow Discover or Build Your Power Zones with automatic completion &amp; FTP progression.</span>
          </div>
          <button type="button" class="btn btn-sm program-touch-btn" data-open-programs>Explore Programs →</button>
        </div>
      `;
    }

    const program = getPzProgramById(enrollment.programId);
    if (!program) return '';
    const progress = computeProgramProgress(program, enrollment);
    const ftpProg = computeProgramFtpProgression(program, enrollment, p.ftpW);
    const nextSlot = progress.nextSlot;
    const nextWorkout = nextSlot
      ? this.workouts.find((w) => w.id === nextSlot.workoutId)
      : null;
    const mainDurSec = nextWorkout ? getWorkoutDurationSec(nextWorkout) : 0;
    const stackDurSec = nextSlot ? getProgramSlotStackDurationSec(nextSlot, this.workouts) : 0;

    return `
      <div class="program-upnext-banner" id="program-upnext-banner">
        <div class="program-upnext-top">
          <div style="min-width:0;">
            <div class="program-upnext-eyebrow">
              <span>Up Next in Your Program</span>
              <span class="badge badge-accent">${escapeHtml(program.name)}</span>
              <span class="badge badge-sage mono">${progress.completedCount}/${progress.totalCount} rides (${progress.pct}%)</span>
              ${
                ftpProg.shouldShow
                  ? `<span class="badge ${ftpProg.deltaW >= 0 ? 'badge-sky' : 'badge-accent'} mono">FTP ${ftpProg.startFtp}W → ${ftpProg.currentFtp}W (${ftpProg.deltaW >= 0 ? '+' : ''}${ftpProg.deltaW}W)</span>`
                  : ''
              }
            </div>
            ${
              nextSlot
                ? `
                <div class="program-upnext-title">
                  Week ${nextSlot.week} · Ride ${progress.nextSlotWeekRideNumber} — ${escapeHtml(nextSlot.title)}
                  ${mainDurSec > 0 ? `<span class="muted mono" style="font-size:13px;font-weight:600;margin-left:6px;">(${formatDuration(mainDurSec)})</span>` : ''}
                  ${nextSlot.isFtpTest ? `<span class="badge badge-accent" style="margin-left:6px;">FTP Test</span>` : ''}
                </div>
                <div class="muted" style="font-size:12.5px;margin-top:2px;">${escapeHtml(nextSlot.focusNote)}</div>
              `
                : `
                <div class="program-upnext-title">🏆 Program Complete! All ${progress.totalCount} rides finished.</div>
                <div class="muted" style="font-size:12.5px;margin-top:2px;">Review your 4-week checklist, inspect FTP progression, or start the next program.</div>
              `
            }
          </div>
          <div class="btn-row program-upnext-actions">
            ${
              nextSlot
                ? `
                <button type="button" class="btn btn-primary program-touch-btn" data-prog-start="${program.id}:${nextSlot.id}">Start Ride →</button>
                <button type="button" class="btn btn-sage program-touch-btn" data-prog-start-stack="${program.id}:${nextSlot.id}" title="Launch Warmup → Main → Cooldown as one continuous class stack">
                  Start with Warmup/Cooldown${stackDurSec > mainDurSec ? ` (${Math.round(stackDurSec / 60)}m)` : ''}
                </button>
              `
                : ''
            }
            <button type="button" class="btn program-touch-btn" data-open-programs>View Program</button>
          </div>
        </div>
        <div class="program-progress-track" aria-label="Program progress ${progress.pct}%">
          <div class="program-progress-fill" style="width:${progress.pct}%;"></div>
        </div>
      </div>
    `;
  }

  private renderProgramsViewHtml(): string {
    const p = this.activeProfile;
    if (p.kidMode) {
      return `
        <div class="callout callout-sky">
          <strong>Kid Mode Active (${escapeHtml(p.name)}):</strong> Structured Power Zone programs are tailored for adult FTP-based profiles. Switch to an adult profile to enroll in 4-week Power Zone training.
        </div>
      `;
    }

    const enrollment = this.getActiveProgramEnrollment(p.id);
    const activeProgram = enrollment ? getPzProgramById(enrollment.programId) ?? null : null;
    const displayedProgram: PzProgram =
      activeProgram ?? getPzProgramById(this.previewProgramId) ?? PZ_PROGRAMS[0];
    const isEnrolledInDisplayed = Boolean(enrollment && activeProgram?.id === displayedProgram.id);

    const progress = isEnrolledInDisplayed
      ? computeProgramProgress(displayedProgram, enrollment!)
      : computeProgramProgress(displayedProgram, createProgramEnrollment(displayedProgram.id, p.ftpW));

    const ftpProg =
      isEnrolledInDisplayed && enrollment
        ? computeProgramFtpProgression(displayedProgram, enrollment, p.ftpW)
        : null;

    const pickerCardsHtml = PZ_PROGRAMS.map((prog) => {
      const isThisEnrolled = Boolean(enrollment && enrollment.programId === prog.id);
      const isPreviewing = !enrollment && displayedProgram.id === prog.id;
      const progProgress = isThisEnrolled ? computeProgramProgress(prog, enrollment!) : null;
      return `
        <div class="program-picker-card ${isThisEnrolled ? 'active' : isPreviewing ? 'previewing' : ''}">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;flex-wrap:wrap;">
            <div>
              <div class="btn-row" style="gap:6px;margin-bottom:6px;">
                <span class="badge">${escapeHtml(prog.level)}</span>
                <span class="badge badge-sky">4 Weeks · ${prog.slots.length} Rides</span>
                <span class="badge">${escapeHtml(prog.ridesPerWeekLabel)}</span>
                ${isThisEnrolled ? '<span class="badge badge-sage">✓ Active Program</span>' : ''}
              </div>
              <h2 style="margin:0 0 4px;">${escapeHtml(prog.name)}</h2>
              <div style="font-size:13px;font-weight:600;color:var(--accent);margin-bottom:6px;">${escapeHtml(prog.tagline)}</div>
            </div>
          </div>
          <p class="muted" style="font-size:12.5px;margin:0 0 10px;">${escapeHtml(prog.description)}</p>
          <div class="program-week-pill-grid">
            ${prog.weekMeta
              .map(
                (wm) =>
                  `<div class="program-week-mini"><strong>W${wm.week}</strong> <span>${escapeHtml(wm.title)}</span></div>`
              )
              .join('')}
          </div>
          ${
            progProgress
              ? `
              <div style="margin-top:10px;">
                <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px;">
                  <strong>Your Progress</strong>
                  <span class="mono">${progProgress.completedCount}/${progProgress.totalCount} rides (${progProgress.pct}%)</span>
                </div>
                <div class="program-progress-track">
                  <div class="program-progress-fill" style="width:${progProgress.pct}%;"></div>
                </div>
              </div>
            `
              : ''
          }
          <div class="btn-row" style="margin-top:auto;padding-top:12px;">
            ${
              isThisEnrolled
                ? `
                <button type="button" class="btn program-touch-btn" id="prog-reset-btn">Reset Program</button>
                <button type="button" class="btn btn-danger program-touch-btn" id="prog-leave-btn">Leave Program</button>
              `
                : `
                <button type="button" class="btn btn-primary program-touch-btn" data-prog-enroll="${prog.id}">
                  ${enrollment ? 'Switch to This Program' : 'Enroll in Program →'}
                </button>
                ${
                  !enrollment && !isPreviewing
                    ? `<button type="button" class="btn program-touch-btn" data-prog-preview="${prog.id}">Preview Syllabus</button>`
                    : ''
                }
              `
            }
          </div>
        </div>
      `;
    }).join('');

    const ftpCardHtml =
      isEnrolledInDisplayed && ftpProg
        ? `
        <div class="program-ftp-card ${ftpProg.shouldShow ? 'highlight' : ''}">
          <div>
            <div class="program-upnext-eyebrow" style="margin-bottom:4px;">FTP Progression</div>
            ${
              ftpProg.shouldShow
                ? `
                <div class="program-ftp-numbers mono">
                  <span>${ftpProg.startFtp} W</span>
                  <span class="muted">→</span>
                  <strong style="color:${ftpProg.deltaW >= 0 ? 'var(--sage)' : 'var(--accent)'};">${ftpProg.currentFtp} W</strong>
                  <span class="badge ${ftpProg.deltaW > 0 ? 'badge-sage' : ftpProg.deltaW < 0 ? 'badge-danger' : 'badge-sky'}">
                    ${ftpProg.deltaW >= 0 ? '+' : ''}${ftpProg.deltaW} W (${ftpProg.deltaPct >= 0 ? '+' : ''}${ftpProg.deltaPct}%)
                  </span>
                </div>
                <div class="muted" style="font-size:12px;margin-top:3px;">
                  ${
                    ftpProg.hasWeek4RetestCompleted
                      ? 'Week 4 FTP Re-Test recorded — awesome 4-week progression!'
                      : 'Tracked from your enrolled baseline FTP to your updated profile FTP.'
                  }
                </div>
              `
                : `
                <div class="program-ftp-numbers mono">
                  <span>Starting FTP: <strong>${ftpProg.startFtp} W</strong></span>
                </div>
                <div class="muted" style="font-size:12px;margin-top:3px;">
                  Complete the Week 4 FTP Re-Test (or update your FTP) to unlock your Start → End FTP delta.
                </div>
              `
            }
          </div>
          <div class="mono muted" style="font-size:12px;text-align:right;">
            Enrolled ${new Date(enrollment!.enrolledAt).toLocaleDateString()}
          </div>
        </div>
      `
        : '';

    const weeksHtml = progress.weekSummaries
      .map((wkSummary) => {
        const expanded = this.isProgramWeekExpanded(
          displayedProgram.id,
          wkSummary.week,
          progress.currentWeek
        );
        const weekPct =
          wkSummary.totalCount > 0
            ? Math.round((wkSummary.completedCount / wkSummary.totalCount) * 100)
            : 0;
        const slotsHtml = wkSummary.slots
          .map((slot: PzProgramSlot, idx: number) => {
            const workout = this.workouts.find((w) => w.id === slot.workoutId);
            const durSec = workout ? getWorkoutDurationSec(workout) : 0;
            const stackDurSec = getProgramSlotStackDurationSec(slot, this.workouts);
            const comp = isEnrolledInDisplayed
              ? enrollment!.completedSlots?.[slot.id]
              : undefined;
            const isCompleted = Boolean(comp);
            const isUpNext = isEnrolledInDisplayed && progress.nextSlot?.id === slot.id;
            const catLabel = workout
              ? WORKOUT_CATEGORY_LABELS[workout.category] || workout.category
              : '';
            const compDate = comp
              ? new Date(comp.completedAt).toLocaleDateString(undefined, {
                  month: 'short',
                  day: 'numeric',
                })
              : '';
            const compMetrics: string[] = [];
            if (compDate) compMetrics.push(compDate);
            if (typeof comp?.outputKj === 'number') compMetrics.push(`${Math.round(comp.outputKj)} kJ`);
            if (typeof comp?.adherencePct === 'number') compMetrics.push(`${comp.adherencePct}% in-zone`);

            return `
              <div class="program-slot-card ${isCompleted ? 'completed' : ''} ${isUpNext ? 'up-next' : ''}">
                <div class="program-slot-head">
                  <div style="min-width:0;">
                    <div class="btn-row" style="gap:6px;margin-bottom:4px;">
                      <span class="badge mono">Ride ${idx + 1}</span>
                      ${durSec > 0 ? `<span class="badge mono">${formatDuration(durSec)}</span>` : ''}
                      ${catLabel ? `<span class="badge ${slot.isFtpTest ? 'badge-accent' : workout?.category === 'pze' ? 'badge-sky' : workout?.category === 'pz-max' ? 'badge-danger' : ''}">${escapeHtml(catLabel)}</span>` : ''}
                      ${isUpNext ? '<span class="badge badge-accent">Up Next</span>' : ''}
                    </div>
                    <strong style="font-size:15px;">${escapeHtml(slot.title)}</strong>
                  </div>
                  ${
                    isCompleted
                      ? comp?.rideId
                        ? `<button type="button" class="program-comp-badge clickable program-touch-btn" data-open-ride="${escapeHtml(comp.rideId)}" title="Open recorded ride telemetry & splits">
                            <span>✓ Completed</span>
                            ${compMetrics.length > 0 ? `<span class="mono" style="opacity:0.9;">· ${escapeHtml(compMetrics.join(' · '))}</span>` : ''}
                            <span style="text-decoration:underline;margin-left:2px;">View Ride →</span>
                          </button>`
                        : `<div class="program-comp-badge">
                            <span>✓ Completed</span>
                            ${compMetrics.length > 0 ? `<span class="mono" style="opacity:0.9;">· ${escapeHtml(compMetrics.join(' · '))}</span>` : ''}
                          </div>`
                      : ''
                  }
                </div>

                ${workout ? buildWorkoutProfileSvg(workout.steps, p.ftpW, p.powerZones) : ''}

                <div class="program-slot-focus">${escapeHtml(slot.focusNote)}</div>

                <div class="btn-row program-slot-actions">
                  <button type="button" class="btn ${isUpNext ? 'btn-primary' : 'btn-sage'} program-touch-btn" data-prog-start="${displayedProgram.id}:${slot.id}">
                    ${isCompleted ? 'Ride Again' : 'Start Ride'}
                  </button>
                  <button type="button" class="btn program-touch-btn" data-prog-start-stack="${displayedProgram.id}:${slot.id}" title="Warmup → Main → Cooldown class stack">
                    + Warmup/Cooldown${stackDurSec > durSec ? ` (${Math.round(stackDurSec / 60)}m)` : ''}
                  </button>
                  ${
                    isEnrolledInDisplayed
                      ? `<button type="button" class="btn program-touch-btn" data-prog-toggle="${displayedProgram.id}:${slot.id}">
                          ${isCompleted ? 'Undo Complete' : 'Mark Complete'}
                        </button>`
                      : ''
                  }
                </div>
              </div>
            `;
          })
          .join('');

        return `
          <div class="program-week-card ${expanded ? 'expanded' : ''} ${wkSummary.isComplete ? 'complete' : ''}">
            <button
              type="button"
              class="program-week-header"
              data-prog-week-toggle="${displayedProgram.id}:${wkSummary.week}:${progress.currentWeek}"
              aria-expanded="${expanded ? 'true' : 'false'}"
            >
              <div style="min-width:0;text-align:left;">
                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                  <span class="badge ${wkSummary.isComplete ? 'badge-sage' : wkSummary.week === progress.currentWeek && isEnrolledInDisplayed ? 'badge-accent' : ''}">Week ${wkSummary.week}</span>
                  <strong style="font-size:15px;">${escapeHtml(wkSummary.title)}</strong>
                </div>
                <div class="muted" style="font-size:12px;margin-top:3px;">${escapeHtml(wkSummary.summary)}</div>
              </div>
              <div class="program-week-header-right">
                <div class="mono" style="font-size:12.5px;font-weight:700;color:${wkSummary.isComplete ? 'var(--sage)' : 'var(--text)'};">
                  ${wkSummary.completedCount}/${wkSummary.totalCount} ${wkSummary.isComplete ? '✓' : 'done'}
                </div>
                <div class="program-week-mini-bar">
                  <div class="program-progress-fill" style="width:${weekPct}%;"></div>
                </div>
                <span class="program-week-chevron" aria-hidden="true">${expanded ? '▾' : '▸'}</span>
              </div>
            </button>
            ${expanded ? `<div class="program-slot-grid">${slotsHtml}</div>` : ''}
          </div>
        `;
      })
      .join('');

    return `
      ${isEnrolledInDisplayed ? this.renderProgramUpNextBannerHtml('workouts') : ''}

      <div class="grid-2" style="margin-bottom:20px;">
        ${pickerCardsHtml}
      </div>

      ${ftpCardHtml}

      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:14px;">
          <div>
            <h2 style="margin:0;">${escapeHtml(displayedProgram.name)} — 4-Week Schedule</h2>
            <div class="muted" style="font-size:12.5px;margin-top:2px;">
              ${
                isEnrolledInDisplayed
                  ? `${progress.completedCount} of ${progress.totalCount} rides completed (${progress.pct}%) · Launching any ride from here auto-completes its slot on finish.`
                  : 'Previewing syllabus — enroll above to track completion, streaks, and FTP progression.'
              }
            </div>
          </div>
          <div class="btn-row">
            <button type="button" class="btn btn-sm program-touch-btn" id="prog-expand-all-btn" data-prog-id="${displayedProgram.id}">Expand All Weeks</button>
            <button type="button" class="btn btn-sm program-touch-btn" id="prog-collapse-all-btn" data-prog-id="${displayedProgram.id}">Collapse All</button>
          </div>
        </div>
        <div class="program-weeks-stack">
          ${weeksHtml}
        </div>
      </div>
    `;
  }

  /* ========================= TAB 2: PRE-RIDE & SENSORS ========================= */
  private renderPreRideTab(): string {
    const p = this.activeProfile;
    const btSupported = BluetoothManager.isWebBluetoothSupported();
    const hints = this.ble.getDeviceHints();
    const qzState = this.ble.qzState;
    const qzActive = qzState === 'connected' || qzState === 'connecting' || qzState === 'reconnecting';
    const qzBadgeClass =
      qzState === 'connected'
        ? 'badge-sage'
        : qzState === 'reconnecting' || qzState === 'connecting'
        ? 'badge-accent'
        : qzState === 'error'
        ? 'badge-danger'
        : '';

    return `
      <div class="page-header">
        <div>
          <h1>Pre-Ride Check &amp; Sensors</h1>
          <p>Pair your ESP32 Peloton Bridge (read-only FTMS / Cycling Power) and Garmin Forerunner 955 heart rate broadcast, stream via QZ WebSocket (great for iPad/iOS Safari), or run the built-in desk simulator.</p>
        </div>
        <button class="btn btn-primary btn-lg" id="preride-start-btn">Start Riding →</button>
      </div>

      <div class="callout">
        <strong>Peloton Tablet Reminder:</strong> Start <strong>Just Ride</strong> on the Peloton tablet first. The ESP32 bridge taps the RS-232 cable passively — data only flows while the tablet is in a ride, and the app never attempts to write resistance commands to the bike.
      </div>

      ${this.renderProgramUpNextBannerHtml('preride')}

      <div class="split-layout">
        <div class="card">
          <h2>1. Bluetooth &amp; Live Signal Panel</h2>
          <p class="muted">Subscribe to one feed (FTMS Indoor Bike Data <code>0x2AD2</code> primary, Cycling Power <code>0x2A63</code> fallback). Bridge &amp; HR auto-reconnect with exponential backoff on dropout.</p>

          <div class="btn-row" style="margin:12px 0;">
            <button class="btn btn-primary" id="ble-connect-bridge-btn" ${btSupported ? '' : 'disabled'}>Pair ESP32 Bridge (FTMS / CP)</button>
            <button class="btn" id="ble-connect-hr-btn" ${btSupported ? '' : 'disabled'}>Pair Forerunner 955 / HR Strap</button>
            <button class="btn ${this.ble.simEnabled ? 'btn-sage' : ''}" id="toggle-sim-btn">
              ${this.ble.simEnabled ? 'Simulator Active (Stop)' : 'Use Built-In Bridge Simulator'}
            </button>
            ${this.ble.simEnabled ? `<button class="btn btn-sm" id="sim-dropout-btn">${this.ble.simDropout ? 'Restore Bridge Signal' : 'Test Bridge Dropout'}</button>` : ''}
          </div>

          ${
            hints.bridgeName || hints.hrName
              ? `<div class="muted" style="font-size:12px;margin-bottom:8px;">
                  Last paired BLE:
                  ${hints.bridgeName ? `<strong>${escapeHtml(hints.bridgeName)}</strong> (Bridge)` : ''}
                  ${hints.bridgeName && hints.hrName ? ' · ' : ''}
                  ${hints.hrName ? `<strong>${escapeHtml(hints.hrName)}</strong> (HR)` : ''}
                </div>`
              : ''
          }

          ${
            !btSupported
              ? `<div class="callout callout-danger" style="margin-top:10px;">Web Bluetooth is not supported in this browser (e.g. iOS Safari). Use <strong>WebSocket / QZ (QDomyos-Zwift)</strong> below, Chrome/Edge on your MacBook Air, or click <strong>Use Built-In Bridge Simulator</strong> above to ride right now.</div>`
              : ''
          }

          <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:8px;font-size:12px;">
            <span class="badge ${this.telemetry.bridgeConnected ? 'badge-sage' : ''}" id="sig-bridge-badge">
              Bridge: ${this.telemetry.bridgeConnected ? this.telemetry.bridgeSource.toUpperCase() : this.telemetry.reconnecting ? 'Reconnecting…' : 'Disconnected'}
            </span>
            <span class="badge" id="sig-fw-badge">
              Firmware: ${escapeHtml(this.telemetry.bridgeFirmware || '—')}
            </span>
            <span class="badge ${this.telemetry.hrConnected ? 'badge-sky' : this.telemetry.hrReconnecting ? 'badge-accent' : ''}" id="sig-hr-badge">
              HR: ${this.telemetry.hrConnected ? this.telemetry.hrSource : this.telemetry.hrReconnecting ? 'Reconnecting…' : 'Not paired'}
            </span>
          </div>

          <div class="signal-grid" id="signal-health-grid">
            <div class="signal-box">
              <div class="signal-label"><span>Power</span><span>W</span></div>
              <div class="signal-val" id="sig-power-val">0</div>
              <div class="signal-age" id="sig-power-age">No data</div>
            </div>
            <div class="signal-box">
              <div class="signal-label"><span>Cadence</span><span>RPM</span></div>
              <div class="signal-val" id="sig-cad-val">0</div>
              <div class="signal-age" id="sig-cad-age">No data</div>
            </div>
            <div class="signal-box">
              <div class="signal-label"><span>Resistance</span><span>%</span></div>
              <div class="signal-val" id="sig-res-val">--</div>
              <div class="signal-age" id="sig-res-age">Optional</div>
            </div>
            <div class="signal-box">
              <div class="signal-label"><span>Heart Rate</span><span>BPM</span></div>
              <div class="signal-val" id="sig-hr-val">--</div>
              <div class="signal-age" id="sig-hr-age">Optional</div>
            </div>
          </div>

          <div class="qz-panel">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px;">
              <h3 style="margin:0;">WebSocket / QZ (QDomyos-Zwift) Telemetry</h3>
              <span class="badge ${qzBadgeClass}" id="qz-ws-status-badge">QZ: ${qzState}</span>
            </div>
            <p class="muted" style="margin:0 0 8px;font-size:12px;">
              Stream live JSON frames (watts, cadence, resistance, HR) from QDomyos-Zwift or a local WebSocket relay — works in iPad / iOS Safari without Web Bluetooth.
            </p>
            <div class="btn-row">
              <input id="qz-ws-url-input" class="input mono" style="flex:1;min-width:210px;" placeholder="ws://192.168.1.50:7681 or wss://..." value="${escapeHtml(this.settings.qzWebSocketUrl || this.ble.qzUrl || '')}" />
              <button class="btn ${qzActive ? 'btn-danger' : 'btn-primary'} btn-sm" id="qz-ws-toggle-btn">${qzActive ? 'Disconnect QZ' : 'Connect WebSocket'}</button>
            </div>
            ${(() => {
              const mcWarn = getQzMixedContentWarning(this.settings.qzWebSocketUrl || this.ble.qzUrl || '');
              return `<div id="qz-mixed-content-warn" class="callout callout-danger" style="margin-top:8px;font-size:12px;display:${mcWarn ? 'block' : 'none'};">${mcWarn ? escapeHtml(mcWarn) : ''}</div>`;
            })()}
            <div id="qz-ws-error" class="muted" style="color:#fca5a5;font-size:12px;margin-top:6px;display:${this.ble.qzError ? 'block' : 'none'};">${this.ble.qzError ? escapeHtml(this.ble.qzError) : ''}</div>
          </div>

          ${
            this.ble.simEnabled
              ? `
              <div class="card-subtle" style="margin-top:14px;">
                <div style="font-size:12px;font-weight:700;margin-bottom:8px;">Desk Simulator Controls (500 ms packets, calibrated Peloton resistance curve)</div>
                <div class="range-row" style="margin-bottom:8px;">
                  <span style="width:110px;font-size:12px;">Resistance: <strong class="mono" id="pre-sim-res">${this.ble.simResistancePct}%</strong></span>
                  <input type="range" id="pre-sim-res-slider" min="0" max="90" value="${this.ble.simResistancePct}" />
                </div>
                <div class="range-row">
                  <span style="width:110px;font-size:12px;">Cadence: <strong class="mono" id="pre-sim-cad">${this.ble.simCadenceRpm} rpm</strong></span>
                  <input type="range" id="pre-sim-cad-slider" min="0" max="115" value="${this.ble.simCadenceRpm}" />
                </div>
              </div>
            `
              : ''
          }
        </div>

        <div class="card">
          <h2>2. Ride Setup</h2>

          <div class="field">
            <label for="pre-route-select">Route</label>
            <select id="pre-route-select" class="select">
              ${this.routes
                .map(
                  (r) =>
                    `<option value="${r.id}" ${r.id === this.selectedRouteId ? 'selected' : ''}>${escapeHtml(r.name)} (${formatDistance(r.lengthM, p.units, 1)} ${distUnit(p.units)})</option>`
                )
                .join('')}
            </select>
          </div>

          ${
            !p.kidMode
              ? `
              <div class="field">
                <label for="pre-workout-select">Ride Mode / Structured Workout</label>
                <div class="btn-row" style="flex-wrap:nowrap;">
                  <select id="pre-workout-select" class="select" style="flex:1;">
                    ${this.workouts
                      .map(
                        (w) =>
                          `<option value="${w.id}" ${w.id === this.selectedWorkoutId ? 'selected' : ''}>${escapeHtml(w.name)}</option>`
                      )
                      .join('')}
                  </select>
                  <button type="button" class="btn btn-sm" id="pre-add-stack-btn" ${this.selectedWorkout.steps.length === 0 ? 'disabled' : ''} title="Add selected workout to your class stack">+ Stack</button>
                </div>
              </div>
              <div class="card-subtle" style="margin-bottom:12px;">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
                  <strong style="font-size:13px;">Class Stacking (Warmup → Main → Cooldown)</strong>
                  <span class="muted" style="font-size:11px;">Tap + Stack to chain classes into one continuous ride</span>
                </div>
                <div class="stack-quick-grid">
                  ${this.workouts
                    .filter((w) => w.steps.length > 0)
                    .slice(0, 6)
                    .map(
                      (w) => `
                      <div class="stack-quick-card">
                        <div style="min-width:0;">
                          <div class="stack-quick-name">${escapeHtml(w.name)}</div>
                          <div class="mono muted" style="font-size:11px;">${formatDuration(getWorkoutDurationSec(w))}</div>
                        </div>
                        <button type="button" class="btn btn-sm" data-add-stack="${w.id}">+ Stack</button>
                      </div>
                    `
                    )
                    .join('')}
                </div>
                ${this.renderWorkoutStackBarHtml()}
              </div>
              ${
                this.selectedWorkout.steps.length === 0
                  ? `
                  <div class="field">
                    <label for="pre-free-duration-select">Free Ride Timer (Optional Time Remaining)</label>
                    <select id="pre-free-duration-select" class="select">
                      <option value="0" ${this.freeRideTargetMin === 0 ? 'selected' : ''}>Open Ride (no countdown)</option>
                      <option value="10" ${this.freeRideTargetMin === 10 ? 'selected' : ''}>10 Minutes</option>
                      <option value="15" ${this.freeRideTargetMin === 15 ? 'selected' : ''}>15 Minutes</option>
                      <option value="20" ${this.freeRideTargetMin === 20 ? 'selected' : ''}>20 Minutes</option>
                      <option value="30" ${this.freeRideTargetMin === 30 ? 'selected' : ''}>30 Minutes</option>
                      <option value="45" ${this.freeRideTargetMin === 45 ? 'selected' : ''}>45 Minutes</option>
                      <option value="60" ${this.freeRideTargetMin === 60 ? 'selected' : ''}>60 Minutes</option>
                    </select>
                  </div>
                `
                  : ''
              }
            `
              : `<div class="callout callout-sky"><strong>Kid Mode Active (${escapeHtml(p.name)}):</strong> Zones and shift cues are hidden. Big friendly speed, destination progress bar, and an obvious STOP button are enabled.</div>`
          }

          <div class="card-subtle" style="margin-bottom:12px;display:flex;flex-direction:column;gap:8px;">
            <label style="display:flex;align-items:center;gap:8px;font-size:13px;font-weight:700;cursor:pointer;">
              <input type="checkbox" id="pre-loop-toggle" ${this.effectiveLoopRoute ? 'checked' : ''} />
              Loop Route / Endless Free Ride
            </label>
            <div class="muted" style="font-size:12px;">
              ${
                this.loopRouteOverride === null && shouldDefaultLoopRoute(this.selectedRoute, p.kidMode ? this.workouts[0] : this.selectedWorkout, p)
                  ? 'Auto-enabled because this structured workout is longer than one lap of the route.'
                  : 'Wrap seamlessly at the finish arch instead of auto-ending the ride.'
              }
            </div>
            <label style="display:flex;align-items:center;gap:8px;font-size:13px;font-weight:700;cursor:pointer;margin-top:4px;">
              <input type="checkbox" id="pre-hudonly-toggle" ${this.settings.hudOnlyMode ? 'checked' : ''} />
              Entertainment / HUD-Only Mode
            </label>
            <div class="muted" style="font-size:12px;">
              Pauses 3D WebGL rendering to show a spacious metrics &amp; Power Zone dashboard alongside YouTube or shows (1 Hz recording stays active).
            </div>
            ${
              !p.kidMode
                ? `
                <div style="border-top:1px solid var(--border);padding-top:8px;margin-top:2px;display:flex;flex-wrap:wrap;gap:12px;font-size:12px;">
                  <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;">
                    <input type="checkbox" id="pre-audio-enabled" ${!(this.settings.audioCues?.muted) ? 'checked' : ''} />
                    Audio Cues (3-2-1 &amp; transitions)
                  </label>
                  <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;">
                    <input type="checkbox" id="pre-audio-voice" ${this.settings.audioCues?.voiceEnabled ?? true ? 'checked' : ''} />
                    Voice Step Announcements
                  </label>
                  <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;">
                    <input type="checkbox" id="pre-audio-nudge" ${this.settings.audioCues?.outOfZoneNudge ? 'checked' : ''} />
                    Out-of-Zone Nudge
                  </label>
                </div>
              `
                : ''
            }
          </div>

          <div class="field">
            <label>Hill Difficulty Scale: <strong class="mono" id="pre-diff-val">${this.settings.difficultyPct}%</strong> (50% = gentler hills, 100% = real grade, 150% = extra climb)</label>
            <div class="range-row">
              <input type="range" id="pre-diff-slider" min="50" max="150" step="10" value="${this.settings.difficultyPct}" />
            </div>
          </div>

          <div class="grid-2" style="gap:10px;">
            <div class="field">
              <label for="pre-weather-select">Season / Weather</label>
              <select id="pre-weather-select" class="select">
                <option value="clear" ${this.settings.weather === 'clear' ? 'selected' : ''}>Summer Clear</option>
                <option value="october" ${this.settings.weather === 'october' ? 'selected' : ''}>Golden October</option>
                <option value="snow" ${this.settings.weather === 'snow' ? 'selected' : ''}>Minnesota January Snow</option>
              </select>
            </div>
            <div class="field">
              <label for="pre-time-select">Time of Day</label>
              <select id="pre-time-select" class="select">
                <option value="morning" ${this.settings.timeOfDay === 'morning' ? 'selected' : ''}>Morning</option>
                <option value="midday" ${this.settings.timeOfDay === 'midday' ? 'selected' : ''}>Midday</option>
                <option value="golden" ${this.settings.timeOfDay === 'golden' ? 'selected' : ''}>Golden Hour</option>
                <option value="dusk" ${this.settings.timeOfDay === 'dusk' ? 'selected' : ''}>Dusk</option>
                <option value="night" ${this.settings.timeOfDay === 'night' ? 'selected' : ''}>Night + Street Lamps</option>
              </select>
            </div>
          </div>

          <div class="card-subtle" style="margin-top:6px;">
            <label style="display:flex;align-items:center;gap:8px;font-size:13px;font-weight:700;cursor:pointer;">
              <input type="checkbox" id="pre-ghost-toggle" ${this.ghostConfig.enabled ? 'checked' : ''} />
              Enable 3D Ghost Rider
            </label>
            ${
              this.ghostConfig.enabled
                ? `
                <div style="margin-top:10px;">
                  <div class="field">
                    <label for="pre-ghost-source">Ghost Source</label>
                    <select id="pre-ghost-source" class="select">
                      <option value="last-ride" ${this.ghostConfig.source === 'last-ride' ? 'selected' : ''}>Your Last Ride on Route</option>
                      <option value="pr-ride" ${this.ghostConfig.source === 'pr-ride' ? 'selected' : ''}>PR Ghost (Fastest Ride on Route)</option>
                      <option value="dad-handicap" ${this.ghostConfig.source === 'dad-handicap' ? 'selected' : ''}>Dad's Ghost (with handicap)</option>
                    </select>
                  </div>
                  <div class="field" style="margin-bottom:0;">
                    <label>Ghost Handicap Speed: <strong class="mono" id="pre-ghost-hc-val">${this.ghostConfig.handicapPct}%</strong></label>
                    <input type="range" id="pre-ghost-hc" min="50" max="125" step="5" value="${this.ghostConfig.handicapPct}" />
                  </div>
                </div>
              `
                : ''
            }
          </div>

          <button class="btn btn-primary btn-lg" id="preride-start-btn-2" style="width:100%;margin-top:16px;">
            ${this.settings.hudOnlyMode ? 'Launch HUD-Only Ride →' : 'Launch 3D Ride →'}
          </button>
        </div>
      </div>
    `;
  }

  /* ========================= TAB 3: WEEKLY CHECK-IN ========================= */
  private renderWeeklyTab(): string {
    const p = this.activeProfile;
    const summary = computeWeeklySummary(this.rides, p.id);
    const profileRides = this.rides.filter((r) => r.profileId === p.id);
    const hrZones = buildFrielHrZones(p.lthrBpm);

    const deltaHtml = (val: number, unitStr: string, decimals = 0) => {
      const sign = val > 0 ? '+' : '';
      const cls = val > 0 ? 'up' : val < 0 ? 'down' : 'flat';
      return `<div class="stat-delta ${cls}">${sign}${decimals ? val.toFixed(decimals) : Math.round(val)} ${unitStr} vs last week</div>`;
    };

    const totalHrSec = Object.values(summary.hrZoneSeconds).reduce((a, b) => a + b, 0) || 1;
    const hrBars = hrZones
      .map((z) => {
        const sec = summary.hrZoneSeconds[z.zone] || 0;
        const pct = Math.round((sec / totalHrSec) * 100);
        const bpmRange = z.zone === '1' ? `<${z.maxBpm + 1}` : z.zone === '5c' ? `>${z.minBpm - 1}` : `${z.minBpm}–${z.maxBpm}`;
        return `
          <div class="zone-row">
            <div><strong>Z${z.zone}</strong> ${z.name} <span class="muted mono">(${bpmRange})</span></div>
            <div class="zone-bar-bg"><div class="zone-bar-fill" style="width:${pct}%;background:${z.color};"></div></div>
            <div class="mono" style="text-align:right;">${Math.round(sec / 60)}m (${pct}%)</div>
          </div>
        `;
      })
      .join('');

    const totalPwSec = Object.values(summary.powerZoneSeconds).reduce((a, b) => a + b, 0) || 1;
    const powerZones = p.powerZones && p.powerZones.length > 0 ? p.powerZones : DEFAULT_POWER_ZONES;
    const pwBars = powerZones.map((z) => {
      const sec = summary.powerZoneSeconds[z.zone] || 0;
      const pct = Math.round((sec / totalPwSec) * 100);
      return `
        <div class="zone-row">
          <div><strong>Z${z.zone}</strong> ${z.name}</div>
          <div class="zone-bar-bg"><div class="zone-bar-fill" style="width:${pct}%;background:${z.color};"></div></div>
          <div class="mono" style="text-align:right;">${Math.round(sec / 60)}m (${pct}%)</div>
        </div>
      `;
    }).join('');

    const deltaDist = p.units === 'metric' ? summary.deltaDistanceM / 1000 : summary.deltaDistanceM / 1609.344;
    const prs = computeProfilePrs(this.rides, this.routes, p.id);
    const routePrList = Object.values(prs.routePrs);
    const cal = buildMonthlyCalendar(this.rides, p.id, this.calendarYear, this.calendarMonth);
    const trends = computeWeeklyTrends(this.rides, p, this.trendWeeks);
    const trendTotalRides = trends.reduce((s, wk) => s + wk.rideCount, 0);
    const trendTotalKj = Math.round(trends.reduce((s, wk) => s + wk.totalOutputKj, 0));
    const trendTotalTss = trends.reduce((s, wk) => s + wk.totalTss, 0);
    const selectedDayCell = this.selectedCalendarDate
      ? cal.cells.find((c) => c.dateKey === this.selectedCalendarDate) ?? null
      : null;

    const durationPrCards = STANDARD_PR_DURATIONS_MIN.map((mins) => {
      const entry = prs.durationPrs[mins];
      if (!entry) {
        return `
          <div class="pr-tile empty">
            <div class="pr-tile-lbl">${mins}-Min PR</div>
            <div class="pr-tile-val muted">—</div>
            <div class="pr-tile-sub">Ride ${mins}+ min</div>
          </div>
        `;
      }
      return `
        <button class="pr-tile" data-open-ride="${entry.rideId}" title="Open PR ride (${escapeHtml(entry.routeName)})">
          <div class="pr-tile-lbl">🏆 ${mins}-Min PR</div>
          <div class="pr-tile-val">${Math.round(entry.outputKj)} kJ</div>
          <div class="pr-tile-sub">${entry.avgWatts} W · ${new Date(entry.date).toLocaleDateString()}</div>
        </button>
      `;
    }).join('');

    const calendarCellsHtml = cal.cells
      .map((cell) => {
        const hasRides = cell.rides.length > 0;
        const isSelected = cell.dateKey === this.selectedCalendarDate;
        const intensity = hasRides
          ? cell.totalOutputKj >= 350
            ? 'lvl-3'
            : cell.totalOutputKj >= 150
            ? 'lvl-2'
            : 'lvl-1'
          : '';
        const tooltip = hasRides
          ? `${cell.dateKey}: ${cell.rides.length} ${cell.rides.length === 1 ? 'ride' : 'rides'} · ${formatDuration(cell.totalDurationSec)} · ${Math.round(cell.totalOutputKj)} kJ`
          : cell.dateKey;
        return `
          <button
            class="calendar-cell ${cell.inCurrentMonth ? '' : 'other-month'} ${cell.isToday ? 'today' : ''} ${hasRides ? 'ridden ' + intensity : ''} ${isSelected ? 'selected' : ''}"
            data-cal-date="${cell.dateKey}"
            title="${escapeHtml(tooltip)}"
          >
            <span class="calendar-day-num">${cell.dayOfMonth}</span>
            ${
              hasRides
                ? `<span class="calendar-day-kj">${Math.round(cell.totalOutputKj)} kJ</span>
                   <span class="calendar-day-dur">${Math.round(cell.totalDurationSec / 60)}m</span>`
                : ''
            }
          </button>
        `;
      })
      .join('');

    return `
      <div class="page-header">
        <div>
          <h1>Weekly Check-In — ${escapeHtml(p.name)}</h1>
          <p>Weekly training balance, monthly workout calendar, personal records, and detailed telemetry graphs for every recorded ride.</p>
        </div>
        <div class="btn-row">
          ${profileRides.length === 0 && !this.rideIndexing ? `<button class="btn" id="seed-sample-week-btn">Load Sample Week to Preview</button>` : ''}
        </div>
      </div>

      <div class="grid-4" style="margin-bottom:20px;">
        <div class="stat-tile">
          <div class="stat-tile-label">Rides This Week</div>
          <div class="stat-tile-value">${summary.ridesCount}</div>
          ${deltaHtml(summary.deltaRides, Math.abs(summary.deltaRides) === 1 ? 'ride' : 'rides')}
        </div>
        <div class="stat-tile">
          <div class="stat-tile-label">Active Minutes</div>
          <div class="stat-tile-value">${summary.minutes}m</div>
          ${deltaHtml(summary.deltaMinutes, 'min')}
        </div>
        <div class="stat-tile">
          <div class="stat-tile-label">Distance</div>
          <div class="stat-tile-value">${formatDistance(summary.distanceM, p.units, 1)} ${distUnit(p.units)}</div>
          ${deltaHtml(deltaDist, distUnit(p.units), 1)}
        </div>
        <div class="stat-tile">
          <div class="stat-tile-label">Avg Power</div>
          <div class="stat-tile-value">${summary.avgPowerW} W</div>
          ${deltaHtml(summary.deltaAvgPowerW, 'W')}
        </div>
      </div>

      <div class="card" style="margin-bottom:20px;">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;margin-bottom:12px;">
          <div>
            <h2 style="margin:0;">${this.trendWeeks}-Week Longitudinal Trends</h2>
            <div class="muted" style="margin-top:2px;">
              ${trendTotalRides} ${trendTotalRides === 1 ? 'ride' : 'rides'} · ${trendTotalKj} kJ · ${trendTotalTss} TSS · Current FTP ${p.ftpW} W
            </div>
          </div>
          <div class="btn-row" style="gap:10px;">
            <div class="filter-pills" role="group" aria-label="Trend metric">
              <button class="filter-pill ${this.trendMetric === 'kj' ? 'active' : ''}" data-trend-metric="kj">Output (kJ)</button>
              <button class="filter-pill ${this.trendMetric === 'tss' ? 'active' : ''}" data-trend-metric="tss">Weekly TSS</button>
              <button class="filter-pill ${this.trendMetric === 'ftp' ? 'active' : ''}" data-trend-metric="ftp">FTP (W)</button>
            </div>
            <div class="filter-pills" role="group" aria-label="Trend window">
              <button class="filter-pill ${this.trendWeeks === 8 ? 'active' : ''}" data-trend-weeks="8">8w</button>
              <button class="filter-pill ${this.trendWeeks === 12 ? 'active' : ''}" data-trend-weeks="12">12w</button>
            </div>
          </div>
        </div>
        ${buildLongitudinalTrendSvg(trends, this.trendMetric)}
      </div>

      <div class="card" style="margin-bottom:20px;">
        <div class="calendar-header">
          <div>
            <h2 style="margin:0;">Monthly Workout Calendar</h2>
            <div class="muted" style="margin-top:2px;">
              ${cal.riddenDaysCount} ridden ${cal.riddenDaysCount === 1 ? 'day' : 'days'} · ${cal.totalRides} ${cal.totalRides === 1 ? 'ride' : 'rides'} · ${cal.totalMinutes} min · ${Math.round(cal.totalOutputKj)} kJ
            </div>
          </div>
          <div class="btn-row">
            <button class="btn btn-sm" id="cal-prev-btn" aria-label="Previous month">‹ Prev</button>
            <strong class="mono" style="min-width:136px;text-align:center;">${escapeHtml(cal.monthLabel)}</strong>
            <button class="btn btn-sm" id="cal-next-btn" aria-label="Next month">Next ›</button>
            <button class="btn btn-sm" id="cal-today-btn">Today</button>
          </div>
        </div>
        <div class="calendar-weekdays">
          <span>Mon</span><span>Tue</span><span>Wed</span><span>Thu</span><span>Fri</span><span>Sat</span><span>Sun</span>
        </div>
        <div class="calendar-grid">${calendarCellsHtml}</div>
        ${
          selectedDayCell
            ? `
            <div class="calendar-day-detail">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:8px;">
                <strong>${escapeHtml(selectedDayCell.dateKey)} — ${selectedDayCell.rides.length} ${selectedDayCell.rides.length === 1 ? 'ride' : 'rides'}</strong>
                <span class="mono muted">${formatDuration(selectedDayCell.totalDurationSec)} · ${Math.round(selectedDayCell.totalOutputKj)} kJ · ${formatDistance(selectedDayCell.totalDistanceM, p.units, 2)} ${distUnit(p.units)}</span>
              </div>
              ${
                selectedDayCell.rides.length === 0
                  ? `<div class="muted">Rest day — no rides recorded.</div>`
                  : `<div style="display:flex;flex-direction:column;gap:6px;">
                      ${selectedDayCell.rides
                        .map(
                          (r) => `
                        <button class="calendar-ride-row" data-open-ride="${r.id}">
                          <span><strong>${escapeHtml(r.routeName)}</strong>${r.workoutName ? ` · <span class="badge">${escapeHtml(r.workoutName)}</span>` : ''}</span>
                          <span class="mono">${formatDuration(r.durationSec)} · ${Math.round(getRideOutputKj(r))} kJ · ${r.avgPowerW} W</span>
                        </button>
                      `
                        )
                        .join('')}
                    </div>`
              }
            </div>
          `
            : `<div class="muted" style="margin-top:10px;font-size:12px;">Click or hover any day to inspect daily output and open rides.</div>`
        }
      </div>

      <div class="card" style="margin-bottom:20px;">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:12px;">
          <div>
            <h2 style="margin:0;">Personal Records (PRs)</h2>
            <div class="muted">Peloton-style standard duration best outputs (rolling kJ) &amp; Route PRs.</div>
          </div>
        </div>
        <div class="pr-grid">${durationPrCards}</div>
        ${
          routePrList.length > 0
            ? `
            <h3 style="margin:16px 0 8px;">Route PRs</h3>
            <div style="overflow-x:auto;">
              <table class="data-table">
                <thead>
                  <tr><th>Route</th><th>Best Time</th><th>Highest Output</th></tr>
                </thead>
                <tbody>
                  ${routePrList
                    .map(
                      (rp) => `
                    <tr>
                      <td><strong>${escapeHtml(rp.routeName)}</strong></td>
                      <td class="mono">${
                        rp.bestTimeSec != null && rp.bestTimeRideId
                          ? `<button class="link-btn mono" data-open-ride="${rp.bestTimeRideId}">⏱ ${formatDuration(rp.bestTimeSec)}</button>`
                          : '<span class="muted">Complete route</span>'
                      }</td>
                      <td class="mono">
                        <button class="link-btn mono" data-open-ride="${rp.bestOutputRideId}">⚡ ${Math.round(rp.bestOutputKj)} kJ</button>
                      </td>
                    </tr>
                  `
                    )
                    .join('')}
                </tbody>
              </table>
            </div>
          `
            : ''
        }
      </div>

      <div class="grid-2" style="margin-bottom:20px;">
        <div class="card">
          <h2>Heart Rate Zones (Friel · LTHR ${p.lthrBpm} bpm)</h2>
          <p class="muted" style="margin-bottom:14px;">Time in Friel cycling heart rate bands this week.</p>
          ${hrBars}
        </div>
        <div class="card">
          <h2>Power Zones (7-Zone · FTP ${p.ftpW} W)</h2>
          <p class="muted" style="margin-bottom:14px;">Standard Coggan / Peloton 7-zone training distribution.</p>
          ${pwBars}
        </div>
      </div>

      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:6px;">
          <h2 style="margin:0;">Recorded Rides &amp; FIT / Strava Export</h2>
          <span class="muted" style="font-size:12px;">Click any ride row for telemetry graphs, NP/IF/TSS, or delete.</span>
        </div>
        ${this.rideIndexingNote()}
        ${
          profileRides.length === 0 && this.rideIndexing
            ? ''
            : profileRides.length === 0
            ? `<p class="muted">No recorded rides for ${escapeHtml(p.name)} yet. Complete a ride or click "Load Sample Week to Preview" above.</p>`
            : `
            <div style="overflow-x:auto;">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Route</th>
                    <th>Time</th>
                    <th>Distance</th>
                    <th>Output</th>
                    <th>Avg Power</th>
                    <th>Avg HR</th>
                    <th>Exports</th>
                  </tr>
                </thead>
                <tbody>
                  ${profileRides
                    .map((r) => {
                      const prBadges = getPrBadgesForRide(r.id, prs);
                      const kj = Math.round(getRideOutputKj(r));
                      return `
                    <tr class="clickable-row" data-open-ride="${r.id}" title="Click to inspect telemetry graphs & details">
                      <td class="mono">${new Date(r.startTime).toLocaleDateString()}</td>
                      <td>
                        <strong>${escapeHtml(r.routeName)}</strong>
                        ${r.workoutName ? ` <span class="badge">${escapeHtml(r.workoutName)}</span>` : ''}
                        ${r.workoutAdherencePct != null ? ` <span class="badge ${r.workoutAdherencePct >= 80 ? 'badge-sage' : r.workoutAdherencePct >= 60 ? 'badge-accent' : ''}">${r.workoutAdherencePct}% In-Zone</span>` : ''}
                        ${prBadges.length > 0 ? ` <span class="badge badge-accent">🏆 ${prBadges.length === 1 ? escapeHtml(prBadges[0]) : `${prBadges.length} PRs`}</span>` : ''}
                      </td>
                      <td class="mono">${formatDuration(r.durationSec)}</td>
                      <td class="mono">${formatDistance(r.distanceM, p.units, 2)} ${distUnit(p.units)}</td>
                      <td class="mono" style="color:var(--sky);font-weight:700;">${kj} kJ</td>
                      <td class="mono">${r.avgPowerW} W</td>
                      <td class="mono">${r.avgHrBpm != null ? `${r.avgHrBpm} bpm` : '—'}</td>
                      <td>
                        <div class="btn-row">
                          <button class="btn btn-sm btn-primary" data-export-fit="${r.id}">.FIT</button>
                          <button class="btn btn-sm" data-export-gpx="${r.id}">.GPX</button>
                          <button class="btn btn-sm" data-export-strava="${r.id}">Strava</button>
                          <button class="btn btn-sm" data-export-intervals="${r.id}">Intervals</button>
                        </div>
                      </td>
                    </tr>
                  `;
                    })
                    .join('')}
                </tbody>
              </table>
            </div>
          `
        }
      </div>
    `;
  }

  private rideIndexingNote(): string {
    return this.rideIndexing
      ? '<p class="muted">Still reading your earlier rides. Totals and the full list are complete in a moment.</p>'
      : '';
  }

  /* ========================= TAB 4: WORKOUTS & RESISTANCE MAP ========================= */
  private renderWorkoutsTab(): string {
    const p = this.activeProfile;
    const resCells = this.resistanceMap.getTable();
    const filteredWorkouts = filterWorkouts(this.workouts, {
      category: this.workoutCategoryFilter,
      duration: this.workoutDurationFilter,
      search: this.workoutSearchQuery,
    });

    const categoryPills: Array<{ id: string; label: string }> = [
      { id: 'all', label: `All (${this.workouts.length})` },
      { id: 'pze', label: 'PZ Endurance' },
      { id: 'pz', label: 'Power Zone' },
      { id: 'pz-max', label: 'PZ Max' },
      { id: 'hiit', label: 'Tabata / HIIT' },
      { id: 'climb', label: 'Climb' },
      { id: 'low-impact', label: 'Low Impact' },
      { id: 'warmup-cooldown', label: 'Warmup / Cooldown' },
      { id: 'ftp-test', label: 'FTP Test' },
      { id: 'custom', label: 'Custom / Imported' },
    ];

    const durationPills: Array<{ id: WorkoutDurationFilter; label: string }> = [
      { id: 'all', label: 'Any Length' },
      { id: '15', label: '≤15m' },
      { id: '20', label: '20m' },
      { id: '30', label: '30m' },
      { id: '45', label: '45m' },
      { id: '60', label: '60m+' },
    ];

    const workoutCardsHtml =
      filteredWorkouts.length === 0
        ? `<div class="card-subtle" style="grid-column:1/-1;"><span class="muted">No workouts match these filters. Try switching category or duration back to All.</span></div>`
        : filteredWorkouts
            .map((w) => {
              const dur = getWorkoutDurationSec(w);
              const isSelected = w.id === this.selectedWorkoutId;
              const isBuiltin = HomeRoadsApp.BUILTIN_WORKOUT_IDS.has(w.id);
              const catLabel = WORKOUT_CATEGORY_LABELS[w.category] || w.category;
              return `
                <div class="workout-card ${isSelected ? 'selected' : ''}">
                  <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
                    <div>
                      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                        <strong>${escapeHtml(w.name)}</strong>
                      </div>
                      <div class="btn-row" style="margin-top:4px;gap:5px;">
                        <span class="badge">${dur > 0 ? formatDuration(dur) : 'Open'}</span>
                        <span class="badge ${w.category === 'ftp-test' ? 'badge-accent' : w.category === 'pze' ? 'badge-sky' : w.category === 'pz-max' || w.category === 'hiit' ? 'badge-danger' : ''}">${escapeHtml(catLabel)}</span>
                        ${!isBuiltin ? '<span class="badge badge-sage">Custom</span>' : ''}
                      </div>
                    </div>
                  </div>
                  ${buildWorkoutProfileSvg(w.steps, p.ftpW, p.powerZones)}
                  <div class="muted" style="font-size:12px;">${escapeHtml(w.description)}</div>
                  <div class="btn-row" style="margin-top:auto;">
                    <button class="btn btn-sm ${isSelected ? 'btn-primary' : 'btn-sage'}" data-pick-workout="${w.id}">
                      ${isSelected ? 'Selected' : 'Select & Ride'}
                    </button>
                    ${
                      w.steps.length > 0
                        ? `<button class="btn btn-sm" data-add-stack="${w.id}" title="Add to Class Stack">+ Stack</button>
                           <button class="btn btn-sm" data-edit-workout="${w.id}">${isBuiltin ? 'Customize' : 'Edit'}</button>`
                        : ''
                    }
                    ${
                      !isBuiltin
                        ? `<button class="btn btn-sm btn-danger" data-delete-workout="${w.id}">Delete</button>`
                        : ''
                    }
                  </div>
                </div>
              `;
            })
            .join('');

    const builderTotalSec = this.builderSteps.reduce((s, st) => s + Math.max(0, st.durationSec), 0);
    const builderRowsHtml = this.builderSteps
      .map((st, idx) => {
        const zone = getPowerZone(st.targetFtpPct * p.ftpW, p.ftpW, p.powerZones);
        const mins = Math.floor(st.durationSec / 60);
        const secs = st.durationSec % 60;
        const pctVal = Math.round(st.targetFtpPct * 100);
        const wattsVal = Math.round(st.targetFtpPct * p.ftpW);
        return `
          <div class="builder-step-row" style="border-left-color:${zone.color};" data-step-row="${idx}">
            <input class="input" data-step-field="label" data-step-idx="${idx}" value="${escapeHtml(st.label)}" placeholder="Step name" aria-label="Step ${idx + 1} name" />
            <div class="builder-mini-group" title="Duration (min : sec)">
              <input class="input mono" type="number" min="0" max="180" style="width:52px;" data-step-field="min" data-step-idx="${idx}" value="${mins}" aria-label="Step ${idx + 1} minutes" />
              <span>m</span>
              <input class="input mono" type="number" min="0" max="59" style="width:48px;" data-step-field="sec" data-step-idx="${idx}" value="${secs}" aria-label="Step ${idx + 1} seconds" />
              <span>s</span>
            </div>
            <div class="builder-mini-group" title="Target power (${this.builderTargetMode === 'watts' ? 'Watts' : '% FTP'}) · Z${zone.zone}">
              <input class="input mono" type="number" min="${this.builderTargetMode === 'watts' ? 30 : 25}" max="${this.builderTargetMode === 'watts' ? 1200 : 250}" style="width:64px;" data-step-field="target" data-step-idx="${idx}" value="${this.builderTargetMode === 'watts' ? wattsVal : pctVal}" aria-label="Step ${idx + 1} target" />
              <span class="mono" data-step-zone-hint style="color:${zone.color};font-weight:700;">${this.builderTargetMode === 'watts' ? `W (Z${zone.zone})` : `% (${wattsVal}W)`}</span>
            </div>
            <div class="builder-mini-group" title="Optional target cadence (RPM)">
              <input class="input mono" type="number" min="40" max="140" placeholder="rpm" style="width:60px;" data-step-field="cadence" data-step-idx="${idx}" value="${st.cadenceTarget ?? ''}" aria-label="Step ${idx + 1} cadence" />
            </div>
            <div class="btn-row" style="gap:4px;justify-content:flex-end;">
              <button class="btn btn-sm" data-step-up="${idx}" ${idx === 0 ? 'disabled' : ''} title="Move step up">↑</button>
              <button class="btn btn-sm" data-step-down="${idx}" ${idx === this.builderSteps.length - 1 ? 'disabled' : ''} title="Move step down">↓</button>
              <button class="btn btn-sm" data-step-dup="${idx}" title="Duplicate step">⧉</button>
              <button class="btn btn-sm btn-danger" data-step-del="${idx}" ${this.builderSteps.length <= 1 ? 'disabled' : ''} title="Remove step">✕</button>
            </div>
          </div>
        `;
      })
      .join('');

    const activeEnrollment = this.getActiveProgramEnrollment(p.id);
    const activeProgObj = activeEnrollment ? getPzProgramById(activeEnrollment.programId) : null;
    const activeProgSummary =
      activeEnrollment && activeProgObj
        ? computeProgramProgress(activeProgObj, activeEnrollment)
        : null;

    const subViewBar = `
      <div class="program-subnav" role="tablist" aria-label="Workouts section">
        <button type="button" role="tab" aria-selected="${this.workoutsView === 'library' ? 'true' : 'false'}" class="program-subnav-btn ${this.workoutsView === 'library' ? 'active' : ''}" data-workouts-view="library">
          Workout Library (${this.workouts.length})
        </button>
        <button type="button" role="tab" aria-selected="${this.workoutsView === 'programs' ? 'true' : 'false'}" class="program-subnav-btn ${this.workoutsView === 'programs' ? 'active' : ''}" data-workouts-view="programs">
          4-Week Power Zone Programs
          ${
            activeProgSummary
              ? `<span class="badge badge-sage mono" style="margin-left:6px;">${activeProgSummary.completedCount}/${activeProgSummary.totalCount}</span>`
              : `<span class="badge badge-accent" style="margin-left:6px;">2 Plans</span>`
          }
        </button>
      </div>
    `;

    if (this.workoutsView === 'programs') {
      return `
        <div class="page-header">
          <div>
            <h1>4-Week Power Zone Training Programs</h1>
            <p>Structured Peloton-style Power Zone progressions built directly from your workout library, with one-tap Warmup → Main → Cooldown class stacks and FTP progression tracking.</p>
          </div>
          <div class="btn-row">
            <button type="button" class="btn program-touch-btn" data-workouts-view="library">← Back to Workout Library</button>
          </div>
        </div>
        ${subViewBar}
        ${this.renderProgramsViewHtml()}
      `;
    }

    return `
      <div class="page-header">
        <div>
          <h1>Workouts, Programs, Visual Builder &amp; Resistance Map</h1>
          <p>Peloton-style 4-week Power Zone programs, structured workout library with 7-zone SVG profiles, .zwo/.mrc/.erg file import, and a visual step builder.</p>
        </div>
        <div class="btn-row">
          <label class="btn btn-primary program-touch-btn" style="cursor:pointer;">
            + Import .zwo / .mrc / .erg / .json
            <input type="file" id="workout-file-input" accept=".zwo,.mrc,.erg,.json" style="display:none;" />
          </label>
        </div>
      </div>

      ${subViewBar}
      ${this.renderProgramUpNextBannerHtml('workouts')}

      <div class="card" style="margin-bottom:20px;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:12px;">
          <h2 style="margin:0;">Structured Workout Library (${filteredWorkouts.length} shown)</h2>
          <input id="workout-search-input" class="input" style="max-width:260px;" placeholder="Search workouts…" value="${escapeHtml(this.workoutSearchQuery)}" />
        </div>

        <div class="filter-bar" style="margin-bottom:10px;">
          <div class="filter-pills">
            ${categoryPills
              .map(
                (c) =>
                  `<button class="filter-pill ${this.workoutCategoryFilter === c.id ? 'active' : ''}" data-wk-cat="${c.id}">${escapeHtml(c.label)}</button>`
              )
              .join('')}
          </div>
        </div>
        <div class="filter-bar" style="margin-bottom:14px;">
          <span class="muted" style="font-size:12px;font-weight:700;">Duration:</span>
          <div class="filter-pills">
            ${durationPills
              .map(
                (d) =>
                  `<button class="filter-pill ${this.workoutDurationFilter === d.id ? 'active' : ''}" data-wk-dur="${d.id}">${escapeHtml(d.label)}</button>`
              )
              .join('')}
          </div>
        </div>

        <div class="workout-grid">${workoutCardsHtml}</div>
        ${this.renderWorkoutStackBarHtml()}
      </div>

      <div class="split-layout">
        <div class="card" id="visual-builder-card">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px;">
            <div>
              <h2 style="margin:0;">${this.builderWorkoutId ? 'Edit Custom Workout' : 'Visual Workout Step Builder'}</h2>
              <div class="muted" id="builder-total-summary" style="font-size:12px;">Total: <strong class="mono">${formatDuration(builderTotalSec)}</strong> · ${this.builderSteps.length} steps · FTP ${p.ftpW} W</div>
            </div>
            <div class="btn-row">
              <button class="btn btn-sm ${this.builderTargetMode === 'pct' ? 'btn-primary' : ''}" id="builder-mode-pct">% FTP</button>
              <button class="btn btn-sm ${this.builderTargetMode === 'watts' ? 'btn-primary' : ''}" id="builder-mode-watts">Watts</button>
              ${this.builderWorkoutId ? `<button class="btn btn-sm" id="builder-cancel-edit">New Workout</button>` : ''}
            </div>
          </div>

          <div id="builder-profile-preview" style="margin-bottom:12px;">
            ${buildWorkoutProfileSvg(this.builderSteps, p.ftpW, p.powerZones)}
          </div>

          <div class="grid-2" style="gap:10px;">
            <div class="field" style="margin-bottom:8px;">
              <label for="builder-wk-name">Workout Name</label>
              <input id="builder-wk-name" class="input" placeholder="e.g. 30m Custom Tempo Ladder" value="${escapeHtml(this.builderName)}" />
            </div>
            <div class="field" style="margin-bottom:8px;">
              <label for="builder-wk-cat">Category</label>
              <select id="builder-wk-cat" class="select">
                ${(['custom', 'pze', 'pz', 'pz-max', 'hiit', 'climb', 'low-impact', 'warmup-cooldown'] as WorkoutCategory[])
                  .map(
                    (c) =>
                      `<option value="${c}" ${this.builderCategory === c ? 'selected' : ''}>${escapeHtml(WORKOUT_CATEGORY_LABELS[c])}</option>`
                  )
                  .join('')}
              </select>
            </div>
          </div>
          <div class="field" style="margin-bottom:8px;">
            <label for="builder-wk-desc">Description</label>
            <input id="builder-wk-desc" class="input" placeholder="Optional workout summary" value="${escapeHtml(this.builderDescription)}" />
          </div>

          <div class="builder-step-list">${builderRowsHtml}</div>

          <div class="btn-row" style="justify-content:space-between;margin-top:10px;">
            <div class="btn-row">
              <button class="btn btn-sm" id="builder-add-step">+ Add Step</button>
              <button class="btn btn-sm" id="builder-add-pair">+ Add Work/Rest Pair</button>
              <button class="btn btn-sm" id="builder-toggle-json">${this.showRawJsonEditor ? 'Hide JSON' : 'JSON Import/Export'}</button>
            </div>
            <button class="btn btn-primary" id="save-builder-wk-btn">${this.builderWorkoutId ? 'Update Workout' : 'Save Workout'}</button>
          </div>

          ${
            this.showRawJsonEditor
              ? `
              <div class="card-subtle" style="margin-top:14px;">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
                  <strong>Optional Raw JSON (Steps)</strong>
                  <button class="btn btn-sm" id="builder-export-json">Export .json</button>
                </div>
                <textarea id="custom-wk-json" class="textarea mono" rows="5">${escapeHtml(JSON.stringify(this.builderSteps, null, 2))}</textarea>
                <div class="btn-row" style="margin-top:8px;">
                  <button class="btn btn-sm" id="builder-load-json">Load JSON into Visual Builder</button>
                </div>
              </div>
            `
              : ''
          }
        </div>

        <div class="card">
          <h2>Learned Resistance → Watts Table</h2>
          <p class="muted">Logged automatically at 1 Hz during your rides (${this.resistanceMap.totalSamples} samples collected). Used to give personalized shift advice like <em>"About 60% at 85 rpm gives ~180 W"</em>.</p>

          ${
            resCells.length === 0
              ? `<div class="callout callout-sky" style="margin-top:12px;">No resistance samples recorded yet. Complete a ride with the ESP32 bridge, QZ WebSocket, or simulator and your personal Peloton calibration table will appear here automatically.</div>`
              : `
              <table class="data-table" style="margin-top:10px;">
                <thead>
                  <tr><th>Resistance</th><th>Cadence</th><th>Avg Watts</th><th>Samples</th></tr>
                </thead>
                <tbody>
                  ${resCells
                    .slice(0, 20)
                    .map(
                      (c) => `
                    <tr>
                      <td class="mono">${c.resBucket}%</td>
                      <td class="mono">${c.cadenceBucket} rpm</td>
                      <td class="mono" style="color:var(--accent);font-weight:700;">${c.avgPowerW} W</td>
                      <td class="mono muted">${c.count}</td>
                    </tr>
                  `
                    )
                    .join('')}
                </tbody>
              </table>
            `
          }

          <div class="card-subtle" style="margin-top:16px;">
            <h3>Active Physics Model (${escapeHtml(p.name)})</h3>
            <div class="muted" style="margin-top:4px;">
              Total mass: <strong class="mono">${p.riderMassKg + p.bikeMassKg} kg</strong> · CdA: <strong class="mono">${CDA_PRESET_VALUES[p.cdaPreset].cda} m²</strong> · Crr: <strong class="mono">${p.crr}</strong> · η: <strong class="mono">0.975</strong>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  /* ========================= TAB 5: PROFILES, KID FUN & SYNC ========================= */
  private renderProfilesTab(): string {
    const p = this.activeProfile;
    const profileRides = this.rides.filter((r) => r.profileId === p.id);
    const streak = computeStreakDays(profileRides);
    const totalMiles = formatDistance(
      profileRides.reduce((s, r) => s + r.distanceM, 0),
      p.units,
      1
    );
    const localStrava = this.settings.stravaLocalOAuth;
    const hasLocalStrava = Boolean(
      localStrava?.clientId && localStrava?.clientSecret && localStrava?.refreshToken
    );
    const intervals = this.settings.intervalsIcu;
    const hasIntervals = Boolean(intervals?.apiKey);

    const badgeCards = BADGE_DEFINITIONS.map((b) => {
      const unlocked = b.check(profileRides, p);
      return `
        <div class="achievement-card ${unlocked ? '' : 'locked'}">
          <div class="achievement-icon">${b.icon}</div>
          <div style="font-weight:700;font-size:14px;">${escapeHtml(b.title)}</div>
          <div class="muted" style="font-size:12px;">${escapeHtml(b.description)}</div>
          <div style="margin-top:auto;">
            <span class="badge ${unlocked ? 'badge-sage' : ''}">${unlocked ? 'Unlocked' : 'Locked'}</span>
          </div>
        </div>
      `;
    }).join('');

    return `
      <div class="page-header">
        <div>
          <h1>Profiles, Kid Mode, Backup &amp; Sync Settings</h1>
          <p>Profiles are local-only (no accounts, no cloud). Tune rider weight, bike mass, FTP, LTHR, Kid Mode, local data backup, and Strava / Intervals.icu sync.</p>
        </div>
        <button class="btn" id="add-profile-btn">+ Add Family Profile</button>
      </div>

      <div class="grid-2" style="margin-bottom:20px;">
        <div class="card">
          <h2>Edit Profile: ${escapeHtml(p.name)}</h2>
          <div class="grid-2" style="gap:10px;">
            <div class="field">
              <label for="prof-name">Name</label>
              <input id="prof-name" class="input" value="${escapeHtml(p.name)}" />
            </div>
            <div class="field">
              <label for="prof-units">Units</label>
              <select id="prof-units" class="select">
                <option value="imperial" ${p.units === 'imperial' ? 'selected' : ''}>Imperial (mph / mi / ft)</option>
                <option value="metric" ${p.units === 'metric' ? 'selected' : ''}>Metric (km/h / km / m)</option>
              </select>
            </div>
            <div class="field">
              <label for="prof-rider-kg">Rider Mass (kg)</label>
              <input id="prof-rider-kg" type="number" step="0.5" class="input mono" value="${p.riderMassKg}" />
            </div>
            <div class="field">
              <label for="prof-bike-kg">Bike Mass (kg)</label>
              <input id="prof-bike-kg" type="number" step="0.5" class="input mono" value="${p.bikeMassKg}" />
            </div>
            <div class="field">
              <label for="prof-ftp">FTP (Watts)</label>
              <input id="prof-ftp" type="number" class="input mono" value="${p.ftpW}" />
            </div>
            <div class="field">
              <label for="prof-lthr">LTHR (BPM · Friel Zones)</label>
              <input id="prof-lthr" type="number" class="input mono" value="${p.lthrBpm}" />
            </div>
          </div>

          <div class="field">
            <label for="prof-cda">Aero CdA Preset</label>
            <select id="prof-cda" class="select">
              ${(Object.keys(CDA_PRESET_VALUES) as CdAPreset[])
                .map(
                  (k) =>
                    `<option value="${k}" ${p.cdaPreset === k ? 'selected' : ''}>${CDA_PRESET_VALUES[k].label}</option>`
                )
                .join('')}
            </select>
          </div>

          <label style="display:flex;align-items:center;gap:8px;font-size:13px;font-weight:600;margin:10px 0 8px;cursor:pointer;">
            <input type="checkbox" id="prof-kid-mode" ${p.kidMode ? 'checked' : ''} />
            Kid Mode (hide zones &amp; cues, big friendly speed, fun destination bar, obvious STOP button)
          </label>

          <label style="display:flex;align-items:center;gap:8px;font-size:13px;margin:0 0 14px 22px;cursor:pointer;${p.kidMode ? '' : 'opacity:0.55;'}">
            <input type="checkbox" id="prof-parent-start" ${p.requireParentStart ? 'checked' : ''} />
            Require parent confirmation before starting a ride (Parent Gate)
          </label>

          <div class="btn-row" style="justify-content:space-between;">
            <button class="btn btn-primary" id="save-profile-btn">Save Profile</button>
            <button class="btn btn-danger btn-sm" id="delete-profile-btn" ${this.profiles.length <= 1 ? 'disabled title="Keep at least one profile"' : ''}>Delete Profile</button>
          </div>

          <div class="card-subtle" style="margin-top:16px;">
            <h3>Full JSON Backup &amp; Restore (IndexedDB)</h3>
            <p class="muted" style="margin:4px 0 8px;font-size:12px;">
              Export all ${this.profiles.length} profiles, ${this.routes.length} routes, ${this.rides.length} rides, ${this.workouts.length} workouts, and ${this.resistanceMap.totalSamples} resistance samples so clearing browser storage never wipes your history.
              <strong>API tokens &amp; keys are stripped by default</strong> so backups are safe to store or share.
            </p>
            <label style="display:flex;align-items:center;gap:8px;font-size:12px;margin-bottom:10px;cursor:pointer;">
              <input type="checkbox" id="backup-include-creds" />
              Include API credentials (Strava / Intervals.icu tokens &amp; keys — keep exported file private)
            </label>
            <div class="btn-row" style="margin-bottom:8px;">
              <button class="btn btn-sm btn-primary" id="export-backup-btn">Export Full Backup (.json)</button>
              <select id="backup-restore-mode" class="select" style="width:auto;padding:5px 9px;font-size:12px;">
                <option value="merge">Restore Mode: Merge</option>
                <option value="replace">Restore Mode: Replace All</option>
              </select>
              <label class="btn btn-sm" style="cursor:pointer;">
                Import Backup (.json)
                <input type="file" id="import-backup-input" accept=".json" style="display:none;" />
              </label>
            </div>
          </div>
        </div>

        <div class="card">
          <h2>Garmin, Strava &amp; Intervals.icu Sync</h2>
          <div class="callout callout-sage" style="margin-top:8px;">
            <strong>Garmin Watch = System of Record:</strong> Record with your Forerunner 955 in Bike Indoor mode for Garmin Connect. Home Roads keeps its own 1 Hz binary <code>.fit</code> file with the virtual GPS route — import manually to Garmin Connect anytime.
          </div>

          <label style="display:flex;align-items:flex-start;gap:9px;font-size:13px;margin:12px 0;cursor:pointer;">
            <input type="checkbox" id="setting-garmin-strava" ${this.settings.garminStravaAutoSync ? 'checked' : ''} style="margin-top:3px;" />
            <span><strong>Double-Recording Guard:</strong> My Garmin Connect already auto-syncs to Strava (warn before uploading from Home Roads to avoid duplicates).</span>
          </label>

          ${this.renderStravaSyncHtml()}

          <div class="card-subtle" style="margin:12px 0;">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;">
              <h3 style="margin:0;">Strava Local Auto-Refresh (Advanced / Non-CORS Only)</h3>
              <span class="badge ${hasLocalStrava ? 'badge-sage' : ''}">${hasLocalStrava ? 'Configured' : 'Optional'}</span>
            </div>
            <p class="muted" id="strava-local-oauth-note" style="margin:0 0 8px;font-size:12px;">
              ${this.stravaLocalOAuthNoteHtml()}
            </p>
            <div class="grid-2" style="gap:8px;">
              <div class="field" style="margin-bottom:6px;">
                <label for="strava-local-client-id">Client ID</label>
                <input id="strava-local-client-id" class="input mono" placeholder="e.g. 123456" value="${escapeHtml(localStrava?.clientId || '')}" autocomplete="off" />
              </div>
              <div class="field" style="margin-bottom:6px;">
                <label for="strava-local-client-secret">Client Secret</label>
                <input id="strava-local-client-secret" type="password" class="input mono" placeholder="${localStrava?.clientSecret ? 'Saved — leave blank to keep' : 'Paste Client Secret'}" value="" autocomplete="off" />
              </div>
            </div>
            <div class="field" style="margin-bottom:6px;">
              <label for="strava-local-refresh-token">Refresh Token</label>
              <input id="strava-local-refresh-token" type="password" class="input mono" placeholder="${localStrava?.refreshToken ? 'Saved — leave blank to keep' : 'Paste Refresh Token (activity:write)'}" value="" autocomplete="off" />
            </div>
            ${
              hasLocalStrava
                ? `<div class="btn-row" style="justify-content:space-between;margin-top:6px;">
                    <span class="muted" style="font-size:11px;">${localStrava?.expiresAt ? `Cached access token expires ${new Date(localStrava.expiresAt * 1000).toLocaleTimeString()}` : 'Will refresh automatically on next upload.'}</span>
                    <button class="btn btn-sm" id="clear-strava-local-oauth-btn">Clear Local OAuth</button>
                  </div>`
                : ''
            }
          </div>

          <div class="card-subtle" style="margin:12px 0;">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;">
              <h3 style="margin:0;">Intervals.icu Direct .FIT Upload</h3>
              <span class="badge ${hasIntervals ? 'badge-sage' : ''}">${hasIntervals ? 'Configured' : 'Optional'}</span>
            </div>
            <p class="muted" style="margin:0 0 8px;font-size:12px;">
              Upload rides directly to Intervals.icu using your Developer API Key (Settings → Developer Settings) and Athlete ID (e.g. <code>i12345</code> or <code>0</code> for yourself).
            </p>
            <div class="grid-2" style="gap:8px;">
              <div class="field" style="margin-bottom:6px;">
                <label for="intervals-athlete-id">Athlete ID</label>
                <input id="intervals-athlete-id" class="input mono" placeholder="0 or i12345" value="${escapeHtml(intervals?.athleteId || '0')}" autocomplete="off" />
              </div>
              <div class="field" style="margin-bottom:6px;">
                <label for="intervals-api-key">API Key</label>
                <input id="intervals-api-key" type="password" class="input mono" placeholder="${intervals?.apiKey ? 'Saved — leave blank to keep' : 'Paste Intervals.icu API key'}" value="" autocomplete="off" />
              </div>
            </div>
            ${
              hasIntervals
                ? `<div class="btn-row" style="margin-top:4px;"><button class="btn btn-sm" id="clear-intervals-btn">Clear Intervals.icu Key</button></div>`
                : ''
            }
          </div>

          <button class="btn btn-sm btn-primary" id="save-sync-settings-btn">Save Sync Settings</button>
        </div>
      </div>

      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;margin-bottom:14px;">
          <div>
            <h2>Badges &amp; Riding Streak — ${escapeHtml(p.name)}</h2>
            <div class="muted">Fun milestones for kids and family rides across your home roads.</div>
            ${this.rideIndexingNote()}
          </div>
          <div class="btn-row">
            <span class="badge badge-accent" style="font-size:13px;padding:6px 12px;">🔥 ${streak}-day streak</span>
            <span class="badge badge-sky" style="font-size:13px;padding:6px 12px;">🚲 ${totalMiles} ${distUnit(p.units)} total</span>
          </div>
        </div>
        <div class="badge-grid">${badgeCards}</div>
      </div>
    `;
  }

  /* ========================= EVENT WIRING ========================= */
  private wireTabEvents(): void {
    const shell = this.root.querySelector('#app-shell')!;

    if (this.activeTab === 'routes') {
      shell.querySelector('#toggle-import-btn')?.addEventListener('click', () => {
        this.showImportDrawer = !this.showImportDrawer;
        this.render();
      });

      shell.querySelector('#hero-ride-btn')?.addEventListener('click', () => {
        void this.launchRide();
      });

      shell.querySelector('#bake-live-btn')?.addEventListener('click', () => {
        this.bakeInBackground(this.selectedRoute, 'live-osm');
      });

      shell.querySelector('#pmtiles-file-input')?.addEventListener('change', (e) => {
        const file = (e.target as HTMLInputElement).files?.[0];
        if (file) this.bakeInBackground(this.selectedRoute, 'pmtiles', file);
      });

      shell.querySelector('#preview-selected-btn')?.addEventListener('click', async () => {
        const route = this.selectedRoute;
        await this.openWorld(`preview:${route.id}`, route, () => null, (bake) =>
          this.rideController.startPreviewFlyThrough(route, bake, this.settings)
        );
      });

      shell.querySelectorAll('[data-select-route]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.selectedRouteId = (btn as HTMLElement).dataset.selectRoute!;
          this.render();
        });
      });

      shell.querySelectorAll('[data-quick-ride]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.selectedRouteId = (btn as HTMLElement).dataset.quickRide!;
          void this.launchRide();
        });
      });

      shell.querySelectorAll('[data-preview-route]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const id = (btn as HTMLElement).dataset.previewRoute!;
          const route = this.routes.find((r) => r.id === id);
          if (!route) return;
          this.selectedRouteId = id;
          await this.openWorld(`preview:${route.id}`, route, () => null, (bake) =>
            this.rideController.startPreviewFlyThrough(route, bake, this.settings)
          );
        });
      });

      shell.querySelector('#route-search-input')?.addEventListener('input', (e) => {
        const input = e.target as HTMLInputElement;
        const pos = input.selectionStart ?? input.value.length;
        this.routeSearchQuery = input.value;
        this.render();
        const next = this.root.querySelector('#route-search-input') as HTMLInputElement | null;
        if (next) {
          next.focus();
          next.setSelectionRange(pos, pos);
        }
      });

      shell.querySelectorAll('[data-route-filter]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.routeFilter = (btn as HTMLElement).dataset.routeFilter as RouteFilterKind;
          this.render();
        });
      });

      shell.querySelectorAll('[data-toggle-fav-route]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          void this.toggleFavoriteRoute((btn as HTMLElement).dataset.toggleFavRoute!);
        });
      });

      shell.querySelectorAll('[data-delete-route]').forEach((btn) => {
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          const id = (btn as HTMLElement).dataset.deleteRoute!;
          const route = this.routes.find((r) => r.id === id);
          if (!route) return;
          const ok = window.confirm(
            `Delete custom route "${route.name}"? Its cached 3D world will also be removed from this device.`
          );
          if (!ok) return;
          try {
            await localStore.deleteRoute(id);
            await localStore.deleteBake(id).catch(() => {});
            this.routes = this.routes.filter((r) => r.id !== id);
            this.bakes.delete(id);
            if (this.selectedRouteId === id && this.routes[0]) {
              this.selectedRouteId = this.routes[0].id;
            }
            this.toast(`Deleted route "${route.name}".`);
            this.render();
          } catch (err) {
            this.toast(`Could not delete route: ${(err as Error).message}`);
          }
        });
      });

      // Import GPX / FIT & Interactive Map Drawer
      if (this.showImportDrawer) {
        const dz = shell.querySelector('#route-dropzone') as HTMLElement | null;
        const fi = shell.querySelector('#route-file-input') as HTMLInputElement | null;
        const handleFile = async (file: File) => {
          try {
            let route: Route;
            if (file.name.toLowerCase().endsWith('.fit')) {
              const buf = new Uint8Array(await file.arrayBuffer());
              route = parseFitToRoute(buf, file.name);
            } else {
              const text = await file.text();
              route = parseGpxToRoute(text, file.name.replace(/\.gpx$/i, ''));
            }
            await localStore.saveRoute(route);
            this.routes.unshift(route);
            this.selectedRouteId = route.id;
            this.showImportDrawer = false;
            this.toast(`Imported "${route.name}" (${route.points.length} resampled points)`);
            this.render();
            this.bakeInBackground(route, 'curated-offline');
          } catch (err) {
            this.toast(`Import failed: ${(err as Error).message}`);
          }
        };

        dz?.addEventListener('click', () => fi?.click());
        dz?.addEventListener('dragover', (e) => {
          e.preventDefault();
          dz.classList.add('dragover');
        });
        dz?.addEventListener('dragleave', () => dz.classList.remove('dragover'));
        dz?.addEventListener('drop', (e) => {
          e.preventDefault();
          dz.classList.remove('dragover');
          const file = e.dataTransfer?.files?.[0];
          if (file) void handleFile(file);
        });
        fi?.addEventListener('change', () => {
          const file = fi.files?.[0];
          if (file) void handleFile(file);
        });

        const canvas = shell.querySelector('#map-drawer-canvas') as HTMLCanvasElement | null;
        if (canvas) {
          this.mapDrawer = new MapRouteDrawer(canvas, MAP_REGIONS[0], (stats) => {
            const st = shell.querySelector('#drawer-stats');
            if (st) {
              const snapTag = stats.snapping
                ? ' · snapping…'
                : stats.lastSnapFallback
                ? ' · straight line (offline)'
                : '';
              st.textContent = `${stats.anchorCount} pts · ${formatDistance(stats.distM, this.activeProfile.units, 2)} ${distUnit(this.activeProfile.units)} · z${stats.zoom}${snapTag}`;
            }
          });

          shell.querySelector('#drawer-region-select')?.addEventListener('change', (e) => {
            const idx = Number((e.target as HTMLSelectElement).value);
            this.mapDrawer?.setRegion(MAP_REGIONS[idx] || MAP_REGIONS[0]);
          });
          shell.querySelector('#drawer-zoom-in')?.addEventListener('click', () => this.mapDrawer?.zoomIn());
          shell.querySelector('#drawer-zoom-out')?.addEventListener('click', () => this.mapDrawer?.zoomOut());
          shell.querySelector('#drawer-pan-n')?.addEventListener('click', () => this.mapDrawer?.panByPixels(0, -90));
          shell.querySelector('#drawer-pan-s')?.addEventListener('click', () => this.mapDrawer?.panByPixels(0, 90));
          shell.querySelector('#drawer-pan-w')?.addEventListener('click', () => this.mapDrawer?.panByPixels(-90, 0));
          shell.querySelector('#drawer-pan-e')?.addEventListener('click', () => this.mapDrawer?.panByPixels(90, 0));
          shell.querySelector('#drawer-osrm-toggle')?.addEventListener('change', (e) => {
            this.mapDrawer?.setSnapToRoads((e.target as HTMLInputElement).checked);
          });
          shell.querySelector('#drawer-undo-btn')?.addEventListener('click', () => this.mapDrawer?.undo());
          shell.querySelector('#drawer-clear-btn')?.addEventListener('click', () => this.mapDrawer?.clear());

          const renderMapSearchResults = () => {
            const slot = shell.querySelector('#drawer-search-results-slot');
            if (!slot) return;
            if (this.mapSearchResults.length === 0) {
              slot.innerHTML = '';
              return;
            }
            slot.innerHTML = `
              <div class="map-search-results" id="drawer-search-results">
                ${this.mapSearchResults
                  .map(
                    (res, idx) =>
                      `<button class="map-search-result-btn" data-map-search-idx="${idx}">${escapeHtml(res.displayName)}</button>`
                  )
                  .join('')}
              </div>
            `;
            slot.querySelectorAll('[data-map-search-idx]').forEach((btn) => {
              btn.addEventListener('click', () => {
                const idx = Number((btn as HTMLElement).dataset.mapSearchIdx);
                const hit = this.mapSearchResults[idx];
                if (!hit) return;
                this.mapDrawer?.setCenter(hit.lat, hit.lon, 14, hit.displayName.split(',').slice(0, 2).join(', '));
                this.mapSearchResults = [];
                slot.innerHTML = '';
              });
            });
          };

          const runLocationSearch = async () => {
            const input = shell.querySelector('#drawer-search-input') as HTMLInputElement | null;
            const searchBtn = shell.querySelector('#drawer-search-btn') as HTMLButtonElement | null;
            const q = input?.value.trim() || '';
            if (!q) return;
            this.mapSearchQuery = q;
            this.mapSearchBusy = true;
            if (searchBtn) {
              searchBtn.disabled = true;
              searchBtn.textContent = 'Searching…';
            }
            try {
              this.mapSearchResults = await searchNominatimLocation(q);
              if (this.mapSearchResults.length === 0) {
                this.toast(`No locations found for "${q}".`);
              }
            } catch (err) {
              this.toast(`Location search unavailable offline: ${(err as Error).message}`);
            } finally {
              this.mapSearchBusy = false;
              if (searchBtn) {
                searchBtn.disabled = false;
                searchBtn.textContent = 'Search';
              }
              renderMapSearchResults();
            }
          };
          shell.querySelector('#drawer-search-btn')?.addEventListener('click', () => void runLocationSearch());
          shell.querySelector('#drawer-search-input')?.addEventListener('keydown', (e) => {
            if ((e as KeyboardEvent).key === 'Enter') {
              e.preventDefault();
              void runLocationSearch();
            }
          });
          renderMapSearchResults();

          shell.querySelector('#drawer-save-btn')?.addEventListener('click', async () => {
            const saveBtn = shell.querySelector('#drawer-save-btn') as HTMLButtonElement | null;
            try {
              const nameInput = shell.querySelector('#drawer-route-name') as HTMLInputElement;
              if (saveBtn) {
                saveBtn.disabled = true;
                saveBtn.textContent = 'Sampling AWS Elevation…';
              }
              const { route, elevationSampled } = await this.mapDrawer!.buildRouteAsync(nameInput.value);
              await localStore.saveRoute(route);
              this.routes.unshift(route);
              this.selectedRouteId = route.id;
              this.showImportDrawer = false;
              this.toast(
                elevationSampled
                  ? `Saved "${route.name}" with real AWS Terrarium elevation (+${formatElevation(route.ascentM, this.activeProfile.units)})!`
                  : `Saved "${route.name}" (offline flat elevation fallback).`
              );
              this.render();
              this.bakeInBackground(route, 'curated-offline');
            } catch (err) {
              if (saveBtn) {
                saveBtn.disabled = false;
                saveBtn.textContent = 'Save Drawn Route (Real Elevation)';
              }
              this.toast((err as Error).message);
            }
          });
        }
      }
    }

    if (this.activeTab === 'preride') {
      shell.querySelector('#ble-connect-bridge-btn')?.addEventListener('click', async () => {
        try {
          const name = await this.ble.connectBridge();
          this.toast(`Connected to ${name}`);
          this.render();
        } catch (err) {
          this.toast((err as Error).message);
        }
      });

      shell.querySelector('#ble-connect-hr-btn')?.addEventListener('click', async () => {
        try {
          const name = await this.ble.connectHeartRate();
          this.toast(`Heart Rate connected: ${name}`);
          this.render();
        } catch (err) {
          this.toast((err as Error).message);
        }
      });

      shell.querySelector('#toggle-sim-btn')?.addEventListener('click', () => {
        if (this.ble.simEnabled) this.ble.stopSimulator();
        else this.ble.startSimulator(this.activeProfile.kidMode ? 35 : 55, 84);
        this.render();
      });

      shell.querySelector('#sim-dropout-btn')?.addEventListener('click', () => {
        this.ble.simDropout = !this.ble.simDropout;
        this.render();
      });

      const updateQzMixedContentWarn = (url: string) => {
        const warnEl = shell.querySelector('#qz-mixed-content-warn') as HTMLElement | null;
        if (!warnEl) return;
        const msg = getQzMixedContentWarning(url);
        warnEl.textContent = msg || '';
        warnEl.style.display = msg ? 'block' : 'none';
      };

      shell.querySelector('#qz-ws-url-input')?.addEventListener('input', (e) => {
        updateQzMixedContentWarn((e.target as HTMLInputElement).value);
      });

      shell.querySelector('#qz-ws-toggle-btn')?.addEventListener('click', async () => {
        const qzState = this.ble.qzState;
        const active = qzState === 'connected' || qzState === 'connecting' || qzState === 'reconnecting';
        if (active) {
          this.ble.disconnectQzWebSocket();
          this.toast('Disconnected QZ WebSocket telemetry.');
          this.render();
          return;
        }
        const urlEl = shell.querySelector('#qz-ws-url-input') as HTMLInputElement | null;
        const rawUrl = urlEl?.value.trim() || '';
        const mixedWarn = getQzMixedContentWarning(rawUrl);
        updateQzMixedContentWarn(rawUrl);
        try {
          const normalized = this.ble.connectQzWebSocket(rawUrl);
          this.settings.qzWebSocketUrl = normalized;
          await localStore.saveSettings(this.settings);
          this.toast(
            mixedWarn
              ? 'Blocked by HTTPS Mixed Content — use local HTTP or a wss:// proxy for QZ.'
              : `Connecting to QZ WebSocket: ${normalized}`
          );
          this.render();
        } catch (err) {
          this.toast((err as Error).message);
        }
      });

      shell.querySelector('#pre-sim-res-slider')?.addEventListener('input', (e) => {
        const v = Number((e.target as HTMLInputElement).value);
        this.ble.setSimTarget(v, this.ble.simCadenceRpm);
        const lbl = shell.querySelector('#pre-sim-res');
        if (lbl) lbl.textContent = `${v}%`;
      });

      shell.querySelector('#pre-sim-cad-slider')?.addEventListener('input', (e) => {
        const v = Number((e.target as HTMLInputElement).value);
        this.ble.setSimTarget(this.ble.simResistancePct, v);
        const lbl = shell.querySelector('#pre-sim-cad');
        if (lbl) lbl.textContent = `${v} rpm`;
      });

      shell.querySelector('#pre-route-select')?.addEventListener('change', (e) => {
        this.selectedRouteId = (e.target as HTMLSelectElement).value;
        this.loopRouteOverride = null;
        this.render();
      });

      shell.querySelector('#pre-workout-select')?.addEventListener('change', (e) => {
        this.selectedWorkoutId = (e.target as HTMLSelectElement).value;
        this.loopRouteOverride = null;
        this.render();
      });

      shell.querySelector('#pre-add-stack-btn')?.addEventListener('click', () => {
        this.addToWorkoutStack(this.selectedWorkoutId);
      });

      shell.querySelectorAll('[data-add-stack]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.addToWorkoutStack((btn as HTMLElement).dataset.addStack || '');
        });
      });

      this.wireWorkoutStackBarEvents(shell);

      shell.querySelector('#pre-free-duration-select')?.addEventListener('change', (e) => {
        this.freeRideTargetMin = Number((e.target as HTMLSelectElement).value) || 0;
      });

      shell.querySelector('#pre-loop-toggle')?.addEventListener('change', (e) => {
        this.loopRouteOverride = (e.target as HTMLInputElement).checked;
        this.render();
      });

      shell.querySelector('#pre-hudonly-toggle')?.addEventListener('change', (e) => {
        this.settings.hudOnlyMode = (e.target as HTMLInputElement).checked;
        void localStore.saveSettings(this.settings);
        this.render();
      });

      shell.querySelector('#pre-audio-enabled')?.addEventListener('change', (e) => {
        this.settings.audioCues = {
          ...DEFAULT_AUDIO_SETTINGS,
          ...(this.settings.audioCues || {}),
          muted: !(e.target as HTMLInputElement).checked,
        };
        void localStore.saveSettings(this.settings);
      });

      shell.querySelector('#pre-audio-voice')?.addEventListener('change', (e) => {
        this.settings.audioCues = {
          ...DEFAULT_AUDIO_SETTINGS,
          ...(this.settings.audioCues || {}),
          voiceEnabled: (e.target as HTMLInputElement).checked,
        };
        void localStore.saveSettings(this.settings);
      });

      shell.querySelector('#pre-audio-nudge')?.addEventListener('change', (e) => {
        this.settings.audioCues = {
          ...DEFAULT_AUDIO_SETTINGS,
          ...(this.settings.audioCues || {}),
          outOfZoneNudge: (e.target as HTMLInputElement).checked,
        };
        void localStore.saveSettings(this.settings);
      });

      shell.querySelector('#pre-diff-slider')?.addEventListener('input', (e) => {
        this.settings.difficultyPct = Number((e.target as HTMLInputElement).value);
        const lbl = shell.querySelector('#pre-diff-val');
        if (lbl) lbl.textContent = `${this.settings.difficultyPct}%`;
        void localStore.saveSettings(this.settings);
      });

      shell.querySelector('#pre-weather-select')?.addEventListener('change', (e) => {
        this.settings.weather = (e.target as HTMLSelectElement).value as WeatherPreset;
        void localStore.saveSettings(this.settings);
      });

      shell.querySelector('#pre-time-select')?.addEventListener('change', (e) => {
        this.settings.timeOfDay = (e.target as HTMLSelectElement).value as TimeOfDayPreset;
        void localStore.saveSettings(this.settings);
      });

      shell.querySelector('#pre-ghost-toggle')?.addEventListener('change', (e) => {
        this.ghostConfig.enabled = (e.target as HTMLInputElement).checked;
        this.render();
      });

      shell.querySelector('#pre-ghost-source')?.addEventListener('change', (e) => {
        const src = (e.target as HTMLSelectElement).value as GhostConfig['source'];
        this.ghostConfig.source = src;
        this.ghostConfig.label =
          src === 'dad-handicap'
            ? "Dad's Ghost"
            : src === 'pr-ride'
            ? 'PR Ghost'
            : 'Last Ride Ghost';
      });

      shell.querySelector('#pre-ghost-hc')?.addEventListener('input', (e) => {
        this.ghostConfig.handicapPct = Number((e.target as HTMLInputElement).value);
        const lbl = shell.querySelector('#pre-ghost-hc-val');
        if (lbl) lbl.textContent = `${this.ghostConfig.handicapPct}%`;
      });

      const startHandler = () => void this.launchRide();
      shell.querySelector('#preride-start-btn')?.addEventListener('click', startHandler);
      shell.querySelector('#preride-start-btn-2')?.addEventListener('click', startHandler);
      this.wireProgramActionEvents(shell);
      this.updateSignalHealthPanel();
    }

    if (this.activeTab === 'weekly') {
      shell.querySelector('#seed-sample-week-btn')?.addEventListener('click', async () => {
        await this.seedSampleWeek();
      });

      shell.querySelectorAll('[data-trend-metric]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.trendMetric = (btn as HTMLElement).dataset.trendMetric as LongitudinalTrendMetric;
          this.render();
        });
      });

      shell.querySelectorAll('[data-trend-weeks]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.trendWeeks = Number((btn as HTMLElement).dataset.trendWeeks) === 8 ? 8 : 12;
          this.render();
        });
      });

      // Monthly calendar navigation & day selection
      shell.querySelector('#cal-prev-btn')?.addEventListener('click', () => {
        this.calendarMonth--;
        if (this.calendarMonth < 0) {
          this.calendarMonth = 11;
          this.calendarYear--;
        }
        this.selectedCalendarDate = null;
        this.render();
      });
      shell.querySelector('#cal-next-btn')?.addEventListener('click', () => {
        this.calendarMonth++;
        if (this.calendarMonth > 11) {
          this.calendarMonth = 0;
          this.calendarYear++;
        }
        this.selectedCalendarDate = null;
        this.render();
      });
      shell.querySelector('#cal-today-btn')?.addEventListener('click', () => {
        const now = new Date();
        this.calendarYear = now.getFullYear();
        this.calendarMonth = now.getMonth();
        this.selectedCalendarDate = null;
        this.render();
      });
      shell.querySelectorAll('[data-cal-date]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const dateKey = (btn as HTMLElement).dataset.calDate!;
          this.selectedCalendarDate = this.selectedCalendarDate === dateKey ? null : dateKey;
          this.render();
        });
      });

      // Clickable ride rows, PR tiles, and calendar day rides -> Ride Detail Modal
      shell.querySelectorAll('[data-open-ride]').forEach((el) => {
        el.addEventListener('click', (e) => {
          if (
            (e.target as HTMLElement).closest(
              '[data-export-fit], [data-export-gpx], [data-export-strava], [data-export-intervals]'
            )
          ) {
            return;
          }
          const id = (el as HTMLElement).dataset.openRide;
          void this.openRideDetail(id);
        });
      });

      shell.querySelectorAll('[data-export-fit]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          void this.withFullRide((btn as HTMLElement).dataset.exportFit, (ride) => this.exportRideFit(ride));
        });
      });
      shell.querySelectorAll('[data-export-gpx]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          void this.withFullRide((btn as HTMLElement).dataset.exportGpx, (ride) => this.exportRideGpx(ride));
        });
      });
      shell.querySelectorAll('[data-export-strava]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          void this.withFullRide((btn as HTMLElement).dataset.exportStrava, (ride) => this.uploadRideToStrava(ride));
        });
      });
      shell.querySelectorAll('[data-export-intervals]').forEach((btn) => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          void this.withFullRide((btn as HTMLElement).dataset.exportIntervals, (ride) =>
            this.uploadRideToIntervalsIcu(ride)
          );
        });
      });
    }

    if (this.activeTab === 'workouts') {
      shell.querySelectorAll('[data-workouts-view]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const next = (btn as HTMLElement).dataset.workoutsView;
          if (next === 'library' || next === 'programs') {
            this.workoutsView = next;
            this.render();
          }
        });
      });

      this.wireProgramActionEvents(shell);

      shell.querySelector('#workout-search-input')?.addEventListener('input', (e) => {
        const input = e.target as HTMLInputElement;
        const pos = input.selectionStart ?? input.value.length;
        this.workoutSearchQuery = input.value;
        this.render();
        const next = this.root.querySelector('#workout-search-input') as HTMLInputElement | null;
        if (next) {
          next.focus();
          next.setSelectionRange(pos, pos);
        }
      });

      shell.querySelectorAll('[data-wk-cat]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.workoutCategoryFilter = (btn as HTMLElement).dataset.wkCat || 'all';
          this.render();
        });
      });

      shell.querySelectorAll('[data-wk-dur]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.workoutDurationFilter = ((btn as HTMLElement).dataset.wkDur || 'all') as WorkoutDurationFilter;
          this.render();
        });
      });

      shell.querySelector('#workout-file-input')?.addEventListener('change', async (e) => {
        const file = (e.target as HTMLInputElement).files?.[0];
        if (!file) return;
        try {
          const text = await file.text();
          const imported = parseWorkoutFile(file.name, text, this.activeProfile.ftpW);
          await localStore.saveWorkout(imported);
          this.workouts.push(imported);
          this.selectedWorkoutId = imported.id;
          this.workoutCategoryFilter = 'all';
          this.workoutDurationFilter = 'all';
          this.toast(
            `Imported "${imported.name}" (${imported.steps.length} steps, ${formatDuration(getWorkoutDurationSec(imported))}).`
          );
          this.render();
        } catch (err) {
          this.toast(`Workout import failed: ${(err as Error).message}`);
        }
      });

      shell.querySelectorAll('[data-pick-workout]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.selectedWorkoutId = (btn as HTMLElement).dataset.pickWorkout!;
          this.activeTab = 'preride';
          this.render();
        });
      });

      shell.querySelectorAll('[data-add-stack]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.addToWorkoutStack((btn as HTMLElement).dataset.addStack || '');
        });
      });

      this.wireWorkoutStackBarEvents(shell);

      shell.querySelectorAll('[data-edit-workout]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = (btn as HTMLElement).dataset.editWorkout!;
          const wk = this.workouts.find((w) => w.id === id);
          if (!wk) return;
          const isBuiltin = HomeRoadsApp.BUILTIN_WORKOUT_IDS.has(wk.id);
          this.builderWorkoutId = isBuiltin ? null : wk.id;
          this.builderName = isBuiltin ? `${wk.name} (Custom)` : wk.name;
          this.builderDescription = wk.description;
          this.builderCategory = isBuiltin ? 'custom' : wk.category;
          this.builderSteps = wk.steps.map((s) => ({ ...s }));
          this.render();
          this.root.querySelector('#visual-builder-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
      });

      shell.querySelectorAll('[data-delete-workout]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const id = (btn as HTMLElement).dataset.deleteWorkout!;
          const wk = this.workouts.find((w) => w.id === id);
          if (!wk) return;
          const ok = window.confirm(`Delete custom workout "${wk.name}"?`);
          if (!ok) return;
          try {
            await localStore.deleteWorkout(id);
            this.workouts = this.workouts.filter((w) => w.id !== id);
            if (this.selectedWorkoutId === id) this.selectedWorkoutId = 'free-ride';
            if (this.builderWorkoutId === id) this.builderWorkoutId = null;
            this.toast(`Deleted workout "${wk.name}".`);
            this.render();
          } catch (err) {
            this.toast(`Could not delete workout: ${(err as Error).message}`);
          }
        });
      });

      // Visual Step Builder events
      const refreshBuilderPreview = () => {
        const preview = shell.querySelector('#builder-profile-preview');
        if (preview) {
          preview.innerHTML = buildWorkoutProfileSvg(
            this.builderSteps,
            this.activeProfile.ftpW,
            this.activeProfile.powerZones
          );
        }
        const summary = shell.querySelector('#builder-total-summary');
        if (summary) {
          const totalSec = this.builderSteps.reduce((s, st) => s + Math.max(0, st.durationSec), 0);
          summary.innerHTML = `Total: <strong class="mono">${formatDuration(totalSec)}</strong> · ${this.builderSteps.length} steps · FTP ${this.activeProfile.ftpW} W`;
        }
        const jsonEl = shell.querySelector('#custom-wk-json') as HTMLTextAreaElement | null;
        if (jsonEl && document.activeElement !== jsonEl) {
          jsonEl.value = JSON.stringify(this.builderSteps, null, 2);
        }
      };

      const syncBuilderStepRow = (row: HTMLElement, step: WorkoutStep) => {
        const zone = getPowerZone(step.targetFtpPct * this.activeProfile.ftpW, this.activeProfile.ftpW, this.activeProfile.powerZones);
        row.style.borderLeftColor = zone.color;
        const hint = row.querySelector('[data-step-zone-hint]') as HTMLElement | null;
        if (hint) {
          const wattsVal = Math.round(step.targetFtpPct * this.activeProfile.ftpW);
          hint.style.color = zone.color;
          hint.textContent =
            this.builderTargetMode === 'watts' ? `W (Z${zone.zone})` : `% (${wattsVal}W)`;
        }
      };

      shell.querySelector('#builder-wk-name')?.addEventListener('input', (e) => {
        this.builderName = (e.target as HTMLInputElement).value;
      });
      shell.querySelector('#builder-wk-desc')?.addEventListener('input', (e) => {
        this.builderDescription = (e.target as HTMLInputElement).value;
      });
      shell.querySelector('#builder-wk-cat')?.addEventListener('change', (e) => {
        this.builderCategory = (e.target as HTMLSelectElement).value as WorkoutCategory;
      });
      shell.querySelector('#builder-mode-pct')?.addEventListener('click', () => {
        this.builderTargetMode = 'pct';
        this.render();
      });
      shell.querySelector('#builder-mode-watts')?.addEventListener('click', () => {
        this.builderTargetMode = 'watts';
        this.render();
      });
      shell.querySelector('#builder-cancel-edit')?.addEventListener('click', () => {
        this.builderWorkoutId = null;
        this.builderName = '';
        this.builderDescription = '';
        this.builderCategory = 'custom';
        this.render();
      });

      const applyStepFieldUpdate = (el: HTMLInputElement, normalize: boolean) => {
        const idx = Number(el.dataset.stepIdx);
        const field = el.dataset.stepField;
        const step = this.builderSteps[idx];
        if (!step) return;
        const row = el.closest('[data-step-row]') as HTMLElement | null;

        if (field === 'label') {
          const trimmed = el.value.trim();
          step.label = trimmed || `Step ${idx + 1}`;
          if (normalize && !trimmed) el.value = step.label;
        } else if (field === 'min' || field === 'sec') {
          if (row) {
            const minInput = row.querySelector('[data-step-field="min"]') as HTMLInputElement;
            const secInput = row.querySelector('[data-step-field="sec"]') as HTMLInputElement;
            const mVal = Math.max(0, Number(minInput.value) || 0);
            const sVal = Math.max(0, Math.min(59, Number(secInput.value) || 0));
            step.durationSec = Math.max(10, Math.round(mVal * 60 + sVal));
            if (normalize) {
              minInput.value = String(Math.floor(step.durationSec / 60));
              secInput.value = String(step.durationSec % 60);
            }
          }
        } else if (field === 'target') {
          const num = Number(el.value);
          if (Number.isFinite(num) && num > 0) {
            if (this.builderTargetMode === 'watts') {
              step.targetFtpPct = Math.max(0.25, Math.min(2.5, Number((num / Math.max(50, this.activeProfile.ftpW)).toFixed(3))));
            } else {
              step.targetFtpPct = Math.max(0.25, Math.min(2.5, Number((num / 100).toFixed(3))));
            }
          }
        } else if (field === 'cadence') {
          const raw = el.value.trim();
          if (!raw) delete step.cadenceTarget;
          else {
            const cad = Math.round(Number(raw));
            if (Number.isFinite(cad) && cad >= 40 && cad <= 160) step.cadenceTarget = cad;
          }
        }
        if (row) syncBuilderStepRow(row, step);
        refreshBuilderPreview();
      };

      shell.querySelectorAll('[data-step-field]').forEach((input) => {
        input.addEventListener('input', (e) => applyStepFieldUpdate(e.target as HTMLInputElement, false));
        input.addEventListener('change', (e) => applyStepFieldUpdate(e.target as HTMLInputElement, true));
      });

      shell.querySelectorAll('[data-step-up]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const idx = Number((btn as HTMLElement).dataset.stepUp);
          if (idx <= 0) return;
          const [item] = this.builderSteps.splice(idx, 1);
          this.builderSteps.splice(idx - 1, 0, item);
          this.render();
        });
      });
      shell.querySelectorAll('[data-step-down]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const idx = Number((btn as HTMLElement).dataset.stepDown);
          if (idx >= this.builderSteps.length - 1) return;
          const [item] = this.builderSteps.splice(idx, 1);
          this.builderSteps.splice(idx + 1, 0, item);
          this.render();
        });
      });
      shell.querySelectorAll('[data-step-dup]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const idx = Number((btn as HTMLElement).dataset.stepDup);
          const src = this.builderSteps[idx];
          if (!src) return;
          this.builderSteps.splice(idx + 1, 0, { ...src });
          this.render();
        });
      });
      shell.querySelectorAll('[data-step-del]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const idx = Number((btn as HTMLElement).dataset.stepDel);
          if (this.builderSteps.length <= 1) return;
          this.builderSteps.splice(idx, 1);
          this.render();
        });
      });

      shell.querySelector('#builder-add-step')?.addEventListener('click', () => {
        this.builderSteps.push({
          label: `Block ${this.builderSteps.length + 1}`,
          durationSec: 180,
          targetFtpPct: 0.8,
          cadenceTarget: 88,
        });
        this.render();
      });

      shell.querySelector('#builder-add-pair')?.addEventListener('click', () => {
        this.builderSteps.push(
          { label: 'Hard Effort (Z5)', durationSec: 60, targetFtpPct: 1.15, cadenceTarget: 95 },
          { label: 'Easy Recovery (Z1)', durationSec: 60, targetFtpPct: 0.48, cadenceTarget: 80 }
        );
        this.render();
      });

      shell.querySelector('#builder-toggle-json')?.addEventListener('click', () => {
        this.showRawJsonEditor = !this.showRawJsonEditor;
        this.render();
      });

      shell.querySelector('#builder-export-json')?.addEventListener('click', () => {
        const payload = {
          name: this.builderName.trim() || 'Custom Workout',
          description: this.builderDescription.trim() || `Custom workout (${this.builderSteps.length} steps).`,
          category: this.builderCategory,
          steps: this.builderSteps,
        };
        const slug = payload.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 32);
        triggerTextDownload(JSON.stringify(payload, null, 2), `${slug || 'workout'}.json`, 'application/json');
        this.toast('Exported workout JSON!');
      });

      shell.querySelector('#builder-load-json')?.addEventListener('click', () => {
        const jsonEl = shell.querySelector('#custom-wk-json') as HTMLTextAreaElement | null;
        if (!jsonEl) return;
        try {
          this.builderSteps = parseCustomWorkoutSteps(jsonEl.value);
          this.toast(`Loaded ${this.builderSteps.length} steps into the visual builder.`);
          this.render();
        } catch (err) {
          this.toast(`Invalid workout JSON: ${(err as Error).message}`);
        }
      });

      shell.querySelector('#save-builder-wk-btn')?.addEventListener('click', async () => {
        if (this.builderSteps.length === 0) {
          this.toast('Add at least one workout step first.');
          return;
        }
        const name = this.builderName.trim() || 'Custom Workout';
        const desc =
          this.builderDescription.trim() ||
          `Custom structured workout (${this.builderSteps.length} steps, ${formatDuration(this.builderSteps.reduce((s, x) => s + x.durationSec, 0))}).`;
        const isUpdate = Boolean(this.builderWorkoutId);
        const wk: Workout = {
          id: this.builderWorkoutId || `custom-${Date.now()}`,
          name,
          description: desc,
          category: this.builderCategory || 'custom',
          steps: this.builderSteps.map((s) => ({ ...s })),
        };
        await localStore.saveWorkout(wk);
        const existingIdx = this.workouts.findIndex((w) => w.id === wk.id);
        if (existingIdx >= 0) this.workouts[existingIdx] = wk;
        else this.workouts.push(wk);
        this.selectedWorkoutId = wk.id;
        this.builderWorkoutId = null;
        this.builderName = '';
        this.builderDescription = '';
        this.toast(isUpdate ? `Updated workout "${wk.name}"` : `Saved workout "${wk.name}"`);
        this.render();
      });
    }

    if (this.activeTab === 'profiles') {
      shell.querySelector('#save-profile-btn')?.addEventListener('click', async () => {
        const kidMode = (shell.querySelector('#prof-kid-mode') as HTMLInputElement).checked;
        const requireParentStart = (shell.querySelector('#prof-parent-start') as HTMLInputElement)?.checked ?? false;
        const nextFtpW = Math.max(40, Number((shell.querySelector('#prof-ftp') as HTMLInputElement).value) || 200);
        const prevHistory = Array.isArray(this.activeProfile.ftpHistory)
          ? [...this.activeProfile.ftpHistory]
          : [];
        if (nextFtpW !== this.activeProfile.ftpW) {
          if (prevHistory.length === 0) {
            prevHistory.push({
              date: new Date(Date.now() - 86400000).toISOString(),
              ftpW: this.activeProfile.ftpW,
            });
          }
          prevHistory.push({ date: new Date().toISOString(), ftpW: nextFtpW });
        }
        const updated: Profile = {
          ...this.activeProfile,
          name: (shell.querySelector('#prof-name') as HTMLInputElement).value.trim() || this.activeProfile.name,
          units: (shell.querySelector('#prof-units') as HTMLSelectElement).value as Profile['units'],
          riderMassKg: Math.max(15, Number((shell.querySelector('#prof-rider-kg') as HTMLInputElement).value) || 80),
          bikeMassKg: Math.max(4, Number((shell.querySelector('#prof-bike-kg') as HTMLInputElement).value) || 9),
          ftpW: nextFtpW,
          lthrBpm: Math.max(110, Number((shell.querySelector('#prof-lthr') as HTMLInputElement).value) || 190),
          cdaPreset: (shell.querySelector('#prof-cda') as HTMLSelectElement).value as CdAPreset,
          kidMode,
          requireParentStart,
          ...(prevHistory.length > 0 ? { ftpHistory: prevHistory } : {}),
        };
        await localStore.saveProfile(updated);
        if (nextFtpW !== this.activeProfile.ftpW) {
          const activeEnr = this.getActiveProgramEnrollment(updated.id);
          if (activeEnr) {
            const updatedEnr = applyProgramFtpUpdate(activeEnr, nextFtpW);
            await localStore.saveProgramEnrollment(updated.id, updatedEnr);
            this.programEnrollments[updated.id] = updatedEnr;
          }
        }
        this.profiles = await localStore.getProfiles();
        this.toast(`Saved profile "${updated.name}"`);
        this.render();
      });

      shell.querySelector('#delete-profile-btn')?.addEventListener('click', async () => {
        if (this.profiles.length <= 1) {
          this.toast('At least one profile must remain.');
          return;
        }
        const target = this.activeProfile;
        const ok = window.confirm(
          `Delete profile "${target.name}"? Their historical rides stay in storage unless deleted individually, and the active profile will switch.`
        );
        if (!ok) return;
        try {
          await localStore.deleteProfile(target.id);
          this.profiles = await localStore.getProfiles();
          if (this.profiles[0]) {
            this.settings.activeProfileId = this.profiles[0].id;
            await localStore.saveSettings(this.settings);
          }
          this.toast(`Deleted profile "${target.name}".`);
          this.render();
        } catch (err) {
          this.toast(`Could not delete profile: ${(err as Error).message}`);
        }
      });

      shell.querySelector('#export-backup-btn')?.addEventListener('click', async () => {
        try {
          const includeCredentials = Boolean(
            (shell.querySelector('#backup-include-creds') as HTMLInputElement | null)?.checked
          );
          const backup = await localStore.exportBackup({ includeCredentials });
          const day = new Date().toISOString().slice(0, 10);
          triggerTextDownload(
            JSON.stringify(backup, null, 2),
            `home-roads-backup-${day}.json`,
            'application/json'
          );
          this.toast(
            `Exported backup (${backup.rides.length} rides, ${backup.routes.length} routes, ${backup.workouts.length} workouts${includeCredentials ? ', API credentials included' : ', API credentials stripped'}).`
          );
        } catch (err) {
          this.toast(`Backup export failed: ${(err as Error).message}`);
        }
      });

      shell.querySelector('#import-backup-input')?.addEventListener('change', async (e) => {
        const input = e.target as HTMLInputElement;
        const file = input.files?.[0];
        if (!file) return;
        const modeSelect = shell.querySelector('#backup-restore-mode') as HTMLSelectElement | null;
        const mode = (modeSelect?.value === 'replace' ? 'replace' : 'merge') as 'merge' | 'replace';
        const confirmMsg =
          mode === 'replace'
            ? `Replace ALL local profiles, routes, rides, workouts, and settings with "${file.name}"?`
            : `Merge data from "${file.name}" into your local Home Roads library?`;
        if (!window.confirm(confirmMsg)) {
          input.value = '';
          return;
        }
        try {
          const text = await file.text();
          const summary = await localStore.importBackup(text, mode);
          const [profiles, routes, rideList, workouts, settings, resSamples, programEnrollments] =
            await Promise.all([
              localStore.getProfiles(),
              localStore.getRoutes(),
              localStore.getRideSummaries(),
              localStore.getWorkouts(),
              localStore.getSettings(),
              localStore.getResistanceSamples(),
              localStore.getAllProgramEnrollments(),
            ]);
          this.profiles = profiles;
          this.routes = routes;
          this.rides = rideList.rides;
          this.workouts = workouts;
          this.programEnrollments = programEnrollments;
          this.settings = settings;
          this.resistanceMap = new LearnedResistanceMap(resSamples);
          if (!this.profiles.some((p) => p.id === this.settings.activeProfileId) && this.profiles[0]) {
            this.settings.activeProfileId = this.profiles[0].id;
          }
          const progNote =
            summary.programEnrollments > 0
              ? `, ${summary.programEnrollments} program${summary.programEnrollments === 1 ? '' : 's'}`
              : '';
          this.toast(
            `Restored backup (${summary.rides} rides, ${summary.routes} routes, ${summary.workouts} workouts, ${summary.profiles} profiles${progNote}).`
          );
          this.render();
        } catch (err) {
          this.toast(`Backup restore failed: ${(err as Error).message}`);
        }
      });

      shell.querySelector('#add-profile-btn')?.addEventListener('click', async () => {
        const colors = ['#e88c30', '#38bdf8', '#34a86e', '#f59e0b', '#ec4899'];
        const newProf: Profile = {
          id: `rider-${Date.now()}`,
          name: `Rider ${this.profiles.length + 1}`,
          riderMassKg: 68,
          bikeMassKg: 9,
          cdaPreset: 'hoods',
          crr: 0.005,
          ftpW: 175,
          lthrBpm: 185,
          kidMode: false,
          units: 'imperial',
          avatarColor: colors[this.profiles.length % colors.length],
        };
        await localStore.saveProfile(newProf);
        this.profiles = await localStore.getProfiles();
        this.settings.activeProfileId = newProf.id;
        await localStore.saveSettings(this.settings);
        this.toast(`Added profile "${newProf.name}" — customize weight & zones below.`);
        this.render();
      });

      shell.querySelector('#save-sync-settings-btn')?.addEventListener('click', async () => {
        this.settings.garminStravaAutoSync = (
          shell.querySelector('#setting-garmin-strava') as HTMLInputElement
        ).checked;
        const tokenInput = shell.querySelector('#setting-strava-token') as HTMLInputElement | null;
        const pasted = tokenInput?.value.trim() || '';
        if (pasted) this.settings.stravaAccessToken = pasted;

        // Strava Local OAuth auto-refresh credentials
        const cid = (shell.querySelector('#strava-local-client-id') as HTMLInputElement | null)?.value.trim() || '';
        const csec = (shell.querySelector('#strava-local-client-secret') as HTMLInputElement | null)?.value.trim() || '';
        const rtok = (shell.querySelector('#strava-local-refresh-token') as HTMLInputElement | null)?.value.trim() || '';
        const prevLocal = this.settings.stravaLocalOAuth;
        if (cid || csec || rtok || prevLocal) {
          const nextClientId = cid || prevLocal?.clientId || '';
          const nextSecret = csec || prevLocal?.clientSecret || '';
          const nextRefresh = rtok || prevLocal?.refreshToken || '';
          if (nextClientId || nextSecret || nextRefresh) {
            const changed =
              nextClientId !== prevLocal?.clientId ||
              nextSecret !== prevLocal?.clientSecret ||
              nextRefresh !== prevLocal?.refreshToken;
            this.settings.stravaLocalOAuth = {
              clientId: nextClientId,
              clientSecret: nextSecret,
              refreshToken: nextRefresh,
              ...(changed ? {} : { accessToken: prevLocal?.accessToken, expiresAt: prevLocal?.expiresAt }),
            };
          }
        }

        // Intervals.icu credentials
        const athleteId =
          (shell.querySelector('#intervals-athlete-id') as HTMLInputElement | null)?.value.trim() || '0';
        const apiKeyInput =
          (shell.querySelector('#intervals-api-key') as HTMLInputElement | null)?.value.trim() || '';
        const prevIntervals = this.settings.intervalsIcu;
        if (apiKeyInput || prevIntervals?.apiKey) {
          this.settings.intervalsIcu = {
            athleteId,
            apiKey: apiKeyInput || prevIntervals?.apiKey || '',
          };
        }

        await localStore.saveSettings(this.settings);
        this.toast('Saved local sync settings.');
        this.render();
      });

      shell.querySelector('#clear-strava-token-btn')?.addEventListener('click', async () => {
        this.settings.stravaAccessToken = '';
        await localStore.saveSettings(this.settings);
        this.toast('Removed the saved personal Strava token from this device.');
        this.render();
      });

      shell.querySelector('#clear-strava-local-oauth-btn')?.addEventListener('click', async () => {
        delete this.settings.stravaLocalOAuth;
        await localStore.saveSettings(this.settings);
        this.toast('Cleared local Strava OAuth credentials.');
        this.render();
      });

      shell.querySelector('#clear-intervals-btn')?.addEventListener('click', async () => {
        delete this.settings.intervalsIcu;
        await localStore.saveSettings(this.settings);
        this.toast('Cleared Intervals.icu API credentials.');
        this.render();
      });

      this.wireStravaDisconnect();
    }
  }

  private wireStravaDisconnect(): void {
    this.root.querySelector('#strava-disconnect-btn')?.addEventListener('click', async () => {
      const ok = await disconnectStravaOAuth();
      this.stravaOAuth = await fetchStravaOAuthStatus();
      this.toast(ok ? 'Disconnected Strava on this browser.' : 'Could not disconnect Strava.');
      this.render();
    });
  }

  private updateSignalHealthPanel(): void {
    const t = this.telemetry;
    const now = Date.now();

    const bridgeBadge = document.querySelector('#sig-bridge-badge');
    if (bridgeBadge) {
      bridgeBadge.className = `badge ${t.bridgeConnected ? 'badge-sage' : ''}`;
      bridgeBadge.textContent = `Bridge: ${
        t.bridgeConnected
          ? t.bridgeSource.toUpperCase()
          : t.reconnecting
          ? 'Reconnecting…'
          : 'Disconnected'
      }`;
    }
    const fwBadge = document.querySelector('#sig-fw-badge');
    if (fwBadge) {
      fwBadge.textContent = `Firmware: ${t.bridgeFirmware || '—'}`;
    }
    const hrBadge = document.querySelector('#sig-hr-badge');
    if (hrBadge) {
      hrBadge.className = `badge ${t.hrConnected ? 'badge-sky' : t.hrReconnecting ? 'badge-accent' : ''}`;
      hrBadge.textContent = `HR: ${t.hrConnected ? t.hrSource : t.hrReconnecting ? 'Reconnecting…' : 'Not paired'}`;
    }
    const qzBadge = document.querySelector('#qz-ws-status-badge');
    if (qzBadge) {
      const s = this.ble.qzState;
      qzBadge.className = `badge ${
        s === 'connected'
          ? 'badge-sage'
          : s === 'reconnecting' || s === 'connecting'
          ? 'badge-accent'
          : s === 'error'
          ? 'badge-danger'
          : ''
      }`;
      qzBadge.textContent = `QZ: ${s}`;
    }
    const qzErrorEl = document.querySelector('#qz-ws-error') as HTMLElement | null;
    if (qzErrorEl) {
      const errMsg = this.ble.qzError;
      qzErrorEl.textContent = errMsg || '';
      qzErrorEl.style.display = errMsg ? 'block' : 'none';
    }
    const qzToggleBtn = document.querySelector('#qz-ws-toggle-btn') as HTMLButtonElement | null;
    if (qzToggleBtn) {
      const s = this.ble.qzState;
      const active = s === 'connected' || s === 'connecting' || s === 'reconnecting';
      qzToggleBtn.textContent = active ? 'Disconnect QZ' : 'Connect WebSocket';
      qzToggleBtn.classList.toggle('btn-danger', active);
      qzToggleBtn.classList.toggle('btn-primary', !active);
    }

    const setSignal = (valId: string, ageId: string, valText: string, lastAt: number | null) => {
      const vEl = document.querySelector(`#${valId}`);
      const aEl = document.querySelector(`#${ageId}`);
      if (vEl) vEl.textContent = valText;
      if (aEl) {
        if (lastAt == null) {
          aEl.textContent = 'No data';
          aEl.className = 'signal-age';
        } else {
          const ageMs = Math.max(0, now - lastAt);
          if (ageMs < 1500) {
            aEl.textContent = `${ageMs} ms ago · live`;
            aEl.className = 'signal-age fresh';
          } else if (ageMs < 3000) {
            aEl.textContent = `${(ageMs / 1000).toFixed(1)}s ago`;
            aEl.className = 'signal-age warn';
          } else {
            aEl.textContent = `STALE (${(ageMs / 1000).toFixed(0)}s)`;
            aEl.className = 'signal-age dead';
          }
        }
      }
    };

    setSignal('sig-power-val', 'sig-power-age', String(Math.round(t.powerW)), t.lastPowerAt);
    setSignal('sig-cad-val', 'sig-cad-age', String(Math.round(t.cadenceRpm)), t.lastCadenceAt);
    setSignal(
      'sig-res-val',
      'sig-res-age',
      t.resistancePct != null ? `${t.resistancePct}%` : '--',
      t.lastResistanceAt
    );
    setSignal(
      'sig-hr-val',
      'sig-hr-age',
      t.hrBpm != null ? String(Math.round(t.hrBpm)) : '--',
      t.lastHrAt
    );
  }

  /* ========================= RIDE LIST ========================= */
  private async reloadRides(): Promise<void> {
    const { rides, missing } = await localStore.getRideSummaries();
    this.addRides(rides);
    this.indexRides(missing);
  }

  private addRides(rides: RideSummary[]): void {
    const byId = new Map([...this.rides, ...rides].map((r) => [r.id, r]));
    this.rides = [...byId.values()].sort(newestFirst);
  }

  /** Adds rides from an older version of the app in the background, newest first. */
  private indexRides(missing: string[]): void {
    const known = new Set(this.rides.map((r) => r.id));
    const ids = missing.filter((id) => !known.has(id));
    if (this.rideIndexing || ids.length === 0) return;
    let first = true;
    this.rideIndexing = localStore
      .indexRides(ids, (rides) => {
        this.addRides(rides);
        // The newest rides fill this week's totals; the full list follows at the end.
        if (first) this.renderRideTabs();
        first = false;
      })
      .finally(() => {
        this.rideIndexing = null;
        this.renderRideTabs();
      });
  }

  private renderRideTabs(): void {
    const typing = document.activeElement?.matches('input, select, textarea');
    if (this.activeTab === 'weekly' || (this.activeTab === 'profiles' && !typing)) this.render();
  }

  /* ========================= EXPORTS & SYNC ========================= */
  /** `rides` has no samples; an export needs the full recording. */
  private async withFullRide(id: string | undefined, use: (ride: Ride) => void | Promise<void>): Promise<void> {
    try {
      const ride = id ? await localStore.getRide(id) : undefined;
      if (!ride) throw new Error('it is no longer stored on this device');
      await use(ride);
    } catch (err) {
      this.toast(`Could not read that ride: ${(err as Error).message}`);
    }
  }

  private exportRideFit(ride: Ride): void {
    try {
      const bytes = encodeRideToFit(ride);
      const slug = ride.routeName.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 32);
      const day = ride.startTime.slice(0, 10);
      triggerBinaryDownload(bytes, `home-roads-${slug}-${day}.fit`, 'application/vnd.ant.fit');
      localStore
        .markRideExported(ride.id, { fit: new Date().toISOString() })
        .catch((err) => console.warn('Could not note the FIT export', err));
      this.toast('Downloaded Garmin-compatible binary .FIT file!');
    } catch (err) {
      this.toast(`FIT export error: ${(err as Error).message}`);
    }
  }

  private exportRideGpx(ride: Ride): void {
    const gpx = encodeRideToGpx(ride);
    const slug = ride.routeName.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 32);
    triggerTextDownload(gpx, `home-roads-${slug}.gpx`, 'application/gpx+xml');
    this.toast('Downloaded .GPX file!');
  }

  private async uploadRideToStrava(ride: Ride): Promise<void> {
    if (this.settings.garminStravaAutoSync) {
      const proceed = window.confirm(
        'Double-Recording Guard: Your settings indicate Garmin Connect already auto-syncs your Forerunner 955 rides to Strava. Uploading from Home Roads too may create a duplicate activity. Upload anyway?'
      );
      if (!proceed) return;
    }

    const meta = {
      name: `Home Roads — ${ride.routeName}`,
      description: 'Recorded with Home Roads (© OpenStreetMap contributors)',
    };

    try {
      this.toast('Uploading FIT to Strava…');
      const bytes = encodeRideToFit(ride);
      await this.stravaCheckSettled;

      if (this.stravaOAuth.connected) {
        const result = await uploadFitViaStravaSession(bytes, meta);
        if (result.ok && result.activityId != null) {
          await localStore.markRideExported(ride.id, { strava: new Date().toISOString() });
          this.toast(`Strava activity ${result.activityId} is ready.`);
          return;
        }
        if (result.unauthorized) {
          this.stravaOAuth = await fetchStravaOAuthStatus();
          this.toast(result.message || 'Strava session expired. Connect Strava again in Profiles & Fun.');
          return;
        }
        this.toast(result.message);
        return;
      }

      // Priority 2: Local Strava OAuth refresh-token exchange (auto-refreshes expired 6h tokens)
      const localCreds = this.settings.stravaLocalOAuth;
      if (localCreds?.clientId && localCreds?.clientSecret && localCreds?.refreshToken) {
        const { result, updatedCreds } = await uploadFitToStravaWithAutoRefresh(bytes, localCreds, meta);
        this.settings.stravaLocalOAuth = updatedCreds;
        await localStore.saveSettings(this.settings);
        if (result.ok && result.activityId != null) {
          await localStore.markRideExported(ride.id, { strava: new Date().toISOString() });
          this.toast(`Strava activity ${result.activityId} is ready (token auto-refreshed).`);
        } else {
          this.toast(result.message);
        }
        return;
      }

      if (!this.settings.stravaAccessToken) {
        if (this.stravaCheck !== 'known') {
          this.toast('Could not check your Strava connection. Try again in a moment, or download .FIT and upload manually.');
          return;
        }
        this.toast(
          this.stravaOAuth.configured
            ? 'Connect with Strava in Profiles & Fun (uses server-side OAuth), or paste a personal access token.'
            : 'Paste a personal Strava access token in Profiles & Fun → Sync Settings, or download .FIT to upload manually on Strava.'
        );
        return;
      }

      const result = await uploadFitToStrava(bytes, this.settings.stravaAccessToken, meta);
      if (result.ok && result.activityId != null) {
        await localStore.markRideExported(ride.id, { strava: new Date().toISOString() });
        this.toast(`Strava activity ${result.activityId} is ready.`);
      } else if (result.unauthorized) {
        this.toast(manualTokenRejectedMessage(this.stravaOAuth.configured));
      } else {
        this.toast(result.message);
      }
    } catch (err) {
      this.toast(`Strava upload failed: ${(err as Error).message}`);
    }
  }

  private async uploadRideToIntervalsIcu(ride: Ride): Promise<void> {
    const creds = this.settings.intervalsIcu;
    if (!creds?.apiKey) {
      this.toast('Add your Intervals.icu API key & Athlete ID in Profiles & Fun → Sync Settings first.');
      return;
    }
    try {
      this.toast('Uploading .FIT to Intervals.icu…');
      const bytes = encodeRideToFit(ride);
      const slug = ride.routeName.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 32);
      const day = ride.startTime.slice(0, 10);
      const res = await uploadFitToIntervalsIcu(bytes, creds, {
        name: `Home Roads — ${ride.routeName}`,
        description: 'Recorded with Home Roads (© OpenStreetMap contributors)',
        filename: `home-roads-${slug}-${day}.fit`,
      });
      if (res.ok) {
        await localStore.markRideExported(ride.id, { intervalsIcu: new Date().toISOString() });
        this.toast(res.message);
      } else {
        this.toast(res.message);
      }
    } catch (err) {
      this.toast(`Intervals.icu upload failed: ${(err as Error).message}`);
    }
  }

  /** Updates only what shows the Strava status, so typing, focus and scroll on the Profiles tab survive. */
  private refreshStravaPanel(): void {
    const block = this.root.querySelector('#strava-oauth-block');
    const label = this.root.querySelector('label[for="setting-strava-token"]');
    const localNote = this.root.querySelector('#strava-local-oauth-note');
    if (block) block.innerHTML = this.renderStravaOAuthHtml();
    if (label) label.textContent = this.stravaTokenLabel();
    if (localNote) localNote.innerHTML = this.stravaLocalOAuthNoteHtml();
    this.wireStravaDisconnect();
  }

  private stravaLocalOAuthNoteHtml(): string {
    return this.stravaOAuth.configured
      ? 'Server-side <strong>Connect with Strava</strong> above is recommended — it refreshes 6-hour tokens automatically via HttpOnly cookies without storing your client secret in browser storage.'
      : escapeHtml(STRAVA_BROWSER_CORS_NOTE);
  }

  private stravaTokenLabel(): string {
    return this.stravaOAuth.configured
      ? 'Optional fallback personal access token (IndexedDB, expires ~6 hours)'
      : 'Personal Strava access token (stays in device IndexedDB)';
  }

  private renderStravaOAuthHtml(): string {
    if (this.stravaCheck !== 'known') {
      return `
        <div class="callout" style="margin-top:8px;">
          ${
            this.stravaCheck === 'checking'
              ? 'Checking your Strava connection…'
              : 'Strava sign-in is not answering yet. This updates by itself if it does. Everything else works without it.'
          }
        </div>
      `;
    }
    return this.stravaOAuth.configured
      ? this.stravaOAuth.connected
        ? `
          <div class="callout callout-sage" style="margin-top:8px;">
            <strong>Strava connected${this.stravaOAuth.athleteName ? ` as ${escapeHtml(this.stravaOAuth.athleteName)}` : ''}.</strong>
            Access tokens expire every 6 hours and are refreshed automatically. Refresh tokens stay in HttpOnly cookies on this deployment, not in IndexedDB.
          </div>
          <div class="btn-row" style="margin:10px 0 14px;">
            <button class="btn btn-sm" id="strava-disconnect-btn">Disconnect Strava</button>
          </div>
        `
        : `
          <div class="callout" style="margin-top:8px;">
            Connect Strava once. Home Roads stores the refresh token in an HttpOnly cookie and renews the 6-hour access token before each upload.
          </div>
          <div class="btn-row" style="margin:10px 0 14px;">
            <a class="btn btn-primary" id="strava-connect-btn" href="${escapeHtml(stravaApiUrl('authorize'))}">Connect with Strava</a>
          </div>
        `
      : `
        <div class="callout" style="margin-top:8px;">
          Strava OAuth is not available on this host (GitHub Pages and other static deploys cannot keep a client secret). Paste a personal access token below. Those tokens expire about every 6 hours, so later uploads will ask you to paste a new one.
        </div>
      `;
  }

  private renderStravaSyncHtml(): string {
    const savedToken = Boolean(this.settings.stravaAccessToken);
    return `
      <div id="strava-oauth-block">${this.renderStravaOAuthHtml()}</div>
      <div class="field">
        <label for="setting-strava-token">${this.stravaTokenLabel()}</label>
        <input id="setting-strava-token" type="password" class="input mono" placeholder="${
          savedToken ? 'Token saved on this device — paste a new one to replace it' : 'Paste personal Strava access token (optional)'
        }" value="" autocomplete="off" />
      </div>
      ${
        savedToken
          ? `<div class="btn-row" style="margin:-4px 0 12px;"><button class="btn btn-sm" id="clear-strava-token-btn">Remove saved personal token</button></div>`
          : ''
      }
    `;
  }

  private async seedSampleWeek(): Promise<void> {
    const p = this.activeProfile;
    const now = Date.now();
    const dayMs = 86400000;

    const makeDemoRide = (daysAgo: number, route: Route, mins: number, avgW: number, avgHr: number): Ride => {
      const dur = mins * 60;
      const dist = route.lengthM * 0.85;
      const speed = dist / dur;
      const samples = Array.from({ length: 20 }, (_, i) => {
        const pt = route.points[Math.min(route.points.length - 1, i * 12)];
        return {
          t: i,
          power: avgW,
          cadence: 85,
          hr: avgHr,
          resistance: 55,
          speedMps: speed,
          distanceM: (dist / 20) * i,
          lat: pt.lat,
          lon: pt.lon,
          elevationM: pt.ele,
          gradePct: Number((pt.grade * 100).toFixed(1)),
        };
      });
      return {
        id: `demo-${Date.now()}-${daysAgo}`,
        profileId: p.id,
        routeId: route.id,
        routeName: route.name,
        startTime: new Date(now - daysAgo * dayMs).toISOString(),
        durationSec: dur,
        distanceM: dist,
        ascentM: Math.round(route.ascentM * 0.85),
        avgPowerW: avgW,
        maxPowerW: avgW + 45,
        avgCadenceRpm: 85,
        avgHrBpm: avgHr,
        avgSpeedMps: speed,
        workoutId: null,
        workoutName: null,
        difficultyPct: 100,
        samples,
        exportedTo: {},
        hrZoneSeconds: { '1': Math.round(dur * 0.12), '2': Math.round(dur * 0.56), '3': Math.round(dur * 0.24), '4': Math.round(dur * 0.08) },
        powerZoneSeconds: { 1: Math.round(dur * 0.1), 2: Math.round(dur * 0.52), 3: Math.round(dur * 0.28), 4: Math.round(dur * 0.1) },
      };
    };

    const r0 = this.routes[0];
    const r2 = this.routes[2] || r0;
    const demos = [
      makeDemoRide(0, r0, 32, 178, 161),
      makeDemoRide(1, r2, 26, 186, 166),
      makeDemoRide(8, r0, 29, 168, 159),
      makeDemoRide(10, r2, 24, 172, 163),
    ];
    for (const d of demos) await localStore.saveRide(d);
    await this.reloadRides();
    this.toast(`Loaded sample week for ${p.name} so you can inspect weekly deltas & FIT export.`);
    this.render();
  }

  private async openRideDetail(id: string | undefined): Promise<void> {
    await this.withFullRide(id, (ride) => {
      this.detailRide = ride;
      this.renderModal();
    });
  }

  private async deleteRideById(ride: Ride): Promise<void> {
    const ok = window.confirm(
      `Delete "${ride.routeName}" from ${new Date(ride.startTime).toLocaleDateString()}? This permanently removes the recorded telemetry from this device.`
    );
    if (!ok) return;
    try {
      await localStore.deleteRide(ride.id);
      this.rides = this.rides.filter((r) => r.id !== ride.id);
      this.detailRide = null;
      this.toast(`Deleted ride "${ride.routeName}".`);
      this.render();
    } catch (err) {
      this.toast(`Could not delete ride: ${(err as Error).message}`);
    }
  }

  /* ========================= MODALS & TOAST ========================= */
  private renderModal(): void {
    const modalRoot = this.root.querySelector('#modal-root') as HTMLElement;
    if (!modalRoot) return;

    let html = '';

    // Ride Finished Summary Modal
    if (this.lastRideFinish) {
      const { ride, suggestedFtpW, completedRoute, newPrs, programCompletion } = this.lastRideFinish;
      const p = this.profiles.find((x) => x.id === ride.profileId) || this.activeProfile;
      const analytics = computeRideAnalytics(ride, p.ftpW);
      html += `
        <div class="modal-backdrop">
          <div class="modal-card">
            <div class="modal-header">
              <div>
                <div class="route-region">${completedRoute ? 'Route Complete!' : 'Ride Saved Locally'}</div>
                <h2 style="margin:2px 0 0;">${p.kidMode ? `Awesome Ride, ${escapeHtml(p.name)}!` : escapeHtml(ride.routeName)}</h2>
              </div>
              <button class="btn btn-sm" id="close-summary-btn">Close</button>
            </div>

            ${
              programCompletion
                ? `
                <div class="program-complete-banner">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px;">
                    <strong style="font-size:14px;">
                      ${
                        programCompletion.isProgramComplete
                          ? `🏆 Program Complete! ${programCompletion.completedCount}/${programCompletion.totalCount} rides finished!`
                          : `🎯 Program Progress: ${programCompletion.completedCount}/${programCompletion.totalCount} rides complete!`
                      }
                    </strong>
                    <span class="badge badge-sage mono">${programCompletion.pct}%</span>
                  </div>
                  <div class="muted" style="font-size:12.5px;margin-bottom:8px;">
                    <strong>${escapeHtml(programCompletion.programName)}</strong> · Completed <em>${escapeHtml(programCompletion.slotTitle)}</em>
                    ${
                      programCompletion.isWeek4FtpTest && suggestedFtpW
                        ? ' · Tap Update Profile FTP below to record your Program FTP Progression!'
                        : ''
                    }
                  </div>
                  <div class="program-progress-track">
                    <div class="program-progress-fill" style="width:${programCompletion.pct}%;"></div>
                  </div>
                </div>
              `
                : ''
            }

            ${
              newPrs.length > 0
                ? `
                <div class="pr-banner">
                  <div style="font-weight:800;font-size:14px;margin-bottom:6px;">🏆 New Personal Record${newPrs.length > 1 ? 's' : ''}!</div>
                  <div style="display:flex;flex-direction:column;gap:4px;">
                    ${newPrs
                      .map(
                        (pr) =>
                          `<div style="font-size:13px;"><strong>${escapeHtml(pr.title)}</strong> — <span class="muted">${escapeHtml(pr.detail)}</span></div>`
                      )
                      .join('')}
                  </div>
                </div>
              `
                : ''
            }

            <div class="grid-4" style="margin-bottom:14px;">
              <div class="card-subtle">
                <div class="muted">Time</div>
                <div class="mono" style="font-size:20px;font-weight:700;">${formatDuration(ride.durationSec)}</div>
              </div>
              <div class="card-subtle">
                <div class="muted">Distance</div>
                <div class="mono" style="font-size:20px;font-weight:700;">${formatDistance(ride.distanceM, p.units, 2)} ${distUnit(p.units)}</div>
              </div>
              <div class="card-subtle">
                <div class="muted">${p.kidMode ? 'Avg Speed' : 'Total Output'}</div>
                <div class="mono" style="font-size:20px;font-weight:700;color:var(--sky);">${p.kidMode ? `${formatSpeed(ride.avgSpeedMps, p.units)} ${speedUnit(p.units)}` : `${Math.round(analytics.totalOutputKj)} kJ`}</div>
              </div>
              <div class="card-subtle">
                <div class="muted">${p.kidMode ? 'Ascent' : 'Avg / NP'}</div>
                <div class="mono" style="font-size:20px;font-weight:700;color:var(--accent);">${p.kidMode ? `+${formatElevation(ride.ascentM, p.units)}` : `${ride.avgPowerW} / ${analytics.normalizedPowerW} W`}</div>
              </div>
            </div>

            ${
              !p.kidMode
                ? `
                <div class="grid-4" style="margin-bottom:16px;">
                  <div class="card-subtle">
                    <div class="muted">Est. Calories</div>
                    <div class="mono" style="font-size:16px;font-weight:700;">${analytics.caloriesKcal} kcal</div>
                  </div>
                  <div class="card-subtle">
                    <div class="muted">IF / TSS</div>
                    <div class="mono" style="font-size:16px;font-weight:700;">${analytics.intensityFactor.toFixed(2)} · ${analytics.tss}</div>
                  </div>
                  <div class="card-subtle">
                    <div class="muted">Avg Cadence</div>
                    <div class="mono" style="font-size:16px;font-weight:700;">${ride.avgCadenceRpm} rpm</div>
                  </div>
                  <div class="card-subtle">
                    <div class="muted">Avg HR</div>
                    <div class="mono" style="font-size:16px;font-weight:700;">${ride.avgHrBpm != null ? `${ride.avgHrBpm} bpm` : '—'}</div>
                  </div>
                </div>
              `
                : ''
            }

            ${
              !p.kidMode && ride.workoutAdherencePct != null
                ? `
                <div class="callout ${ride.workoutAdherencePct >= 80 ? 'callout-sage' : ''}" style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:14px;">
                  <div>
                    <strong>🎯 Target-Zone Adherence:</strong>
                    <span class="mono" style="font-weight:800;margin-left:4px;">${ride.workoutAdherencePct}%</span>
                    ${
                      ride.workoutInZoneSec != null && ride.workoutTargetSec != null
                        ? `<span class="muted" style="margin-left:6px;">(${formatDuration(ride.workoutInZoneSec)} / ${formatDuration(ride.workoutTargetSec)} in target zone)</span>`
                        : ''
                    }
                  </div>
                  <div class="btn-row">
                    ${ride.workoutBiasPct && ride.workoutBiasPct !== 100 ? `<span class="badge badge-accent">Bias ${ride.workoutBiasPct}%</span>` : ''}
                    ${ride.stackedWorkoutNames && ride.stackedWorkoutNames.length > 1 ? `<span class="badge badge-sky">${ride.stackedWorkoutNames.length} Stacked Classes</span>` : ''}
                  </div>
                </div>
              `
                : ''
            }

            ${
              suggestedFtpW
                ? `
                <div class="callout callout-sage" style="display:flex;justify-content:space-between;align-items:center;gap:12px;">
                  <div><strong>New FTP Estimate:</strong> ${suggestedFtpW} W (current: ${p.ftpW} W)</div>
                  <button class="btn btn-sage btn-sm" id="apply-ftp-btn">Update Profile FTP</button>
                </div>
              `
                : ''
            }

            <div class="callout" style="margin-bottom:14px;">
              <strong>Garmin &amp; Strava Sync:</strong> Your watch remains the main record for Garmin Connect. Download the 1 Hz binary <code>.fit</code> below to keep the virtual OSM GPS route, or upload to Strava.
            </div>

            <div class="btn-row">
              <button class="btn btn-primary" id="summary-fit-btn">Download .FIT (Garmin / Strava)</button>
              <button class="btn" id="summary-gpx-btn">Download .GPX</button>
              <button class="btn" id="summary-strava-btn">Upload to Strava</button>
              <button class="btn" id="summary-intervals-btn">Upload to Intervals.icu</button>
              <button class="btn" id="summary-detail-btn">Telemetry Graphs</button>
              ${programCompletion ? '<button class="btn btn-sage" id="summary-program-btn">View Program</button>' : ''}
              <button class="btn btn-sage" id="summary-weekly-btn">Weekly Check-In</button>
            </div>
          </div>
        </div>
      `;
    }

    // Post-Ride Detail & Telemetry Graphs Modal
    if (this.detailRide) {
      const ride = this.detailRide;
      const p = this.profiles.find((x) => x.id === ride.profileId) || this.activeProfile;
      const analytics = computeRideAnalytics(ride, p.ftpW);
      const prs = computeProfilePrs(this.rides, this.routes, ride.profileId);
      const prBadges = getPrBadgesForRide(ride.id, prs);
      const powerZones = p.powerZones && p.powerZones.length > 0 ? p.powerZones : DEFAULT_POWER_ZONES;
      const totalPwSec = Object.values(ride.powerZoneSeconds || {}).reduce((a, b) => a + b, 0) || 1;
      const rideSteps =
        ride.workoutSteps && ride.workoutSteps.length > 0
          ? ride.workoutSteps
          : ride.workoutId
          ? this.workouts.find((w) => w.id === ride.workoutId)?.steps ?? []
          : [];
      const intervalSplits =
        rideSteps.length > 0
          ? computeIntervalSplits(
              ride.samples,
              rideSteps,
              ride.ftpW ?? p.ftpW,
              p.powerZones,
              ride.workoutBiasPct ?? 100
            )
          : [];
      const defaultScrubHtml =
        '<span class="muted">Hover or drag across any graph to scrub synchronized telemetry.</span>';
      const ridePzBars = powerZones
        .map((z) => {
          const sec = ride.powerZoneSeconds?.[z.zone] || 0;
          const pct = Math.round((sec / totalPwSec) * 100);
          return `
            <div class="zone-row">
              <div><strong>Z${z.zone}</strong> ${z.name}</div>
              <div class="zone-bar-bg"><div class="zone-bar-fill" style="width:${pct}%;background:${z.color};"></div></div>
              <div class="mono" style="text-align:right;">${formatDuration(sec)} (${pct}%)</div>
            </div>
          `;
        })
        .join('');

      html += `
        <div class="modal-backdrop" id="detail-backdrop">
          <div class="modal-card modal-wide">
            <div class="modal-header">
              <div>
                <div class="route-region">${new Date(ride.startTime).toLocaleString()} · ${ride.samples.length} telemetry samples</div>
                <h2 style="margin:2px 0 0;">${escapeHtml(ride.routeName)} ${ride.workoutName ? `<span class="badge">${escapeHtml(ride.workoutName)}</span>` : ''}</h2>
                ${
                  prBadges.length > 0 || ride.workoutAdherencePct != null
                    ? `<div class="btn-row" style="margin-top:6px;">
                        ${ride.workoutAdherencePct != null ? `<span class="badge ${ride.workoutAdherencePct >= 80 ? 'badge-sage' : 'badge-accent'}">🎯 ${ride.workoutAdherencePct}% In-Zone</span>` : ''}
                        ${ride.workoutBiasPct && ride.workoutBiasPct !== 100 ? `<span class="badge badge-accent">Bias ${ride.workoutBiasPct}%</span>` : ''}
                        ${prBadges.map((b) => `<span class="badge badge-accent">🏆 ${escapeHtml(b)}</span>`).join('')}
                      </div>`
                    : ''
                }
              </div>
              <button class="btn btn-sm" id="close-detail-btn">Close</button>
            </div>

            <div class="grid-4" style="margin-bottom:12px;">
              <div class="card-subtle">
                <div class="muted">Total Output</div>
                <div class="mono" style="font-size:20px;font-weight:700;color:var(--sky);">${analytics.totalOutputKj.toFixed(1)} kJ</div>
                <div class="muted" style="font-size:11px;">Est. ${analytics.caloriesKcal} kcal</div>
              </div>
              <div class="card-subtle">
                <div class="muted">Normalized Power</div>
                <div class="mono" style="font-size:20px;font-weight:700;color:var(--accent);">${analytics.normalizedPowerW} W</div>
                <div class="muted" style="font-size:11px;">Avg ${ride.avgPowerW} W · Max ${ride.maxPowerW} W</div>
              </div>
              <div class="card-subtle">
                <div class="muted">IF / TSS</div>
                <div class="mono" style="font-size:20px;font-weight:700;">${analytics.intensityFactor.toFixed(2)} <span style="font-size:14px;color:var(--text-muted);">/</span> ${analytics.tss}</div>
                <div class="muted" style="font-size:11px;">FTP ${p.ftpW} W</div>
              </div>
              <div class="card-subtle">
                <div class="muted">Time &amp; Distance</div>
                <div class="mono" style="font-size:18px;font-weight:700;">${formatDuration(ride.durationSec)}</div>
                <div class="muted" style="font-size:11px;">${formatDistance(ride.distanceM, p.units, 2)} ${distUnit(p.units)} · +${formatElevation(ride.ascentM, p.units)}</div>
              </div>
            </div>

            <div class="telemetry-scrub-readout mono" id="telemetry-scrub-readout" data-default-html="${escapeHtml(defaultScrubHtml)}">
              ${defaultScrubHtml}
            </div>

            <div class="telemetry-card">
              <div class="telemetry-card-head">
                <strong>Power (W) · 7-Zone Shading</strong>
                <span class="mono muted">Avg ${ride.avgPowerW} W · NP ${analytics.normalizedPowerW} W · Max ${ride.maxPowerW} W</span>
              </div>
              ${buildPowerTelemetrySvg(ride.samples, ride.ftpW ?? p.ftpW, analytics.normalizedPowerW, p.powerZones)}
            </div>

            <div class="grid-2" style="margin-bottom:14px;">
              <div class="telemetry-card" style="margin-bottom:0;">
                <div class="telemetry-card-head">
                  <strong>Cadence (RPM)</strong>
                  <span class="mono muted">Avg ${ride.avgCadenceRpm} rpm</span>
                </div>
                ${buildMetricTelemetrySvg(ride.samples, {
                  metricKey: 'cadence',
                  label: 'Cadence',
                  unit: 'rpm',
                  color: '#38bdf8',
                  getValue: (s) => s.cadence,
                })}
              </div>

              <div class="telemetry-card" style="margin-bottom:0;">
                <div class="telemetry-card-head">
                  <strong>Resistance (%)</strong>
                  <span class="mono muted">Peloton Bridge</span>
                </div>
                ${buildMetricTelemetrySvg(ride.samples, {
                  metricKey: 'resistance',
                  label: 'Resistance',
                  unit: '%',
                  color: '#f59e0b',
                  getValue: (s) => s.resistance,
                })}
              </div>

              <div class="telemetry-card" style="margin-bottom:0;">
                <div class="telemetry-card-head">
                  <strong>Heart Rate (BPM)</strong>
                  <span class="mono muted">${ride.avgHrBpm != null ? `Avg ${ride.avgHrBpm} bpm` : 'No HR'}</span>
                </div>
                ${buildMetricTelemetrySvg(ride.samples, {
                  metricKey: 'hr',
                  label: 'Heart Rate',
                  unit: 'bpm',
                  color: '#ef5350',
                  getValue: (s) => s.hr,
                })}
              </div>

              <div class="telemetry-card" style="margin-bottom:0;">
                <div class="telemetry-card-head">
                  <strong>Elevation (${p.units === 'metric' ? 'm' : 'ft'})</strong>
                  <span class="mono muted">+${formatElevation(ride.ascentM, p.units)} climb</span>
                </div>
                ${buildElevationTelemetrySvg(ride.samples, p.units)}
              </div>
            </div>

            ${
              intervalSplits.length > 0
                ? `
                <div class="card-subtle" style="margin-bottom:16px;">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px;">
                    <h3 style="margin:0;">Per-Interval Splits (Target vs. Actual)</h3>
                    <span class="muted" style="font-size:12px;">${intervalSplits.length} steps${ride.workoutAdherencePct != null ? ` · Overall ${ride.workoutAdherencePct}% In-Zone` : ''}</span>
                  </div>
                  <div style="overflow-x:auto;">
                    <table class="data-table interval-splits-table">
                      <thead>
                        <tr>
                          <th>Step</th>
                          <th>Duration</th>
                          <th>Target W</th>
                          <th>Actual Avg W</th>
                          <th>Avg Cad</th>
                          <th>Avg HR</th>
                          <th>In-Zone</th>
                        </tr>
                      </thead>
                      <tbody>
                        ${intervalSplits
                          .map((row) => {
                            const deltaSign = row.deltaW > 0 ? '+' : '';
                            const adhCls =
                              row.skipped
                                ? ''
                                : row.adherencePct >= 80
                                ? 'badge-sage'
                                : row.adherencePct >= 60
                                ? 'badge-accent'
                                : 'badge-danger';
                            return `
                            <tr class="${row.skipped ? 'muted' : ''}">
                              <td>
                                <strong>${escapeHtml(row.label)}</strong>
                                ${row.classTitle ? ` <span class="badge badge-sky" style="font-size:10px;">${escapeHtml(row.classTitle)}</span>` : ''}
                              </td>
                              <td class="mono">${row.skipped ? `0:00 / ${formatDuration(row.plannedDurationSec)}` : formatDuration(row.actualDurationSec)}</td>
                              <td class="mono">${row.targetW} W</td>
                              <td class="mono">${row.skipped ? '—' : `${row.actualAvgW} W <span class="muted">(${deltaSign}${row.deltaW})</span>`}</td>
                              <td class="mono">${row.skipped ? '—' : `${row.avgCadenceRpm} rpm`}</td>
                              <td class="mono">${row.skipped || row.avgHrBpm == null ? '—' : `${row.avgHrBpm} bpm`}</td>
                              <td><span class="badge ${adhCls}">${row.skipped ? 'Skipped' : `${row.adherencePct}%`}</span></td>
                            </tr>
                          `;
                          })
                          .join('')}
                      </tbody>
                    </table>
                  </div>
                </div>
              `
                : ''
            }

            <div class="card-subtle" style="margin-bottom:16px;">
              <h3 style="margin:0 0 10px;">Power Zone Breakdown</h3>
              ${ridePzBars}
            </div>

            <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
              <div class="btn-row">
                <button class="btn btn-primary" id="detail-fit-btn">Download .FIT</button>
                <button class="btn" id="detail-gpx-btn">Download .GPX</button>
                <button class="btn" id="detail-strava-btn">Upload to Strava</button>
                <button class="btn" id="detail-intervals-btn">Upload to Intervals.icu</button>
              </div>
              <button class="btn btn-danger" id="detail-delete-btn">Delete Ride</button>
            </div>
          </div>
        </div>
      `;
    }

    // Credits & Attribution Modal (Spec requirement: fed from each bake's source list)
    if (this.showCreditsModal) {
      const bakeList = Array.from(this.bakes.values());
      html += `
        <div class="modal-backdrop">
          <div class="modal-card">
            <div class="modal-header">
              <h2>Map &amp; Terrain Credits (ODbL Attribution)</h2>
              <button class="btn btn-sm" id="close-credits-btn">Close</button>
            </div>
            <p class="muted">
              Home Roads builds 3D riding corridors from open geographic datasets. Attribution is required by the Open Database License (ODbL) and terrain providers and must stay on any shared screenshots or exports.
            </p>
            <div class="card-subtle" style="margin:12px 0;">
              <strong>Map Data:</strong> <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap contributors</a> (ODbL 1.0)<br/>
              <strong>Terrain Elevation:</strong> <a href="https://registry.opendata.aws/terrain-tiles/" target="_blank" rel="noopener">AWS Terrain Tiles (USGS 3DEP / SRTM / Mapzen Joerd)</a><br/>
              <strong>Vector Extracts:</strong> <a href="https://docs.protomaps.com/" target="_blank" rel="noopener">Protomaps PMTiles</a> · <strong>FIT Export:</strong> Garmin FIT JavaScript SDK<br/>
              <strong>Cinematic worlds:</strong> imagined places, no map data. Tree meshes and bark, leaf and ground textures from <a href="https://github.com/dgreenheck/ez-tree" target="_blank" rel="noopener">ez-tree</a> (MIT)
            </div>
            ${
              bakeList.length > 0
                ? `
                <h3>Cached World Bakes (${bakeList.length})</h3>
                <table class="data-table">
                  <thead><tr><th>Route</th><th>Sources &amp; Dates</th><th>Size</th></tr></thead>
                  <tbody>
                    ${bakeList
                      .map((b) => {
                        const r = this.routes.find((x) => x.id === b.routeId);
                        const srcStr = b.sources
                          .map((s) => `${escapeHtml(s.name)} (${new Date(s.fetchedAt).toLocaleDateString()})`)
                          .join('<br/>');
                        return `<tr><td><strong>${escapeHtml(r?.name || b.routeId)}</strong></td><td class="muted">${srcStr}</td><td class="mono">${formatBytes(b.sizeBytes)}</td></tr>`;
                      })
                      .join('')}
                  </tbody>
                </table>
              `
                : ''
            }
          </div>
        </div>
      `;
    }

    // Parent Start Gate Modal (Kid Mode requireParentStart)
    if (this.parentGatePending) {
      const gate = this.parentGatePending;
      html += `
        <div class="modal-backdrop">
          <div class="modal-card" style="max-width:440px;">
            <div class="modal-header">
              <div>
                <div class="route-region">Parent Start Confirmation</div>
                <h2 style="margin:2px 0 0;">Ready to Ride, ${escapeHtml(gate.profile.name)}?</h2>
              </div>
              <button class="btn btn-sm" id="parent-gate-cancel-btn">Cancel</button>
            </div>
            <p class="muted">
              A parent needs to confirm before starting a ride for <strong>${escapeHtml(gate.profile.name)}</strong>. Check that the bike &amp; pedals are safe, then answer:
            </p>
            <div class="field" style="margin:12px 0;">
              <label for="parent-gate-answer">What is <strong class="mono">${gate.a} + ${gate.b}</strong>?</label>
              <input id="parent-gate-answer" type="number" inputmode="numeric" class="input mono" placeholder="Enter sum" autofocus />
            </div>
            ${gate.error ? `<div class="callout callout-danger" style="margin-bottom:12px;">${escapeHtml(gate.error)}</div>` : ''}
            <div class="btn-row" style="justify-content:flex-end;">
              <button class="btn" id="parent-gate-cancel-btn-2">Cancel</button>
              <button class="btn btn-primary" id="parent-gate-confirm-btn">Start Ride →</button>
            </div>
          </div>
        </div>
      `;
    }

    // Toast notification
    if (this.statusToast) {
      html += `
        <div style="position:fixed;bottom:22px;left:50%;transform:translateX(-50%);z-index:120;background:var(--surface-3);border:1px solid var(--border-strong);color:var(--text);padding:10px 18px;border-radius:10px;font-size:13px;font-weight:600;box-shadow:0 12px 32px rgba(0,0,0,0.45);">
          ${escapeHtml(this.statusToast)}
        </div>
      `;
    }

    modalRoot.innerHTML = html;

    if (this.lastRideFinish) {
      const { ride, suggestedFtpW } = this.lastRideFinish;
      modalRoot.querySelector('#close-summary-btn')?.addEventListener('click', () => {
        this.lastRideFinish = null;
        this.renderModal();
      });
      modalRoot.querySelector('#summary-fit-btn')?.addEventListener('click', () => this.exportRideFit(ride));
      modalRoot.querySelector('#summary-gpx-btn')?.addEventListener('click', () => this.exportRideGpx(ride));
      modalRoot.querySelector('#summary-strava-btn')?.addEventListener('click', () => void this.uploadRideToStrava(ride));
      modalRoot.querySelector('#summary-intervals-btn')?.addEventListener('click', () => void this.uploadRideToIntervalsIcu(ride));
      modalRoot.querySelector('#summary-detail-btn')?.addEventListener('click', () => {
        this.lastRideFinish = null;
        this.detailRide = ride;
        this.renderModal();
      });
      modalRoot.querySelector('#summary-program-btn')?.addEventListener('click', () => {
        this.lastRideFinish = null;
        this.activeTab = 'workouts';
        this.workoutsView = 'programs';
        this.render();
      });
      modalRoot.querySelector('#summary-weekly-btn')?.addEventListener('click', () => {
        this.lastRideFinish = null;
        this.activeTab = 'weekly';
        this.render();
      });
      modalRoot.querySelector('#apply-ftp-btn')?.addEventListener('click', async () => {
        if (!suggestedFtpW) return;
        const targetProfile = this.profiles.find((x) => x.id === ride.profileId) || this.activeProfile;
        const prevHistory = Array.isArray(targetProfile.ftpHistory) ? [...targetProfile.ftpHistory] : [];
        if (prevHistory.length === 0 && targetProfile.ftpW !== suggestedFtpW) {
          prevHistory.push({
            date: new Date(Date.now() - 86400000).toISOString(),
            ftpW: targetProfile.ftpW,
          });
        }
        prevHistory.push({ date: new Date().toISOString(), ftpW: suggestedFtpW });
        const prof: Profile = { ...targetProfile, ftpW: suggestedFtpW, ftpHistory: prevHistory };
        await localStore.saveProfile(prof);
        const activeEnr = this.getActiveProgramEnrollment(targetProfile.id);
        if (activeEnr) {
          const updatedEnr = applyProgramFtpUpdate(activeEnr, suggestedFtpW);
          await localStore.saveProgramEnrollment(targetProfile.id, updatedEnr);
          this.programEnrollments[targetProfile.id] = updatedEnr;
        }
        this.profiles = await localStore.getProfiles();
        this.toast(`Updated ${prof.name}'s FTP to ${suggestedFtpW} W!`);
        this.lastRideFinish = null;
        this.render();
      });
    }

    if (this.detailRide) {
      const ride = this.detailRide;
      const p = this.profiles.find((x) => x.id === ride.profileId) || this.activeProfile;
      wireTelemetryCrosshairs(modalRoot, ride.samples, {
        ftpW: ride.ftpW ?? p.ftpW,
        units: p.units,
        customBands: p.powerZones,
      });
      modalRoot.querySelector('#close-detail-btn')?.addEventListener('click', () => {
        this.detailRide = null;
        this.renderModal();
      });
      modalRoot.querySelector('#detail-backdrop')?.addEventListener('click', (e) => {
        if (e.target === e.currentTarget) {
          this.detailRide = null;
          this.renderModal();
        }
      });
      modalRoot.querySelector('#detail-fit-btn')?.addEventListener('click', () => this.exportRideFit(ride));
      modalRoot.querySelector('#detail-gpx-btn')?.addEventListener('click', () => this.exportRideGpx(ride));
      modalRoot.querySelector('#detail-strava-btn')?.addEventListener('click', () => void this.uploadRideToStrava(ride));
      modalRoot.querySelector('#detail-intervals-btn')?.addEventListener('click', () => void this.uploadRideToIntervalsIcu(ride));
      modalRoot.querySelector('#detail-delete-btn')?.addEventListener('click', () => void this.deleteRideById(ride));
    }

    if (this.parentGatePending) {
      const gate = this.parentGatePending;
      const closeGate = () => {
        this.parentGatePending = null;
        this.renderModal();
      };
      const submitGate = () => {
        const input = modalRoot.querySelector('#parent-gate-answer') as HTMLInputElement | null;
        const val = Number(input?.value.trim());
        if (val === gate.a + gate.b) {
          const pendingResume = gate.resume;
          this.parentGatePending = null;
          this.renderModal();
          void this.launchRide(pendingResume, true);
        } else {
          gate.error = 'Incorrect answer — please ask a parent to unlock.';
          this.renderModal();
        }
      };
      modalRoot.querySelector('#parent-gate-cancel-btn')?.addEventListener('click', closeGate);
      modalRoot.querySelector('#parent-gate-cancel-btn-2')?.addEventListener('click', closeGate);
      modalRoot.querySelector('#parent-gate-confirm-btn')?.addEventListener('click', submitGate);
      modalRoot.querySelector('#parent-gate-answer')?.addEventListener('keydown', (e) => {
        if ((e as KeyboardEvent).key === 'Enter') {
          e.preventDefault();
          submitGate();
        }
      });
    }

    if (this.showCreditsModal) {
      modalRoot.querySelector('#close-credits-btn')?.addEventListener('click', () => {
        this.showCreditsModal = false;
        this.renderModal();
      });
    }
  }
}

const appRoot = document.getElementById('app');
if (appRoot) {
  new HomeRoadsApp(appRoot);
}
