import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Decoder, Stream } from '@garmin/fitsdk';
import { AudioCueSink, AudioCueTracker, DEFAULT_AUDIO_SETTINGS } from '../src/audio';
import { BluetoothManager, WebBluetoothDevice } from '../src/ble/bluetooth';
import {
  getQzMixedContentWarning,
  QzSocketLike,
  QzWebSocketAdapter,
} from '../src/ble/qzAdapter';
import {
  computeBestDurationOutputsKj,
  computeProfilePrs,
  computeRideAscentM,
  detectNewRidePrs,
  getRideDurationOutputsKj,
  getRouteCompletionTimeSec,
} from '../src/engine/analytics';
import { decodeFitBytes, encodeRideToFit, encodeRideToGpx } from '../src/engine/fitCodec';
import { interpolateGhostDistance, pickGhostRide } from '../src/engine/ghost';
import {
  refreshStravaAccessToken,
  STRAVA_BROWSER_CORS_NOTE,
} from '../src/engine/stravaUpload';
import {
  ActiveRideCheckpoint,
  FAVORITE_ROUTES_STORAGE_KEY,
  MAX_RESISTANCE_SAMPLES,
  mergeSettingsForImport,
  sanitizeSettingsForBackup,
} from '../src/storage/db';
import { updatePowerZoneBarElement } from '../src/ui/charts';
import { AppSettings, Profile, ResistanceSample, Ride, RideSample, RideSummary } from '../src/types';

function memoryLocalStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
    clear: () => map.clear(),
    key: (i: number) => [...map.keys()][i] ?? null,
    get length() {
      return map.size;
    },
  };
}

function makeFakeSocket() {
  return {
    readyState: 0,
    onopen: null as ((ev: Event) => void) | null,
    onmessage: null as ((ev: MessageEvent) => void) | null,
    onerror: null as ((ev: Event) => void) | null,
    onclose: null as ((ev: CloseEvent) => void) | null,
    close: vi.fn(),
    triggerOpen() {
      this.readyState = 1;
      this.onopen?.(new Event('open'));
    },
    triggerMessage(data: unknown) {
      this.onmessage?.({ data } as MessageEvent);
    },
    triggerError() {
      this.onerror?.(new Event('error'));
    },
    triggerClose() {
      this.readyState = 3;
      this.onclose?.({} as CloseEvent);
    },
  };
}

function makeSamples(count: number, overrides: (i: number) => Partial<RideSample> = () => ({})): RideSample[] {
  return Array.from({ length: count }, (_, i) => ({
    t: i,
    power: 200,
    cadence: 86,
    hr: 150,
    resistance: 55,
    speedMps: 8,
    distanceM: i * 8,
    lat: 45.0 + i * 0.00005,
    lon: -93.2,
    elevationM: 250,
    gradePct: 0,
    ...overrides(i),
  }));
}

function makeRide(overrides: Partial<Ride> = {}): Ride {
  const samples = overrides.samples ?? makeSamples(600);
  const durationSec = overrides.durationSec ?? samples.length;
  return {
    id: overrides.id ?? 'ride-1',
    profileId: overrides.profileId ?? 'garrett',
    routeId: overrides.routeId ?? 'loop',
    routeName: overrides.routeName ?? 'Test Route',
    startTime: overrides.startTime ?? '2026-12-20T12:00:00.000Z',
    durationSec,
    distanceM: overrides.distanceM ?? durationSec * 8,
    ascentM: overrides.ascentM ?? 40,
    avgPowerW: overrides.avgPowerW ?? 200,
    maxPowerW: overrides.maxPowerW ?? 260,
    avgCadenceRpm: overrides.avgCadenceRpm ?? 86,
    avgHrBpm: overrides.avgHrBpm ?? 150,
    avgSpeedMps: overrides.avgSpeedMps ?? 8,
    workoutId: overrides.workoutId ?? null,
    workoutName: overrides.workoutName ?? null,
    difficultyPct: overrides.difficultyPct ?? 100,
    samples,
    exportedTo: overrides.exportedTo ?? {},
    hrZoneSeconds: overrides.hrZoneSeconds ?? {},
    powerZoneSeconds: overrides.powerZoneSeconds ?? {},
    totalOutputKj: overrides.totalOutputKj,
    bestDurationKj: overrides.bestDurationKj,
    loopRoute: overrides.loopRoute,
    firstLapDurationSec: overrides.firstLapDurationSec,
  };
}

function toSummary(r: Ride): RideSummary {
  const { samples, ...rest } = r;
  return { ...rest, sampleCount: samples.length };
}

const adultProfile: Profile = {
  id: 'garrett',
  name: 'Garrett',
  riderMassKg: 80,
  bikeMassKg: 9,
  cdaPreset: 'hoods',
  crr: 0.005,
  ftpW: 200,
  lthrBpm: 190,
  kidMode: false,
  units: 'imperial',
  avatarColor: '#e88c30',
};

