import {
  AppSettings,
  AudioCueSettings,
  BleTelemetry,
  CameraMode,
  GhostConfig,
  Profile,
  ProgramRideContext,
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
  computeWorkoutCue,
  physicsParamsFromProfile,
  PhysicsState,
  resolveRouteDistance,
  shouldDefaultLoopRoute,
  stepPhysics,
} from '../engine/physics';
import { sampleRouteAtDistance } from '../engine/routeProcessor';
import { interpolateGhostDistance } from '../engine/ghost';
import { getHrZone, getPowerZone, suggestFtpFromTest } from '../engine/zones';
import { LearnedResistanceMap } from '../engine/resistanceMap';
import {
  computeBestDurationOutputsKj,
  computeLivePrPaceDelta,
  computeLiveSessionAverages,
  computeNormalizedPower,
  computeIntensityFactor,
  computeRideAscentM,
  computeTotalOutputKjFromSamples,
  computeTss,
  computeWorkoutAdherencePct,
  isPowerInStepTarget,
  StandardPrMinutes,
} from '../engine/analytics';
import {
  adjustWorkoutBiasPct,
  clampWorkoutBiasPct,
  computeWorkoutStepJumpOffset,
  formatUpNextStepPreview,
  getEffectiveStepTargetWatts,
  getStackedClassNames,
  getWorkoutStepAtElapsed,
  WORKOUT_BIAS_MAX_PCT,
  WORKOUT_BIAS_MIN_PCT,
  WORKOUT_BIAS_STEP_PCT,
} from '../engine/workoutSteps';
import {
  AudioCueTracker,
  DEFAULT_AUDIO_SETTINGS,
  OfflineAudioEngine,
} from '../audio';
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
import {
  buildLivePowerSparklineSvg,
  LivePowerSparkPoint,
  updatePowerZoneBarElement,
} from './charts';

/** Longest frame the ride clock integrates; longer gaps (a backgrounded tab) are dropped. */
const MAX_FRAME_DT_SEC = 1.0;

interface WakeLockSentinelLike {
  released?: boolean;
  release(): Promise<void>;
  addEventListener?(type: string, listener: () => void): void;
}

interface NavigatorWithWakeLock {
  wakeLock?: {
    request(type: 'screen'): Promise<WakeLockSentinelLike>;
  };
}

interface FullscreenElementLike extends HTMLElement {
  webkitRequestFullscreen?: () => Promise<void> | void;
}

interface FullscreenDocumentLike extends Document {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
}

export interface PrPaceReference {
  minutes: StandardPrMinutes;
  outputKj: number;
  /** Optional second-by-second cumulative kJ curve from the PR ride's best window. */
  cumulativeKj?: number[] | null;
}

export interface RideLaunchOptions {
  profile: Profile;
  route: Route;
  bake: WorldBake;
  workout: Workout;
  ghost: GhostConfig;
  ghostSourceRide: Ride | null;
  settings: AppSettings;
  resumeCheckpoint?: ActiveRideCheckpoint;
  /** Override loop-route mode; defaults ON when a structured workout is longer than the route. */
  loopRoute?: boolean;
  /** Optional target duration in seconds for a timed Free Ride. */
  targetDurationSec?: number | null;
  /** Launch directly in Entertainment / HUD-Only mode (no WebGL render loop). */
  hudOnlyMode?: boolean;
  /** Optional existing standard-duration PR reference for Live PR Pacemaker (±kJ). */
  prPace?: PrPaceReference | null;
  /** Optional Power Zone training program slot context carried through ride & checkpoint. */
  programContext?: ProgramRideContext | null;
}

export interface RideFinishResult {
  ride: Ride;
  suggestedFtpW: number | null;
  completedRoute: boolean;
  programContext?: ProgramRideContext | null;
}

export class RideController {
  private stageEl: HTMLElement;
  private canvasHostEl: HTMLElement;
  private hudEl: HTMLElement;
  private ble: BluetoothManager;
  private resistanceMap: LearnedResistanceMap;
  private renderer: HomeRoadsWorldRenderer | null = null;
  private audioEngine = new OfflineAudioEngine();
  private audioTracker = new AudioCueTracker();

  private rafId: number | null = null;
  private hudOnlyIntervalId: number | null = null;
  private lastTickMs = 0;
  private isActive = false;
  private isFlyThroughOnly = false;
  private manualPause = false;
  private worldLoadedInRenderer = false;

  private profile!: Profile;
  private route!: Route;
  private bake!: WorldBake;
  private workout!: Workout;
  private ghost!: GhostConfig;
  private ghostRide: Ride | null = null;
  private settings!: AppSettings;
  private audioSettings: AudioCueSettings = { ...DEFAULT_AUDIO_SETTINGS };

  private loopRoute = false;
  private targetDurationSec: number | null = null;
  private hudOnlyMode = false;
  private hudScenicMode = false;
  private hudCollapsedPanels = new Set<string>();
  private currentLap = 1;
  private firstLapDurationSec: number | null = null;

  // Priority #2: Workout ergonomics (Step skip offset, intensity bias, adherence, stacked class transitions)
  private workoutOffsetSec = 0;
  private workoutBiasPct = 100;
  private workoutInZoneSec = 0;
  private workoutTargetSec = 0;
  private lastActiveClassTitle: string | null = null;
  private classTransitionBanner: { title: string; untilElapsedSec: number } | null = null;

  // Priority #3: Live session averages & PR pacemaker
  private sumPowerW = 0;
  private sumCadenceRpm = 0;
  private sumResistancePct = 0;
  private resistanceSampleCount = 0;
  private prPace: PrPaceReference | null = null;
  private programContext: ProgramRideContext | null = null;
  private hudDelegationWired = false;

  private physicsState: PhysicsState = { speedMps: 0, distanceM: 0, paused: true };
  private rideStartIso = '';
  private elapsedActiveSec = 0;
  private totalOutputKj = 0;
  private sampleAccumSec = 0;
  private samples: RideSample[] = [];
  private recentPowerPoints: LivePowerSparkPoint[] = [];
  private newResistanceSamples: ResistanceSample[] = [];
  private hrZoneSeconds: Record<string, number> = {};
  private powerZoneSeconds: Record<number, number> = {};
  private ftpTestPowerSamples: number[] = [];
  private lastCheckpointSec = 0;
  private hudRenderAccum = 0;
  private sparkKey = '';
  private powerSparkKey = '';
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

  private wakeLock: WakeLockSentinelLike | null = null;
  private keyHandler: (e: KeyboardEvent) => void;
  private visibilityHandler: () => void;
  private fullscreenHandler: () => void;
  private pageHideHandler: () => void;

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
    this.wireHudDelegation();

