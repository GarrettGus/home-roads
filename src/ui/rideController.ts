import {
  AppSettings,
  BleTelemetry,
  CameraMode,
  GhostConfig,
  Profile,
  ResistanceSample,
  Ride,
  RideSample,
  Route,
  TimeOfDayPreset,
  WeatherPreset,
  WorldBake,
  Workout,
} from '../types';
import { BluetoothManager } from '../ble/bluetooth';
import { HomeRoadsWorldRenderer } from '../world/scene';
import {
  computeGradeCue,
  physicsParamsFromProfile,
  PhysicsState,
  stepPhysics,
} from '../engine/physics';
import { sampleRouteAtDistance } from '../engine/routeProcessor';
import { interpolateGhostDistance } from '../engine/ghost';
import { getHrZone, getPowerZone, suggestFtpFromTest } from '../engine/zones';
import { LearnedResistanceMap } from '../engine/resistanceMap';
import { ActiveRideCheckpoint, CheckpointSession, localStore, newCheckpointSession } from '../storage/db';
import {
  buildElevationSparklineSvg,
  distUnit,
  escapeHtml,
  formatDistance,
  formatDuration,
  formatSpeed,
  speedUnit,
} from './format';

/** Longest frame the ride clock integrates; longer gaps (a backgrounded tab) are dropped. */
const MAX_FRAME_DT_SEC = 1.0;

export interface RideLaunchOptions {
  profile: Profile;
  route: Route;
  bake: WorldBake;
  workout: Workout;
  ghost: GhostConfig;
  ghostSourceRide: Ride | null;
  settings: AppSettings;
  resumeCheckpoint?: ActiveRideCheckpoint;
}

export interface RideFinishResult {
  ride: Ride;
  suggestedFtpW: number | null;
  completedRoute: boolean;
}

export class RideController {
  private stageEl: HTMLElement;
  private canvasHostEl: HTMLElement;
  private hudEl: HTMLElement;
  private ble: BluetoothManager;
  private resistanceMap: LearnedResistanceMap;
  private renderer: HomeRoadsWorldRenderer | null = null;

  private rafId: number | null = null;
  private lastTickMs = 0;
  private isActive = false;
  private isFlyThroughOnly = false;
  private manualPause = false;

  private profile!: Profile;
  private route!: Route;
  private workout!: Workout;
  private ghost!: GhostConfig;
  private ghostRide: Ride | null = null;
  private settings!: AppSettings;

  private physicsState: PhysicsState = { speedMps: 0, distanceM: 0, paused: true };
  private rideStartIso = '';
  private elapsedActiveSec = 0;
  private sampleAccumSec = 0;
  private samples: RideSample[] = [];
  private newResistanceSamples: ResistanceSample[] = [];
  private hrZoneSeconds: Record<string, number> = {};
  private powerZoneSeconds: Record<number, number> = {};
  private ftpTestPowerSamples: number[] = [];
  private lastCheckpointSec = 0;
  private hudRenderAccum = 0;
  private sparkKey = '';
  private checkpointSaveTimer: number | null = null;
  private checkpointSaveInFlight = false;
  private checkpointSaveQueued = false;
  private checkpointSaveFailed = false;
  private checkpointPersistEnabled = false;
  private checkpointSession: CheckpointSession = newCheckpointSession();
  private checkpointWriteChain: Promise<void> = Promise.resolve();

  private onFinishCb: ((res: RideFinishResult) => void) | null = null;
  private onExitFlyThroughCb: (() => void) | null = null;
  private onSettingsChangedCb: ((s: AppSettings) => void) | null = null;
  private onOpenCreditsCb: (() => void) | null = null;
  private onSaveErrorCb: ((err: Error) => void) | null = null;
  private onCheckpointErrorCb: ((err: Error) => void) | null = null;

  private keyHandler: (e: KeyboardEvent) => void;

  constructor(
    stageEl: HTMLElement,
    ble: BluetoothManager,
    resistanceMap: LearnedResistanceMap,
    callbacks: {
      onFinish: (res: RideFinishResult) => void;
      onExitFlyThrough: () => void;
      onSettingsChanged: (s: AppSettings) => void;
      onOpenCredits: () => void;
      onSaveError?: (err: Error) => void;
      onCheckpointError?: (err: Error) => void;
    }
  ) {
    this.stageEl = stageEl;
    this.ble = ble;
    this.resistanceMap = resistanceMap;
    this.onFinishCb = callbacks.onFinish;
    this.onExitFlyThroughCb = callbacks.onExitFlyThrough;
    this.onSettingsChangedCb = callbacks.onSettingsChanged;
    this.onOpenCreditsCb = callbacks.onOpenCredits;
    this.onSaveErrorCb = callbacks.onSaveError ?? null;
    this.onCheckpointErrorCb = callbacks.onCheckpointError ?? null;

    this.stageEl.innerHTML = `
      <div class="ride-canvas-host" id="ride-canvas-host"></div>
      <div class="hud-layer" id="ride-hud-layer"></div>
    `;
    this.canvasHostEl = this.stageEl.querySelector('#ride-canvas-host')!;
    this.hudEl = this.stageEl.querySelector('#ride-hud-layer')!;

    this.keyHandler = (e: KeyboardEvent) => this.handleKeyDown(e);
  }

  private ensureRenderer(): HomeRoadsWorldRenderer {
    if (!this.renderer) {
      this.renderer = new HomeRoadsWorldRenderer(this.canvasHostEl);
    }
    return this.renderer;
  }