const kidProfile: Profile = {
  ...adultProfile,
  id: 'kid-1',
  name: 'Brynn',
  kidMode: true,
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Fix 1: Launching a ride preserves connecting/reconnecting sensors', () => {
  it('does not auto-start simulator while QZ WebSocket is connecting, reconnecting, or connected', () => {
    vi.useFakeTimers();
    const sockets: ReturnType<typeof makeFakeSocket>[] = [];
    const mgr = new BluetoothManager({
      qzWsFactory: () => {
        const s = makeFakeSocket();
        sockets.push(s);
        return s as unknown as QzSocketLike;
      },
    });

    expect(mgr.shouldAutoStartSimulator()).toBe(true);

    // Connecting state
    mgr.connectQzWebSocket('ws://192.168.1.50:7681');
    expect(mgr.qzState).toBe('connecting');
    expect(mgr.hasActiveOrPendingRealBridge()).toBe(true);
    expect(mgr.shouldAutoStartSimulator()).toBe(false);

    // Reconnecting state
    sockets[0].triggerClose();
    expect(mgr.qzState).toBe('reconnecting');
    expect(mgr.hasActiveOrPendingRealBridge()).toBe(true);
    expect(mgr.shouldAutoStartSimulator()).toBe(false);

    // Connected state
    vi.advanceTimersByTime(1500);
    sockets[1].triggerOpen();
    expect(mgr.qzState).toBe('connected');
    expect(mgr.shouldAutoStartSimulator()).toBe(false);

    // Explicit disconnect allows simulator auto-start again
    mgr.disconnectQzWebSocket();
    expect(mgr.hasActiveOrPendingRealBridge()).toBe(false);
    expect(mgr.shouldAutoStartSimulator()).toBe(true);

    mgr.dispose();
  });

  it('does not auto-start simulator while a real BLE bridge is connecting or reconnecting', async () => {
    vi.useFakeTimers();
    let resolveRequest!: (d: WebBluetoothDevice) => void;
    const bridgeChar = new EventTarget() as EventTarget & {
      value?: DataView;
      readValue(): Promise<DataView>;
      startNotifications(): Promise<unknown>;
    };
    bridgeChar.readValue = async () => new DataView(new ArrayBuffer(2));
    bridgeChar.startNotifications = async () => bridgeChar;

    const device = new EventTarget() as unknown as WebBluetoothDevice;
    Object.assign(device, {
      id: 'esp32-1',
      name: 'Peloton Bridge',
      gatt: {
        connected: false,
        connect: async () => {
          device.gatt!.connected = true;
          return {
            getPrimaryService: async () => ({
              getCharacteristic: async () => bridgeChar,
            }),
          };
        },
        disconnect: () => {
          device.gatt!.connected = false;
        },
      },
    });

    vi.stubGlobal('navigator', {
      bluetooth: {
        requestDevice: () =>
          new Promise<WebBluetoothDevice>((r) => {
            resolveRequest = r;
          }),
      },
    });
    vi.stubGlobal('localStorage', memoryLocalStorage());

    const mgr = new BluetoothManager();
    const connectPromise = mgr.connectBridge();

    // While requestDevice / GATT connect is in flight
    expect(mgr.hasActiveOrPendingRealBridge()).toBe(true);
    expect(mgr.shouldAutoStartSimulator()).toBe(false);

    resolveRequest(device);
    await connectPromise;
    expect(mgr.telemetry.bridgeConnected).toBe(true);
    expect(mgr.shouldAutoStartSimulator()).toBe(false);

    // After unexpected GATT drop (reconnecting)
    device.dispatchEvent(new Event('gattserverdisconnected'));
    expect(mgr.telemetry.bridgeConnected).toBe(false);
    expect(mgr.telemetry.reconnecting).toBe(true);
    expect(mgr.hasActiveOrPendingRealBridge()).toBe(true);
    expect(mgr.shouldAutoStartSimulator()).toBe(false);

    mgr.dispose();
  });
});

