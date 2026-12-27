import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_WORKOUTS } from '../src/data/presets';
import {
  filterWorkouts,
  getWorkoutDurationSec,
  parseMrcErgWorkout,
  parseWorkoutFile,
  parseZwoWorkout,
} from '../src/engine/workoutSteps';
import { buildWorkoutProfileSvg } from '../src/ui/charts';
import {
  parseQzTelemetryFrame,
  QzSocketLike,
  QzWebSocketAdapter,
  validateWebSocketUrl,
} from '../src/ble/qzAdapter';
import {
  BLE_HINTS_STORAGE_KEY,
  BluetoothManager,
  clearBleDeviceHints,
  loadBleDeviceHints,
  saveBleDeviceHints,
  WebBluetoothDevice,
} from '../src/ble/bluetooth';
import {
  decodeTerrariumRgb,
  fetchOsrmRouteSegment,
  latLonToTerrariumPixel,
  sampleTerrariumElevations,
  searchNominatimLocation,
} from '../src/ui/mapDrawer';
import {
  encodeBasicAuthHeader,
  refreshStravaAccessToken,
  uploadFitToIntervalsIcu,
  uploadFitToStravaWithAutoRefresh,
} from '../src/engine/stravaUpload';
import { filterAndSortRoutes, requiresParentStartGate } from '../src/engine/libraryFilters';
import { parseBackupPayload } from '../src/storage/db';
import { Profile, Ride, Route } from '../src/types';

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

