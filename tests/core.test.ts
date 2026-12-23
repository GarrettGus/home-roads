import { describe, expect, it } from 'vitest';
import {
  CUE_TARGET_SPEED_MPS,
  MPS_TO_MPH,
  steadySpeedMps,
  stepPhysics,
  wattsForSteadySpeed,
  computeGradeCue,
} from '../src/engine/physics';
import { buildFrielHrZones, getHrZone, suggestFtpFromTest } from '../src/engine/zones';
import { uploadFitToStrava } from '../src/engine/stravaUpload';
import { buildRibbonSections } from '../src/world/roadRibbon';
import { pointOverlapsWater } from '../src/world/baker';
import { LearnedResistanceMap } from '../src/engine/resistanceMap';
import { decodeFitBytes, encodeRideToFit } from '../src/engine/fitCodec';
import { Ride } from '../src/types';

describe('Home Roads Physics Engine (Spec Table Verification)', () => {
  const params = { totalMassKg: 90, cda: 0.35, crr: 0.005 };

  // Spec table: Steady speeds (mph) for 90 kg rider + bike
  const specTable: Array<[number, Record<number, number>]> = [
    [0.00, { 100: 15.2, 150: 18.0, 200: 20.1, 250: 21.9 }],
    [0.02, { 100: 8.6, 150: 11.7, 200: 14.2, 250: 16.3 }],
    [0.04, { 100: 5.3, 150: 7.7, 200: 9.9, 250: 11.9 }],
    [0.06, { 100: 3.8, 150: 5.6, 200: 7.3, 250: 9.0 }],
    [0.08, { 100: 2.9, 150: 4.3, 200: 5.7, 250: 7.1 }],
  ];

  for (const [grade, cols] of specTable) {
    for (const [wattsStr, expectedMph] of Object.entries(cols)) {
      const watts = Number(wattsStr);
      it(`matches spec speed at ${(grade * 100).toFixed(0)}% grade and ${watts} W (~${expectedMph} mph)`, () => {
        const mph = steadySpeedMps(watts, grade, params) * MPS_TO_MPH;
        expect(Math.abs(mph - expectedMph)).toBeLessThanOrEqual(0.15);
      });
    }
  }

  it('matches spec watts to hold 12 mph across grades 0%..8%', () => {
    const v12 = 12 / MPS_TO_MPH;
    const expected: Array<[number, number]> = [
      [0.00, 58],
      [0.02, 155],
      [0.04, 252],
      [0.06, 349],
      [0.08, 445],
    ];
    for (const [grade, targetW] of expected) {
      const w = wattsForSteadySpeed(v12, grade, params);
      expect(Math.abs(w - targetW)).toBeLessThanOrEqual(2.5);
    }
  });

  it('accelerates smoothly with inertia and coasts faster on descents', () => {
    let state = { speedMps: 0, distanceM: 0, paused: true };
    for (let i = 0; i < 75; i++) {
      state = stepPhysics(state, 150, 85, 0.0, 1.0, params);
    }
    expect(state.speedMps * MPS_TO_MPH).toBeGreaterThan(17.7);
    expect(state.speedMps * MPS_TO_MPH).toBeLessThan(18.2);

    // Coasting on a -6% descent at 0 W should increase speed
    const beforeDescent = { speedMps: 4, distanceM: 100, paused: false };
    const afterDescent = stepPhysics(beforeDescent, 0, 0, -0.06, 3.0, params);
    expect(afterDescent.speedMps).toBeGreaterThan(beforeDescent.speedMps);

    // A dropped sensor coasts instead of zeroing speed
    const moving = { speedMps: 8, distanceM: 100, paused: false };
    const coast = stepPhysics(moving, 200, 90, 0, 1.0, params, true);
    expect(coast.paused).toBe(false);
    expect(coast.speedMps).toBeGreaterThan(6);
    expect(coast.speedMps).toBeLessThan(moving.speedMps);
    expect(coast.distanceM).toBeGreaterThan(moving.distanceM);

    // Already stopped, a dropout stays paused
    const stopped = stepPhysics({ speedMps: 0, distanceM: 0, paused: false }, 150, 85, 0, 1, params, true);
    expect(stopped.paused).toBe(true);
    expect(stopped.speedMps).toBe(0);
  });
});