describe('Fix 2: Power Zone bar updates in place without resetting CSS transitions', () => {
  it('reuses existing DOM nodes and updates pointer left, active class, and target pin in place', () => {
    const createNode = (className: string, attrs: Record<string, string> = {}) => {
      const classes = new Set(className.split(/\s+/).filter(Boolean));
      const style: Record<string, string> = {};
      const node = {
        className,
        title: '',
        textContent: '',
        style,
        children: [] as unknown[],
        removed: false,
        attrs: { ...attrs },
        getAttribute(k: string) {
          return this.attrs[k] ?? null;
        },
        classList: {
          toggle(cls: string, force?: boolean) {
            if (force === undefined) {
              if (classes.has(cls)) classes.delete(cls);
              else classes.add(cls);
            } else if (force) classes.add(cls);
            else classes.delete(cls);
          },
          contains(cls: string) {
            return classes.has(cls);
          },
        },
        remove() {
          this.removed = true;
        },
        insertBefore(child: unknown) {
          this.children.push(child);
        },
      };
      return node;
    };

    const segs = Array.from({ length: 7 }, (_, i) => createNode(i === 0 ? 'pz-seg active' : 'pz-seg'));
    const activeTag = createNode('pz-active-tag');
    const metaEl = createNode('pz-bar-meta');
    const pointer = createNode('pz-pointer');
    let targetPin: ReturnType<typeof createNode> | null = createNode('pz-target-pin');
    const track = createNode('pz-bar-track');
    track.insertBefore = (child: unknown) => {
      targetPin = child as ReturnType<typeof createNode>;
    };

    let innerHtmlSets = 0;
    let wrap: ReturnType<typeof createNode> & {
      querySelector(sel: string): unknown;
      querySelectorAll(sel: string): unknown[];
    } | null = null;

    const container = {
      get innerHTML() {
        return '';
      },
      set innerHTML(html: string) {
        innerHtmlSets++;
        const keyMatch = html.match(/data-pz-key="([^"]+)"/);
        wrap = Object.assign(createNode('pz-bar-wrap', { 'data-pz-key': keyMatch?.[1] ?? '' }), {
          querySelector(sel: string) {
            if (sel === '.pz-active-tag') return activeTag;
            if (sel === '.pz-bar-meta') return metaEl;
            if (sel === '.pz-pointer') return pointer;
            if (sel === '.pz-bar-track') return track;
            if (sel === '.pz-target-pin') return targetPin && !targetPin.removed ? targetPin : null;
            return null;
          },
          querySelectorAll(sel: string) {
            return sel === '.pz-seg' ? segs : [];
          },
        });
      },
      querySelector(sel: string) {
        return sel === '.pz-bar-wrap' ? wrap : null;
      },
    } as unknown as Element;

    // First call initializes structure via innerHTML once
    updatePowerZoneBarElement(container, 120, 200, 180);
    expect(innerHtmlSets).toBe(1);

    // Subsequent 5 Hz updates MUST NOT rebuild innerHTML — update in place instead
    updatePowerZoneBarElement(container, 200, 200, 180);
    updatePowerZoneBarElement(container, 280, 200, 180);
    expect(innerHtmlSets).toBe(1);
    expect(activeTag.textContent).toContain('Z6');
    expect(metaEl.textContent).toContain('280 W');
    expect(segs[5].classList.contains('active')).toBe(true);
    expect(segs[2].classList.contains('target')).toBe(true); // 180 W / 200 FTP = 90% (Z3, index 2)
    expect(Number.parseFloat(pointer.style.left)).toBeGreaterThan(70);
    expect(targetPin?.style.left).toBeTruthy();

    // Switching to free ride (targetW = null) removes target pin without rebuilding bar
    updatePowerZoneBarElement(container, 150, 200, null);
    expect(innerHtmlSets).toBe(1);
    expect(targetPin?.removed).toBe(true);
  });

  it('updates #hud-workout-slot .target-actual-marker in place within the same workout step and rebuilds only on step change', async () => {
    const { RideController } = await import('../src/ui/rideController');
    const { processRawRoute } = await import('../src/engine/routeProcessor');
    const { LearnedResistanceMap } = await import('../src/engine/resistanceMap');

    const route = processRawRoute(
      [
        { lat: 45.0, lon: -93.0, ele: 250 },
        { lat: 45.01, lon: -93.0, ele: 250 },
      ],
      { id: 'r1', name: 'Flat', region: 'Test', description: '', source: 'drawn' }
    );

    const statusEl = { textContent: '', style: {} as Record<string, string> };
    const markerEl = { style: { left: '' } as Record<string, string> };
    let wkKeyAttr = '';
    let wkInnerHtmlSets = 0;
    let barExists = false;

    const wkSlot = {
      get innerHTML() {
        return barExists ? '<div>bar</div>' : '';
      },
      set innerHTML(html: string) {
        wkInnerHtmlSets++;
        barExists = html.trim().length > 0;
        const m = html.match(/data-wk-key="([^"]+)"/);
        wkKeyAttr = m?.[1] ?? '';
        const lm = html.match(/target-actual-marker" style="left:([^;]+);"/);
        if (lm) markerEl.style.left = lm[1];
      },
      querySelector(sel: string) {
        if (sel === '.hud-workout-bar' && barExists) {
          return {
            getAttribute: (k: string) => (k === 'data-wk-key' ? wkKeyAttr : null),
            querySelector: (s: string) => {
              if (s === '.hud-wk-status') return statusEl;
              if (s === '.target-actual-marker') return markerEl;
              return null;
            },
          };
        }
        return null;
      },
    };

    const c = Object.create(RideController.prototype);
    Object.assign(c, {
      profile: adultProfile,
      route,
      settings: { difficultyPct: 100 },
      workout: {
        id: 'wk-1',
        name: 'Test Workout',
        description: '',
        category: 'pz',
        steps: [
          { label: 'Warmup', durationSec: 60, targetFtpPct: 0.6 },
          { label: 'Threshold', durationSec: 60, targetFtpPct: 1.0 },
        ],
      },
      ghost: { enabled: false },
      ble: { simEnabled: false },
      resistanceMap: new LearnedResistanceMap(),
      physicsState: { speedMps: 8, distanceM: 100, paused: false },
      elapsedActiveSec: 10,
      totalOutputKj: 2,
      currentLap: 1,
      loopRoute: false,
      targetDurationSec: null,
      manualPause: false,
      checkpointSaveFailed: false,
      recentPowerPoints: [],
      hudEl: {
        querySelector: (sel: string) => (sel === '#hud-workout-slot' ? wkSlot : null),
      },
    });

    const pos = { routeDistM: 100, progress: 0.1, grade: 0, lat: 45, lon: -93, ele: 250, x: 0, z: 0, heading: 0 };
    const tel1 = { powerW: 110, cadenceRpm: 85, resistancePct: 50, hrBpm: 140, bridgeConnected: true, stale: false, reconnecting: false };
    const tel2 = { ...tel1, powerW: 145 };

    // Tick 1 on step 0: creates .hud-workout-bar
    c.updateLiveHud(tel1, pos, null, false);
    expect(wkInnerHtmlSets).toBe(1);
    const left1 = Number.parseFloat(markerEl.style.left);

    // Tick 2 still on step 0 with different power: updates marker in place, NO innerHTML rebuild
    c.elapsedActiveSec = 11;
    c.updateLiveHud(tel2, pos, null, false);
    expect(wkInnerHtmlSets).toBe(1);
    expect(Number.parseFloat(markerEl.style.left)).toBeGreaterThan(left1);

    // Tick 3 advances to step 1: rebuilds once for the new step
    c.elapsedActiveSec = 65;
    c.updateLiveHud(tel2, pos, null, false);
    expect(wkInnerHtmlSets).toBe(2);
    expect(wkKeyAttr).toContain('Threshold');
  });
});

