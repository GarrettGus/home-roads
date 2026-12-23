import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseCustomWorkoutSteps } from '../src/engine/workoutSteps';
import {
  BADGE_DEFINITIONS,
  computeStreakDays,
  hasThreeRideDaysInOneWeek,
  localDayKey,
} from '../src/data/presets';
import { Profile, Ride } from '../src/types';

function rideAt(local: Date): Ride {
  return {
    id: `r-${local.getTime()}`,
    profileId: 'p',
    routeId: 'x',
    routeName: 'x',
    startTime: local.toISOString(),
    durationSec: 600,
    distanceM: 1000,
    ascentM: 0,
    avgPowerW: 150,
    maxPowerW: 200,
    avgCadenceRpm: 85,
    avgHrBpm: null,
    avgSpeedMps: 5,
    workoutId: null,
    workoutName: null,
    difficultyPct: 100,
    samples: [],
    exportedTo: {},
    hrZoneSeconds: {},
    powerZoneSeconds: {},
  };
}

// Local wall-clock times, so the tests hold in any time zone.
const day = (y: number, m: number, d: number, h = 18) => new Date(y, m - 1, d, h, 30);

describe('Custom workout steps', () => {
  it('accepts the example in the UI and normalises whole percents', () => {
    const steps = parseCustomWorkoutSteps(
      '[{"label":"Warmup","durationSec":240,"targetFtpPct":0.58,"cadenceTarget":85},{"durationSec":"60","targetFtpPct":90}]'
    );
    expect(steps).toEqual([
      { label: 'Warmup', durationSec: 240, targetFtpPct: 0.58, cadenceTarget: 85 },
      { label: 'Step 2', durationSec: 60, targetFtpPct: 0.9 },
    ]);
  });

  it('rejects steps the ride loop cannot run', () => {
    expect(() => parseCustomWorkoutSteps('[]')).toThrow(/non-empty/);
    expect(() => parseCustomWorkoutSteps('[{"targetFtpPct":0.7}]')).toThrow(/Step 1: durationSec/);
    expect(() => parseCustomWorkoutSteps('[{"durationSec":60,"targetFtpPct":0.7},{"durationSec":60}]')).toThrow(
      /Step 2: targetFtpPct/
    );
    expect(() => parseCustomWorkoutSteps('not json')).toThrow();
  });
});

describe('Streaks and the 3-day badge', () => {
  it('keys rides by local calendar day', () => {
    expect(localDayKey(day(2026, 12, 14, 23).toISOString())).toBe('2026-12-14');
  });

  it('counts back from today, or from yesterday until today ends', () => {
    const now = day(2026, 12, 14, 9);
    const rides = [day(2026, 12, 13), day(2026, 12, 12), day(2026, 12, 11), day(2026, 12, 9)].map(rideAt);
    expect(computeStreakDays(rides, now)).toBe(3);
    expect(computeStreakDays([...rides, rideAt(day(2026, 12, 14, 7))], now)).toBe(4);
  });

  it('is 0 once the last ride is older than yesterday', () => {
    const rides = [day(2026, 9, 1), day(2026, 9, 2), day(2026, 9, 3)].map(rideAt);
    expect(computeStreakDays(rides, day(2026, 12, 14))).toBe(0);
  });

  it('needs 3 ride days inside one Monday-to-Sunday week', () => {
    // Two ride days in the week of Nov 30 and two in the week of Dec 14: never 3 in one week.
    const spread = [day(2026, 12, 4), day(2026, 12, 6), day(2026, 12, 14), day(2026, 12, 20)].map(rideAt);
    expect(hasThreeRideDaysInOneWeek(spread)).toBe(false);
    const oneWeek = [day(2026, 12, 7), day(2026, 12, 9), day(2026, 12, 9, 7), day(2026, 12, 13)].map(rideAt);
    expect(hasThreeRideDaysInOneWeek(oneWeek)).toBe(true);
    const badge = BADGE_DEFINITIONS.find((b) => b.id === 'streak-3')!;
    expect(badge.check(spread, {} as Profile)).toBe(false);
  });
});

describe('Bluetooth bridge telemetry after the pedals or the link stop', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // A fake Cycling Power bridge: FTMS is missing, so the manager falls back to 0x2A63.
  async function connectFakeCyclingPowerBridge() {
    if (!('window' in globalThis)) vi.stubGlobal('window', globalThis);
    const { BluetoothManager, BLE_UUIDS } = await import('../src/ble/bluetooth');
    const cpMeas = Object.assign(new EventTarget(), {
      value: undefined as DataView | undefined,
      readValue: async () => new DataView(new ArrayBuffer(0)),
      startNotifications: async () => cpMeas,
    });
    const device = Object.assign(new EventTarget(), {
      id: 'fake',
      name: 'Fake CP',
      gatt: {
        connected: true,
        connect: async () => ({
          getPrimaryService: async (svc: number) => {
            if (svc !== BLE_UUIDS.CYCLING_POWER_SERVICE) throw new Error('no service');
            return { getCharacteristic: async () => cpMeas };
          },
        }),
        disconnect: () => {},
      },
    });
    vi.stubGlobal('navigator', { bluetooth: { requestDevice: async () => device } });
    const ble = new BluetoothManager();
    await ble.connectBridge();
    const send = (watts: number, revs: number, eventTime1024: number) => {
      const dv = new DataView(new ArrayBuffer(8));
      dv.setUint16(0, 0x0020, true); // crank revolution data present
      dv.setInt16(2, watts, true);
      dv.setUint16(4, revs, true);
      dv.setUint16(6, eventTime1024, true);
      cpMeas.value = dv;
      cpMeas.dispatchEvent(new Event('characteristicvaluechanged'));
    };
    return { ble, device, send };
  }

  it('drops Cycling Power cadence to 0 when the crank stops turning', async () => {
    const { ble, send } = await connectFakeCyclingPowerBridge();
    try {
      send(150, 10, 0);
      send(150, 11, 1024 * (60 / 90)); // one rev in 0.667 s = 90 rpm
      expect(ble.telemetry.cadenceRpm).toBe(90);

      // Same crank count and event time: no new revolution, but not idle long enough yet.
      send(0, 11, 1024 * (60 / 90));
      expect(ble.telemetry.cadenceRpm).toBe(90);

      ble.telemetry.lastCadenceAt = Date.now() - 3000;
      send(0, 11, 1024 * (60 / 90));
      expect(ble.telemetry.cadenceRpm).toBe(0);
    } finally {
      ble.dispose();
    }
  });

  it('zeroes power and cadence while the bridge reconnects', async () => {
    const { ble, device, send } = await connectFakeCyclingPowerBridge();
    try {
      send(210, 5, 0);
      send(210, 6, 700);
      expect(ble.telemetry.powerW).toBe(210);
      device.dispatchEvent(new Event('gattserverdisconnected'));
      expect(ble.telemetry.reconnecting).toBe(true);
      expect(ble.telemetry.powerW).toBe(0);
      expect(ble.telemetry.cadenceRpm).toBe(0);
    } finally {
      ble.dispose();
    }
  });
});