describe('Friel Heart Rate Zones (LTHR 190)', () => {
  it('matches spec BPM bands for LTHR 190', () => {
    const zones = buildFrielHrZones(190);
    expect(zones).toHaveLength(7);
    expect(zones[0].maxBpm).toBe(153); // Under 154
    // Rounding gaps (170, 178, 189, 195) are closed into the lower zone.
    expect([zones[1].minBpm, zones[1].maxBpm]).toEqual([154, 170]);
    expect([zones[2].minBpm, zones[2].maxBpm]).toEqual([171, 178]);
    expect([zones[3].minBpm, zones[3].maxBpm]).toEqual([179, 189]);
    expect([zones[4].minBpm, zones[4].maxBpm]).toEqual([190, 195]);
    expect([zones[5].minBpm, zones[5].maxBpm]).toEqual([196, 201]);
    expect(zones[6].minBpm).toBe(202); // Over 201

    expect(getHrZone(162, 190)?.zone).toBe('2');
    expect(getHrZone(170, 190)?.zone).toBe('2');
    expect(getHrZone(178, 190)?.zone).toBe('3');
    expect(getHrZone(189, 190)?.zone).toBe('4');
    expect(getHrZone(192, 190)?.zone).toBe('5a');
    expect(getHrZone(195, 190)?.zone).toBe('5a');
  });
});

describe('Learned Resistance Map & Read-Only Cues', () => {
  it('learns resistance-to-watts mapping and advises shift percentage', () => {
    const map = new LearnedResistanceMap();
    for (let i = 0; i < 8; i++) {
      map.addSample(60, 85, 180);
      map.addSample(45, 85, 120);
    }
    const params = { totalMassKg: 90, cda: 0.35, crr: 0.005, difficultyPct: 100 };
    const cue = computeGradeCue(4.5, 200, 85, params, (w, c) => map.lookup(w, c));
    const steady = wattsForSteadySpeed(CUE_TARGET_SPEED_MPS, 0.045, params);
    expect(cue.action).toBe('add');
    expect(cue.targetMinW).toBeLessThanOrEqual(steady);
    expect(cue.targetMaxW).toBeGreaterThanOrEqual(steady);
    expect(cue.learnedAdvice).toContain('60%');
    expect(cue.learnedAdvice).toContain('85 rpm');

    const cue6 = computeGradeCue(6, 215, 85, params, null);
    const cue12 = computeGradeCue(12, 215, 85, params, null);
    expect(cue12.targetMinW).toBeGreaterThan(cue6.targetMaxW);
    expect(computeGradeCue(0, 215, 85, params, null).action).toBe('hold');
    expect(computeGradeCue(-3, 215, 85, params, null).action).toBe('ease');
  });
});

describe('Ramp and 20-minute FTP estimates', () => {
  it('uses 75% of the best ramp minute, ignoring easier minutes', () => {
    const minutes = [100, 140, 180, 220, 260, 300];
    const samples = minutes.flatMap((w) => Array.from({ length: 60 }, () => w));
    expect(suggestFtpFromTest('ramp-test', samples)).toBe(Math.round(300 * 0.75));
  });

  it('drops a partial final ramp minute and uses 95% for a 20-minute block', () => {
    const samples = Array.from({ length: 90 }, (_, i) => (i < 60 ? 100 : 400));
    expect(suggestFtpFromTest('ramp-test', samples)).toBe(75);
    const twenty = Array.from({ length: 60 }, () => 200);
    expect(suggestFtpFromTest('ftp-test-20', twenty)).toBe(190);
  });
});