  public startPreviewFlyThrough(route: Route, bake: WorldBake, settings: AppSettings): void {
    this.stopLoop();
    this.route = route;
    this.settings = { ...settings };
    this.isFlyThroughOnly = true;
    this.isActive = true;

    this.stageEl.classList.add('active');
    document.body.style.overflow = 'hidden';
    const r = this.ensureRenderer();
    r.resize();
    r.loadWorld(route, bake);
    r.setEnvironment(settings.weather, settings.timeOfDay);
    r.startFlyThrough(0);

    this.renderFlyThroughHud();
    this.lastTickMs = performance.now();
    this.loop();
  }

  /** True while a ride or fly-through is on screen. */
  public get active(): boolean {
    return this.isActive;
  }

  /** The aerial photo for a world that was opened without it. Ignored once that world is closed. */
  public addLatePhoto(bake: WorldBake, url: string): void {
    if (this.isActive) this.renderer?.addLatePhoto(bake, url).catch(() => {});
  }

  public startRide(opts: RideLaunchOptions): void {
    this.stopLoop();
    this.profile = opts.profile;
    this.route = opts.route;
    this.workout = opts.workout;
    this.ghost = opts.ghost;
    this.ghostRide = opts.ghostSourceRide;
    this.settings = { ...opts.settings };
    this.isFlyThroughOnly = false;
    this.isActive = true;
    this.manualPause = false;

    // Default kid mode to a friendlier grade scale if still at 100%
    if (this.profile.kidMode && this.settings.difficultyPct > 80) {
      this.settings.difficultyPct = 60;
    }

    if (opts.resumeCheckpoint) {
      this.rideStartIso = opts.resumeCheckpoint.startTime;
      this.elapsedActiveSec = opts.resumeCheckpoint.elapsedSec;
      this.samples = [...opts.resumeCheckpoint.samples];
      this.physicsState = {
        speedMps: 0,
        distanceM: opts.resumeCheckpoint.distanceM,
        paused: true,
      };
    } else {
      this.rideStartIso = new Date().toISOString();
      this.elapsedActiveSec = 0;
      this.samples = [];
      this.physicsState = { speedMps: 0, distanceM: 0, paused: true };
    }

    this.sampleAccumSec = 0;
    this.newResistanceSamples = [];
    this.hrZoneSeconds = {};
    this.powerZoneSeconds = {};
    this.ftpTestPowerSamples = [];
    // A resumed ride keeps the zone time and FTP-test watts it had before the reload.
    for (const s of this.samples) {
      const hrz = getHrZone(s.hr, this.profile.lthrBpm);
      if (hrz) this.hrZoneSeconds[hrz.zone] = (this.hrZoneSeconds[hrz.zone] || 0) + 1;
      const pwz = getPowerZone(s.power, this.profile.ftpW, this.profile.powerZones);
      this.powerZoneSeconds[pwz.zone] = (this.powerZoneSeconds[pwz.zone] || 0) + 1;
      if (this.getWorkoutStepAt(s.t)?.step.isFtpTestBlock) {
        this.ftpTestPowerSamples.push(s.power);
      }
    }
    this.lastCheckpointSec = this.elapsedActiveSec;
    this.hudRenderAccum = 1;
    this.sparkKey = '';
    this.checkpointSaveFailed = false;
    this.checkpointSaveQueued = false;
    this.checkpointSession = newCheckpointSession();
    this.checkpointPersistEnabled = true;

    this.ble.setSimLthr(this.profile.lthrBpm);

    this.stageEl.classList.add('active');
    document.body.style.overflow = 'hidden';
    const r = this.ensureRenderer();
    r.resize();
    r.setRiderColor(this.profile.avatarColor);
    r.loadWorld(opts.route, opts.bake);
    r.stopFlyThrough();
    r.setCameraMode(this.settings.cameraMode);
    r.setEnvironment(this.settings.weather, this.settings.timeOfDay);

    window.addEventListener('keydown', this.keyHandler);
    this.renderRideHudSkeleton();
    this.lastTickMs = performance.now();
    this.loop();
  }