describe('Fix 3: Loop Route ghost, Route Time PRs, ascent spikes, FIT/GPX wraps, and checkpoints', () => {
  it('keeps ghost rider moving across Lap 2+ when loopRoute is enabled instead of freezing at 0', () => {
    const routeLen = 1000;
    // Recorded 1-lap ghost: 0..1000m over 100s (10 m/s)
    const ghostSamples = makeSamples(101, (i) => ({ t: i, distanceM: i * 10 }));

    // Non-looping still clamps at routeLengthM
    expect(interpolateGhostDistance(ghostSamples, 125, 100, routeLen, false)).toBe(1000);

    // Looping continues smoothly into Lap 2 (1250m -> 250m on Lap 2) and Lap 3 (2400m -> 400m)
    const dLap2 = interpolateGhostDistance(ghostSamples, 125, 100, routeLen, true);
    expect(dLap2).toBeCloseTo(1250, 1);
    expect(dLap2 % routeLen).toBeCloseTo(250, 1);

    const dLap3 = interpolateGhostDistance(ghostSamples, 240, 100, routeLen, true);
    expect(dLap3).toBeCloseTo(2400, 1);
    expect(dLap3 % routeLen).toBeCloseTo(400, 1);

    // Synthetic pacer (no samples) also keeps advancing across laps when looping
    const pacerLap2 = interpolateGhostDistance([], 200, 100, routeLen, true);
    expect(pacerLap2).toBeGreaterThan(routeLen);
    expect(pacerLap2 % routeLen).toBeGreaterThan(0);
  });

  it('prevents multi-lap looped workouts from claiming multi-lap duration as a single-lap Route Time PR', () => {
    const routes = [{ id: 'loop', lengthM: 5000 }];

    // 45-minute, 3-lap looped workout WITHOUT a recorded first-lap split
    const loopedLegacy = makeRide({
      id: 'ride-loop-legacy',
      durationSec: 2700,
      distanceM: 15000,
      loopRoute: true,
      avgPowerW: 210,
      totalOutputKj: 567,
    });
    expect(getRouteCompletionTimeSec(loopedLegacy, 5000)).toBeNull();

    const prsOnlyLegacy = computeProfilePrs([toSummary(loopedLegacy)], routes, 'garrett');
    expect(prsOnlyLegacy.routePrs.loop.bestTimeSec).toBeNull();
    expect(prsOnlyLegacy.routePrs.loop.bestTimeRideId).toBeNull();

    // 45-minute, 3-lap looped workout WITH a valid first-lap split (14:00 = 840s)
    const loopedWithSplit = makeRide({
      id: 'ride-loop-split',
      durationSec: 2700,
      distanceM: 15000,
      loopRoute: true,
      firstLapDurationSec: 840,
      avgPowerW: 210,
      totalOutputKj: 567,
    });
    expect(getRouteCompletionTimeSec(loopedWithSplit, 5000)).toBe(840);

    // Genuine single-lap ride at 13:20 (800s) beats 840s
    const singleLap = makeRide({
      id: 'ride-single',
      durationSec: 800,
      distanceM: 5020,
      avgPowerW: 230,
      totalOutputKj: 184,
    });

    const summaries = [toSummary(loopedLegacy), toSummary(loopedWithSplit), toSummary(singleLap)];
    const prs = computeProfilePrs(summaries, routes, 'garrett');
    expect(prs.routePrs.loop.bestTimeSec).toBe(800);
    expect(prs.routePrs.loop.bestTimeRideId).toBe('ride-single');

    // A new 3-lap looped workout without firstLapDurationSec must not trigger a Route Time PR
    const newPrs = detectNewRidePrs(loopedLegacy, [toSummary(singleLap)], routes);
    expect(newPrs.some((a) => a.kind === 'route-time')).toBe(false);

    // PR ghost picks the valid single-lap fastest ride, not a multi-lap workout
    const ghostPick = pickGhostRide(summaries, [adultProfile], 'loop', 'garrett', 'pr-ride', 5000);
    expect(ghostPick?.id).toBe('ride-single');
  });

  it('skips artificial ascent spikes across lap wraps and splits GPX/FIT exports on GPS teleports', () => {
    // Point-to-point route: starts at 300m, climbs 10m to 310m, then descends to 220m at finish (1000m).
    // Wrapping back to start jumps 220m -> 300m (+80m artificial spike) and teleports ~1 km.
    const samples: RideSample[] = [
      { t: 0, power: 200, cadence: 85, hr: 150, resistance: 55, speedMps: 10, distanceM: 0, lat: 45.01, lon: -93.2, elevationM: 300, gradePct: 1 },
      { t: 1, power: 200, cadence: 85, hr: 150, resistance: 55, speedMps: 10, distanceM: 500, lat: 45.015, lon: -93.2, elevationM: 310, gradePct: 2 },
      { t: 2, power: 200, cadence: 85, hr: 150, resistance: 55, speedMps: 10, distanceM: 990, lat: 45.02, lon: -93.2, elevationM: 220, gradePct: -5 },
      // Lap 2 begins (wrapped back to start)
      { t: 3, power: 200, cadence: 85, hr: 150, resistance: 55, speedMps: 10, distanceM: 1010, lat: 45.01, lon: -93.2, elevationM: 300, gradePct: 1 },
      { t: 4, power: 200, cadence: 85, hr: 150, resistance: 55, speedMps: 10, distanceM: 1500, lat: 45.015, lon: -93.2, elevationM: 312, gradePct: 2 },
    ];

    // Without loop-wrap protection it would include +80m spike (10 + 80 + 12 = 102m)
    expect(computeRideAscentM(samples, 1000, false)).toBe(102);
    // With loop-wrap protection: only real climbs 10m + 12m = 22m
    expect(computeRideAscentM(samples, 1000, true)).toBe(22);

    const loopedRide = makeRide({
      id: 'loop-export',
      durationSec: 5,
      distanceM: 1500,
      ascentM: 22,
      loopRoute: true,
      samples,
    });

    // GPX splits into two <trkseg> blocks across the teleport
    const gpx = encodeRideToGpx(loopedRide);
    expect((gpx.match(/<trkseg>/g) || []).length).toBe(2);

    // FIT writes 2 LAP messages and passes integrity & decode checks
    const fitBytes = encodeRideToFit(loopedRide);
    expect(new Decoder(Stream.fromByteArray(fitBytes)).checkIntegrity()).toBe(true);
    const decoded = decodeFitBytes(fitBytes);
    expect(decoded.errors).toHaveLength(0);
    expect(decoded.messages.lapMesgs).toHaveLength(2);
    expect(decoded.messages.sessionMesgs[0].numLaps).toBe(2);
  });

  it('persists and restores targetDurationSec and loopRoute on checkpoints while staying compatible with old checkpoints', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('localStorage', memoryLocalStorage());
    vi.resetModules();
    const { localStore } = await import('../src/storage/db');

    const cp: ActiveRideCheckpoint = {
      profileId: 'garrett',
      routeId: 'st-anthony-commute',
      workoutId: 'free-ride',
      startTime: '2026-12-26T12:00:00.000Z',
      elapsedSec: 120,
      distanceM: 960,
      samples: makeSamples(12),
      savedAt: Date.now(),
      targetDurationSec: 1800,
      loopRoute: true,
      firstLapDurationSec: 600,
    };
    await localStore.saveActiveRideCheckpoint(cp);
    const restored = await localStore.loadActiveRideCheckpoint();
    expect(restored?.targetDurationSec).toBe(1800);
    expect(restored?.loopRoute).toBe(true);
    expect(restored?.firstLapDurationSec).toBe(600);

    // Older checkpoint without targetDurationSec/loopRoute still loads cleanly
    const legacyCp: ActiveRideCheckpoint = {
      profileId: 'garrett',
      routeId: 'st-anthony-commute',
      workoutId: 'free-ride',
      startTime: '2026-12-26T12:00:00.000Z',
      elapsedSec: 60,
      distanceM: 480,
      samples: makeSamples(6),
      savedAt: Date.now(),
    };
    await localStore.saveActiveRideCheckpoint(legacyCp);
    const restoredLegacy = await localStore.loadActiveRideCheckpoint();
    expect(restoredLegacy?.elapsedSec).toBe(60);
    expect(restoredLegacy?.loopRoute).toBeUndefined();
    expect(restoredLegacy?.targetDurationSec).toBeUndefined();
  });
});