describe('Road ribbon corners', () => {
  it('bevels a 90 degree corner into two sections and keeps a straight road single', () => {
    const corner = buildRibbonSections([
      { x: 0, z: 0 },
      { x: 10, z: 0 },
      { x: 10, z: 10 },
    ]);
    expect(corner).toHaveLength(4);
    const atCorner = corner.filter((s) => s.pointIndex === 1);
    expect(atCorner).toHaveLength(2);
    const dot = atCorner[0].rx * atCorner[1].rx + atCorner[0].rz * atCorner[1].rz;
    expect(Math.abs(dot)).toBeLessThan(0.05);

    const straight = buildRibbonSections([
      { x: 0, z: 0 },
      { x: 10, z: 0 },
      { x: 20, z: 0 },
    ]);
    expect(straight).toHaveLength(3);
    for (const s of straight) {
      expect(Math.hypot(s.rx, s.rz)).toBeLessThan(1.2);
    }
  });
});

describe('Trees stay out of water', () => {
  it('rejects a point inside a water ring and a point within the pad', () => {
    const pond = [0, 0, 20, 0, 20, 20, 0, 20];
    expect(pointOverlapsWater(10, 10, [pond])).toBe(true);
    expect(pointOverlapsWater(22, 10, [pond], 3)).toBe(true);
    expect(pointOverlapsWater(40, 40, [pond], 3)).toBe(false);
  });
});

describe('Garmin FIT Binary Encoder & Decoder Round-Trip', () => {
  it('produces a valid binary FIT file decodable by @garmin/fitsdk', () => {
    const ride: Ride = {
      id: 'ride-test-1',
      profileId: 'garrett',
      routeId: 'st-anthony-commute',
      routeName: 'Saint Anthony 8-Mile Commute',
      startTime: '2026-12-13T14:00:00.000Z',
      durationSec: 5,
      distanceM: 40.5,
      ascentM: 2,
      avgPowerW: 182,
      maxPowerW: 195,
      avgCadenceRpm: 86,
      avgHrBpm: 158,
      avgSpeedMps: 8.1,
      workoutId: null,
      workoutName: null,
      difficultyPct: 100,
      exportedTo: {},
      hrZoneSeconds: { '2': 5 },
      powerZoneSeconds: { 3: 5 },
      samples: [0, 1, 2, 3, 4].map((t) => ({
        t,
        power: 180 + t * 3,
        cadence: 86,
        hr: 158,
        resistance: 55,
        speedMps: 8.123,
        distanceM: t * 8.123,
        lat: 45.0205 + t * 0.0001,
        lon: -93.2185,
        elevationM: 256.4,
        gradePct: 1.2,
      })),
    };

    const bytes = encodeRideToFit(ride);
    expect(bytes.length).toBeGreaterThan(100);

    const decoded = decodeFitBytes(bytes);
    expect(decoded.errors).toHaveLength(0);
    expect(decoded.messages.recordMesgs).toHaveLength(5);
    expect(decoded.messages.sessionMesgs).toHaveLength(1);
    expect(decoded.messages.fileCreatorMesgs).toHaveLength(1);
    expect(decoded.messages.deviceInfoMesgs).toHaveLength(1);
    expect(decoded.messages.deviceInfoMesgs[0].productName).toBe('Home Roads');
    expect(decoded.messages.sessionMesgs[0].sport).toBe('cycling');
    expect(decoded.messages.sessionMesgs[0].subSport).toBe('virtualActivity');
    expect(decoded.messages.lapMesgs[0].subSport).toBe('virtualActivity');
    expect(decoded.messages.recordMesgs[0].power).toBe(180);
    expect(decoded.messages.recordMesgs[0].heartRate).toBe(158);
    expect(decoded.messages.recordMesgs[0].speed).toBeCloseTo(8.123, 2);
    expect(decoded.messages.recordMesgs[0].enhancedSpeed).toBeCloseTo(8.123, 2);
    expect(decoded.messages.recordMesgs[0].altitude).toBeCloseTo(256.4, 0);
    expect(decoded.messages.recordMesgs[0].enhancedAltitude).toBeCloseTo(256.4, 0);
  });
});

import { decodeFtmsIndoorBikeData, decodeHeartRateMeasurement } from '../src/ble/bluetooth';
import { buildPresetRoutes } from '../src/data/presets';