  private handleKeyDown(e: KeyboardEvent): void {
    if (!this.isActive || this.isFlyThroughOnly) return;
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (this.ble.simEnabled) this.ble.adjustSim(2, 0);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (this.ble.simEnabled) this.ble.adjustSim(-2, 0);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (this.ble.simEnabled) this.ble.adjustSim(0, 3);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      if (this.ble.simEnabled) this.ble.adjustSim(0, -3);
    } else if (e.key.toLowerCase() === 'c') {
      const order: CameraMode[] = ['chase', 'cockpit', 'scenic'];
      const next = order[(order.indexOf(this.settings.cameraMode) + 1) % order.length];
      this.setCamera(next);
    } else if (e.key.toLowerCase() === 'w') {
      const order: WeatherPreset[] = ['clear', 'october', 'snow'];
      const next = order[(order.indexOf(this.settings.weather) + 1) % order.length];
      this.setWeather(next);
    } else if (e.key.toLowerCase() === 'p') {
      this.toggleManualPause();
    }
  }

  private toggleManualPause(): void {
    this.manualPause = !this.manualPause;
    const btn = this.hudEl.querySelector('#hud-pause-btn');
    if (btn) btn.textContent = this.manualPause ? 'Resume' : 'Pause';
  }

  private setCamera(mode: CameraMode): void {
    this.settings.cameraMode = mode;
    this.renderer?.setCameraMode(mode);
    const btn = this.hudEl.querySelector('#hud-cam-btn');
    if (btn) btn.textContent = this.profile?.kidMode ? `Camera: ${mode}` : `Cam: ${mode}`;
    this.onSettingsChangedCb?.(this.settings);
  }

  private setWeather(w: WeatherPreset): void {
    this.settings.weather = w;
    this.renderer?.setEnvironment(this.settings.weather, this.settings.timeOfDay);
    const btn = this.hudEl.querySelector('#hud-weather-btn');
    if (btn) btn.textContent = this.profile?.kidMode ? `Weather: ${w}` : w;
    this.onSettingsChangedCb?.(this.settings);
  }

  private setTimeOfDay(t: TimeOfDayPreset): void {
    this.settings.timeOfDay = t;
    this.renderer?.setEnvironment(this.settings.weather, this.settings.timeOfDay);
    this.onSettingsChangedCb?.(this.settings);
  }

  private getGhostDistanceM(): number | null {
    if (!this.ghost.enabled) return null;
    return interpolateGhostDistance(
      this.ghostRide?.samples ?? [],
      this.elapsedActiveSec,
      this.ghost.handicapPct,
      this.route.lengthM
    );
  }

  private getCurrentWorkoutStep() {
    return this.getWorkoutStepAt(this.elapsedActiveSec);
  }

  private getWorkoutStepAt(elapsedSec: number): {
    step: Workout['steps'][number];
    stepIdx: number;
    remainingSec: number;
    totalSec: number;
  } | null {
    if (!this.workout || this.workout.steps.length === 0) return null;
    let accum = 0;
    const totalSec = this.workout.steps.reduce((s, st) => s + st.durationSec, 0);
    for (let i = 0; i < this.workout.steps.length; i++) {
      const st = this.workout.steps[i];
      if (elapsedSec < accum + st.durationSec) {
        return {
          step: st,
          stepIdx: i,
          remainingSec: Math.ceil(accum + st.durationSec - elapsedSec),
          totalSec,
        };
      }
      accum += st.durationSec;
    }
    return null;
  }

  private loop(): void {
    if (!this.isActive) return;
    this.rafId = requestAnimationFrame(() => this.loop());

    const now = performance.now();
    // stepPhysics sub-steps at 0.1 s, so a long frame is safe to integrate. The 1 s
    // cap only bounds the jump after a backgrounded tab. A 0.1 s cap made ride time
    // and distance run slower than the clock whenever the scene drew under 10 fps.
    const dt = Math.min(MAX_FRAME_DT_SEC, Math.max(0.001, (now - this.lastTickMs) / 1000));
    this.lastTickMs = now;

    if (this.isFlyThroughOnly) {
      this.renderer?.updateRiderPosition(0, 0, 0, null);
      return;
    }

    const tel = this.ble.telemetry;
    const pos = sampleRouteAtDistance(this.route, this.physicsState.distanceM);
    const params = physicsParamsFromProfile(this.profile, this.settings.difficultyPct);

    const signalLost = tel.stale || !tel.bridgeConnected;
    if (!this.manualPause) {
      this.physicsState = stepPhysics(
        this.physicsState,
        signalLost ? 0 : tel.powerW,
        signalLost ? 0 : tel.cadenceRpm,
        pos.grade,
        dt,
        params,
        signalLost
      );
    }

    const isPaused = this.manualPause || this.physicsState.paused;

    // 1 Hz recorder (spec: paused time excluded)
    if (!isPaused) {
      this.elapsedActiveSec += dt;
      this.sampleAccumSec += dt;

      while (this.sampleAccumSec >= 1.0) {
        this.sampleAccumSec -= 1.0;
        // With no live bridge data, record what the physics used (0 W), not the last packet.
        const powerW = signalLost ? 0 : tel.powerW;
        const cadenceRpm = signalLost ? 0 : tel.cadenceRpm;
        const samplePos = sampleRouteAtDistance(this.route, this.physicsState.distanceM);
        const rec: RideSample = {
          t: Math.floor(this.elapsedActiveSec - this.sampleAccumSec),
          power: Math.round(powerW),
          cadence: Math.round(cadenceRpm),
          hr: tel.hrBpm,
          resistance: tel.resistancePct,
          speedMps: Number(this.physicsState.speedMps.toFixed(3)),
          distanceM: Number(this.physicsState.distanceM.toFixed(2)),
          lat: samplePos.lat,
          lon: samplePos.lon,
          elevationM: Number(samplePos.ele.toFixed(1)),
          gradePct: Number((samplePos.grade * 100).toFixed(2)),
        };
        this.samples.push(rec);

        // Accumulate HR & Power zone seconds
        const hrz = getHrZone(tel.hrBpm, this.profile.lthrBpm);
        if (hrz) {
          this.hrZoneSeconds[hrz.zone] = (this.hrZoneSeconds[hrz.zone] || 0) + 1;
        }
        const pwz = getPowerZone(powerW, this.profile.ftpW, this.profile.powerZones);
        this.powerZoneSeconds[pwz.zone] = (this.powerZoneSeconds[pwz.zone] || 0) + 1;

        // Track learned resistance-to-watts mapping (live data only)
        if (!signalLost && tel.resistancePct != null && cadenceRpm >= 35 && powerW > 10) {
          this.resistanceMap.addSample(tel.resistancePct, cadenceRpm, powerW);
          this.newResistanceSamples.push({
            resistancePct: tel.resistancePct,
            cadenceRpm,
            powerW,
            timestamp: Date.now(),
          });
        }

        // Track FTP test block samples
        const wk = this.getWorkoutStepAt(rec.t);
        if (wk?.step.isFtpTestBlock) {
          this.ftpTestPowerSamples.push(powerW);
        }

        // Reload checkpoint every 10 active seconds. Persist off the animation
        // frame so a growing sample array cannot stall the render loop.
        if (this.elapsedActiveSec - this.lastCheckpointSec >= 10) {
          this.lastCheckpointSec = this.elapsedActiveSec;
          this.scheduleCheckpointSave();
        }
      }
    }

    const ghostDist = this.getGhostDistanceM();
    this.renderer?.updateRiderPosition(
      this.physicsState.distanceM,
      isPaused ? 0 : this.physicsState.speedMps,
      isPaused ? 0 : tel.cadenceRpm,
      ghostDist,
      isPaused
    );

    // Update DOM HUD at ~5 Hz for buttery 60 fps canvas performance
    this.hudRenderAccum += dt;
    if (this.hudRenderAccum >= 0.2) {
      this.hudRenderAccum = 0;
      this.updateLiveHud(tel, pos, ghostDist, isPaused);
    }

    // Auto-complete upon crossing finish line
    if (pos.finished && this.samples.length >= 3) {
      void this.finishRide(true);
    }
  }

  public async finishRide(completedRoute = false): Promise<void> {
    if (!this.isActive || this.isFlyThroughOnly) return;
    this.stopLoop();

    const durationSec = Math.max(1, Math.floor(this.elapsedActiveSec));
    const samples = this.samples;

    const avgPowerW =
      samples.length > 0
        ? Math.round(samples.reduce((s, x) => s + x.power, 0) / samples.length)
        : 0;
    const maxPowerW =
      samples.length > 0 ? Math.max(...samples.map((x) => x.power)) : 0;
    const avgCadenceRpm =
      samples.length > 0
        ? Math.round(samples.reduce((s, x) => s + x.cadence, 0) / samples.length)
        : 0;
    const hrSamples = samples.filter((x) => x.hr != null && x.hr > 0);
    const avgHrBpm =
      hrSamples.length > 0
        ? Math.round(hrSamples.reduce((s, x) => s + (x.hr || 0), 0) / hrSamples.length)
        : null;

    let ascentM = 0;
    for (let i = 1; i < samples.length; i++) {
      const de = samples[i].elevationM - samples[i - 1].elevationM;
      if (de > 0) ascentM += de;
    }

    const ride: Ride = {
      id: `ride-${Date.now()}`,
      profileId: this.profile.id,
      routeId: this.route.id,
      routeName: this.route.name,
      startTime: this.rideStartIso,
      durationSec,
      distanceM: Number(this.physicsState.distanceM.toFixed(1)),
      ascentM: Math.round(ascentM),
      avgPowerW,
      maxPowerW,
      avgCadenceRpm,
      avgHrBpm,
      avgSpeedMps: Number((this.physicsState.distanceM / durationSec).toFixed(3)),
      workoutId: this.workout.steps.length > 0 ? this.workout.id : null,
      workoutName: this.workout.steps.length > 0 ? this.workout.name : null,
      difficultyPct: this.settings.difficultyPct,
      samples,
      exportedTo: {},
      hrZoneSeconds: this.hrZoneSeconds,
      powerZoneSeconds: this.powerZoneSeconds,
    };

    // The learned table is a nice-to-have; never let it block saving the ride.
    if (this.newResistanceSamples.length > 0) {
      try {
        await localStore.addResistanceSamples(this.newResistanceSamples.slice(-600));
      } catch (err) {
        console.warn('Could not save learned resistance samples', err);
      }
    }
    this.checkpointPersistEnabled = false;
    await this.checkpointWriteChain;
    try {
      await localStore.saveRide(ride);
    } catch (err) {
      // Keep the reload checkpoint so the ride can still be resumed and saved.
      try {
        await localStore.saveActiveRideCheckpoint(this.buildCheckpoint(), this.checkpointSession);
      } catch (checkpointErr) {
        this.checkpointSaveFailed = true;
        this.reportCheckpointError(checkpointErr);
      }
      this.onSaveErrorCb?.(err as Error);
      return;
    }
    try {
      await localStore.clearActiveRideCheckpoint();
    } catch (err) {
      console.warn('Could not clear ride checkpoint after save', err);
    }

    // Suggest new FTP if the rider completed at least one full minute of a test block.
    // Ramp tests use 75% of the best minute, not the average of the easy steps.
    const suggestedFtpW =
      this.workout.category === 'ftp-test'
        ? suggestFtpFromTest(this.workout.id, this.ftpTestPowerSamples)
        : null;

    this.onFinishCb?.({ ride, suggestedFtpW, completedRoute });
  }

  public exitFlyThrough(): void {
    this.stopLoop();
    this.renderer?.stopFlyThrough();
    this.onExitFlyThroughCb?.();
  }

  private stopLoop(): void {
    this.isActive = false;
    if (this.rafId != null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.checkpointSaveTimer != null) {
      window.clearTimeout(this.checkpointSaveTimer);
      this.checkpointSaveTimer = null;
    }
    window.removeEventListener('keydown', this.keyHandler);
    this.stageEl.classList.remove('active');
    document.body.style.overflow = '';
  }

  private buildCheckpoint(): ActiveRideCheckpoint {
    return {
      profileId: this.profile.id,
      routeId: this.route.id,
      workoutId: this.workout.id,
      startTime: this.rideStartIso,
      elapsedSec: Math.floor(this.elapsedActiveSec),
      distanceM: this.physicsState.distanceM,
      samples: this.samples.slice(),
      savedAt: Date.now(),
    };
  }

  private scheduleCheckpointSave(): void {
    if (!this.checkpointPersistEnabled || this.checkpointSaveTimer != null) return;
    this.checkpointSaveTimer = window.setTimeout(() => {
      this.checkpointSaveTimer = null;
      void this.flushCheckpointSave();
    }, 0);
  }

  private async flushCheckpointSave(): Promise<void> {
    if (!this.checkpointPersistEnabled) return;
    if (this.checkpointSaveInFlight) {
      this.checkpointSaveQueued = true;
      return;
    }
    this.checkpointSaveInFlight = true;
    const snapshot = this.buildCheckpoint();
    const session = this.checkpointSession;
    const write = this.checkpointWriteChain.then(() => localStore.saveActiveRideCheckpoint(snapshot, session));
    this.checkpointWriteChain = write.then(
      () => undefined,
      () => undefined
    );
    try {
      await write;
      this.checkpointSaveFailed = false;
    } catch (err) {
      const firstFailure = !this.checkpointSaveFailed;
      this.checkpointSaveFailed = true;
      if (firstFailure) this.reportCheckpointError(err);
    } finally {
      this.checkpointSaveInFlight = false;
      if (this.checkpointSaveQueued && this.checkpointPersistEnabled) {
        this.checkpointSaveQueued = false;
        this.scheduleCheckpointSave();
      }
    }
  }

  private reportCheckpointError(err: unknown): void {
    const error = err instanceof Error ? err : new Error(String(err));
    console.warn('Could not save ride crash-recovery checkpoint', error);
    this.onCheckpointErrorCb?.(error);
  }

  private renderFlyThroughHud(): void {
    this.hudEl.innerHTML = `
      <div class="hud-top">
        <div class="hud-panel">
          <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.06em;color:var(--accent);font-weight:700;">Preview Fly-Through</div>
          <div style="font-size:18px;font-weight:800;margin-top:2px;">${escapeHtml(this.route.name)}</div>
          <div class="muted">${escapeHtml(this.route.region)} · ${formatDistance(this.route.lengthM, 'imperial', 1)} mi</div>
        </div>
        <div class="hud-panel btn-row">
          <button class="btn btn-sm" id="fly-weather-btn">Season: ${this.settings.weather}</button>
          <button class="btn btn-sm" id="fly-time-btn">Light: ${this.settings.timeOfDay}</button>
          <button class="btn btn-primary" id="fly-exit-btn">Exit Preview</button>
        </div>
      </div>
      <div></div>
      <div class="hud-osm-credit">
        ${this.route.cinematic ? 'Imagined world' : '<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap contributors</a>'}
      </div>
    `;

    this.hudEl.querySelector('#fly-exit-btn')?.addEventListener('click', () => this.exitFlyThrough());
    this.hudEl.querySelector('#fly-weather-btn')?.addEventListener('click', (e) => {
      const order: WeatherPreset[] = ['clear', 'october', 'snow'];
      const next = order[(order.indexOf(this.settings.weather) + 1) % order.length];
      this.setWeather(next);
      (e.currentTarget as HTMLElement).textContent = `Season: ${next}`;
    });
    this.hudEl.querySelector('#fly-time-btn')?.addEventListener('click', (e) => {
      const order: TimeOfDayPreset[] = ['morning', 'midday', 'golden', 'dusk', 'night'];
      const next = order[(order.indexOf(this.settings.timeOfDay) + 1) % order.length];
      this.setTimeOfDay(next);
      (e.currentTarget as HTMLElement).textContent = `Light: ${next}`;
    });
  }

  private renderRideHudSkeleton(): void {
    const isKid = this.profile.kidMode;

    if (isKid) {
      this.hudEl.innerHTML = `
        <div class="hud-top">
          <div class="hud-panel" style="display:flex;align-items:center;gap:24px;">
            <div>
              <div class="kid-hud-speed" id="hud-speed">0.0</div>
              <div class="hud-metric-lbl">${speedUnit(this.profile.units)}</div>
            </div>
            <div>
              <div class="hud-metric-val" id="hud-dist">0.00</div>
              <div class="hud-metric-lbl">${distUnit(this.profile.units)} ridden</div>
            </div>
            <div>
              <div class="hud-metric-val" id="hud-time">00:00</div>
              <div class="hud-metric-lbl">Time</div>
            </div>
          </div>

          <div class="hud-panel" style="min-width:260px;text-align:center;">
            <div style="font-size:13px;font-weight:800;color:var(--sky);">🏁 Heading to: ${escapeHtml(this.route.finishLandmark || this.route.name)}</div>
            <div class="progress-track" style="height:14px;margin-top:8px;">
              <div class="progress-fill" id="hud-kid-progress" style="width:0%;background:linear-gradient(90deg,#38bdf8,#34a86e);"></div>
            </div>
            <div id="hud-ghost-status" style="font-size:12px;margin-top:6px;color:var(--text-muted);"></div>
          </div>

          <div>
            <button class="btn btn-danger kid-stop-btn" id="hud-finish-btn">■ STOP RIDE</button>
          </div>
        </div>

        <div id="hud-banner-slot"></div>

        <div class="hud-bottom">
          <div class="hud-panel btn-row">
            <button class="btn btn-sm" id="hud-cam-btn">Camera: ${this.settings.cameraMode}</button>
            <button class="btn btn-sm" id="hud-weather-btn">Weather: ${this.settings.weather}</button>
            <button class="btn btn-sm" id="hud-pause-btn">Pause</button>
          </div>
          ${this.ble.simEnabled ? this.renderSimDockHtml() : ''}
        </div>
        <div class="hud-osm-credit">
          <a href="#" id="hud-credits-link">${this.route.cinematic ? 'Credits' : '© OpenStreetMap contributors'}</a>
        </div>
      `;
    } else {
      this.hudEl.innerHTML = `
        <div class="hud-top">
          <div class="hud-panel hud-metrics-strip">
            <div class="hud-metric">
              <span class="hud-metric-val" id="hud-watts" style="color:var(--accent);">0</span>
              <span class="hud-metric-lbl">Watts <span id="hud-pzone"></span></span>
            </div>
            <div class="hud-metric">
              <span class="hud-metric-val" id="hud-cadence">0</span>
              <span class="hud-metric-lbl">RPM</span>
            </div>
            <div class="hud-metric">
              <span class="hud-metric-val" id="hud-hr">--</span>
              <span class="hud-metric-lbl">BPM <span id="hud-hzone"></span></span>
            </div>
            <div class="hud-metric">
              <span class="hud-metric-val" id="hud-speed">0.0</span>
              <span class="hud-metric-lbl">${speedUnit(this.profile.units)}</span>
            </div>
            <div class="hud-metric">
              <span class="hud-metric-val" id="hud-grade">0.0%</span>
              <span class="hud-metric-lbl">Grade</span>
            </div>
          </div>

          <div class="hud-panel hud-cue-card hold" id="hud-cue-card">
            <div class="hud-cue-headline" id="hud-cue-headline">Hold steady cadence</div>
            <div class="hud-cue-band" id="hud-cue-band">Target: 140–170 W</div>
            <div class="hud-cue-learned" id="hud-cue-learned">Logging resistance + cadence to learn your Peloton table…</div>
          </div>

          <div class="hud-panel" style="display:flex;flex-direction:column;gap:8px;align-items:flex-end;">
            <div class="btn-row">
              <span class="mono" style="font-size:15px;font-weight:700;" id="hud-time">00:00</span>
              <span class="muted">·</span>
              <span class="mono" style="font-size:15px;font-weight:700;" id="hud-dist">0.00</span>
              <span class="muted">${distUnit(this.profile.units)}</span>
              <span class="badge" id="hud-fps">60 fps</span>
            </div>
            <div class="btn-row">
              <button class="btn btn-sm" id="hud-cam-btn">Cam: ${this.settings.cameraMode}</button>
              <button class="btn btn-sm" id="hud-weather-btn">${this.settings.weather}</button>
              <button class="btn btn-sm" id="hud-timeofday-btn">${this.settings.timeOfDay}</button>
              <button class="btn btn-sm" id="hud-pause-btn">Pause</button>
              <button class="btn btn-sm btn-danger" id="hud-finish-btn">Finish</button>
            </div>
          </div>
        </div>

        <div id="hud-banner-slot" style="display:flex;flex-direction:column;gap:8px;align-items:center;"></div>

        <div class="hud-bottom">
          <div class="hud-panel hud-elevation-card">
            <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;margin-bottom:5px;">
              <strong>${escapeHtml(this.route.name)}</strong>
              <span class="muted" id="hud-ghost-status"></span>
            </div>
            <div id="hud-spark-slot"></div>
            <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;margin-top:6px;font-size:11px;">
              <span class="muted">Hill difficulty: <strong id="hud-diff-val">${this.settings.difficultyPct}%</strong></span>
              <input type="range" id="hud-diff-slider" min="50" max="150" step="10" value="${this.settings.difficultyPct}" style="width:120px;accent-color:var(--accent);" />
            </div>
          </div>

          <div id="hud-workout-slot"></div>

          ${this.ble.simEnabled ? this.renderSimDockHtml() : ''}
        </div>
        <div class="hud-osm-credit">
          <a href="#" id="hud-credits-link">${this.route.cinematic ? 'Credits' : '© OpenStreetMap contributors'}</a>
        </div>
      `;
    }

    // Wire HUD interactive controls
    this.hudEl.querySelector('#hud-finish-btn')?.addEventListener('click', () => {
      void this.finishRide(false);
    });
    this.hudEl.querySelector('#hud-pause-btn')?.addEventListener('click', () => {
      this.toggleManualPause();
    });
    this.hudEl.querySelector('#hud-cam-btn')?.addEventListener('click', () => {
      const order: CameraMode[] = ['chase', 'cockpit', 'scenic'];
      const next = order[(order.indexOf(this.settings.cameraMode) + 1) % order.length];
      this.setCamera(next);
    });
    this.hudEl.querySelector('#hud-weather-btn')?.addEventListener('click', () => {
      const order: WeatherPreset[] = ['clear', 'october', 'snow'];
      const next = order[(order.indexOf(this.settings.weather) + 1) % order.length];
      this.setWeather(next);
    });
    this.hudEl.querySelector('#hud-timeofday-btn')?.addEventListener('click', (e) => {
      const order: TimeOfDayPreset[] = ['morning', 'midday', 'golden', 'dusk', 'night'];
      const next = order[(order.indexOf(this.settings.timeOfDay) + 1) % order.length];
      this.setTimeOfDay(next);
      (e.currentTarget as HTMLElement).textContent = next;
    });
    this.hudEl.querySelector('#hud-diff-slider')?.addEventListener('input', (e) => {
      const val = Number((e.target as HTMLInputElement).value);
      this.settings.difficultyPct = val;
      const lbl = this.hudEl.querySelector('#hud-diff-val');
      if (lbl) lbl.textContent = `${val}%`;
      this.onSettingsChangedCb?.(this.settings);
    });
    this.hudEl.querySelector('#hud-credits-link')?.addEventListener('click', (e) => {
      e.preventDefault();
      this.onOpenCreditsCb?.();
    });

    if (this.ble.simEnabled) {
      this.wireSimDockControls();
    }
  }

  private renderSimDockHtml(): string {
    return `
      <div class="hud-panel hud-sim-dock">
        <div style="display:flex;justify-content:space-between;align-items:center;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:var(--sky);">
          <span>Peloton Bridge Simulator (Keys: ↑↓ Res · ←→ Cad)</span>
          <button class="btn btn-sm" id="sim-coast-btn" style="padding:2px 8px;">Coast 0W</button>
        </div>
        <div class="range-row" style="font-size:12px;">
          <span style="width:86px;">Res <strong class="mono" id="sim-res-val">${this.ble.simResistancePct}%</strong></span>
          <input type="range" id="sim-res-slider" min="0" max="90" value="${this.ble.simResistancePct}" />
        </div>
        <div class="range-row" style="font-size:12px;">
          <span style="width:86px;">Cad <strong class="mono" id="sim-cad-val">${this.ble.simCadenceRpm}</strong> rpm</span>
          <input type="range" id="sim-cad-slider" min="0" max="115" value="${this.ble.simCadenceRpm}" />
        </div>
      </div>
    `;
  }

  private wireSimDockControls(): void {
    const resSlider = this.hudEl.querySelector('#sim-res-slider') as HTMLInputElement | null;
    const cadSlider = this.hudEl.querySelector('#sim-cad-slider') as HTMLInputElement | null;
    resSlider?.addEventListener('input', () => {
      this.ble.setSimTarget(Number(resSlider.value), this.ble.simCadenceRpm);
    });
    cadSlider?.addEventListener('input', () => {
      this.ble.setSimTarget(this.ble.simResistancePct, Number(cadSlider.value));
    });
    this.hudEl.querySelector('#sim-coast-btn')?.addEventListener('click', () => {
      this.ble.setSimTarget(this.ble.simResistancePct, 0);
    });
  }

  private updateLiveHud(
    tel: BleTelemetry,
    pos: ReturnType<typeof sampleRouteAtDistance>,
    ghostDist: number | null,
    isPaused: boolean
  ): void {
    const setText = (id: string, val: string) => {
      const el = this.hudEl.querySelector(`#${id}`);
      if (el) el.textContent = val;
    };

    setText('hud-speed', formatSpeed(isPaused ? 0 : this.physicsState.speedMps, this.profile.units));
    setText('hud-dist', formatDistance(this.physicsState.distanceM, this.profile.units, 2));
    setText('hud-time', formatDuration(this.elapsedActiveSec));

    // Sync simulator slider displays if keys changed them
    const simRes = this.hudEl.querySelector('#sim-res-slider') as HTMLInputElement | null;
    const simCad = this.hudEl.querySelector('#sim-cad-slider') as HTMLInputElement | null;
    if (simRes) simRes.value = String(this.ble.simResistancePct);
    if (simCad) simCad.value = String(this.ble.simCadenceRpm);
    setText('sim-res-val', `${this.ble.simResistancePct}%`);
    setText('sim-cad-val', `${this.ble.simCadenceRpm}`);

    // Ghost status
    if (ghostDist != null) {
      const gapM = this.physicsState.distanceM - ghostDist;
      const ahead = gapM >= 0;
      const gapStr =
        this.profile.units === 'metric'
          ? `${Math.abs(Math.round(gapM))} m`
          : `${Math.abs(Math.round(gapM * 3.28084))} ft`;
      setText(
        'hud-ghost-status',
        `${this.ghost.label}: ${ahead ? '+' + gapStr + ' ahead' : gapStr + ' behind'}`
      );
    } else {
      setText('hud-ghost-status', `${Math.round(pos.progress * 100)}% of route`);
    }

    // Center warning / pause banner
    const bannerSlot = this.hudEl.querySelector('#hud-banner-slot');
    if (bannerSlot) {
      if (tel.reconnecting || tel.stale || !tel.bridgeConnected) {
        const coasting = !this.physicsState.paused && this.physicsState.speedMps > 0.3;
        bannerSlot.innerHTML = `<div class="hud-center-banner" style="border-color:var(--danger);color:#fca5a5;">Bridge lost — ${coasting ? 'coasting' : 'paused'} (reconnecting automatically…)</div>`;
      } else if (this.checkpointSaveFailed) {
        bannerSlot.innerHTML = `<div class="hud-center-banner" style="border-color:var(--danger);color:#fca5a5;">Crash recovery could not be saved. Keep this tab open until you finish the ride.</div>`;
      } else if (this.manualPause) {
        bannerSlot.innerHTML = `<div class="hud-center-banner">Ride Paused — press Resume or P to continue</div>`;
      } else if (this.physicsState.paused && this.elapsedActiveSec < 2) {
        bannerSlot.innerHTML = `<div class="hud-center-banner">Pedal to start riding! ${this.ble.simEnabled ? '(Adjust Simulator sliders below or press ↑/→)' : '(Ensure Peloton tablet is in Just Ride)'}</div>`;
      } else {
        bannerSlot.innerHTML = '';
      }
    }

    if (this.profile.kidMode) {
      const progEl = this.hudEl.querySelector('#hud-kid-progress') as HTMLElement | null;
      if (progEl) progEl.style.width = `${Math.min(100, Math.round(pos.progress * 100))}%`;
      return;
    }

    // Adult Mode telemetry updates
    setText('hud-watts', String(Math.round(tel.powerW)));
    setText('hud-cadence', String(Math.round(tel.cadenceRpm)));
    setText('hud-hr', tel.hrBpm != null ? String(Math.round(tel.hrBpm)) : '--');
    setText('hud-grade', `${(pos.grade * 100).toFixed(1)}%`);
    setText('hud-fps', `${this.renderer?.currentFps ?? 60} fps`);

    const pZone = getPowerZone(tel.powerW, this.profile.ftpW, this.profile.powerZones);
    const pZoneEl = this.hudEl.querySelector('#hud-pzone') as HTMLElement | null;
    if (pZoneEl) {
      pZoneEl.textContent = `Z${pZone.zone}`;
      pZoneEl.style.color = pZone.color;
    }

    const hZone = getHrZone(tel.hrBpm, this.profile.lthrBpm);
    const hZoneEl = this.hudEl.querySelector('#hud-hzone') as HTMLElement | null;
    if (hZoneEl) {
      hZoneEl.textContent = hZone ? `Z${hZone.zone} ${hZone.name}` : '';
      if (hZone) hZoneEl.style.color = hZone.color;
    }

    // Honest read-only grade cue card
    const cue = computeGradeCue(
      pos.grade * 100,
      this.profile.ftpW,
      tel.cadenceRpm,
      physicsParamsFromProfile(this.profile, this.settings.difficultyPct),
      (w, c) => this.resistanceMap.lookup(w, c)
    );
    const cueCard = this.hudEl.querySelector('#hud-cue-card');
    if (cueCard) {
      cueCard.className = `hud-panel hud-cue-card ${cue.action}`;
    }
    setText('hud-cue-headline', cue.headline);
    setText('hud-cue-band', `Target band: ${cue.targetMinW}–${cue.targetMaxW} W`);
    setText(
      'hud-cue-learned',
      cue.learnedAdvice ||
        (tel.resistancePct != null
          ? `Current resistance: ${tel.resistancePct}% (learning your table: ${this.resistanceMap.totalSamples} pts)`
          : 'Read-only bridge: adjust Peloton knob to hit target band')
    );

    // Elevation sparkline with live rider & ghost markers
    const sparkSlot = this.hudEl.querySelector('#hud-spark-slot');
    if (sparkSlot) {
      const ghostProg = ghostDist != null ? ghostDist / Math.max(1, this.route.lengthM) : null;
      // Rebuild the SVG only when a marker moves a visible step (1/320 of the width).
      const key = `${Math.round(pos.progress * 320)}:${ghostProg == null ? '-' : Math.round(ghostProg * 320)}`;
      if (key !== this.sparkKey || !sparkSlot.firstChild) {
        this.sparkKey = key;
        sparkSlot.innerHTML = buildElevationSparklineSvg(this.route, pos.progress, ghostProg);
      }
    }

    // Structured workout ERG-like target bar
    const wkSlot = this.hudEl.querySelector('#hud-workout-slot');
    if (wkSlot) {
      const wk = this.getCurrentWorkoutStep();
      if (wk) {
        const targetW = Math.round(this.profile.ftpW * wk.step.targetFtpPct);
        const lowW = Math.round(targetW * 0.92);
        const highW = Math.round(targetW * 1.08);
        const maxScale = Math.max(targetW * 1.5, 280);
        const bandLeft = Math.min(95, (lowW / maxScale) * 100);
        const bandWidth = Math.max(6, ((highW - lowW) / maxScale) * 100);
        const actualLeft = Math.min(98, Math.max(1, (tel.powerW / maxScale) * 100));
        const arrow =
          tel.powerW < lowW ? '↑ Add power' : tel.powerW > highW ? '↓ Ease slightly' : '✓ On target';
        const arrowColor =
          tel.powerW < lowW ? 'var(--accent)' : tel.powerW > highW ? 'var(--sky)' : 'var(--sage)';

        wkSlot.innerHTML = `
          <div class="hud-panel hud-workout-bar">
            <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;">
              <strong>${escapeHtml(wk.step.label)} (${wk.stepIdx + 1}/${this.workout.steps.length})</strong>
              <span class="mono" style="color:${arrowColor};font-weight:700;">${arrow} · ${formatDuration(wk.remainingSec)}</span>
            </div>
            <div style="font-size:11px;color:var(--text-muted);margin-top:2px;">
              Target: <strong class="mono" style="color:var(--text);">${targetW} W</strong> (${Math.round(wk.step.targetFtpPct * 100)}% FTP)${wk.step.cadenceTarget ? ` · Cadence ${wk.step.cadenceTarget} rpm` : ''}
            </div>
            <div class="target-meter">
              <div class="target-zone-band" style="left:${bandLeft}%;width:${bandWidth}%;"></div>
              <div class="target-actual-marker" style="left:${actualLeft}%;"></div>
            </div>
          </div>
        `;
      } else {
        wkSlot.innerHTML = '';
      }
    }
  }
}