describe('Fix 4: Standard Duration PR off-by-one tolerance', () => {
  it('qualifies 599-sample (10:00) and 1199-sample (20:00) rides while rejecting genuinely shorter rides', () => {
    const s599 = makeSamples(599, () => ({ power: 200 }));
    const best599 = computeBestDurationOutputsKj(s599);
    expect(best599[10]).toBeCloseTo(119.8, 1);
    expect(best599[15]).toBeUndefined();

    const s598 = makeSamples(598, () => ({ power: 200 }));
    expect(computeBestDurationOutputsKj(s598)[10]).toBeUndefined();

    const s1199 = makeSamples(1199, () => ({ power: 200 }));
    const best1199 = computeBestDurationOutputsKj(s1199);
    expect(best1199[10]).toBe(120);
    expect(best1199[15]).toBe(180);
    expect(best1199[20]).toBeCloseTo(239.8, 1);

    // Legacy summary fallback also applies 1s tolerance
    const legacy599 = getRideDurationOutputsKj({ durationSec: 599, avgPowerW: 200 });
    expect(legacy599[10]).toBeCloseTo(119.8, 1);
    expect(getRideDurationOutputsKj({ durationSec: 598, avgPowerW: 200 })[10]).toBeUndefined();
  });
});

describe('Fix 5: Kid Mode HUD-Only view and Free Ride voice completion phrasing', () => {
  it('renders a clean Kid HUD-Only dashboard instead of a blank screen when Kid Mode + HUD-Only are active', async () => {
    const { RideController } = await import('../src/ui/rideController');

    let renderedHtml = '';
    const fakeHud = {
      get innerHTML() {
        return renderedHtml;
      },
      set innerHTML(v: string) {
        renderedHtml = v;
      },
      querySelector: () => null,
    };

    const c = Object.create(RideController.prototype);
    Object.assign(c, {
      profile: kidProfile,
      route: { id: 'kid', name: 'Park Loop', finishLandmark: 'Ice Cream Shop', lengthM: 2000 },
      workout: { id: 'free-ride', name: 'Free Ride', description: '', category: 'free', steps: [] },
      settings: { cameraMode: 'chase', weather: 'clear', timeOfDay: 'golden', difficultyPct: 60 },
      ble: { simEnabled: false },
      hudOnlyMode: true,
      loopRoute: false,
      manualPause: false,
      currentLap: 1,
      targetDurationSec: null,
      hudEl: fakeHud,
    });

    c.renderRideHudSkeleton();
    expect(renderedHtml).toContain('hud-only-shell');
    expect(renderedHtml).toContain('Kid Dashboard');
    expect(renderedHtml).toContain('hud-kid-progress');
    expect(renderedHtml).toContain('Ice Cream Shop');
    expect(renderedHtml).toContain('STOP RIDE');
    expect(renderedHtml).toContain('3D World');
  });

  it('announces "Ride complete" for timed Free Rides and "Workout complete" for structured workouts', () => {
    const events: string[] = [];
    const sink: AudioCueSink = {
      playCountdownTick: (n) => events.push(`count:${n}`),
      playTransitionChime: (d) => events.push(`trans:${d}`),
      playOutOfZoneNudge: (d) => events.push(`nudge:${d}`),
      announce: (t) => events.push(`say:${t}`),
    };

    // Timed Free Ride
    const freeTracker = new AudioCueTracker();
    freeTracker.tick(
      {
        elapsedSec: 600,
        paused: false,
        powerW: 180,
        ftpW: 200,
        step: null,
        stepIndex: -1,
        stepRemainingSec: 0,
        targetRemainingSec: 0,
        targetFinished: true,
        isStructuredWorkout: false,
      },
      DEFAULT_AUDIO_SETTINGS,
      sink
    );
    expect(events).toEqual(['trans:complete', 'say:Ride complete. Great ride.']);

    // Structured Workout
    events.length = 0;
    const wkTracker = new AudioCueTracker();
    wkTracker.tick(
      {
        elapsedSec: 600,
        paused: false,
        powerW: 180,
        ftpW: 200,
        step: null,
        stepIndex: -1,
        stepRemainingSec: 0,
        targetRemainingSec: 0,
        targetFinished: true,
        isStructuredWorkout: true,
      },
      DEFAULT_AUDIO_SETTINGS,
      sink
    );
    expect(events).toEqual(['trans:complete', 'say:Workout complete. Great ride.']);
  });
});