describe('Bluetooth GATT Decoders (FTMS 0x2AD2 & HR 0x2A37)', () => {
  it('decodes FTMS cadence (0.5 rpm), resistance, power, and HR while ignoring speed', () => {
    // Flags: bit0=0 (inst speed present -> skip 2B), bit2=1 (cadence), bit5=1 (resistance), bit6=1 (power), bit9=1 (HR)
    const flags = 0x0004 | 0x0020 | 0x0040 | 0x0200;
    const buf = new ArrayBuffer(2 + 2 + 2 + 2 + 2 + 1);
    const dv = new DataView(buf);
    dv.setUint16(0, flags, true);
    dv.setUint16(2, 3200, true); // speed (ignored)
    dv.setUint16(4, 170, true);  // 85.0 rpm (170 * 0.5)
    dv.setInt16(6, 58, true);    // 58% resistance
    dv.setInt16(8, 192, true);   // 192 W
    dv.setUint8(10, 164);        // 164 bpm

    const pkt = decodeFtmsIndoorBikeData(dv);
    expect(pkt.cadenceRpm).toBe(85);
    expect(pkt.resistancePct).toBe(58);
    expect(pkt.powerW).toBe(192);
    expect(pkt.hrBpm).toBe(164);
  });

  it('decodes 8-bit and 16-bit Heart Rate Measurements', () => {
    const b8 = new ArrayBuffer(2);
    new DataView(b8).setUint8(0, 0x00);
    new DataView(b8).setUint8(1, 159);
    expect(decodeHeartRateMeasurement(new DataView(b8))).toBe(159);

    const b16 = new ArrayBuffer(3);
    const d16 = new DataView(b16);
    d16.setUint8(0, 0x01);
    d16.setUint16(1, 191, true);
    expect(decodeHeartRateMeasurement(d16)).toBe(191);
  });
});

describe('Curated Home Roads Routes & Bridge Deck Preservation', () => {
  it('generates the 5 real Home Roads routes and 2 cinematic ones with valid lengths', () => {
    const routes = buildPresetRoutes();
    expect(routes).toHaveLength(7);
    expect(routes.filter((r) => r.cinematic).map((r) => r.id)).toEqual(['aurelia-pass', 'celestra-coast']);
    const commute = routes.find((r) => r.id === 'st-anthony-commute')!;
    expect(commute.lengthM).toBeGreaterThan(10000); // ~8 miles
    expect(commute.points.some((p) => p.isBridge)).toBe(true);
    const kidLoop = routes.find((r) => r.id === 'st-anthony-kid-loop')!;
    expect(kidLoop.kidFriendly).toBe(true);
    expect(kidLoop.finishLandmark).toContain('Silverwood');
  });
});

describe('Strava upload polling', () => {
  it('waits until the upload is processed and surfaces an error', async () => {
    const calls: string[] = [];
    let polls = 0;
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      if (String(url).endsWith('/uploads')) {
        return new Response(JSON.stringify({ id: 42, status: 'queued' }), { status: 201 });
      }
      polls += 1;
      if (polls < 2) {
        return new Response(JSON.stringify({ id: 42, status: 'still processing' }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: 42, activity_id: 9001, status: 'ready' }), { status: 200 });
    }) as typeof fetch;

    const result = await uploadFitToStrava(new Uint8Array([1, 2, 3]), 'token', {
      name: 'Home Roads',
      description: 'test',
    }, {
      fetchImpl,
      sleep: async () => {},
      timeoutMs: 5000,
      intervalMs: 1,
    });
    expect(result.ok).toBe(true);
    expect(result.activityId).toBe(9001);
    expect(calls.some((u) => u.includes('/uploads/42'))).toBe(true);

    const failed = await uploadFitToStrava(new Uint8Array([1]), 'token', {
      name: 'Home Roads',
      description: 'test',
    }, {
      fetchImpl: (async () =>
        new Response(JSON.stringify({ id: 7, error: 'duplicate activity' }), { status: 201 })) as typeof fetch,
      sleep: async () => {},
    });
    expect(failed.ok).toBe(false);
    expect(failed.message).toContain('duplicate activity');
  });
});