describe('Upgrade #4: Expanded Workout Library, SVG Profiles & .zwo/.mrc/.erg Parsers', () => {
  it('includes Peloton staple categories and durations (15/20/30/45/60m PZE, PZ, PZ Max, Tabata/HIIT, Climb, Low Impact, Warmup/Cooldown)', () => {
    const categories = new Set(DEFAULT_WORKOUTS.map((w) => w.category));
    expect(categories).toEqual(
      expect.objectContaining(
        new Set(['free', 'pze', 'pz', 'pz-max', 'hiit', 'climb', 'low-impact', 'warmup-cooldown', 'ftp-test'])
      )
    );

    const pzeDurationsMin = DEFAULT_WORKOUTS.filter((w) => w.category === 'pze').map((w) =>
      Math.round(getWorkoutDurationSec(w) / 60)
    );
    expect(pzeDurationsMin).toEqual(expect.arrayContaining([15, 20, 30, 45, 60]));

    // Every structured workout has positive duration steps and valid targetFtpPct
    for (const w of DEFAULT_WORKOUTS) {
      if (w.category === 'free') continue;
      expect(w.steps.length).toBeGreaterThan(0);
      for (const st of w.steps) {
        expect(st.durationSec).toBeGreaterThan(0);
        expect(st.targetFtpPct).toBeGreaterThan(0.2);
        expect(st.targetFtpPct).toBeLessThanOrEqual(2.6);
      }
    }
  });

  it('filters workouts by category, duration bucket, and text search', () => {
    const pze45 = filterWorkouts(DEFAULT_WORKOUTS, { category: 'pze', duration: '45' });
    expect(pze45.length).toBeGreaterThanOrEqual(1);
    expect(pze45.every((w) => w.category === 'pze')).toBe(true);

    const hiit = filterWorkouts(DEFAULT_WORKOUTS, { category: 'hiit', search: 'tabata' });
    expect(hiit.length).toBeGreaterThanOrEqual(2);
  });

  it('renders 7-zone color-coded SVG interval profile thumbnails and handles Free Ride', () => {
    const pzMax = DEFAULT_WORKOUTS.find((w) => w.id === 'pz-max-30')!;
    const svg = buildWorkoutProfileSvg(pzMax.steps, 200);
    expect(svg).toContain('<svg');
    expect(svg).toContain('<rect');
    // Includes Z7 magenta (#c026d3) for the 160% sprint blocks
    expect(svg).toContain('#c026d3');

    const freeSvg = buildWorkoutProfileSvg([], 200);
    expect(freeSvg).toContain('Open Pace');
  });

  it('parses Zwift .zwo XML with Warmup, SteadyState, IntervalsT, FreeRide, and Cooldown', () => {
    const zwo = `<?xml version="1.0" encoding="UTF-8"?>
      <workout_file>
        <name>Over &amp; Under Builder</name>
        <description>Classic threshold &lt;Zwift&gt; session</description>
        <workout>
          <Warmup Duration="300" PowerLow="0.45" PowerHigh="0.75" Cadence="85" />
          <SteadyState Duration="180" Power="0.88" Cadence="90" />
          <IntervalsT Repeat="3" OnDuration="60" OffDuration="60" OnPower="1.15" OffPower="0.55" Cadence="95" CadenceResting="80" />
          <FreeRide Duration="120" FlatRoad="1" />
          <Cooldown Duration="180" PowerLow="0.65" PowerHigh="0.40" />
        </workout>
      </workout_file>`;

    const parsed = parseZwoWorkout(zwo);
    expect(parsed.name).toBe('Over & Under Builder');
    expect(parsed.description).toBe('Classic threshold <Zwift> session');
    // Total duration must exactly equal 300 + 180 + 3*(60+60) + 120 + 180 = 1140s
    const totalSec = parsed.steps.reduce((s, st) => s + st.durationSec, 0);
    expect(totalSec).toBe(1140);
    // Warmup ramps upward, Cooldown ramps downward
    expect(parsed.steps[0].targetFtpPct).toBeLessThan(parsed.steps[2].targetFtpPct);
    expect(parsed.steps[parsed.steps.length - 1].targetFtpPct).toBeLessThan(
      parsed.steps[parsed.steps.length - 2].targetFtpPct
    );
    // IntervalsT expanded 3 pairs with resting cadence
    const intervalOn = parsed.steps.filter((s) => s.label.includes('Interval') && s.label.includes('On'));
    const intervalRest = parsed.steps.filter((s) => s.label.includes('Interval') && s.label.includes('Rest'));
    expect(intervalOn).toHaveLength(3);
    expect(intervalRest).toHaveLength(3);
    expect(intervalOn[0]).toMatchObject({ durationSec: 60, targetFtpPct: 1.15, cadenceTarget: 95 });
    expect(intervalRest[0]).toMatchObject({ durationSec: 60, targetFtpPct: 0.55, cadenceTarget: 80 });
    expect(parsed.steps.some((s) => s.label === 'Free Ride' && s.durationSec === 120)).toBe(true);
  });

  it('parses .mrc (% FTP) and .erg (absolute watts) files with step jumps and ramps', () => {
    const mrc = `[COURSE HEADER]
VERSION = 2
UNITS = ENGLISH
DESCRIPTION = Endurance & Sweet Spot
FILE NAME = sweet_spot.mrc
MINUTES PERCENT
[END COURSE HEADER]
[COURSE DATA]
0.00 50
5.00 70
5.00 90
15.00 90
15.00 50
20.00 50
[END COURSE DATA]`;

    const parsedMrc = parseMrcErgWorkout(mrc, 200);
    expect(parsedMrc.name).toBe('sweet_spot');
    expect(parsedMrc.description).toBe('Endurance & Sweet Spot');
    expect(parsedMrc.steps.reduce((s, st) => s + st.durationSec, 0)).toBe(1200);
    expect(parsedMrc.steps.some((s) => s.durationSec === 600 && Math.abs(s.targetFtpPct - 0.9) < 0.01)).toBe(true);

    const erg = `[COURSE HEADER]
FILE NAME = watts_test.erg
FTP = 250
MINUTES WATTS
[END COURSE HEADER]
[COURSE DATA]
0.0 125
4.0 125
4.0 250
10.0 250
[END COURSE DATA]`;

    const wk = parseWorkoutFile('watts_test.erg', erg, 200);
    expect(wk.category).toBe('custom');
    expect(wk.steps).toHaveLength(2);
    expect(wk.steps[0]).toMatchObject({ durationSec: 240, targetFtpPct: 0.5 });
    expect(wk.steps[1]).toMatchObject({ durationSec: 360, targetFtpPct: 1.0 });
  });
});

