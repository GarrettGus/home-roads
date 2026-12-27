import './styles/main.css';
import {
  AppSettings,
  BleTelemetry,
  CDA_PRESET_VALUES,
  CdAPreset,
  GhostConfig,
  Profile,
  Ride,
  RideSummary,
  Route,
  TimeOfDayPreset,
  WeatherPreset,
  WorldBake,
  Workout,
} from './types';
import { ActiveRideCheckpoint, DEFAULT_SETTINGS, localStore, newestFirst } from './storage/db';
import { BluetoothManager } from './ble/bluetooth';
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
import { parseCustomWorkoutSteps } from './engine/workoutSteps';
import { pickGhostRide } from './engine/ghost';
import {
  encodeRideToFit,
  encodeRideToGpx,
  parseFitToRoute,
  parseGpxToRoute,
} from './engine/fitCodec';
import { uploadFitToStrava } from './engine/stravaUpload';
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
} from './engine/zones';
import { BADGE_DEFINITIONS, computeStreakDays } from './data/presets';
import { RideController, RideFinishResult } from './ui/rideController';
import { MAP_REGIONS, MapRouteDrawer } from './ui/mapDrawer';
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
  private lastRideFinish: RideFinishResult | null = null;
  private showCreditsModal = false;
  private showImportDrawer = false;
  private statusToast: string | null = null;
  private toastTimer: number | null = null;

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
    const [profiles, routes, bakes, rideList, workouts, settings, resSamples] = await Promise.all([
      localStore.getProfiles(),
      localStore.getRoutes(),
      localStore.getAllBakes(),
      localStore.getRideSummaries(),
      localStore.getWorkouts(),
      localStore.getSettings(),
      localStore.getResistanceSamples(),
    ]);

    this.profiles = profiles;
    this.routes = routes;
    this.bakes = new Map(bakes.map((b) => [b.routeId, b]));
    this.rides = rideList.rides;
    this.workouts = workouts;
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
        await this.reloadRides();
        this.pendingCheckpoint = null;
        this.lastRideFinish = res;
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
        this.lastRideFinish || this.showCreditsModal || this.root.querySelector('#ride-stage')?.classList.contains('active');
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

  private async launchRide(resume?: ActiveRideCheckpoint): Promise<void> {
    const route = resume
      ? this.routes.find((r) => r.id === resume.routeId) || this.selectedRoute
      : this.selectedRoute;
    const profile = resume
      ? this.profiles.find((p) => p.id === resume.profileId) || this.activeProfile
      : this.activeProfile;
    const workout = resume?.workoutId
      ? this.workouts.find((w) => w.id === resume.workoutId) || this.selectedWorkout
      : this.selectedWorkout;

    // Auto-start desk simulator if no BLE bridge is connected yet so user can pedal immediately!
    if (!this.telemetry.bridgeConnected) {
      this.ble.startSimulator(profile.kidMode ? 35 : 55, profile.kidMode ? 76 : 84);
      this.toast('Started built-in Peloton Bridge Simulator (pair real BLE bridge anytime in Pre-Ride).');
    }

    // Pick ghost source ride if enabled (null: steady pacer)
    const loadGhost = async (): Promise<Ride | null> => {
      let ghostSourceRide: Ride | null = null;
      if (this.ghostConfig.enabled) {
        if (this.rideIndexing) {
          this.toast('Reading your earlier rides to find the ghost…');
          await this.rideIndexing;
        }
        const pick = pickGhostRide(this.rides, this.profiles, route.id, profile.id, this.ghostConfig.source);
        try {
          if (pick) ghostSourceRide = (await localStore.getRide(pick.id)) ?? null;
        } catch (err) {
          console.warn('Could not read the ghost ride', err);
        }
      }
      return ghostSourceRide;
    };

    await this.openWorld(`ride:${resume?.startTime ?? ''}:${route.id}`, route, loadGhost, (bake, ghostSourceRide) => {
      this.rideController.startRide({
        profile,
        route,
        bake,
        workout: profile.kidMode ? this.workouts[0] : workout,
        ghost: this.ghostConfig,
        ghostSourceRide,
        settings: this.settings,
        resumeCheckpoint: resume,
      });
    });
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

    const routeCards = this.routes
      .map((r) => {
        const bake = this.bakes.get(r.id);
        const isSel = r.id === sel.id;
        return `
          <div class="route-card ${isSel ? 'selected' : ''}" data-route-id="${r.id}">
            <div class="route-head">
              <div>
                <div class="route-region">${escapeHtml(r.region)}</div>
                <h3 class="route-title">${escapeHtml(r.name)}</h3>
              </div>
              <div class="btn-row">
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
            </div>
          </div>
        `;
      })
      .join('');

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
              <select id="drawer-region-select" class="select" style="max-width:250px;">
                ${MAP_REGIONS.map((r, i) => `<option value="${i}">${escapeHtml(r.name)}</option>`).join('')}
              </select>
              <button class="btn btn-sm" id="drawer-undo-btn">Undo</button>
              <button class="btn btn-sm" id="drawer-clear-btn">Clear</button>
              <span class="mono muted" id="drawer-stats">0 pts · 0.00 mi</span>
            </div>
            <canvas id="map-drawer-canvas" class="map-drawer-canvas" width="600" height="320"></canvas>
            <div class="btn-row" style="margin-top:10px;">
              <input type="text" id="drawer-route-name" class="input" placeholder="Route name (e.g. River Loop)" style="flex:1;" />
              <button class="btn btn-primary" id="drawer-save-btn">Save Drawn Route</button>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  /* ========================= TAB 2: PRE-RIDE & SENSORS ========================= */
  private renderPreRideTab(): string {
    const p = this.activeProfile;
    const btSupported = BluetoothManager.isWebBluetoothSupported();

    return `
      <div class="page-header">
        <div>
          <h1>Pre-Ride Check &amp; Sensors</h1>
          <p>Pair your ESP32 Peloton Bridge (read-only FTMS / Cycling Power) and Garmin Forerunner 955 heart rate broadcast, or run the built-in desk simulator.</p>
        </div>
        <button class="btn btn-primary btn-lg" id="preride-start-btn">Start Riding →</button>
      </div>

      <div class="callout">
        <strong>Peloton Tablet Reminder:</strong> Start <strong>Just Ride</strong> on the Peloton tablet first. The ESP32 bridge taps the RS-232 cable passively — data only flows while the tablet is in a ride, and the app never attempts to write resistance commands to the bike.
      </div>

      <div class="split-layout">
        <div class="card">
          <h2>1. Bluetooth &amp; Live Signal Panel</h2>
          <p class="muted">Subscribe to one feed (FTMS Indoor Bike Data <code>0x2AD2</code> primary, Cycling Power <code>0x2A63</code> fallback). Bridge firmware and last-update age appear live below so a dead sensor is obvious.</p>

          <div class="btn-row" style="margin:12px 0;">
            <button class="btn btn-primary" id="ble-connect-bridge-btn" ${btSupported ? '' : 'disabled'}>Pair ESP32 Bridge (FTMS / CP)</button>
            <button class="btn" id="ble-connect-hr-btn" ${btSupported ? '' : 'disabled'}>Pair Forerunner 955 / HR Strap</button>
            <button class="btn ${this.ble.simEnabled ? 'btn-sage' : ''}" id="toggle-sim-btn">
              ${this.ble.simEnabled ? 'Simulator Active (Stop)' : 'Use Built-In Bridge Simulator'}
            </button>
            ${this.ble.simEnabled ? `<button class="btn btn-sm" id="sim-dropout-btn">${this.ble.simDropout ? 'Restore Bridge Signal' : 'Test Bridge Dropout'}</button>` : ''}
          </div>

          ${
            !btSupported
              ? `<div class="callout callout-danger" style="margin-top:10px;">Web Bluetooth is not supported in this browser (e.g. iOS Safari). Use Chrome/Edge on your MacBook Air, the Capacitor iPad shell, or click <strong>Use Built-In Bridge Simulator</strong> above to ride right now.</div>`
              : ''
          }

          <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:8px;font-size:12px;">
            <span class="badge ${this.telemetry.bridgeConnected ? 'badge-sage' : ''}" id="sig-bridge-badge">
              Bridge: ${this.telemetry.bridgeConnected ? this.telemetry.bridgeSource.toUpperCase() : 'Disconnected'}
            </span>
            <span class="badge" id="sig-fw-badge">
              Firmware: ${escapeHtml(this.telemetry.bridgeFirmware || '—')}
            </span>
            <span class="badge ${this.telemetry.hrConnected ? 'badge-sky' : ''}" id="sig-hr-badge">
              HR: ${this.telemetry.hrConnected ? this.telemetry.hrSource : 'Not paired'}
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
                <select id="pre-workout-select" class="select">
                  ${this.workouts
                    .map(
                      (w) =>
                        `<option value="${w.id}" ${w.id === this.selectedWorkoutId ? 'selected' : ''}>${escapeHtml(w.name)}</option>`
                    )
                    .join('')}
                </select>
              </div>
            `
              : `<div class="callout callout-sky"><strong>Kid Mode Active (${escapeHtml(p.name)}):</strong> Zones and shift cues are hidden. Big friendly speed, destination progress bar, and an obvious STOP button are enabled.</div>`
          }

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
            Launch 3D Ride →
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

    return `
      <div class="page-header">
        <div>
          <h1>Weekly Check-In — ${escapeHtml(p.name)}</h1>
          <p>Lightweight weekly summary of rides, time, distance, average power, and Friel LTHR (${p.lthrBpm} bpm) zone balance compared to last week.</p>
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

      <div class="grid-2" style="margin-bottom:20px;">
        <div class="card">
          <h2>Heart Rate Zones (Friel · LTHR ${p.lthrBpm} bpm)</h2>
          <p class="muted" style="margin-bottom:14px;">Time in Friel cycling heart rate bands this week.</p>
          ${hrBars}
        </div>
        <div class="card">
          <h2>Power Zones (FTP ${p.ftpW} W)</h2>
          <p class="muted" style="margin-bottom:14px;">Self-consistent Peloton bridge watts by training band.</p>
          ${pwBars}
        </div>
      </div>

      <div class="card">
        <h2>Recorded Rides &amp; FIT / Strava Export</h2>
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
                    <th>Avg Power</th>
                    <th>Avg HR</th>
                    <th>Exports</th>
                  </tr>
                </thead>
                <tbody>
                  ${profileRides
                    .map(
                      (r) => `
                    <tr>
                      <td class="mono">${new Date(r.startTime).toLocaleDateString()}</td>
                      <td><strong>${escapeHtml(r.routeName)}</strong>${r.workoutName ? ` <span class="badge">${escapeHtml(r.workoutName)}</span>` : ''}</td>
                      <td class="mono">${formatDuration(r.durationSec)}</td>
                      <td class="mono">${formatDistance(r.distanceM, p.units, 2)} ${distUnit(p.units)}</td>
                      <td class="mono">${r.avgPowerW} W</td>
                      <td class="mono">${r.avgHrBpm != null ? `${r.avgHrBpm} bpm` : '—'}</td>
                      <td>
                        <div class="btn-row">
                          <button class="btn btn-sm btn-primary" data-export-fit="${r.id}">.FIT</button>
                          <button class="btn btn-sm" data-export-gpx="${r.id}">.GPX</button>
                          <button class="btn btn-sm" data-export-strava="${r.id}">Strava</button>
                        </div>
                      </td>
                    </tr>
                  `
                    )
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

    return `
      <div class="page-header">
        <div>
          <h1>Workouts, FTP Test &amp; Learned Resistance Map</h1>
          <p>Structured JSON intervals show an ERG-like target bar and up/down cues without ever writing resistance to the bike.</p>
        </div>
      </div>

      <div class="split-layout">
        <div class="card">
          <h2>Structured Workouts</h2>
          <div style="display:flex;flex-direction:column;gap:12px;margin-top:12px;">
            ${this.workouts
              .map((w) => {
                const dur = w.steps.reduce((s, st) => s + st.durationSec, 0);
                return `
                  <div class="card-subtle" style="display:flex;justify-content:space-between;align-items:center;gap:14px;flex-wrap:wrap;">
                    <div style="flex:1;min-width:220px;">
                      <div style="display:flex;align-items:center;gap:8px;">
                        <strong>${escapeHtml(w.name)}</strong>
                        <span class="badge">${dur > 0 ? formatDuration(dur) : 'Open'}</span>
                        ${w.category === 'ftp-test' ? '<span class="badge badge-accent">FTP Test</span>' : ''}
                      </div>
                      <div class="muted" style="margin-top:4px;">${escapeHtml(w.description)}</div>
                    </div>
                    <button class="btn btn-sm ${w.id === this.selectedWorkoutId ? 'btn-primary' : ''}" data-pick-workout="${w.id}">
                      ${w.id === this.selectedWorkoutId ? 'Selected for Next Ride' : 'Select & Ride'}
                    </button>
                  </div>
                `;
              })
              .join('')}
          </div>

          <h3 style="margin-top:20px;">Add Custom JSON Workout</h3>
          <div class="field">
            <label for="custom-wk-name">Workout Name</label>
            <input id="custom-wk-name" class="input" placeholder="e.g. 20m Tempo Commute" />
          </div>
          <div class="field">
            <label for="custom-wk-json">Steps JSON (durationSec, targetFtpPct, optional cadenceTarget)</label>
            <textarea id="custom-wk-json" class="textarea mono" rows="4">[
  {"label": "Warmup", "durationSec": 240, "targetFtpPct": 0.58, "cadenceTarget": 85},
  {"label": "Tempo Block", "durationSec": 720, "targetFtpPct": 0.84, "cadenceTarget": 90},
  {"label": "Cool Down", "durationSec": 240, "targetFtpPct": 0.50}
]</textarea>
          </div>
          <button class="btn btn-primary btn-sm" id="save-custom-wk-btn">Save Custom Workout</button>
        </div>

        <div class="card">
          <h2>Learned Resistance → Watts Table</h2>
          <p class="muted">Logged automatically at 1 Hz during your rides (${this.resistanceMap.totalSamples} samples collected). Used to give personalized shift advice like <em>"About 60% at 85 rpm gives ~180 W"</em>.</p>

          ${
            resCells.length === 0
              ? `<div class="callout callout-sky" style="margin-top:12px;">No resistance samples recorded yet. Complete a ride with the ESP32 bridge or simulator and your personal Peloton calibration table will appear here automatically.</div>`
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
          <h1>Profiles, Kid Mode &amp; Sync Settings</h1>
          <p>Profiles are local-only (no accounts, no cloud). Tune rider weight, bike mass, FTP, LTHR, Kid Mode, and export rules.</p>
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

          <label style="display:flex;align-items:center;gap:8px;font-size:13px;font-weight:600;margin:10px 0 14px;cursor:pointer;">
            <input type="checkbox" id="prof-kid-mode" ${p.kidMode ? 'checked' : ''} />
            Kid Mode (hide zones &amp; cues, big friendly speed, fun destination bar, obvious STOP button)
          </label>

          <button class="btn btn-primary" id="save-profile-btn">Save Profile</button>
        </div>

        <div class="card">
          <h2>Garmin, Strava &amp; Apple Health Sync</h2>
          <div class="callout callout-sage" style="margin-top:8px;">
            <strong>Garmin Watch = System of Record:</strong> Record with your Forerunner 955 in Bike Indoor mode for Garmin Connect. Home Roads keeps its own 1 Hz binary <code>.fit</code> file with the virtual GPS route — import manually to Garmin Connect anytime.
          </div>

          <label style="display:flex;align-items:flex-start;gap:9px;font-size:13px;margin:12px 0;cursor:pointer;">
            <input type="checkbox" id="setting-garmin-strava" ${this.settings.garminStravaAutoSync ? 'checked' : ''} style="margin-top:3px;" />
            <span><strong>Double-Recording Guard:</strong> My Garmin Connect already auto-syncs to Strava (warn before uploading from Home Roads to avoid duplicates).</span>
          </label>

          ${this.renderStravaSyncHtml()}

          <button class="btn btn-sm btn-primary" id="save-sync-settings-btn">Save Sync Settings</button>

          <div class="card-subtle" style="margin-top:14px;">
            <h3>iPad Shell &amp; Apple Health (Phase 5 Ready)</h3>
            <p class="muted" style="margin:4px 0 0;">
              Web browsers cannot write directly to Apple HealthKit or use Web Bluetooth on iOS Safari. This single Vite/TypeScript codebase is structured to wrap cleanly in a Capacitor iPad shell with native CoreBluetooth + HealthKit (<code>cyclingPower</code> on iOS 17+).
            </p>
          </div>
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
          this.mapDrawer = new MapRouteDrawer(canvas, MAP_REGIONS[0], (count, distM) => {
            const st = shell.querySelector('#drawer-stats');
            if (st) st.textContent = `${count} pts · ${formatDistance(distM, this.activeProfile.units, 2)} ${distUnit(this.activeProfile.units)}`;
          });

          shell.querySelector('#drawer-region-select')?.addEventListener('change', (e) => {
            const idx = Number((e.target as HTMLSelectElement).value);
            this.mapDrawer?.setRegion(MAP_REGIONS[idx] || MAP_REGIONS[0]);
          });
          shell.querySelector('#drawer-undo-btn')?.addEventListener('click', () => this.mapDrawer?.undo());
          shell.querySelector('#drawer-clear-btn')?.addEventListener('click', () => this.mapDrawer?.clear());
          shell.querySelector('#drawer-save-btn')?.addEventListener('click', async () => {
            try {
              const nameInput = shell.querySelector('#drawer-route-name') as HTMLInputElement;
              const route = this.mapDrawer!.buildRoute(nameInput.value);
              await localStore.saveRoute(route);
              this.routes.unshift(route);
              this.selectedRouteId = route.id;
              this.showImportDrawer = false;
              this.toast(`Saved drawn route "${route.name}"!`);
              this.render();
              this.bakeInBackground(route, 'curated-offline');
            } catch (err) {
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
      });

      shell.querySelector('#pre-workout-select')?.addEventListener('change', (e) => {
        this.selectedWorkoutId = (e.target as HTMLSelectElement).value;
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
        this.ghostConfig.label = src === 'dad-handicap' ? "Dad's Ghost" : 'Last Ride Ghost';
      });

      shell.querySelector('#pre-ghost-hc')?.addEventListener('input', (e) => {
        this.ghostConfig.handicapPct = Number((e.target as HTMLInputElement).value);
        const lbl = shell.querySelector('#pre-ghost-hc-val');
        if (lbl) lbl.textContent = `${this.ghostConfig.handicapPct}%`;
      });

      const startHandler = () => void this.launchRide();
      shell.querySelector('#preride-start-btn')?.addEventListener('click', startHandler);
      shell.querySelector('#preride-start-btn-2')?.addEventListener('click', startHandler);
      this.updateSignalHealthPanel();
    }

    if (this.activeTab === 'weekly') {
      shell.querySelector('#seed-sample-week-btn')?.addEventListener('click', async () => {
        await this.seedSampleWeek();
      });
      shell.querySelectorAll('[data-export-fit]').forEach((btn) => {
        btn.addEventListener('click', () => {
          void this.withFullRide((btn as HTMLElement).dataset.exportFit, (ride) => this.exportRideFit(ride));
        });
      });
      shell.querySelectorAll('[data-export-gpx]').forEach((btn) => {
        btn.addEventListener('click', () => {
          void this.withFullRide((btn as HTMLElement).dataset.exportGpx, (ride) => this.exportRideGpx(ride));
        });
      });
      shell.querySelectorAll('[data-export-strava]').forEach((btn) => {
        btn.addEventListener('click', () => {
          void this.withFullRide((btn as HTMLElement).dataset.exportStrava, (ride) => this.uploadRideToStrava(ride));
        });
      });
    }

    if (this.activeTab === 'workouts') {
      shell.querySelectorAll('[data-pick-workout]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.selectedWorkoutId = (btn as HTMLElement).dataset.pickWorkout!;
          this.activeTab = 'preride';
          this.render();
        });
      });

      shell.querySelector('#save-custom-wk-btn')?.addEventListener('click', async () => {
        const nameEl = shell.querySelector('#custom-wk-name') as HTMLInputElement;
        const jsonEl = shell.querySelector('#custom-wk-json') as HTMLTextAreaElement;
        try {
          const steps = parseCustomWorkoutSteps(jsonEl.value);
          const wk: Workout = {
            id: `custom-${Date.now()}`,
            name: nameEl.value.trim() || 'Custom Workout',
            description: `Custom structured workout (${steps.length} steps).`,
            category: 'custom',
            steps,
          };
          await localStore.saveWorkout(wk);
          this.workouts.push(wk);
          this.toast(`Saved workout "${wk.name}"`);
          this.render();
        } catch (err) {
          this.toast(`Invalid workout JSON: ${(err as Error).message}`);
        }
      });
    }

    if (this.activeTab === 'profiles') {
      shell.querySelector('#save-profile-btn')?.addEventListener('click', async () => {
        const updated: Profile = {
          ...this.activeProfile,
          name: (shell.querySelector('#prof-name') as HTMLInputElement).value.trim() || this.activeProfile.name,
          units: (shell.querySelector('#prof-units') as HTMLSelectElement).value as Profile['units'],
          riderMassKg: Math.max(15, Number((shell.querySelector('#prof-rider-kg') as HTMLInputElement).value) || 80),
          bikeMassKg: Math.max(4, Number((shell.querySelector('#prof-bike-kg') as HTMLInputElement).value) || 9),
          ftpW: Math.max(40, Number((shell.querySelector('#prof-ftp') as HTMLInputElement).value) || 200),
          lthrBpm: Math.max(110, Number((shell.querySelector('#prof-lthr') as HTMLInputElement).value) || 190),
          cdaPreset: (shell.querySelector('#prof-cda') as HTMLSelectElement).value as CdAPreset,
          kidMode: (shell.querySelector('#prof-kid-mode') as HTMLInputElement).checked,
        };
        await localStore.saveProfile(updated);
        this.profiles = await localStore.getProfiles();
        this.toast(`Saved profile "${updated.name}"`);
        this.render();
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
      hrBadge.className = `badge ${t.hrConnected ? 'badge-sky' : ''}`;
      hrBadge.textContent = `HR: ${t.hrConnected ? t.hrSource : 'Not paired'}`;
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

      if (!this.settings.stravaAccessToken) {
        if (this.stravaCheck !== 'known') {
          this.toast('Could not check your Strava connection. Try again in a moment, or download .FIT and upload manually.');
          return;
        }
        this.toast(
          this.stravaOAuth.configured
            ? 'Connect Strava in Profiles & Fun, or paste a personal access token (or download .FIT and upload manually).'
            : 'Add a personal Strava access token in Profiles & Fun → Sync Settings first (or download .FIT and upload manually).'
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

  /** Updates only what shows the Strava status, so typing, focus and scroll on the Profiles tab survive. */
  private refreshStravaPanel(): void {
    const block = this.root.querySelector('#strava-oauth-block');
    const label = this.root.querySelector('label[for="setting-strava-token"]');
    if (!block || !label) return;
    block.innerHTML = this.renderStravaOAuthHtml();
    label.textContent = this.stravaTokenLabel();
    this.wireStravaDisconnect();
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

  /* ========================= MODALS & TOAST ========================= */
  private renderModal(): void {
    const modalRoot = this.root.querySelector('#modal-root') as HTMLElement;
    if (!modalRoot) return;

    let html = '';

    // Ride Finished Summary Modal
    if (this.lastRideFinish) {
      const { ride, suggestedFtpW, completedRoute } = this.lastRideFinish;
      const p = this.profiles.find((x) => x.id === ride.profileId) || this.activeProfile;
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

            <div class="grid-4" style="margin-bottom:16px;">
              <div class="card-subtle">
                <div class="muted">Time</div>
                <div class="mono" style="font-size:20px;font-weight:700;">${formatDuration(ride.durationSec)}</div>
              </div>
              <div class="card-subtle">
                <div class="muted">Distance</div>
                <div class="mono" style="font-size:20px;font-weight:700;">${formatDistance(ride.distanceM, p.units, 2)} ${distUnit(p.units)}</div>
              </div>
              <div class="card-subtle">
                <div class="muted">${p.kidMode ? 'Avg Speed' : 'Avg Power'}</div>
                <div class="mono" style="font-size:20px;font-weight:700;color:var(--accent);">${p.kidMode ? `${formatSpeed(ride.avgSpeedMps, p.units)} ${speedUnit(p.units)}` : `${ride.avgPowerW} W`}</div>
              </div>
              <div class="card-subtle">
                <div class="muted">${p.kidMode ? 'Ascent' : 'Avg HR'}</div>
                <div class="mono" style="font-size:20px;font-weight:700;">${p.kidMode ? `+${formatElevation(ride.ascentM, p.units)}` : ride.avgHrBpm != null ? `${ride.avgHrBpm} bpm` : '—'}</div>
              </div>
            </div>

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
              <button class="btn btn-sage" id="summary-weekly-btn">View Weekly Check-In</button>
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
      modalRoot.querySelector('#summary-weekly-btn')?.addEventListener('click', () => {
        this.lastRideFinish = null;
        this.activeTab = 'weekly';
        this.render();
      });
      modalRoot.querySelector('#apply-ftp-btn')?.addEventListener('click', async () => {
        if (!suggestedFtpW) return;
        const targetProfile = this.profiles.find((x) => x.id === ride.profileId) || this.activeProfile;
        const prof = { ...targetProfile, ftpW: suggestedFtpW };
        await localStore.saveProfile(prof);
        this.profiles = await localStore.getProfiles();
        this.toast(`Updated ${prof.name}'s FTP to ${suggestedFtpW} W!`);
        this.lastRideFinish = null;
        this.render();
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