describe('Fix 6: Backup security, merge/replace restore, favorite routes sync, and Strava CORS', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryLocalStorage());
  });

  it('strips API credentials from backup exports by default without mutating live settings, and supports opt-in inclusion', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.resetModules();
    const { localStore } = await import('../src/storage/db');
    await localStore.init();

    const liveSettings: AppSettings = {
      ...(await localStore.getSettings()),
      stravaAccessToken: 'secret-access-token',
      stravaLocalOAuth: {
        clientId: '12345',
        clientSecret: 'super-secret-client',
        refreshToken: 'super-secret-refresh',
      },
      intervalsIcu: {
        athleteId: 'i999',
        apiKey: 'secret-intervals-key',
      },
      favoriteRouteIds: ['st-anthony-commute'],
    };
    await localStore.saveSettings(liveSettings);

    // Default export strips all secrets
    const redacted = await localStore.exportBackup();
    expect(redacted.credentialsRedacted).toBe(true);
    expect(redacted.settings.stravaAccessToken).toBe('');
    expect(redacted.settings.stravaLocalOAuth).toBeUndefined();
    expect(redacted.settings.intervalsIcu).toBeUndefined();
    expect(JSON.stringify(redacted)).not.toContain('super-secret');
    expect(JSON.stringify(redacted)).not.toContain('secret-intervals-key');

    // Live settings in IndexedDB remain untouched
    const stillLive = await localStore.getSettings();
    expect(stillLive.stravaAccessToken).toBe('secret-access-token');
    expect(stillLive.stravaLocalOAuth?.clientSecret).toBe('super-secret-client');
    expect(stillLive.intervalsIcu?.apiKey).toBe('secret-intervals-key');

    // Explicit opt-in includes credentials
    const full = await localStore.exportBackup({ includeCredentials: true });
    expect(full.credentialsRedacted).toBe(false);
    expect(full.settings.stravaAccessToken).toBe('secret-access-token');
    expect(full.settings.stravaLocalOAuth?.clientSecret).toBe('super-secret-client');
    expect(full.settings.intervalsIcu?.apiKey).toBe('secret-intervals-key');

    // sanitizeSettingsForBackup never mutates input
    const beforeCopy = JSON.stringify(liveSettings);
    const sanitized = sanitizeSettingsForBackup(liveSettings);
    expect(sanitized.stravaAccessToken).toBe('');
    expect(JSON.stringify(liveSettings)).toBe(beforeCopy);
  });

  it('merge import preserves existing settings & credentials, deduplicates resistance samples, and enforces cap; replace clears stale localStorage favorites while keeping credentials on redacted backup', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.resetModules();
    const { localStore } = await import('../src/storage/db');
    await localStore.init();

    // Local device has custom preferences, credentials, favorite route, and resistance samples
    const existingSettings: AppSettings = {
      ...(await localStore.getSettings()),
      weather: 'snow',
      difficultyPct: 120,
      stravaAccessToken: 'local-token',
      intervalsIcu: { athleteId: 'i1', apiKey: 'local-key' },
      favoriteRouteIds: ['st-anthony-commute'],
    };
    await localStore.saveSettings(existingSettings);
    localStorage.setItem(FAVORITE_ROUTES_STORAGE_KEY, JSON.stringify(['st-anthony-commute', 'stale-route']));

    const makeRes = (from: number, count: number): ResistanceSample[] =>
      Array.from({ length: count }, (_, i) => ({
        resistancePct: 55,
        cadenceRpm: 85,
        powerW: 170 + (i % 20),
        timestamp: from + i,
      }));

    await localStore.addResistanceSamples(makeRes(1000, 3000));

    // Incoming redacted backup with different weather, overlapping + excess resistance samples, and another favorite
    const incomingBackup = await localStore.exportBackup();
    incomingBackup.settings.weather = 'clear';
    incomingBackup.settings.difficultyPct = 80;
    incomingBackup.settings.favoriteRouteIds = ['boston-charles-backbay'];
    incomingBackup.resistanceSamples = [
      ...makeRes(1000, 1000), // exact duplicates of existing
      ...makeRes(4000, 3500), // 3000 + 3500 = 6500 unique -> must cap at MAX_RESISTANCE_SAMPLES (5000)
    ];

    // 1. Merge mode: preserves local weather/difficulty/credentials, unions favorites, dedupes & caps resistance
    const mergeSummary = await localStore.importBackup(incomingBackup, 'merge');
    expect(mergeSummary.resistanceSamples).toBe(MAX_RESISTANCE_SAMPLES);
    const afterMergeSettings = await localStore.getSettings();
    expect(afterMergeSettings.weather).toBe('snow');
    expect(afterMergeSettings.difficultyPct).toBe(120);
    expect(afterMergeSettings.stravaAccessToken).toBe('local-token');
    expect(afterMergeSettings.intervalsIcu?.apiKey).toBe('local-key');
    expect(afterMergeSettings.favoriteRouteIds).toEqual(
      expect.arrayContaining(['st-anthony-commute', 'boston-charles-backbay'])
    );
    const storedRes = await localStore.getResistanceSamples();
    expect(storedRes).toHaveLength(MAX_RESISTANCE_SAMPLES);
    expect(storedRes[storedRes.length - 1].timestamp).toBe(7499);

    // 2. Replace mode with redacted backup: replaces settings/favorites & syncs localStorage,
    //    but preserves local API credentials because backup had credentialsRedacted: true
    incomingBackup.settings.favoriteRouteIds = [];
    incomingBackup.resistanceSamples = makeRes(9000, 5);
    await localStore.importBackup(incomingBackup, 'replace');

    const afterReplaceSettings = await localStore.getSettings();
    expect(afterReplaceSettings.weather).toBe('clear');
    expect(afterReplaceSettings.favoriteRouteIds).toEqual([]);
    expect(localStorage.getItem(FAVORITE_ROUTES_STORAGE_KEY)).toBeNull();
    expect(afterReplaceSettings.stravaAccessToken).toBe('local-token');
    expect(afterReplaceSettings.intervalsIcu?.apiKey).toBe('local-key');

    // Direct helper check: unredacted replace CAN clear credentials intentionally
    const replacedUnredacted = mergeSettingsForImport(
      existingSettings,
      { ...existingSettings, stravaAccessToken: '', intervalsIcu: undefined },
      'replace',
      false
    );
    expect(replacedUnredacted.stravaAccessToken).toBe('');
    expect(replacedUnredacted.intervalsIcu).toBeUndefined();
  });

  it('surfaces a clear Strava CORS error on browser TypeError without leaking secrets', async () => {
    await expect(
      refreshStravaAccessToken(
        { clientId: '101', clientSecret: 'top-secret-xyz', refreshToken: 'refresh-xyz' },
        {
          fetchImpl: (async () => {
            throw new TypeError('Failed to fetch');
          }) as typeof fetch,
        }
      )
    ).rejects.toThrow(STRAVA_BROWSER_CORS_NOTE);

    try {
      await refreshStravaAccessToken(
        { clientId: '101', clientSecret: 'top-secret-xyz', refreshToken: 'refresh-xyz' },
        {
          fetchImpl: (async () => {
            throw new TypeError('CORS blocked');
          }) as typeof fetch,
        }
      );
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).not.toContain('top-secret-xyz');
      expect(msg).not.toContain('refresh-xyz');
    }
  });
});