describe('Upgrade #5: QZ WebSocket Adapter, BLE HR Auto-Reconnect, Hints & Wake Lock', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryLocalStorage());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('parses diverse QZ / WebSocket JSON telemetry frames and validates ws/wss URLs', () => {
    expect(validateWebSocketUrl('ws://192.168.1.50:7681')).toBe('ws://192.168.1.50:7681/');
    expect(validateWebSocketUrl('wss://bike.local/ws')).toBe('wss://bike.local/ws');
    expect(() => validateWebSocketUrl('http://192.168.1.50')).toThrow(/ws:\/\/ or wss:\/\//i);

    // Flat QZ frame
    expect(
      parseQzTelemetryFrame(
        JSON.stringify({ watts: 215, cadence: 88.5, peloton_resistance: 52, heartrate: 158 })
      )
    ).toEqual({ powerW: 215, cadenceRpm: 88.5, resistancePct: 52, hrBpm: 158 });

    // Nested QZ envelope with value objects and string numbers
    expect(
      parseQzTelemetryFrame({
        msg: 'R',
        content: {
          power: { value: '182' },
          rpm: { current: 84 },
          resistance: { value: 48 },
          heart_rate: { value: 149 },
        },
      })
    ).toEqual({ powerW: 182, cadenceRpm: 84, resistancePct: 48, hrBpm: 149 });

    // Non-telemetry heartbeat message ignored
    expect(parseQzTelemetryFrame('{"type":"ping"}')).toBeNull();
    expect(parseQzTelemetryFrame('not json')).toBeNull();
  });

  it('streams live telemetry and auto-reconnects QZ WebSocket with exponential backoff', () => {
    vi.useFakeTimers();
    const sockets: Array<QzSocketLike & { triggerOpen(): void; triggerMessage(s: string): void; triggerClose(): void }> = [];

    const factory = () => {
      const sock = {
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
        triggerMessage(data: string) {
          this.onmessage?.({ data } as MessageEvent);
        },
        triggerClose() {
          this.readyState = 3;
          this.onclose?.({} as CloseEvent);
        },
      };
      sockets.push(sock);
      return sock;
    };

    const states: string[] = [];
    const received: unknown[] = [];
    const adapter = new QzWebSocketAdapter({
      wsFactory: factory,
      reconnectDelaysMs: [1000, 2000, 4000],
      onTelemetry: (p) => received.push(p),
      onStateChange: (s) => states.push(s),
    });

    adapter.connect('ws://192.168.1.50:7681');
    expect(sockets).toHaveLength(1);
    sockets[0].triggerOpen();
    sockets[0].triggerMessage(JSON.stringify({ watts: 195, cadence: 87, resistance: 54, hr: 152 }));
    expect(received).toEqual([{ powerW: 195, cadenceRpm: 87, resistancePct: 54, hrBpm: 152 }]);
    expect(adapter.state).toBe('connected');

    // Drop connection -> exponential backoff reconnect
    sockets[0].triggerClose();
    expect(adapter.state).toBe('reconnecting');
    vi.advanceTimersByTime(999);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);

    // Second drop waits 2000ms
    sockets[1].triggerClose();
    vi.advanceTimersByTime(1999);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(3);
    sockets[2].triggerOpen();
    expect(adapter.state).toBe('connected');

    adapter.disconnect();
    expect(adapter.state).toBe('disconnected');
  });

  it('persists BLE device hints and auto-reconnects Heart Rate sensor on gattserverdisconnected', async () => {
    vi.useFakeTimers();

    saveBleDeviceHints({ bridgeName: 'Peloton-ESP32', bridgeId: 'b-1' });
    expect(loadBleDeviceHints().bridgeName).toBe('Peloton-ESP32');
    expect(localStorage.getItem(BLE_HINTS_STORAGE_KEY)).toContain('Peloton-ESP32');

    // Mock Web Bluetooth HR device
    let connectCalls = 0;
    const hrChar = new EventTarget() as EventTarget & {
      value?: DataView;
      readValue(): Promise<DataView>;
      startNotifications(): Promise<unknown>;
    };
    hrChar.readValue = async () => new DataView(new ArrayBuffer(2));
    hrChar.startNotifications = async () => hrChar;

    const hrDevice = new EventTarget() as unknown as WebBluetoothDevice;
    Object.assign(hrDevice, {
      id: 'hr-955',
      name: 'Forerunner 955',
      gatt: {
        connected: false,
        connect: async () => {
          connectCalls++;
          hrDevice.gatt!.connected = true;
          return {
            getPrimaryService: async () => ({
              getCharacteristic: async () => hrChar,
            }),
          };
        },
        disconnect: () => {
          hrDevice.gatt!.connected = false;
        },
      },
    });

    vi.stubGlobal('navigator', {
      bluetooth: {
        requestDevice: async () => hrDevice,
      },
    });

    const mgr = new BluetoothManager();
    const pairedName = await mgr.connectHeartRate();
    expect(pairedName).toBe('Forerunner 955');
    expect(mgr.telemetry.hrConnected).toBe(true);
    expect(loadBleDeviceHints().hrName).toBe('Forerunner 955');

    // Emit an HR reading
    const buf = new ArrayBuffer(2);
    new DataView(buf).setUint8(0, 0);
    new DataView(buf).setUint8(1, 162);
    hrChar.value = new DataView(buf);
    hrChar.dispatchEvent(new Event('characteristicvaluechanged'));
    expect(mgr.telemetry.hrBpm).toBe(162);

    // Simulate HR disconnect -> enters hrReconnecting and reconnects after 1500ms backoff
    hrDevice.dispatchEvent(new Event('gattserverdisconnected'));
    expect(mgr.telemetry.hrConnected).toBe(false);
    expect(mgr.telemetry.hrReconnecting).toBe(true);
    expect(mgr.telemetry.hrBpm).toBeNull();

    await vi.advanceTimersByTimeAsync(1500);
    expect(connectCalls).toBe(2);
    expect(mgr.telemetry.hrConnected).toBe(true);
    expect(mgr.telemetry.hrReconnecting).toBe(false);

    mgr.dispose();
    clearBleDeviceHints();
    expect(loadBleDeviceHints()).toEqual({});
  });

  it('acquires Screen Wake Lock on ride start and releases it cleanly on stop', async () => {
    const release = vi.fn(async () => {});
    const request = vi.fn(async () => ({ released: false, release, addEventListener: vi.fn() }));
    vi.stubGlobal('navigator', { wakeLock: { request } });

    const { RideController } = await import('../src/ui/rideController');
    const c = Object.create(RideController.prototype);
    Object.assign(c, { isActive: true, wakeLock: null });

    const ok = await c.acquireWakeLock();
    expect(ok).toBe(true);
    expect(request).toHaveBeenCalledWith('screen');

    c.releaseWakeLock();
    expect(release).toHaveBeenCalledTimes(1);
    expect(c.wakeLock).toBeNull();
  });
});