describe('Ghost rider source', () => {
  it('only replays rides on this route, skips demo rides, and picks an adult for Dad', async () => {
    const { pickGhostRide } = await import('../src/engine/ghost');
    const sample = { t: 0, power: 0, cadence: 0, hr: null, resistance: null, speedMps: 0, distanceM: 0, lat: 0, lon: 0, elevationM: 0, gradePct: 0 };
    const mk = (id: string, profileId: string, routeId: string): Ride => ({
      ...rideAt(day(2026, 12, 1)),
      id,
      profileId,
      routeId,
      samples: [sample],
    });
    const profiles = [
      { id: 'dad', kidMode: false },
      { id: 'kid', kidMode: true },
    ] as Profile[];
    // Newest first, as the store returns them.
    const rides = [
      mk('demo-1-0', 'dad', 'loop'),
      mk('kid-loop', 'kid', 'loop'),
      mk('dad-commute', 'dad', 'commute'),
      mk('dad-loop', 'dad', 'loop'),
    ];
    expect(pickGhostRide(rides, profiles, 'loop', 'kid', 'dad-handicap')?.id).toBe('dad-loop');
    expect(pickGhostRide(rides, profiles, 'loop', 'kid', 'last-ride')?.id).toBe('kid-loop');
    expect(pickGhostRide(rides, profiles, 'loop', 'dad', 'last-ride')?.id).toBe('dad-loop');
    // No adult ride on this route: steady pacer, not Dad's ride from another route.
    expect(pickGhostRide(rides, profiles, 'lake', 'kid', 'dad-handicap')).toBeNull();
  });

  it('interpolates ghost distance smoothly between samples by timestamp', async () => {
    const { interpolateGhostDistance } = await import('../src/engine/ghost');
    const mkSample = (t: number, distanceM: number) => ({
      t,
      power: 150,
      cadence: 85,
      hr: null,
      resistance: null,
      speedMps: 10,
      distanceM,
      lat: 0,
      lon: 0,
      elevationM: 0,
      gradePct: 0,
    });
    const samples = [mkSample(0, 0), mkSample(1, 10), mkSample(3, 30)];
    expect(interpolateGhostDistance(samples, 0.5, 100, 1000)).toBeCloseTo(5, 5);
    expect(interpolateGhostDistance(samples, 2.0, 100, 1000)).toBeCloseTo(20, 5);
    expect(interpolateGhostDistance(samples, 2.0, 50, 1000)).toBeCloseTo(10, 5);
    // Clamped to route length
    expect(interpolateGhostDistance(samples, 10, 100, 25)).toBe(25);
  });
});

describe('Route heading at finish line', () => {
  it('preserves heading at the exact end of the route instead of snapping to 0', async () => {
    const { processRawRoute, sampleRouteAtDistance } = await import('../src/engine/routeProcessor');
    // Heading due East (+X, ~0 Z -> headingRad ≈ Math.PI / 2)
    const route = processRawRoute(
      [
        { lat: 45.0, lon: -93.0, ele: 250 },
        { lat: 45.0, lon: -92.99, ele: 250 },
      ],
      { id: 'east', name: 'East', region: 'Test', description: '', source: 'drawn' }
    );
    const mid = sampleRouteAtDistance(route, route.lengthM / 2);
    const end = sampleRouteAtDistance(route, route.lengthM);
    expect(end.finished).toBe(true);
    expect(Math.abs(end.headingRad - mid.headingRad)).toBeLessThan(0.05);
    expect(Math.abs(end.headingRad - Math.PI / 2)).toBeLessThan(0.05);
  });
});

describe('Bluetooth connect cancellation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps the simulator active if the user cancels the BLE picker', async () => {
    if (!('window' in globalThis)) vi.stubGlobal('window', globalThis);
    vi.stubGlobal('navigator', {
      bluetooth: { requestDevice: async () => Promise.reject(new Error('User cancelled')) },
    });
    const { BluetoothManager } = await import('../src/ble/bluetooth');
    const ble = new BluetoothManager();
    try {
      ble.startSimulator(55, 84);
      await expect(ble.connectBridge()).rejects.toThrow('User cancelled');
      expect(ble.simEnabled).toBe(true);
      expect(ble.telemetry.bridgeConnected).toBe(true);
    } finally {
      ble.dispose();
    }
  });
});