describe('Fix 7: Map Drawer touch-action CSS and in-place search', () => {
  it('sets touch-action: none on .map-drawer-canvas so mobile dragging pans instead of scrolling', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/styles/main.css'), 'utf8');
    const block = css.match(/\.map-drawer-canvas\s*\{[^}]*\}/)?.[0] ?? '';
    expect(block).toContain('touch-action: none');
  });
});

describe('Fix 8: QZ WebSocket Mixed Content warning, capped retries, and binary/Blob frames', () => {
  it('warns when ws:// is used on an https:// page and stays quiet on wss:// or http://', () => {
    expect(getQzMixedContentWarning('ws://192.168.1.50:7681', 'https:')).toContain('Mixed Content');
    expect(getQzMixedContentWarning('wss://bike.example.com/ws', 'https:')).toBeNull();
    expect(getQzMixedContentWarning('ws://192.168.1.50:7681', 'http:')).toBeNull();
  });

  it('caps reconnect retries with backoff, transitions to error, and allows manual reconnect', () => {
    vi.useFakeTimers();
    const sockets: ReturnType<typeof makeFakeSocket>[] = [];
    const states: string[] = [];

    const adapter = new QzWebSocketAdapter({
      wsFactory: () => {
        const s = makeFakeSocket();
        sockets.push(s);
        return s as unknown as QzSocketLike;
      },
      reconnectDelaysMs: [1000, 2000, 4000],
      maxReconnectAttempts: 3,
      onTelemetry: () => {},
      onStateChange: (s) => states.push(s),
    });

    adapter.connect('ws://192.168.1.250:7681');
    expect(sockets).toHaveLength(1);

    // Initial attempt fails -> retry 1 (1000ms)
    sockets[0].triggerError();
    sockets[0].triggerClose();
    expect(adapter.state).toBe('reconnecting');
    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(2);

    // Retry 1 fails -> retry 2 (2000ms)
    sockets[1].triggerClose();
    vi.advanceTimersByTime(2000);
    expect(sockets).toHaveLength(3);

    // Retry 2 fails -> retry 3 (4000ms)
    sockets[2].triggerClose();
    vi.advanceTimersByTime(4000);
    expect(sockets).toHaveLength(4);

    // Retry 3 fails -> retries exhausted -> stops in 'error' state
    sockets[3].triggerClose();
    expect(adapter.state).toBe('error');
    expect(adapter.lastError).toContain('Stopped after 3 retries');

    // Advancing time further does NOT spawn infinite sockets
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(4);

    // User can manually reconnect afterwards
    adapter.connect('ws://192.168.1.250:7681');
    expect(sockets).toHaveLength(5);
    sockets[4].triggerOpen();
    expect(adapter.state).toBe('connected');
    adapter.disconnect();
  });

  it('safely handles ArrayBuffer, Uint8Array, Blob, and malformed binary WS frames', async () => {
    const sockets: ReturnType<typeof makeFakeSocket>[] = [];
    const packets: unknown[] = [];

    const adapter = new QzWebSocketAdapter({
      wsFactory: () => {
        const s = makeFakeSocket();
        sockets.push(s);
        return s as unknown as QzSocketLike;
      },
      onTelemetry: (p) => packets.push(p),
      onStateChange: () => {},
    });

    adapter.connect('ws://192.168.1.50:7681');
    sockets[0].triggerOpen();

    // Valid ArrayBuffer JSON frame
    const enc = new TextEncoder();
    const buf = enc.encode(JSON.stringify({ watts: 210, cadence: 90 })).buffer;
    sockets[0].triggerMessage(buf);

    // Valid Uint8Array JSON frame
    sockets[0].triggerMessage(enc.encode(JSON.stringify({ watts: 225, hr: 160 })));

    // Malformed binary bytes (must not throw)
    sockets[0].triggerMessage(new Uint8Array([0xff, 0xfe, 0x00, 0x01]).buffer);

    // Valid Blob JSON frame & malformed Blob
    sockets[0].triggerMessage(new Blob([JSON.stringify({ watts: 240, resistance: 58 })]));
    sockets[0].triggerMessage(new Blob([new Uint8Array([0x80, 0x81, 0xff])]));

    // Allow async Blob.text() promises to settle
    await new Promise((r) => setTimeout(r, 20));

    expect(packets).toEqual([
      { powerW: 210, cadenceRpm: 90 },
      { powerW: 225, hrBpm: 160 },
      { powerW: 240, resistancePct: 58 },
    ]);

    adapter.disconnect();
  });
});

describe('Fix 9 & Fix 10: Dead PR cache removed and accurate BLE iPad guidance', () => {
  it('removes the dead write-only PR cache methods from localStore', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.resetModules();
    const { localStore } = await import('../src/storage/db');
    expect('getProfilePrCache' in localStore).toBe(false);
    expect('saveProfilePrCache' in localStore).toBe(false);
  });

  it('provides accurate Bluefy / QZ WebSocket iOS/iPad guidance instead of Capacitor shell when Web Bluetooth is unavailable', async () => {
    vi.stubGlobal('navigator', {});
    const mgr = new BluetoothManager();
    await expect(mgr.connectBridge()).rejects.toThrow(/Bluefy.*QZ WebSocket/i);
    await expect(mgr.connectBridge()).rejects.not.toThrow(/Capacitor/i);
    mgr.dispose();
  });
});