describe('Upgrade #6: Map Drawer (Nominatim, OSRM, Terrarium), Backup/Restore, Sync & Data Management', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('decodes AWS Terrarium RGB elevations and samples real elevation tiles with offline fallback', async () => {
    // Sea level = 0 m -> 32768 = R:128, G:0, B:0
    expect(decodeTerrariumRgb(128, 0, 0)).toBe(0);
    // 256.5 m -> 33024.5 = R:129, G:0, B:128
    expect(decodeTerrariumRgb(129, 0, 128)).toBeCloseTo(256.5, 2);

    const px = latLonToTerrariumPixel(45.016, -93.235, 12);
    expect(px.px).toBeGreaterThanOrEqual(0);
    expect(px.px).toBeLessThan(256);

    const fakeTile = new Float32Array(256 * 256).fill(312.4);
    const sampled = await sampleTerrariumElevations(
      [
        { lat: 45.016, lon: -93.235, ele: 0 },
        { lat: 45.017, lon: -93.234, ele: 0 },
      ],
      260,
      { fetchTile: async () => fakeTile }
    );
    expect(sampled.sampledCount).toBe(2);
    expect(sampled.points[0].ele).toBe(312.4);

    // Offline fallback uses flat fallbackEle (no synthetic Math.sin hills)
    const offline = await sampleTerrariumElevations(
      [
        { lat: 45.016, lon: -93.235, ele: 0 },
        { lat: 45.017, lon: -93.234, ele: 0 },
      ],
      260,
      { fetchTile: async () => null }
    );
    expect(offline.sampledCount).toBe(0);
    expect(offline.points.every((p) => p.ele === 260)).toBe(true);
  });

  it('queries Nominatim location search and OSRM road-snapping with graceful offline fallback', async () => {
    const locations = await searchNominatimLocation('Minneapolis', (async () =>
      new Response(
        JSON.stringify([{ display_name: 'Minneapolis, MN, USA', lat: '44.9778', lon: '-93.2650' }]),
        { status: 200 }
      )) as typeof fetch);
    expect(locations).toEqual([{ displayName: 'Minneapolis, MN, USA', lat: 44.9778, lon: -93.265 }]);

    const snapped = await fetchOsrmRouteSegment(
      { lat: 45.01, lon: -93.23 },
      { lat: 45.02, lon: -93.22 },
      260,
      (async () =>
        new Response(
          JSON.stringify({
            code: 'Ok',
            routes: [
              {
                geometry: {
                  coordinates: [
                    [-93.23, 45.01],
                    [-93.225, 45.015],
                    [-93.22, 45.02],
                  ],
                },
              },
            ],
          }),
          { status: 200 }
        )) as typeof fetch
    );
    expect(snapped.snapped).toBe(true);
    expect(snapped.points).toHaveLength(2);
    expect(snapped.points[0]).toMatchObject({ lat: 45.015, lon: -93.225 });

    // Offline OSRM falls back cleanly to straight line
    const fallback = await fetchOsrmRouteSegment(
      { lat: 45.01, lon: -93.23 },
      { lat: 45.02, lon: -93.22 },
      260,
      (async () => {
        throw new TypeError('offline');
      }) as typeof fetch
    );
    expect(fallback.snapped).toBe(false);
    expect(fallback.points).toEqual([{ lat: 45.02, lon: -93.22, ele: 260 }]);
  });

  it('auto-refreshes expired Strava 6h tokens locally and retries once on 401', async () => {
    const now = 1_800_000_000;
    const tokenCalls: string[] = [];
    let uploadAttempts = 0;

    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const href = String(url);
      if (href === 'https://www.strava.com/oauth/token') {
        const body = String(init?.body);
        tokenCalls.push(body);
        const seq = tokenCalls.length;
        return new Response(
          JSON.stringify({
            access_token: `access-${seq}`,
            refresh_token: `refresh-${seq + 1}`,
            expires_at: now + 21600,
          }),
          { status: 200 }
        );
      }
      if (href.endsWith('/uploads')) {
        uploadAttempts++;
        if (uploadAttempts === 1) {
          return new Response(JSON.stringify({ message: 'Authorization Error' }), { status: 401 });
        }
        return new Response(JSON.stringify({ id: 55, activity_id: 9999, status: 'ready' }), { status: 201 });
      }
      throw new Error(`Unexpected URL ${href}`);
    }) as typeof fetch;

    const directRefresh = await refreshStravaAccessToken(
      { clientId: '101', clientSecret: 'sec', refreshToken: 'refresh-1' },
      { fetchImpl, nowSec: () => now }
    );
    expect(directRefresh).toMatchObject({
      accessToken: 'access-1',
      refreshToken: 'refresh-2',
      expiresAt: now + 21600,
    });

    tokenCalls.length = 0;
    const { result, updatedCreds } = await uploadFitToStravaWithAutoRefresh(
      new Uint8Array([1, 2, 3]),
      { clientId: '101', clientSecret: 'sec', refreshToken: 'refresh-1', accessToken: 'old', expiresAt: now - 30 },
      { name: 'Morning Ride', description: 'test' },
      { fetchImpl, sleep: async () => {}, nowSec: () => now }
    );
    expect(result.ok).toBe(true);
    expect(result.activityId).toBe(9999);
    expect(uploadAttempts).toBe(2);
    expect(tokenCalls).toHaveLength(2);
    expect(updatedCreds.accessToken).toBe('access-2');
    expect(updatedCreds.refreshToken).toBe('refresh-3');
  });

  it('uploads .FIT files to Intervals.icu using Basic API_KEY auth and handles 401 cleanly', async () => {
    expect(encodeBasicAuthHeader('API_KEY', 'secret123')).toBe(`Basic ${btoa('API_KEY:secret123')}`);

    let seenUrl = '';
    let seenAuth = '';
    const okRes = await uploadFitToIntervalsIcu(
      new Uint8Array([10, 20, 30]),
      { athleteId: 'i12345', apiKey: 'my-key' },
      { name: 'Morning Spin', description: 'Home Roads', filename: 'morning.fit' },
      {
        fetchImpl: (async (url: string, init?: RequestInit) => {
          seenUrl = String(url);
          seenAuth = new Headers(init?.headers).get('Authorization') || '';
          expect(init?.body).toBeInstanceOf(FormData);
          return new Response(JSON.stringify({ id: 'i-act-42' }), { status: 200 });
        }) as typeof fetch,
      }
    );
    expect(seenUrl).toBe('https://intervals.icu/api/v1/athlete/i12345/activities');
    expect(seenAuth).toBe(encodeBasicAuthHeader('API_KEY', 'my-key'));
    expect(okRes).toMatchObject({ ok: true, activityId: 'i-act-42' });

    const badRes = await uploadFitToIntervalsIcu(
      new Uint8Array([1]),
      { athleteId: '0', apiKey: 'wrong' },
      { name: 'Ride' },
      {
        fetchImpl: (async () => new Response(JSON.stringify({ error: 'Invalid API key' }), { status: 401 })) as typeof fetch,
      }
    );
    expect(badRes.ok).toBe(false);
    expect(badRes.unauthorized).toBe(true);
    expect(badRes.message).toContain('Invalid API key');
  });

  it('enforces Parent Start Gate only for kid profiles with requireParentStart and filters/sorts favorite routes', () => {
    const adult: Profile = {
      id: 'dad',
      name: 'Dad',
      riderMassKg: 80,
      bikeMassKg: 9,
      cdaPreset: 'hoods',
      crr: 0.005,
      ftpW: 220,
      lthrBpm: 190,
      kidMode: false,
      units: 'imperial',
      avatarColor: '#e88c30',
      requireParentStart: true,
    };
    const kidOpen: Profile = { ...adult, id: 'kid1', kidMode: true, requireParentStart: false };
    const kidGated: Profile = { ...adult, id: 'kid2', kidMode: true, requireParentStart: true };

    expect(requiresParentStartGate(adult)).toBe(false);
    expect(requiresParentStartGate(kidOpen)).toBe(false);
    expect(requiresParentStartGate(kidGated)).toBe(true);

    const routes: Route[] = [
      { id: 'a', name: 'Alpha Road', region: 'MN', description: '', source: 'preset', points: [], lengthM: 1000, ascentM: 10, originLat: 45, originLon: -93, createdAt: '' },
      { id: 'b', name: 'Beta Park', region: 'MN', description: 'Kid loop', source: 'drawn', kidFriendly: true, points: [], lengthM: 800, ascentM: 5, originLat: 45, originLon: -93, createdAt: '' },
      { id: 'c', name: 'Coastal Cliffs', region: 'NJ', description: '', source: 'preset', cinematic: 'celestra-coast', points: [], lengthM: 2000, ascentM: 30, originLat: 30, originLon: -128, createdAt: '' },
    ];

    const sortedFavs = filterAndSortRoutes(routes, { favoriteIds: ['c'] });
    expect(sortedFavs[0].id).toBe('c');

    expect(filterAndSortRoutes(routes, { filter: 'favorites', favoriteIds: ['b'] }).map((r) => r.id)).toEqual(['b']);
    expect(filterAndSortRoutes(routes, { filter: 'custom' }).map((r) => r.id)).toEqual(['b']);
    expect(filterAndSortRoutes(routes, { search: 'coastal' }).map((r) => r.id)).toEqual(['c']);
  });

  it('exports and restores full IndexedDB JSON backups cleanly (merge and replace modes)', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.resetModules();
    const { localStore } = await import('../src/storage/db');
    await localStore.init();

    const customRide: Ride = {
      id: 'ride-backup-1',
      profileId: 'garrett',
      routeId: 'st-anthony-commute',
      routeName: 'Saint Anthony 8-Mile Commute',
      startTime: '2026-12-20T15:00:00.000Z',
      durationSec: 1200,
      distanceM: 9500,
      ascentM: 85,
      avgPowerW: 195,
      maxPowerW: 290,
      avgCadenceRpm: 88,
      avgHrBpm: 158,
      avgSpeedMps: 7.9,
      workoutId: 'pze-20',
      workoutName: '20m Power Zone Endurance',
      difficultyPct: 100,
      samples: [
        { t: 0, power: 195, cadence: 88, hr: 158, resistance: 55, speedMps: 7.9, distanceM: 0, lat: 45, lon: -93, elevationM: 260, gradePct: 0 },
      ],
      exportedTo: {},
      hrZoneSeconds: { '2': 1200 },
      powerZoneSeconds: { 3: 1200 },
      totalOutputKj: 234,
    };
    await localStore.saveRide(customRide);
    await localStore.saveWorkout({
      id: 'custom-backup-wk',
      name: 'Backup Workout',
      description: 'Saved before wipe',
      category: 'custom',
      steps: [{ label: 'Steady', durationSec: 600, targetFtpPct: 0.75 }],
    });

    const exported = await localStore.exportBackup();
    const serialized = JSON.stringify(exported);
    expect(parseBackupPayload(serialized).rides).toHaveLength(1);

    // Simulate clearing browser storage with a brand-new IndexedDB instance
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.resetModules();
    const freshStore = (await import('../src/storage/db')).localStore;

    const summary = await freshStore.importBackup(serialized, 'replace');
    expect(summary.rides).toBe(1);
    expect((await freshStore.getRide('ride-backup-1'))?.avgPowerW).toBe(195);
    expect((await freshStore.getRideSummaries()).rides.map((r) => r.id)).toContain('ride-backup-1');
    expect((await freshStore.getWorkouts()).some((w) => w.id === 'custom-backup-wk')).toBe(true);

    expect(() => parseBackupPayload('{"schema":"wrong"}')).toThrow(/Unsupported backup schema/);
  });
});