    this.keyHandler = (e: KeyboardEvent) => this.handleKeyDown(e);
    this.visibilityHandler = () => {
      if (this.isActive && !this.isFlyThroughOnly && typeof document !== 'undefined' && document.visibilityState === 'visible') {
        void this.acquireWakeLock();
      }
    };
    this.fullscreenHandler = () => this.syncFullscreenButton();
    this.pageHideHandler = () => this.releaseWakeLock();
  }

  public async acquireWakeLock(): Promise<boolean> {
    if (typeof navigator === 'undefined') return false;
    const wl = (navigator as unknown as NavigatorWithWakeLock).wakeLock;
    if (!wl || typeof wl.request !== 'function') return false;
    if (this.wakeLock && !this.wakeLock.released) return true;
    try {
      const sentinel = await wl.request('screen');
      if (!this.isActive) {
        await sentinel.release().catch(() => {});
        return false;
      }
      this.wakeLock = sentinel;
      sentinel.addEventListener?.('release', () => {
        if (this.wakeLock === sentinel) this.wakeLock = null;
      });
      return true;
    } catch {
      return false;
    }
  }

  public releaseWakeLock(): void {
    const sentinel = this.wakeLock;
    this.wakeLock = null;
    if (sentinel) {
      void sentinel.release().catch(() => {});
    }
  }

  private isFullscreenActive(): boolean {
    if (typeof document === 'undefined') return false;
    const doc = document as FullscreenDocumentLike;
    return Boolean(doc.fullscreenElement || doc.webkitFullscreenElement);
  }

  private async toggleFullscreen(): Promise<void> {
    if (typeof document === 'undefined') return;
    const doc = document as FullscreenDocumentLike;
    const target = this.stageEl as FullscreenElementLike;
    try {
      if (this.isFullscreenActive()) {
        if (typeof doc.exitFullscreen === 'function') await doc.exitFullscreen();
        else if (typeof doc.webkitExitFullscreen === 'function') await doc.webkitExitFullscreen();
      } else {
        if (typeof target.requestFullscreen === 'function') await target.requestFullscreen();
        else if (typeof target.webkitRequestFullscreen === 'function') await target.webkitRequestFullscreen();
      }
    } catch {
      // Fullscreen may be disallowed by browser policy; ignore cleanly.
    }
    this.syncFullscreenButton();
  }

  private syncFullscreenButton(): void {
    const btn = this.hudEl?.querySelector('#hud-fullscreen-btn');
    if (!btn) return;
    const full = this.isFullscreenActive();
    btn.textContent = full ? '⛶ Exit Full' : '⛶ Fullscreen';
    btn.setAttribute('aria-pressed', String(full));
    btn.classList.toggle('btn-sage', full);
  }

  public dispose(): void {
    this.stopLoop();
  }

  /** Call synchronously in a user-gesture handler (e.g., clicking Start Ride) to unlock Web Audio. */
  public unlockAudio(): void {
    this.audioEngine.unlock();
  }

  private ensureRenderer(): HomeRoadsWorldRenderer {
    if (!this.renderer) {
      this.renderer = new HomeRoadsWorldRenderer(this.canvasHostEl);
    }
    return this.renderer;
  }

  private ensureWorldLoadedInRenderer(): void {
    const r = this.ensureRenderer();
    r.resize();
    if (!this.worldLoadedInRenderer) {
      r.setRiderColor(this.profile.avatarColor);
      r.loadWorld(this.route, this.bake);
      r.stopFlyThrough();
      r.setCameraMode(this.settings.cameraMode);
      r.setEnvironment(this.settings.weather, this.settings.timeOfDay);
      this.worldLoadedInRenderer = true;
    }
  }

  public startPreviewFlyThrough(route: Route, bake: WorldBake, settings: AppSettings): void {
    this.stopLoop();
    this.route = route;
    this.bake = bake;
    this.settings = { ...settings };
    this.hudOnlyMode = false;
    this.worldLoadedInRenderer = false;
    this.isFlyThroughOnly = true;
    this.isActive = true;

    this.stageEl.classList.remove('hud-only-mode');
    this.canvasHostEl.style.display = '';
    this.stageEl.classList.add('active');
    document.body.style.overflow = 'hidden';
    const r = this.ensureRenderer();
    r.resize();
    r.loadWorld(route, bake);
    r.setEnvironment(settings.weather, settings.timeOfDay);
    r.startFlyThrough(0);

    this.renderFlyThroughHud();
    this.lastTickMs = performance.now();
    this.startScheduler();
  }

  /** True while a ride or fly-through is on screen. */
  public get active(): boolean {
    return this.isActive;
  }

  /** The aerial photo for a world that was opened without it. Ignored once that world is closed. */
  public addLatePhoto(bake: WorldBake, url: string): void {
    if (this.isActive && this.worldLoadedInRenderer) {
      this.renderer?.addLatePhoto(bake, url).catch(() => {});
    }
  }

  public startRide(opts: RideLaunchOptions): void {
    this.stopLoop();
    this.profile = opts.profile;
    this.route = opts.route;
    this.bake = opts.bake;
    this.workout = opts.workout;
    this.ghost = opts.ghost;
    this.ghostRide = opts.ghostSourceRide;
    this.settings = {
      ...opts.settings,
      audioCues: {
        ...DEFAULT_AUDIO_SETTINGS,
        ...(opts.settings.audioCues || {}),
      },
    };
    this.audioSettings = { ...this.settings.audioCues! };
    this.audioEngine.updateSettings(this.audioSettings);
    this.audioEngine.unlock();
    this.audioTracker.reset();

    this.isFlyThroughOnly = false;
    this.isActive = true;
    this.manualPause = false;
    this.worldLoadedInRenderer = false;

    // Default kid mode to a friendlier grade scale if still at 100%
    if (this.profile.kidMode && this.settings.difficultyPct > 80) {
      this.settings.difficultyPct = 60;
    }

    // Default Loop Route ON when a structured workout is longer than the route;
    // when resuming from a crash-recovery checkpoint, restore its saved loopRoute & timer.
    const autoLoop = shouldDefaultLoopRoute(this.route, this.workout, this.profile);
    this.loopRoute =
      opts.loopRoute !== undefined
        ? opts.loopRoute
        : opts.resumeCheckpoint?.loopRoute !== undefined
        ? opts.resumeCheckpoint.loopRoute
        : autoLoop;
    const rawTargetDuration =
      opts.targetDurationSec !== undefined
        ? opts.targetDurationSec
        : opts.resumeCheckpoint?.targetDurationSec;
    this.targetDurationSec =
      this.workout.steps.length === 0 && rawTargetDuration && rawTargetDuration > 0
        ? Math.round(rawTargetDuration)
        : null;
    this.hudOnlyMode =
      opts.hudOnlyMode !== undefined ? opts.hudOnlyMode : Boolean(this.settings.hudOnlyMode);
    this.hudScenicMode = Boolean(this.settings.hudScenicMode);
    this.hudCollapsedPanels = new Set(
      Array.isArray(this.settings.hudCollapsedPanels) ? this.settings.hudCollapsedPanels : []
    );
    this.prPace = opts.prPace ?? null;
    this.programContext = opts.programContext
      ? { ...opts.programContext }
      : opts.resumeCheckpoint?.programContext
      ? { ...opts.resumeCheckpoint.programContext }
      : null;
    this.lastActiveClassTitle = null;
    this.classTransitionBanner = null;

    if (opts.resumeCheckpoint) {
      this.rideStartIso = opts.resumeCheckpoint.startTime;
      this.elapsedActiveSec = opts.resumeCheckpoint.elapsedSec;
      this.samples = [...opts.resumeCheckpoint.samples];
      this.physicsState = {
        speedMps: 0,
        distanceM: opts.resumeCheckpoint.distanceM,
        paused: true,
      };
      this.totalOutputKj = computeTotalOutputKjFromSamples(this.samples);
      this.firstLapDurationSec =
        typeof opts.resumeCheckpoint.firstLapDurationSec === 'number'
          ? opts.resumeCheckpoint.firstLapDurationSec
          : this.route.lengthM > 0 && this.physicsState.distanceM >= this.route.lengthM
          ? (this.samples.find((s) => s.distanceM >= this.route.lengthM)?.t ?? null)
          : null;
      this.workoutOffsetSec =
        typeof opts.resumeCheckpoint.workoutOffsetSec === 'number'
          ? opts.resumeCheckpoint.workoutOffsetSec
          : 0;
      this.workoutBiasPct =
        typeof opts.resumeCheckpoint.workoutBiasPct === 'number'
          ? clampWorkoutBiasPct(opts.resumeCheckpoint.workoutBiasPct)
          : 100;
    } else {
      this.rideStartIso = new Date().toISOString();
      this.elapsedActiveSec = 0;
      this.samples = [];
      this.physicsState = { speedMps: 0, distanceM: 0, paused: true };
      this.totalOutputKj = 0;
      this.firstLapDurationSec = null;
      this.workoutOffsetSec = 0;
      this.workoutBiasPct = 100;
    }

    this.currentLap = resolveRouteDistance(this.physicsState.distanceM, this.route.lengthM, this.loopRoute).lap;
    this.sampleAccumSec = 0;
    this.newResistanceSamples = [];
    this.hrZoneSeconds = {};
    this.powerZoneSeconds = {};
    this.ftpTestPowerSamples = [];
    this.recentPowerPoints = [];
    this.workoutInZoneSec = 0;
    this.workoutTargetSec = 0;
    this.sumPowerW = 0;
    this.sumCadenceRpm = 0;
    this.sumResistancePct = 0;
    this.resistanceSampleCount = 0;

    // A resumed ride keeps the zone time, session averages, adherence, 2-min power sparkline, and FTP-test watts it had before reload.
    const tailMinT = Math.max(0, this.elapsedActiveSec - 125);
    for (const s of this.samples) {
      this.sumPowerW += s.power;
      this.sumCadenceRpm += s.cadence;
      if (s.resistance != null) {
        this.sumResistancePct += s.resistance;
        this.resistanceSampleCount++;
      }
      const hrz = getHrZone(s.hr, this.profile.lthrBpm);
      if (hrz) this.hrZoneSeconds[hrz.zone] = (this.hrZoneSeconds[hrz.zone] || 0) + 1;
      const pwz = getPowerZone(s.power, this.profile.ftpW, this.profile.powerZones);
      this.powerZoneSeconds[pwz.zone] = (this.powerZoneSeconds[pwz.zone] || 0) + 1;
      const wkStep =
        typeof s.workoutStepIdx === 'number' && this.workout.steps[s.workoutStepIdx]
          ? this.workout.steps[s.workoutStepIdx]
          : this.getWorkoutStepAt(s.t)?.step ?? null;
      const targetW =
        typeof s.workoutTargetW === 'number' && s.workoutTargetW > 0
          ? s.workoutTargetW
          : wkStep
          ? getEffectiveStepTargetWatts(wkStep, this.profile.ftpW, this.workoutBiasPct)
          : null;
      if (wkStep?.isFtpTestBlock) {
        this.ftpTestPowerSamples.push(s.power);
      }
      if (wkStep && targetW != null) {
        this.workoutTargetSec++;
        if (isPowerInStepTarget(s.power, targetW, this.profile.ftpW, this.profile.powerZones)) {
          this.workoutInZoneSec++;
        }
      }
      if (s.t >= tailMinT) {
        this.recentPowerPoints.push({
          t: s.t,
          power: s.power,
          targetW,
        });
      }
    }

    this.lastCheckpointSec = this.elapsedActiveSec;
    this.hudRenderAccum = 1;
    this.sparkKey = '';
    this.powerSparkKey = '';
    this.checkpointSaveFailed = false;
    this.checkpointSaveQueued = false;
    this.checkpointSession = newCheckpointSession();
    this.checkpointPersistEnabled = true;

    this.ble.setSimLthr(this.profile.lthrBpm);

    this.stageEl.classList.add('active');
    document.body.style.overflow = 'hidden';

    if (this.hudOnlyMode) {
      this.stageEl.classList.add('hud-only-mode');
      this.stageEl.classList.remove('hud-scenic-mode');
      this.canvasHostEl.style.display = 'none';
    } else {
      this.stageEl.classList.remove('hud-only-mode');
      this.stageEl.classList.toggle('hud-scenic-mode', !this.profile.kidMode && this.hudScenicMode);
      this.canvasHostEl.style.display = '';
      this.ensureWorldLoadedInRenderer();
    }

    window.addEventListener('keydown', this.keyHandler);
    document.addEventListener('visibilitychange', this.visibilityHandler);
    document.addEventListener('fullscreenchange', this.fullscreenHandler);
    document.addEventListener('webkitfullscreenchange', this.fullscreenHandler);
    window.addEventListener('pagehide', this.pageHideHandler);
    void this.acquireWakeLock();
    this.renderRideHudSkeleton();
    this.lastTickMs = performance.now();
    this.startScheduler();
  }

  private startScheduler(): void {
    this.stopScheduler();
    if (!this.isActive) return;
    if (this.hudOnlyMode && !this.isFlyThroughOnly) {
      // Entertainment / HUD-Only mode: lightweight 4 Hz timer, 0 WebGL frames
      this.hudOnlyIntervalId = window.setInterval(() => this.tick(), 250);
    } else {
      this.loop();
    }
  }

  private loop(): void {
    if (!this.isActive) return;
    if (!this.hudOnlyMode || this.isFlyThroughOnly) {
      this.rafId = requestAnimationFrame(() => this.loop());
    }
    this.tick();
  }

  private stopScheduler(): void {
    if (this.rafId != null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.hudOnlyIntervalId != null) {
      window.clearInterval(this.hudOnlyIntervalId);
      this.hudOnlyIntervalId = null;
    }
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
      if (!this.hudOnlyMode) {
        const order: CameraMode[] = ['chase', 'cockpit', 'scenic'];
        const next = order[(order.indexOf(this.settings.cameraMode) + 1) % order.length];
        this.setCamera(next);
      }
    } else if (e.key.toLowerCase() === 'w') {
      if (!this.hudOnlyMode) {
        const order: WeatherPreset[] = ['clear', 'october', 'snow'];
        const next = order[(order.indexOf(this.settings.weather) + 1) % order.length];
        this.setWeather(next);
      }
    } else if (e.key.toLowerCase() === 'p') {
      this.toggleManualPause();
    } else if (e.key.toLowerCase() === 'm') {
      this.updateAudioSettings({ muted: !this.audioSettings.muted });
    } else if (e.key.toLowerCase() === 'h') {
      this.toggleHudOnlyMode();
    } else if (e.key.toLowerCase() === 's') {
      if (!this.hudOnlyMode && !this.profile.kidMode) {
        this.toggleScenicHud();
      }
    } else if (e.key === '[' && this.workout.steps.length > 0 && !this.profile.kidMode) {
      this.adjustWorkoutBias(-WORKOUT_BIAS_STEP_PCT);
    } else if (e.key === ']' && this.workout.steps.length > 0 && !this.profile.kidMode) {
      this.adjustWorkoutBias(WORKOUT_BIAS_STEP_PCT);
    } else if (e.key.toLowerCase() === 'f') {
      void this.toggleFullscreen();
    }
  }

  public skipWorkoutStep(direction: 'prev' | 'next'): boolean {
    if (!this.workout || this.workout.steps.length === 0) return false;
    const prevActive = this.getCurrentWorkoutStep();
    const jump = computeWorkoutStepJumpOffset(
      this.workout.steps,
      this.elapsedActiveSec,
      this.workoutOffsetSec ?? 0,
      direction
    );
    if (!jump) return false;
    this.workoutOffsetSec = jump.offsetSec;
    this.audioTracker?.notifyStepJump(prevActive?.stepIdx === jump.targetStepIdx);
    this.powerSparkKey = '';
    this.hudRenderAccum = 1;
    return true;
  }

  public adjustWorkoutBias(deltaPct: number): number {
    const next = adjustWorkoutBiasPct(this.workoutBiasPct ?? 100, deltaPct);
    if (next === this.workoutBiasPct) return next;
    this.workoutBiasPct = next;
    const wk = this.getCurrentWorkoutStep();
    if (wk && this.recentPowerPoints && this.recentPowerPoints.length > 0) {
      this.recentPowerPoints[this.recentPowerPoints.length - 1].targetW = getEffectiveStepTargetWatts(
        wk.step,
        this.profile.ftpW,
        this.workoutBiasPct
      );
    }
    this.powerSparkKey = '';
    this.hudRenderAccum = 1;
    return this.workoutBiasPct;
  }

  public resetWorkoutBias(): number {
    return this.adjustWorkoutBias(100 - (this.workoutBiasPct ?? 100));
  }

  public toggleScenicHud(): void {
    if (this.hudOnlyMode || this.profile?.kidMode) return;
    this.hudScenicMode = !this.hudScenicMode;
    this.settings.hudScenicMode = this.hudScenicMode;
    this.stageEl.classList.toggle('hud-scenic-mode', this.hudScenicMode);
    const btn = this.hudEl.querySelector('#hud-scenic-btn');
    if (btn) {
      btn.setAttribute('aria-pressed', String(this.hudScenicMode));
      btn.classList.toggle('btn-sage', this.hudScenicMode);
      btn.textContent = this.hudScenicMode ? '👁 Full HUD' : '🌿 Scenic';
    }
    this.onSettingsChangedCb?.(this.settings);
  }

  public toggleHudPanel(panelId: string): void {
    if (!panelId) return;
    if (!this.hudCollapsedPanels) this.hudCollapsedPanels = new Set();
    if (this.hudCollapsedPanels.has(panelId)) {
      this.hudCollapsedPanels.delete(panelId);
    } else {
      this.hudCollapsedPanels.add(panelId);
    }
    const isCollapsed = this.hudCollapsedPanels.has(panelId);
    const panel = this.hudEl.querySelector(`[data-hud-panel="${panelId}"]`);
    if (panel) {
      panel.classList.toggle('collapsed', isCollapsed);
      const toggleBtn = panel.querySelector(`[data-toggle-panel="${panelId}"]`);
      if (toggleBtn) {
        toggleBtn.setAttribute('aria-expanded', String(!isCollapsed));
      }
    }
    this.settings.hudCollapsedPanels = [...this.hudCollapsedPanels];
    this.onSettingsChangedCb?.(this.settings);
  }

  private toggleManualPause(): void {
    this.manualPause = !this.manualPause;
    const btn = this.hudEl.querySelector('#hud-pause-btn');
    if (btn) btn.textContent = this.manualPause ? 'Resume' : 'Pause';
  }

  private toggleLoopRoute(): void {
    this.loopRoute = !this.loopRoute;
    const btn = this.hudEl.querySelector('#hud-loop-btn');
    if (btn) {
      btn.textContent = `Loop: ${this.loopRoute ? 'ON' : 'OFF'}`;
      btn.classList.toggle('btn-sage', this.loopRoute);
      btn.setAttribute('aria-pressed', String(this.loopRoute));
    }
  }

  private toggleHudOnlyMode(): void {
    this.hudOnlyMode = !this.hudOnlyMode;
    this.settings.hudOnlyMode = this.hudOnlyMode;
    this.onSettingsChangedCb?.(this.settings);

    if (this.hudOnlyMode) {
      this.stageEl.classList.add('hud-only-mode');
      this.stageEl.classList.remove('hud-scenic-mode');
      this.canvasHostEl.style.display = 'none';
    } else {
      this.stageEl.classList.remove('hud-only-mode');
      this.stageEl.classList.toggle('hud-scenic-mode', !this.profile.kidMode && this.hudScenicMode);
      this.canvasHostEl.style.display = '';
      this.ensureWorldLoadedInRenderer();
    }

    this.sparkKey = '';
    this.powerSparkKey = '';
    this.hudRenderAccum = 1;
    this.renderRideHudSkeleton();
    this.lastTickMs = performance.now();
    this.startScheduler();
  }

  private updateAudioSettings(patch: Partial<AudioCueSettings>): void {
    this.audioEngine.unlock();
    this.audioSettings = this.audioEngine.updateSettings(patch);
    this.settings.audioCues = { ...this.audioSettings };
    this.onSettingsChangedCb?.(this.settings);
    this.syncAudioButtons();
  }

  private syncAudioButtons(): void {
    const muteBtn = this.hudEl.querySelector('#hud-audio-mute-btn');
    if (muteBtn) {
      muteBtn.textContent = this.audioSettings.muted ? '🔇 Muted' : '🔊 Audio';
      muteBtn.setAttribute('aria-pressed', String(!this.audioSettings.muted));
      muteBtn.classList.toggle('btn-sage', !this.audioSettings.muted);
    }
    const voiceBtn = this.hudEl.querySelector('#hud-audio-voice-btn');
    if (voiceBtn) {
      voiceBtn.textContent = this.audioSettings.voiceEnabled ? '🗣️ Voice: ON' : '🗣️ Voice: OFF';
      voiceBtn.setAttribute('aria-pressed', String(this.audioSettings.voiceEnabled));
      voiceBtn.classList.toggle('btn-sage', this.audioSettings.voiceEnabled && !this.audioSettings.muted);
    }
    const nudgeBtn = this.hudEl.querySelector('#hud-audio-nudge-btn');
    if (nudgeBtn) {
      nudgeBtn.textContent = this.audioSettings.outOfZoneNudge ? '🔔 Nudge: ON' : '🔔 Nudge: OFF';
      nudgeBtn.setAttribute('aria-pressed', String(this.audioSettings.outOfZoneNudge));
      nudgeBtn.classList.toggle('btn-sage', this.audioSettings.outOfZoneNudge && !this.audioSettings.muted);
    }
    const volSlider = this.hudEl.querySelector('#hud-audio-vol-slider') as HTMLInputElement | null;
    if (volSlider) {
      volSlider.value = String(Math.round(this.audioSettings.volume * 100));
    }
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
      this.route.lengthM,
      this.loopRoute
    );
  }

  private getWorkoutTotalSec(): number {
    if (!this.workout || this.workout.steps.length === 0) return 0;
    return this.workout.steps.reduce((s, st) => s + st.durationSec, 0);
  }

  private getTargetDurationSec(): number | null {
    const wkTotal = this.getWorkoutTotalSec();
    if (wkTotal > 0) return wkTotal;
    return this.targetDurationSec;
  }

  private getWorkoutElapsedSec(): number {
    return Math.max(0, this.elapsedActiveSec + (this.workoutOffsetSec ?? 0));
  }

  private getCurrentWorkoutStep() {
    return this.getWorkoutStepAt(this.getWorkoutElapsedSec());
  }

  private getWorkoutStepAt(workoutElapsedSec: number) {
    if (!this.workout || this.workout.steps.length === 0) return null;
    return getWorkoutStepAtElapsed(this.workout.steps, workoutElapsedSec);
  }

  private getTargetRemainingSec(): number | null {
    const wkTotal = this.getWorkoutTotalSec();
    if (wkTotal > 0) {
      return Math.max(0, wkTotal - this.getWorkoutElapsedSec());
    }
    if (this.targetDurationSec != null && this.targetDurationSec > 0) {
      return Math.max(0, this.targetDurationSec - this.elapsedActiveSec);
    }
    return null;
  }

  private tick(): void {
    if (!this.isActive) return;

    const now = performance.now();
    // stepPhysics sub-steps at 0.1 s, so a long frame is safe to integrate. The 1 s
    // cap only bounds the jump after a backgrounded tab.
    const dt = Math.min(MAX_FRAME_DT_SEC, Math.max(0.001, (now - this.lastTickMs) / 1000));
    this.lastTickMs = now;

    if (this.isFlyThroughOnly) {
      this.renderer?.updateRiderPosition(0, 0, 0, null);
      return;
    }

    const tel = this.ble.telemetry;
    const loopRoute = Boolean(this.loopRoute);
    const preRoutePos = resolveRouteDistance(this.physicsState.distanceM, this.route.lengthM, loopRoute);
    const pos = sampleRouteAtDistance(this.route, preRoutePos.routeDistM);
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

    const postRoutePos = resolveRouteDistance(this.physicsState.distanceM, this.route.lengthM, loopRoute);
    this.currentLap = postRoutePos.lap;
    const livePos = sampleRouteAtDistance(this.route, postRoutePos.routeDistM);

    const isPaused = this.manualPause || this.physicsState.paused;

    // 1 Hz recorder & live kJ integral (paused time excluded)
    if (!isPaused) {
      const activePowerW = signalLost ? 0 : Math.max(0, tel.powerW);
      this.elapsedActiveSec += dt;
      this.totalOutputKj = (this.totalOutputKj || 0) + (activePowerW * dt) / 1000;
      if (
        this.firstLapDurationSec == null &&
        this.route.lengthM > 0 &&
        this.physicsState.distanceM >= this.route.lengthM
      ) {
        this.firstLapDurationSec = Math.max(1, Math.round(this.elapsedActiveSec));
      }
      this.sampleAccumSec += dt;

      while (this.sampleAccumSec >= 1.0) {
        this.sampleAccumSec -= 1.0;
        const powerW = signalLost ? 0 : tel.powerW;
        const cadenceRpm = signalLost ? 0 : tel.cadenceRpm;
        const sampleRoutePos = resolveRouteDistance(this.physicsState.distanceM, this.route.lengthM, loopRoute);
        const samplePos = sampleRouteAtDistance(this.route, sampleRoutePos.routeDistM);
        const sampleT = Math.floor(this.elapsedActiveSec - this.sampleAccumSec);
        const wkAtSample = this.getWorkoutStepAt(
          Math.max(0, sampleT + (this.workoutOffsetSec ?? 0))
        );
        const biasPct = this.workoutBiasPct ?? 100;
        const sampleTargetW = wkAtSample
          ? getEffectiveStepTargetWatts(wkAtSample.step, this.profile.ftpW, biasPct)
          : null;

        const rec: RideSample = {
          t: sampleT,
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
          ...(wkAtSample ? { workoutStepIdx: wkAtSample.stepIdx, workoutTargetW: sampleTargetW! } : {}),
        };
        this.samples.push(rec);

        // Incremental session average accumulators
        this.sumPowerW = (this.sumPowerW ?? 0) + rec.power;
        this.sumCadenceRpm = (this.sumCadenceRpm ?? 0) + rec.cadence;
        if (rec.resistance != null) {
          this.sumResistancePct = (this.sumResistancePct ?? 0) + rec.resistance;
          this.resistanceSampleCount = (this.resistanceSampleCount ?? 0) + 1;
        }

        // Structured workout time-in-target-zone adherence tracking
        if (wkAtSample && sampleTargetW != null) {
          this.workoutTargetSec = (this.workoutTargetSec ?? 0) + 1;
          if (isPowerInStepTarget(rec.power, sampleTargetW, this.profile.ftpW, this.profile.powerZones)) {
            this.workoutInZoneSec = (this.workoutInZoneSec ?? 0) + 1;
          }
        }

        // Keep 2-minute live power/target sparkline buffer
        if (this.recentPowerPoints) {
          this.recentPowerPoints.push({
            t: rec.t,
            power: rec.power,
            targetW: sampleTargetW,
          });
          const cutoffT = rec.t - 125;
          while (this.recentPowerPoints.length > 0 && this.recentPowerPoints[0].t < cutoffT) {
            this.recentPowerPoints.shift();
          }
        }

        // Accumulate HR & Power zone seconds
        const hrz = getHrZone(tel.hrBpm, this.profile.lthrBpm);
        if (hrz) {
          this.hrZoneSeconds[hrz.zone] = (this.hrZoneSeconds[hrz.zone] || 0) + 1;
        }
        const pwz = getPowerZone(powerW, this.profile.ftpW, this.profile.powerZones);
        this.powerZoneSeconds[pwz.zone] = (this.powerZoneSeconds[pwz.zone] || 0) + 1;

        // Track learned resistance-to-watts mapping (live data only)
        if (!signalLost && tel.resistancePct != null && cadenceRpm >= 35 && powerW > 10) {
          this.resistanceMap?.addSample(tel.resistancePct, cadenceRpm, powerW);
          this.newResistanceSamples?.push({
            resistancePct: tel.resistancePct,
            cadenceRpm,
            powerW,
            timestamp: Date.now(),
          });
        }

        // Track FTP test block samples
        if (wkAtSample?.step.isFtpTestBlock) {
          this.ftpTestPowerSamples?.push(powerW);
        }

        // Reload checkpoint every 10 active seconds.
        if (this.elapsedActiveSec - this.lastCheckpointSec >= 10) {
          this.lastCheckpointSec = this.elapsedActiveSec;
          this.scheduleCheckpointSave();
        }
      }
    }

    // Offline audio cues (countdown, transitions, voice, optional out-of-zone nudge)
    if (!this.profile.kidMode && this.audioTracker && this.audioEngine && this.audioSettings) {
      const wkNow = this.getCurrentWorkoutStep();
      const targetRemainingSec = this.getTargetRemainingSec();
      const targetFinished = targetRemainingSec != null && targetRemainingSec <= 0;

      // Detect visual class transition inside a stacked workout
      if (wkNow?.step.classTitle) {
        if (
          this.lastActiveClassTitle != null &&
          wkNow.step.classTitle !== this.lastActiveClassTitle
        ) {
          this.classTransitionBanner = {
            title: wkNow.step.classTitle,
            untilElapsedSec: this.elapsedActiveSec + 8,
          };
        }
        this.lastActiveClassTitle = wkNow.step.classTitle;
      }

      this.audioTracker.tick(
        {
          elapsedSec: this.elapsedActiveSec,
          paused: isPaused,
          powerW: signalLost ? 0 : tel.powerW,
          ftpW: this.profile.ftpW,
          step: wkNow?.step ?? null,
          stepIndex: wkNow?.stepIdx ?? -1,
          stepRemainingSec: wkNow?.remainingSec ?? 0,
          targetRemainingSec,
          targetFinished,
          isStructuredWorkout: this.workout.steps.length > 0,
          biasPct: this.workoutBiasPct ?? 100,
        },
        this.audioSettings,
        this.audioEngine
      );
    }

    const ghostDist = this.getGhostDistanceM();
    if (!this.hudOnlyMode) {
      const ghostRenderDist =
        ghostDist != null && loopRoute && this.route.lengthM > 0
          ? ghostDist % this.route.lengthM
          : ghostDist;
      this.renderer?.updateRiderPosition(
        postRoutePos.routeDistM,
        isPaused ? 0 : this.physicsState.speedMps,
        isPaused ? 0 : tel.cadenceRpm,
        ghostRenderDist,
        isPaused
      );
    }

    // Update DOM HUD at ~4–5 Hz
    this.hudRenderAccum += dt;
    if (this.hudRenderAccum >= 0.2) {
      this.hudRenderAccum = 0;
      this.updateLiveHud(tel, livePos, ghostDist, isPaused);
    }

    // Auto-complete upon crossing finish line (only when Loop Route is OFF)
    if (!loopRoute && postRoutePos.finished && this.samples.length >= 3) {
      void this.finishRide(true);
    }
  }

  public async finishRide(completedRoute = false): Promise<void> {
    if (!this.isActive || this.isFlyThroughOnly) return;
    this.stopLoop();
    this.audioEngine.cancelSpeech();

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

    const ascentM = computeRideAscentM(samples, this.route.lengthM, this.loopRoute);

    const totalOutputKj = Number(this.totalOutputKj.toFixed(1));
    const bestDurationKj = computeBestDurationOutputsKj(samples);
    const normalizedPowerW =
      samples.length >= 30 ? computeNormalizedPower(samples) : avgPowerW;
    const intensityFactor = computeIntensityFactor(normalizedPowerW, this.profile.ftpW);
    const tss = computeTss(durationSec, normalizedPowerW, intensityFactor, this.profile.ftpW);
    const workoutAdherencePct = computeWorkoutAdherencePct(
      this.workoutInZoneSec ?? 0,
      this.workoutTargetSec ?? 0
    );
    const stackedWorkoutNames = getStackedClassNames(this.workout.steps);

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
      totalOutputKj,
      ftpW: this.profile.ftpW,
      normalizedPowerW,
      tss,
      ...(Object.keys(bestDurationKj).length > 0 ? { bestDurationKj } : {}),
      ...(this.loopRoute ? { loopRoute: true } : {}),
      ...(this.firstLapDurationSec != null ? { firstLapDurationSec: this.firstLapDurationSec } : {}),
      ...(this.workout.steps.length > 0 ? { workoutSteps: this.workout.steps.map((s) => ({ ...s })) } : {}),
      ...(workoutAdherencePct != null
        ? {
            workoutAdherencePct,
            workoutInZoneSec: this.workoutInZoneSec,
            workoutTargetSec: this.workoutTargetSec,
          }
        : {}),
      ...(this.workout.steps.length > 0 && (this.workoutBiasPct ?? 100) !== 100
        ? { workoutBiasPct: this.workoutBiasPct }
        : {}),
      ...(stackedWorkoutNames.length > 1 ? { stackedWorkoutNames } : {}),
      ...(this.programContext ? { programContext: { ...this.programContext } } : {}),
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

    const hasFtpTestSteps =
      this.workout.category === 'ftp-test' ||
      this.workout.steps.some((s) => s.isFtpTestBlock);
    const ftpTestWorkoutId = this.workout.id.includes('ramp-test') ? 'ramp-test' : this.workout.id;
    const suggestedFtpW = hasFtpTestSteps
      ? suggestFtpFromTest(ftpTestWorkoutId, this.ftpTestPowerSamples)
      : null;

    const actuallyCompleted =
      completedRoute || (this.route.lengthM > 0 && this.physicsState.distanceM >= this.route.lengthM * 0.98);

    this.onFinishCb?.({
      ride,
      suggestedFtpW,
      completedRoute: actuallyCompleted,
      programContext: this.programContext ? { ...this.programContext } : null,
    });
  }

  public exitFlyThrough(): void {
    this.stopLoop();
    this.renderer?.stopFlyThrough();
    this.onExitFlyThroughCb?.();
  }

  private stopLoop(): void {
    this.isActive = false;
    this.stopScheduler();
    this.releaseWakeLock();
    if (this.checkpointSaveTimer != null) {
      window.clearTimeout(this.checkpointSaveTimer);
      this.checkpointSaveTimer = null;
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this.keyHandler);
      window.removeEventListener('pagehide', this.pageHideHandler);
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityHandler);
      document.removeEventListener('fullscreenchange', this.fullscreenHandler);
      document.removeEventListener('webkitfullscreenchange', this.fullscreenHandler);
      if (this.isFullscreenActive()) {
        const doc = document as FullscreenDocumentLike;
        void (doc.exitFullscreen?.() ?? doc.webkitExitFullscreen?.());
      }
      document.body.style.overflow = '';
    }
    this.stageEl.classList.remove('active', 'hud-only-mode', 'hud-scenic-mode');
    this.canvasHostEl.style.display = '';
  }

  private buildCheckpoint(): ActiveRideCheckpoint {
    const stackedNames = getStackedClassNames(this.workout.steps);
    return {
      profileId: this.profile.id,
      routeId: this.route.id,
      workoutId: this.workout.id,
      startTime: this.rideStartIso,
      elapsedSec: Math.floor(this.elapsedActiveSec),
      distanceM: this.physicsState.distanceM,
      samples: this.samples.slice(),
      savedAt: Date.now(),
      targetDurationSec: this.targetDurationSec,
      loopRoute: this.loopRoute,
      firstLapDurationSec: this.firstLapDurationSec,
      ...(this.workoutOffsetSec ? { workoutOffsetSec: this.workoutOffsetSec } : {}),
      ...((this.workoutBiasPct ?? 100) !== 100 ? { workoutBiasPct: this.workoutBiasPct } : {}),
      ...(this.workout.steps.length > 0
        ? {
            workoutName: this.workout.name,
            workoutSteps: this.workout.steps.map((s) => ({ ...s })),
          }
        : {}),
      ...(stackedNames.length > 1 ? { stackedWorkoutNames: stackedNames } : {}),
      ...(this.programContext ? { programContext: { ...this.programContext } } : {}),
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

  private renderAudioControlsHtml(): string {
    return `
      <div class="hud-audio-controls">
        <button class="btn btn-sm ${!this.audioSettings.muted ? 'btn-sage' : ''}" id="hud-audio-mute-btn" aria-pressed="${!this.audioSettings.muted}" title="Mute / Unmute audio cues (M)">
          ${this.audioSettings.muted ? '🔇 Muted' : '🔊 Audio'}
        </button>
        <input type="range" id="hud-audio-vol-slider" min="0" max="100" value="${Math.round(this.audioSettings.volume * 100)}" aria-label="Audio cue volume" title="Audio cue volume" class="hud-vol-slider" />
        <button class="btn btn-sm ${this.audioSettings.voiceEnabled && !this.audioSettings.muted ? 'btn-sage' : ''}" id="hud-audio-voice-btn" aria-pressed="${this.audioSettings.voiceEnabled}" title="Toggle spoken workout step announcements">
          ${this.audioSettings.voiceEnabled ? '🗣️ Voice: ON' : '🗣️ Voice: OFF'}
        </button>
        <button class="btn btn-sm ${this.audioSettings.outOfZoneNudge && !this.audioSettings.muted ? 'btn-sage' : ''}" id="hud-audio-nudge-btn" aria-pressed="${this.audioSettings.outOfZoneNudge}" title="Toggle subtle out-of-zone audio nudge">
          ${this.audioSettings.outOfZoneNudge ? '🔔 Nudge: ON' : '🔔 Nudge: OFF'}
        </button>
      </div>
    `;
  }

  private renderRideHudSkeleton(): void {
    const isKid = this.profile.kidMode;
    const hasTimer = this.getTargetDurationSec() != null;

    if (isKid && this.hudOnlyMode) {
      this.hudEl.innerHTML = `
        <div class="hud-only-shell">
          <div class="hud-only-topbar">
            <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;">
              <span class="badge badge-sky">📺 Kid Dashboard</span>
              <strong style="font-size:16px;">${escapeHtml(this.route.name)}</strong>
              <span class="badge badge-accent" id="hud-lap-badge" style="display:${this.currentLap > 1 ? 'inline-flex' : 'none'};">Lap ${this.currentLap}</span>
            </div>
            <div class="btn-row hud-controls-row">
              <button class="btn btn-sm hud-touch-btn ${this.loopRoute ? 'btn-sage' : ''}" id="hud-loop-btn" aria-pressed="${this.loopRoute}">Loop: ${this.loopRoute ? 'ON' : 'OFF'}</button>
              <button class="btn btn-sm hud-touch-btn btn-primary" id="hud-only-btn" title="Resume 3D world (H)">🌍 3D World</button>
              <button class="btn btn-sm hud-touch-btn ${this.isFullscreenActive() ? 'btn-sage' : ''}" id="hud-fullscreen-btn" aria-pressed="${this.isFullscreenActive()}" title="Toggle Fullscreen (F)">${this.isFullscreenActive() ? '⛶ Exit Full' : '⛶ Fullscreen'}</button>
              <button class="btn btn-sm hud-touch-btn" id="hud-pause-btn">${this.manualPause ? 'Resume' : 'Pause'}</button>
              <button class="btn btn-danger kid-stop-btn" id="hud-finish-btn">■ STOP RIDE</button>
            </div>
          </div>

          <div id="hud-banner-slot" style="display:flex;flex-direction:column;gap:8px;align-items:center;"></div>

          <div class="hud-only-metrics-grid" style="grid-template-columns:repeat(auto-fit,minmax(220px,1fr));">
            <div class="hud-only-tile">
              <div class="hud-only-tile-lbl">Speed</div>
              <div class="kid-hud-speed" id="hud-speed">0.0</div>
              <div class="hud-only-tile-unit">${speedUnit(this.profile.units)}</div>
            </div>
            <div class="hud-only-tile">
              <div class="hud-only-tile-lbl">Distance</div>
              <div class="hud-only-tile-val" id="hud-dist" style="color:var(--sage);">0.00</div>
              <div class="hud-only-tile-unit">${distUnit(this.profile.units)} ridden</div>
            </div>
            <div class="hud-only-tile">
              <div class="hud-only-tile-lbl">Ride Time</div>
              <div class="hud-only-tile-val" id="hud-time">00:00</div>
              <div class="hud-only-tile-unit">Time</div>
            </div>
          </div>

          <div class="hud-panel" style="padding:20px 24px;text-align:center;">
            <div style="font-size:18px;font-weight:800;color:var(--sky);">🏁 Heading to: ${escapeHtml(this.route.finishLandmark || this.route.name)}</div>
            <div class="progress-track" style="height:22px;margin-top:12px;">
              <div class="progress-fill" id="hud-kid-progress" style="width:0%;background:linear-gradient(90deg,#38bdf8,#34a86e);"></div>
            </div>
            <div id="hud-ghost-status" style="font-size:14px;margin-top:10px;color:var(--text-muted);"></div>
          </div>

          <div class="hud-bottom" style="margin-top:auto;">
            ${this.ble.simEnabled ? this.renderSimDockHtml() : ''}
          </div>
        </div>
      `;
    } else if (isKid) {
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
            ${
              !this.hudOnlyMode
                ? `<button class="btn btn-sm" id="hud-cam-btn">Camera: ${this.settings.cameraMode}</button>
                   <button class="btn btn-sm" id="hud-weather-btn">Weather: ${this.settings.weather}</button>`
                : ''
            }
            <button class="btn btn-sm hud-touch-btn ${this.loopRoute ? 'btn-sage' : ''}" id="hud-loop-btn" aria-pressed="${this.loopRoute}">Loop: ${this.loopRoute ? 'ON' : 'OFF'}</button>
            <button class="btn btn-sm hud-touch-btn ${this.hudOnlyMode ? 'btn-primary' : ''}" id="hud-only-btn">${this.hudOnlyMode ? '🌍 3D World' : '📺 HUD-Only'}</button>
            <button class="btn btn-sm hud-touch-btn ${this.isFullscreenActive() ? 'btn-sage' : ''}" id="hud-fullscreen-btn" aria-pressed="${this.isFullscreenActive()}" title="Toggle Fullscreen (F)">${this.isFullscreenActive() ? '⛶ Exit Full' : '⛶ Fullscreen'}</button>
            <button class="btn btn-sm hud-touch-btn" id="hud-pause-btn">${this.manualPause ? 'Resume' : 'Pause'}</button>
          </div>
          ${this.ble.simEnabled ? this.renderSimDockHtml() : ''}
        </div>
        ${
          !this.hudOnlyMode
            ? `<div class="hud-osm-credit"><a href="#" id="hud-credits-link">${this.route.cinematic ? 'Credits' : '© OpenStreetMap contributors'}</a></div>`
            : ''
        }
      `;
    } else if (this.hudOnlyMode) {
      // Entertainment / HUD-Only spacious dashboard (WebGL paused & hidden)
      this.hudEl.innerHTML = `
        <div class="hud-only-shell">
          <div class="hud-only-topbar">
            <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;">
              <span class="badge badge-sky">📺 Entertainment / HUD-Only</span>
              <strong style="font-size:16px;">${escapeHtml(this.route.name)}</strong>
              <span class="badge badge-accent" id="hud-lap-badge" style="display:${this.currentLap > 1 ? 'inline-flex' : 'none'};">Lap ${this.currentLap}</span>
              <span class="hud-pr-pace-pill" id="hud-pr-pacemaker" style="display:none;"></span>
              <span class="muted" id="hud-ghost-status"></span>
            </div>
            <div class="btn-row hud-controls-row">
              ${this.renderAudioControlsHtml()}
              <button class="btn btn-sm hud-touch-btn ${this.loopRoute ? 'btn-sage' : ''}" id="hud-loop-btn" aria-pressed="${this.loopRoute}">Loop: ${this.loopRoute ? 'ON' : 'OFF'}</button>
              <button class="btn btn-sm hud-touch-btn btn-primary" id="hud-only-btn" title="Resume 3D world (H)">🌍 3D World</button>
              <button class="btn btn-sm hud-touch-btn ${this.isFullscreenActive() ? 'btn-sage' : ''}" id="hud-fullscreen-btn" aria-pressed="${this.isFullscreenActive()}" title="Toggle Fullscreen (F)">${this.isFullscreenActive() ? '⛶ Exit Full' : '⛶ Fullscreen'}</button>
              <button class="btn btn-sm hud-touch-btn" id="hud-pause-btn">${this.manualPause ? 'Resume' : 'Pause'}</button>
              <button class="btn btn-sm hud-touch-btn btn-danger" id="hud-finish-btn">Finish</button>
            </div>
          </div>

          <div id="hud-banner-slot" style="display:flex;flex-direction:column;gap:8px;align-items:center;"></div>

          <div class="hud-only-metrics-grid">
            <div class="hud-only-tile">
              <div class="hud-only-tile-lbl">Output Power <span id="hud-pzone"></span></div>
              <div class="hud-only-tile-val" id="hud-watts" style="color:var(--accent);">0</div>
              <div class="hud-only-tile-unit">Watts · <span class="hud-avg-readout mono" id="hud-avg-watts">avg —</span></div>
            </div>
            <div class="hud-only-tile">
              <div class="hud-only-tile-lbl">Cadence</div>
              <div class="hud-only-tile-val" id="hud-cadence">0</div>
              <div class="hud-only-tile-unit">RPM · <span class="hud-avg-readout mono" id="hud-avg-cadence">avg —</span></div>
            </div>
            <div class="hud-only-tile">
              <div class="hud-only-tile-lbl">Resistance</div>
              <div class="hud-only-tile-val" id="hud-resistance">--</div>
              <div class="hud-only-tile-unit">% · <span class="hud-avg-readout mono" id="hud-avg-resistance">avg —</span></div>
            </div>
            <div class="hud-only-tile">
              <div class="hud-only-tile-lbl">Total Output</div>
              <div class="hud-only-tile-val" id="hud-kj" style="color:var(--sky);">0</div>
              <div class="hud-only-tile-unit">kJ${hasTimer ? ` · <span class="hud-avg-readout mono" id="hud-proj-kj"></span>` : ''}</div>
            </div>
            <div class="hud-only-tile">
              <div class="hud-only-tile-lbl">Heart Rate <span id="hud-hzone"></span></div>
              <div class="hud-only-tile-val" id="hud-hr">--</div>
              <div class="hud-only-tile-unit">BPM</div>
            </div>
            <div class="hud-only-tile">
              <div class="hud-only-tile-lbl">${hasTimer ? 'Time Remaining' : 'Elapsed Time'}</div>
              <div class="hud-only-tile-val" id="${hasTimer ? 'hud-remaining' : 'hud-time'}">00:00</div>
              <div class="hud-only-tile-unit">${hasTimer ? `Elapsed <span id="hud-time">00:00</span>` : `<span id="hud-dist">0.00</span> ${distUnit(this.profile.units)}`}</div>
            </div>
          </div>

          <div class="hud-only-subrow">
            <span class="mono">Speed: <strong id="hud-speed">0.0</strong> ${speedUnit(this.profile.units)}</span>
            <span class="mono">Grade: <strong id="hud-grade">0.0%</strong></span>
            ${hasTimer ? `<span class="mono">Dist: <strong id="hud-dist">0.00</strong> ${distUnit(this.profile.units)}</span>` : ''}
            <span class="muted">3D WebGL paused · 1 Hz recording &amp; resistance learning active</span>
          </div>

          <div class="hud-panel hud-only-pz-panel" id="hud-pz-bar-slot"></div>

          <div class="hud-only-lower">
            <div class="hud-panel hud-cue-card hold" id="hud-cue-card" style="max-width:none;flex:1;">
              <div class="hud-cue-headline" id="hud-cue-headline">Hold steady cadence</div>
              <div class="hud-cue-band" id="hud-cue-band">Target: 140–170 W</div>
              <div class="hud-cue-learned" id="hud-cue-learned">Logging resistance + cadence to learn your Peloton table…</div>
            </div>

            <div class="hud-panel hud-power-spark-card" style="flex:1;">
              <div style="display:flex;justify-content:space-between;align-items:center;font-size:11px;margin-bottom:4px;">
                <strong>Power Trend (2 min)</strong>
                <span class="muted">Orange: Power · Green: Target</span>
              </div>
              <div id="hud-power-spark-slot"></div>
            </div>
          </div>

          <div id="hud-workout-slot"></div>

          <div class="hud-bottom" style="margin-top:auto;">
            <div class="hud-panel hud-elevation-card">
              <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;margin-bottom:5px;">
                <strong>Route Elevation</strong>
                <span class="muted">Hill scale: <strong id="hud-diff-val">${this.settings.difficultyPct}%</strong></span>
              </div>
              <div id="hud-spark-slot"></div>
              <div style="display:flex;justify-content:flex-end;margin-top:6px;">
                <input type="range" id="hud-diff-slider" min="50" max="150" step="10" value="${this.settings.difficultyPct}" style="width:140px;accent-color:var(--accent);" />
              </div>
            </div>
            ${this.ble.simEnabled ? this.renderSimDockHtml() : ''}
          </div>
        </div>
      `;
    } else {
      // Standard 3D World Adult HUD with collapsible panels, Scenic mode, Live Averages, and PR Pacemaker
      const isCollapsed = (id: string) => (this.hudCollapsedPanels?.has(id) ? 'collapsed' : '');
      const expandedAttr = (id: string) => String(!this.hudCollapsedPanels?.has(id));
      this.hudEl.innerHTML = `
        <div class="hud-scenic-bar">
          <div class="hud-panel hud-scenic-pill">
            <span class="mono" style="color:var(--accent);font-weight:800;"><span id="hud-scenic-watts">0</span> W</span>
            <span class="muted">·</span>
            <span class="mono"><span id="hud-scenic-cadence">0</span> rpm</span>
            <span class="muted">·</span>
            <span class="mono" id="hud-scenic-time">00:00</span>
            <span class="muted">·</span>
            <span class="mono"><span id="hud-scenic-dist">0.00</span> ${distUnit(this.profile.units)}</span>
            <button class="btn btn-sm btn-primary hud-touch-btn" id="hud-scenic-restore-btn" style="min-height:38px;padding:6px 12px;">👁 Show HUD</button>
          </div>
        </div>

        <div class="hud-top">
          <div class="hud-metrics-col">
            <div class="hud-panel hud-metrics-strip">
              <div class="hud-metric">
                <span class="hud-metric-val" id="hud-watts" style="color:var(--accent);">0</span>
                <span class="hud-metric-lbl">Watts <span id="hud-pzone"></span></span>
                <span class="hud-metric-avg mono" id="hud-avg-watts">avg —</span>
              </div>
              <div class="hud-metric">
                <span class="hud-metric-val" id="hud-cadence">0</span>
                <span class="hud-metric-lbl">RPM</span>
                <span class="hud-metric-avg mono" id="hud-avg-cadence">avg —</span>
              </div>
              <div class="hud-metric">
                <span class="hud-metric-val" id="hud-resistance">--</span>
                <span class="hud-metric-lbl">Res %</span>
                <span class="hud-metric-avg mono" id="hud-avg-resistance">avg —</span>
              </div>
              <div class="hud-metric">
                <span class="hud-metric-val" id="hud-kj" style="color:var(--sky);">0</span>
                <span class="hud-metric-lbl">Output kJ</span>
                <span class="hud-metric-avg mono" id="hud-proj-kj">${hasTimer ? 'proj —' : ''}</span>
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
              ${
                hasTimer
                  ? `<div class="hud-metric">
                       <span class="hud-metric-val" id="hud-remaining" style="color:var(--sage);">00:00</span>
                       <span class="hud-metric-lbl">Remaining</span>
                     </div>`
                  : ''
              }
            </div>
            <div class="hud-pr-pace-pill" id="hud-pr-pacemaker" style="display:none;"></div>
          </div>

          <div class="hud-panel hud-cue-card hold hud-collapsible ${isCollapsed('cue')}" id="hud-cue-card" data-hud-panel="cue">
            <button type="button" class="hud-panel-toggle" data-toggle-panel="cue" aria-expanded="${expandedAttr('cue')}" title="Tap to collapse or expand shift cue">
              <span>Shift Cue</span>
              <span class="hud-panel-chevron">▾</span>
            </button>
            <div class="hud-panel-body">
              <div class="hud-cue-headline" id="hud-cue-headline">Hold steady cadence</div>
              <div class="hud-cue-band" id="hud-cue-band">Target: 140–170 W</div>
              <div class="hud-cue-learned" id="hud-cue-learned">Logging resistance + cadence to learn your Peloton table…</div>
            </div>
          </div>

          <div class="hud-panel hud-collapsible ${isCollapsed('controls')}" data-hud-panel="controls" style="display:flex;flex-direction:column;gap:8px;align-items:flex-end;">
            <div class="btn-row" style="width:100%;justify-content:space-between;">
              <button type="button" class="hud-panel-toggle" data-toggle-panel="controls" aria-expanded="${expandedAttr('controls')}" title="Collapse or expand ride controls" style="width:auto;margin-bottom:0;">
                <span>Controls</span>
                <span class="hud-panel-chevron">▾</span>
              </button>
              <div class="btn-row" style="gap:6px;">
                <span class="mono" style="font-size:15px;font-weight:700;" id="hud-time">00:00</span>
                <span class="muted">·</span>
                <span class="mono" style="font-size:15px;font-weight:700;" id="hud-dist">0.00</span>
                <span class="muted">${distUnit(this.profile.units)}</span>
                <span class="badge badge-accent" id="hud-lap-badge" style="display:${this.currentLap > 1 ? 'inline-flex' : 'none'};">Lap ${this.currentLap}</span>
                <span class="badge" id="hud-fps">60 fps</span>
              </div>
            </div>
            <div class="hud-panel-body" style="display:flex;flex-direction:column;gap:8px;align-items:flex-end;">
              <div class="btn-row hud-controls-row">
                <button class="btn btn-sm hud-touch-btn ${this.hudScenicMode ? 'btn-sage' : ''}" id="hud-scenic-btn" aria-pressed="${this.hudScenicMode}" title="Toggle minimalist Scenic HUD (S)">${this.hudScenicMode ? '👁 Full HUD' : '🌿 Scenic'}</button>
                <button class="btn btn-sm hud-touch-btn" id="hud-cam-btn">Cam: ${this.settings.cameraMode}</button>
                <button class="btn btn-sm hud-touch-btn" id="hud-weather-btn">${this.settings.weather}</button>
                <button class="btn btn-sm hud-touch-btn" id="hud-timeofday-btn">${this.settings.timeOfDay}</button>
                <button class="btn btn-sm hud-touch-btn ${this.loopRoute ? 'btn-sage' : ''}" id="hud-loop-btn" aria-pressed="${this.loopRoute}">Loop: ${this.loopRoute ? 'ON' : 'OFF'}</button>
                <button class="btn btn-sm hud-touch-btn" id="hud-only-btn" title="Switch to Entertainment / HUD-Only mode (H)">📺 HUD-Only</button>
                <button class="btn btn-sm hud-touch-btn ${this.isFullscreenActive() ? 'btn-sage' : ''}" id="hud-fullscreen-btn" aria-pressed="${this.isFullscreenActive()}" title="Toggle Fullscreen (F)">${this.isFullscreenActive() ? '⛶ Exit Full' : '⛶ Fullscreen'}</button>
                <button class="btn btn-sm hud-touch-btn" id="hud-pause-btn">${this.manualPause ? 'Resume' : 'Pause'}</button>
                <button class="btn btn-sm hud-touch-btn btn-danger" id="hud-finish-btn">Finish</button>
              </div>
              ${this.renderAudioControlsHtml()}
            </div>
          </div>
        </div>

        <div id="hud-banner-slot" style="display:flex;flex-direction:column;gap:8px;align-items:center;"></div>

        <div class="hud-bottom-stack">
          <div class="hud-panel hud-pz-strip hud-collapsible ${isCollapsed('pz-bar')}" data-hud-panel="pz-bar">
            <button type="button" class="hud-panel-toggle" data-toggle-panel="pz-bar" aria-expanded="${expandedAttr('pz-bar')}" title="Tap to collapse or expand Power Zone bar">
              <span>Power Zones</span>
              <span class="hud-panel-chevron">▾</span>
            </button>
            <div class="hud-panel-body" id="hud-pz-bar-slot"></div>
          </div>

          <div class="hud-bottom">
            <div class="hud-panel hud-elevation-card hud-collapsible ${isCollapsed('elevation')}" data-hud-panel="elevation">
              <button type="button" class="hud-panel-toggle" data-toggle-panel="elevation" aria-expanded="${expandedAttr('elevation')}" title="Tap to collapse or expand elevation">
                <strong>${escapeHtml(this.route.name)}</strong>
                <span style="display:inline-flex;align-items:center;gap:8px;">
                  <span class="muted" id="hud-ghost-status"></span>
                  <span class="hud-panel-chevron">▾</span>
                </span>
              </button>
              <div class="hud-panel-body">
                <div id="hud-spark-slot"></div>
                <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;margin-top:6px;font-size:11px;">
                  <span class="muted">Hill difficulty: <strong id="hud-diff-val">${this.settings.difficultyPct}%</strong></span>
                  <input type="range" id="hud-diff-slider" min="50" max="150" step="10" value="${this.settings.difficultyPct}" style="width:120px;accent-color:var(--accent);" />
                </div>
              </div>
            </div>

            <div class="hud-center-col">
              <div id="hud-workout-slot"></div>
              <div class="hud-panel hud-power-spark-card hud-collapsible ${isCollapsed('power-spark')}" data-hud-panel="power-spark">
                <button type="button" class="hud-panel-toggle" data-toggle-panel="power-spark" aria-expanded="${expandedAttr('power-spark')}" title="Tap to collapse or expand 2-min power chart">
                  <strong>2-Min Power</strong>
                  <span style="display:inline-flex;align-items:center;gap:8px;">
                    <span class="muted">FTP ${this.profile.ftpW} W</span>
                    <span class="hud-panel-chevron">▾</span>
                  </span>
                </button>
                <div class="hud-panel-body" id="hud-power-spark-slot"></div>
              </div>
            </div>

            ${this.ble.simEnabled ? this.renderSimDockHtml() : ''}
          </div>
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
    this.hudEl.querySelector('#hud-loop-btn')?.addEventListener('click', () => {
      this.toggleLoopRoute();
    });
    this.hudEl.querySelector('#hud-only-btn')?.addEventListener('click', () => {
      this.toggleHudOnlyMode();
    });
    this.hudEl.querySelector('#hud-scenic-btn')?.addEventListener('click', () => {
      this.toggleScenicHud();
    });
    this.hudEl.querySelector('#hud-fullscreen-btn')?.addEventListener('click', () => {
      void this.toggleFullscreen();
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

    // Audio HUD controls
    this.hudEl.querySelector('#hud-audio-mute-btn')?.addEventListener('click', () => {
      this.updateAudioSettings({ muted: !this.audioSettings.muted });
    });
    this.hudEl.querySelector('#hud-audio-voice-btn')?.addEventListener('click', () => {
      this.updateAudioSettings({ voiceEnabled: !this.audioSettings.voiceEnabled });
    });
    this.hudEl.querySelector('#hud-audio-nudge-btn')?.addEventListener('click', () => {
      this.updateAudioSettings({ outOfZoneNudge: !this.audioSettings.outOfZoneNudge });
    });
    this.hudEl.querySelector('#hud-audio-vol-slider')?.addEventListener('input', (e) => {
      const vol = Number((e.target as HTMLInputElement).value) / 100;
      this.updateAudioSettings({ volume: vol, muted: vol <= 0.01 ? true : false });
    });

    if (this.ble.simEnabled) {
      this.wireSimDockControls();
    }
  }

  /**
   * Wires delegated click handlers once on `#ride-hud-layer` so dynamic HUD buttons
   * (step skip/prev, intensity bias, panel collapse, scenic restore) never lose clicks
   * across step transitions or HUD redraws.
   */
  private wireHudDelegation(): void {
    if (this.hudDelegationWired || !this.hudEl?.addEventListener) return;
    this.hudDelegationWired = true;
    this.hudEl.addEventListener('click', (e) => {
      const target = e.target as HTMLElement | null;
      if (!target || typeof target.closest !== 'function') return;

      const toggleBtn = target.closest('[data-toggle-panel]') as HTMLElement | null;
      if (toggleBtn) {
        this.toggleHudPanel(toggleBtn.dataset.togglePanel || '');
        return;
      }
      if (target.closest('#hud-scenic-restore-btn')) {
        this.toggleScenicHud();
        return;
      }
      if (target.closest('[data-wk-prev]')) {
        this.skipWorkoutStep('prev');
        return;
      }
      if (target.closest('[data-wk-next]')) {
        this.skipWorkoutStep('next');
        return;
      }
      if (target.closest('[data-wk-bias-dec]')) {
        this.adjustWorkoutBias(-WORKOUT_BIAS_STEP_PCT);
        return;
      }
      if (target.closest('[data-wk-bias-inc]')) {
        this.adjustWorkoutBias(WORKOUT_BIAS_STEP_PCT);
        return;
      }
      if (target.closest('[data-wk-bias-reset]')) {
        this.resetWorkoutBias();
        return;
      }
    });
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
    const distFormatted = formatDistance(this.physicsState.distanceM, this.profile.units, 2);
    const timeFormatted = formatDuration(this.elapsedActiveSec);
    setText('hud-dist', distFormatted);
    setText('hud-time', timeFormatted);
    setText('hud-scenic-dist', distFormatted);
    setText('hud-scenic-time', timeFormatted);

    const targetDur = this.getTargetDurationSec();
    const targetRemSec = this.getTargetRemainingSec();
    if (targetRemSec != null) {
      const rem = Math.max(0, Math.ceil(targetRemSec));
      setText('hud-remaining', rem > 0 ? formatDuration(rem) : '00:00');
    }

    const lapBadge = this.hudEl.querySelector('#hud-lap-badge') as HTMLElement | null;
    if (lapBadge) {
      if (this.currentLap > 1) {
        lapBadge.style.display = 'inline-flex';
        lapBadge.textContent = `Lap ${this.currentLap}`;
      } else {
        lapBadge.style.display = 'none';
      }
    }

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
      const lapSuffix = this.loopRoute ? ` · Lap ${this.currentLap}` : '';
      setText('hud-ghost-status', `${Math.round(pos.progress * 100)}% of route${lapSuffix}`);
    }

    // Center warning / pause / stacked class transition / completion banner
    const bannerSlot = this.hudEl.querySelector('#hud-banner-slot');
    if (bannerSlot) {
      const targetDone = targetRemSec != null && targetRemSec <= 0;
      const classBanner =
        this.classTransitionBanner && this.elapsedActiveSec <= this.classTransitionBanner.untilElapsedSec
          ? this.classTransitionBanner.title
          : null;
      if (tel.reconnecting || tel.stale || !tel.bridgeConnected) {
        const coasting = !this.physicsState.paused && this.physicsState.speedMps > 0.3;
        bannerSlot.innerHTML = `<div class="hud-center-banner" style="border-color:var(--danger);color:#fca5a5;">Bridge lost — ${coasting ? 'coasting' : 'paused'} (reconnecting automatically…)</div>`;
      } else if (this.checkpointSaveFailed) {
        bannerSlot.innerHTML = `<div class="hud-center-banner" style="border-color:var(--danger);color:#fca5a5;">Crash recovery could not be saved. Keep this tab open until you finish the ride.</div>`;
      } else if (this.manualPause) {
        bannerSlot.innerHTML = `<div class="hud-center-banner">Ride Paused — press Resume or P to continue</div>`;
      } else if (this.physicsState.paused && this.elapsedActiveSec < 2) {
        bannerSlot.innerHTML = `<div class="hud-center-banner">Pedal to start riding! ${this.ble.simEnabled ? '(Adjust Simulator sliders below or press ↑/→)' : '(Ensure Peloton tablet is in Just Ride)'}</div>`;
      } else if (classBanner) {
        bannerSlot.innerHTML = `<div class="hud-center-banner" style="border-color:var(--sky);color:var(--sky);">🎬 Starting Next Stacked Class: ${escapeHtml(classBanner)}</div>`;
      } else if (targetDone && targetDur != null && (this.workout.steps.length > 0 ? this.getWorkoutElapsedSec() - targetDur : this.elapsedActiveSec - targetDur) < 20) {
        bannerSlot.innerHTML = `<div class="hud-center-banner" style="border-color:var(--sage);color:var(--sage);">🎉 ${this.workout.steps.length > 0 ? 'Workout Complete!' : 'Target Time Reached!'} Keep riding or press Finish to save.</div>`;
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
    const liveWatts = Math.round(tel.powerW);
    const liveCad = Math.round(tel.cadenceRpm);
    setText('hud-watts', String(liveWatts));
    setText('hud-cadence', String(liveCad));
    setText('hud-scenic-watts', String(liveWatts));
    setText('hud-scenic-cadence', String(liveCad));
    setText('hud-resistance', tel.resistancePct != null ? `${Math.round(tel.resistancePct)}` : '--');
    setText('hud-kj', this.totalOutputKj >= 10 ? String(Math.round(this.totalOutputKj)) : this.totalOutputKj.toFixed(1));
    setText('hud-hr', tel.hrBpm != null ? String(Math.round(tel.hrBpm)) : '--');
    setText('hud-grade', `${(pos.grade * 100).toFixed(1)}%`);
    setText('hud-fps', `${this.renderer?.currentFps ?? 60} fps`);

    // Live Session Averages + Projected kJ (in-place text updates)
    const sampleCount = this.samples?.length ?? 0;
    const liveAvgs = computeLiveSessionAverages({
      sampleCount,
      sumPowerW: this.sumPowerW ?? 0,
      sumCadenceRpm: this.sumCadenceRpm ?? 0,
      sumResistancePct: this.sumResistancePct ?? 0,
      resistanceCount: this.resistanceSampleCount ?? 0,
      elapsedActiveSec: this.elapsedActiveSec,
      totalOutputKj: this.totalOutputKj ?? 0,
      targetDurationSec: targetDur,
    });
    setText('hud-avg-watts', sampleCount > 0 ? `avg ${liveAvgs.avgPowerW}W` : 'avg —');
    setText('hud-avg-cadence', sampleCount > 0 ? `avg ${liveAvgs.avgCadenceRpm}` : 'avg —');
    setText(
      'hud-avg-resistance',
      liveAvgs.avgResistancePct != null ? `avg ${liveAvgs.avgResistancePct}%` : 'avg —'
    );
    if (targetDur != null) {
      setText(
        'hud-proj-kj',
        liveAvgs.projectedTotalKj != null ? `proj ${liveAvgs.projectedTotalKj} kJ` : 'proj —'
      );
    }

    // Live PR Pacemaker (±kJ)
    const prEl = this.hudEl.querySelector('#hud-pr-pacemaker') as HTMLElement | null;
    if (prEl) {
      if (this.prPace && this.elapsedActiveSec >= 5) {
        const pace = computeLivePrPaceDelta({
          elapsedSec: this.elapsedActiveSec,
          currentOutputKj: this.totalOutputKj ?? 0,
          prMinutes: this.prPace.minutes,
          prOutputKj: this.prPace.outputKj,
          prCumulativeKj: this.prPace.cumulativeKj,
        });
        prEl.style.display = 'inline-flex';
        prEl.textContent = `🏆 ${pace.label}`;
        prEl.classList.toggle('ahead', pace.ahead);
        prEl.classList.toggle('behind', !pace.ahead);
      } else {
        prEl.style.display = 'none';
      }
    }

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

    const biasPct = clampWorkoutBiasPct(this.workoutBiasPct ?? 100);
    const wk = this.getCurrentWorkoutStep();
    const wkTargetW = wk ? getEffectiveStepTargetWatts(wk.step, this.profile.ftpW, biasPct) : null;

    // 7-segment Power Zone Bar (updated in place so CSS transitions glide smoothly)
    const pzSlot = this.hudEl.querySelector('#hud-pz-bar-slot');
    if (pzSlot) {
      updatePowerZoneBarElement(
        pzSlot,
        tel.powerW,
        this.profile.ftpW,
        wkTargetW,
        this.profile.powerZones
      );
    }

    // Cue card: Workout Step Cue takes priority over ~16 mph Terrain Cue when a structured workout is active
    const cueCard = this.hudEl.querySelector('#hud-cue-card');
    if (wk) {
      const wCue = computeWorkoutCue(
        wk.step,
        tel.powerW,
        this.profile.ftpW,
        tel.cadenceRpm,
        (w, c) => this.resistanceMap.lookup(w, c),
        biasPct,
        this.profile.powerZones
      );
      if (cueCard) {
        cueCard.classList.remove('add', 'hold', 'ease');
        cueCard.classList.add(wCue.action);
      }
      setText('hud-cue-headline', wCue.headline);
      const cadSuffix = wk.step.cadenceTarget ? ` · ${wk.step.cadenceTarget} rpm` : '';
      const biasSuffix = biasPct !== 100 ? ` · ${biasPct}%` : '';
      setText(
        'hud-cue-band',
        `Workout target: ${wCue.targetW} W (${wCue.targetMinW}–${wCue.targetMaxW} W)${cadSuffix}${biasSuffix}`
      );
      setText(
        'hud-cue-learned',
        wCue.learnedAdvice ||
          (tel.resistancePct != null
            ? `Current resistance: ${Math.round(tel.resistancePct)}% (learning table: ${this.resistanceMap.totalSamples} pts)`
            : 'Read-only bridge: dial Peloton knob to hit workout target')
      );
    } else {
      const cue = computeGradeCue(
        pos.grade * 100,
        this.profile.ftpW,
        tel.cadenceRpm,
        physicsParamsFromProfile(this.profile, this.settings.difficultyPct),
        (w, c) => this.resistanceMap.lookup(w, c)
      );
      if (cueCard) {
        cueCard.classList.remove('add', 'hold', 'ease');
        cueCard.classList.add(cue.action);
      }
      setText('hud-cue-headline', cue.headline);
      setText('hud-cue-band', `Target band: ${cue.targetMinW}–${cue.targetMaxW} W`);
      setText(
        'hud-cue-learned',
        cue.learnedAdvice ||
          (tel.resistancePct != null
            ? `Current resistance: ${Math.round(tel.resistancePct)}% (learning your table: ${this.resistanceMap.totalSamples} pts)`
            : 'Read-only bridge: adjust Peloton knob to hit target band')
      );
    }

    // Elevation sparkline with live rider & ghost markers
    const sparkSlot = this.hudEl.querySelector('#hud-spark-slot');
    if (sparkSlot) {
      const ghostRouteDist =
        ghostDist != null && this.loopRoute && this.route.lengthM > 0
          ? ghostDist % this.route.lengthM
          : ghostDist;
      const ghostProg =
        ghostRouteDist != null ? ghostRouteDist / Math.max(1, this.route.lengthM) : null;
      const key = `${Math.round(pos.progress * 320)}:${ghostProg == null ? '-' : Math.round(ghostProg * 320)}`;
      if (key !== this.sparkKey || !sparkSlot.firstChild) {
        this.sparkKey = key;
        sparkSlot.innerHTML = buildElevationSparklineSvg(this.route, pos.progress, ghostProg);
      }
    }

    // Scrolling 2-minute live power / target sparkline
    const pSparkSlot = this.hudEl.querySelector('#hud-power-spark-slot');
    if (pSparkSlot) {
      const lastPt = this.recentPowerPoints[this.recentPowerPoints.length - 1];
      const pKey = `${this.recentPowerPoints.length}:${lastPt?.t ?? 0}:${liveWatts}:${wkTargetW ?? '-'}:${biasPct}`;
      if (pKey !== this.powerSparkKey || !pSparkSlot.firstChild) {
        this.powerSparkKey = pKey;
        const series =
          this.recentPowerPoints.length > 0
            ? this.recentPowerPoints
            : [{ t: Math.floor(this.elapsedActiveSec), power: liveWatts, targetW: wkTargetW }];
        pSparkSlot.innerHTML = buildLivePowerSparklineSvg(series, this.profile.ftpW, 120);
      }
    }

    // Structured workout ERG-like target bar (updated in place within a step so
    // `.target-actual-marker` CSS transition plays smoothly at 5 Hz and controls keep focus/clicks)
    const wkSlot = this.hudEl.querySelector('#hud-workout-slot');
    if (wkSlot) {
      if (wk) {
        const targetW = wkTargetW!;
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
        const effFtpPct = Math.round(wk.step.targetFtpPct * biasPct);
        const upNextText = formatUpNextStepPreview(
          wk.nextStep,
          this.profile.ftpW,
          this.profile.powerZones,
          biasPct,
          wk.step.classTitle
        );
        const adherencePct = computeWorkoutAdherencePct(
          this.workoutInZoneSec ?? 0,
          this.workoutTargetSec ?? 0
        );
        const adherenceText =
          adherencePct != null && (this.workoutTargetSec ?? 0) >= 3
            ? `In-Zone ${adherencePct}%`
            : '';
        const classTag =
          wk.step.classTitle && wk.step.classTotal && wk.step.classTotal > 1
            ? `<span class="badge badge-sky" style="font-size:10px;">Class ${(wk.step.classIndex ?? 0) + 1}/${wk.step.classTotal} · ${escapeHtml(wk.step.classTitle)}</span>`
            : '';
        const biasBadge =
          biasPct !== 100
            ? `<button type="button" class="badge badge-accent hud-wk-bias-badge" data-wk-bias-reset title="Tap to reset workout intensity bias to 100%">Bias ${biasPct}% ↺</button>`
            : '';
        const isLastStep = wk.stepIdx >= this.workout.steps.length - 1;
        const stepKey = `${wk.stepIdx}:${this.workout.steps.length}:${wk.step.label}:${targetW}:${wk.step.cadenceTarget ?? ''}:${biasPct}:${wk.step.classTitle ?? ''}`;

        const existingBar = wkSlot.querySelector('.hud-workout-bar') as HTMLElement | null;
        if (!existingBar || existingBar.getAttribute('data-wk-key') !== stepKey) {
          wkSlot.innerHTML = `
            <div class="hud-panel hud-workout-bar" data-wk-key="${escapeHtml(stepKey)}">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:12px;flex-wrap:wrap;">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                  <strong>${escapeHtml(wk.step.label)} (${wk.stepIdx + 1}/${this.workout.steps.length})</strong>
                  ${classTag}
                  ${biasBadge}
                </div>
                <span class="mono hud-wk-status" style="color:${arrowColor};font-weight:700;">${arrow} · ${formatDuration(wk.remainingSec)}</span>
              </div>
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:11px;color:var(--text-muted);margin-top:3px;flex-wrap:wrap;">
                <span>Target: <strong class="mono" style="color:var(--text);">${targetW} W</strong> (${effFtpPct}% FTP)${wk.step.cadenceTarget ? ` · Cad ${wk.step.cadenceTarget} rpm` : ''}</span>
                <span class="mono hud-wk-adherence" style="color:var(--sage);font-weight:700;">${adherenceText}</span>
              </div>
              <div class="target-meter">
                <div class="target-zone-band" style="left:${bandLeft}%;width:${bandWidth}%;"></div>
                <div class="target-actual-marker" style="left:${actualLeft}%;"></div>
              </div>
              <div class="hud-wk-footer">
                <span class="hud-wk-upnext" title="${escapeHtml(upNextText)}">${escapeHtml(upNextText)}</span>
                <div class="hud-wk-actions">
                  <button type="button" class="btn btn-sm hud-wk-btn" data-wk-prev title="Previous step" aria-label="Previous step">⏮</button>
                  <button type="button" class="btn btn-sm hud-wk-btn" data-wk-next ${isLastStep ? 'disabled' : ''} title="Next step" aria-label="Next step">⏭</button>
                  <button type="button" class="btn btn-sm hud-wk-btn" data-wk-bias-dec ${biasPct <= WORKOUT_BIAS_MIN_PCT ? 'disabled' : ''} title="Decrease workout target 5% ([)">−5%</button>
                  <button type="button" class="btn btn-sm hud-wk-btn" data-wk-bias-inc ${biasPct >= WORKOUT_BIAS_MAX_PCT ? 'disabled' : ''} title="Increase workout target 5% (])">+5%</button>
                </div>
              </div>
            </div>
          `;
        } else {
          const statusEl = existingBar.querySelector('.hud-wk-status') as HTMLElement | null;
          if (statusEl) {
            statusEl.textContent = `${arrow} · ${formatDuration(wk.remainingSec)}`;
            statusEl.style.color = arrowColor;
          }
          const adhEl = existingBar.querySelector('.hud-wk-adherence') as HTMLElement | null;
          if (adhEl) {
            adhEl.textContent = adherenceText;
          }
          const markerEl = existingBar.querySelector('.target-actual-marker') as HTMLElement | null;
          if (markerEl) {
            markerEl.style.left = `${actualLeft}%`;
          }
        }
      } else if (wkSlot.innerHTML !== '') {
        wkSlot.innerHTML = '';
      }
    }
  }
}
