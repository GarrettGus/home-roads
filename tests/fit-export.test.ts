import { afterEach, describe, expect, it, vi } from 'vitest';
import { Decoder, Encoder, Profile, Stream } from '@garmin/fitsdk';
import { decodeFitBytes, encodeRideToFit, encodeRideWithSdk } from '../src/engine/fitCodec';
import { Ride, RideSample } from '../src/types';

type HrMode = 'all' | 'none' | 'mixed';

function makeRide(count: number, hr: HrMode, seed = 1, patch: (i: number) => Partial<RideSample> = () => ({})): Ride {
  let x = seed;
  const rand = () => (x = (x * 16807) % 2147483647) / 2147483647;
  const heartRate = () => {
    if (hr === 'none' || (hr === 'mixed' && rand() < 0.5)) return rand() < 0.5 ? null : 0;
    return 60 + rand() * 220;
  };
  return {
    id: 'r', profileId: 'p', routeId: 'rt', routeName: 'Route',
    startTime: '2026-01-01T07:03:09.417Z',
    durationSec: count, distanceM: count * 8.123, ascentM: 12.7,
    avgPowerW: 180.4, maxPowerW: 300, avgCadenceRpm: 85,
    avgHrBpm: hr === 'none' ? null : 140, avgSpeedMps: 8.12,
    workoutId: null, workoutName: null, difficultyPct: 100,
    exportedTo: {}, hrZoneSeconds: {}, powerZoneSeconds: {},
    samples: Array.from({ length: count }, (_, i) => ({
      t: i + rand() * 0.4,
      power: rand() * 1500 - 20,
      cadence: rand() * 300 - 5,
      hr: heartRate(),
      resistance: null,
      speedMps: rand() * 25,
      distanceM: i * 8.123 + rand(),
      lat: rand() * 180 - 90,
      lon: rand() * 360 - 180,
      elevationM: rand() * 5000 - 420,
      gradePct: rand() * 50 - 25,
      ...patch(i),
    })),
  };
}

/** First differing byte, so a failure does not print two whole files. */
function firstDifference(a: Uint8Array, b: Uint8Array): number | null {
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) if (a[i] !== b[i]) return i;
  return null;
}

/** Encodes and reports whether the SDK was handed every sample (the slow fallback). */
function encodeAndWatch(ride: Ride): { bytes: Uint8Array; fellBack: boolean } {
  const spy = vi.spyOn(Encoder.prototype, 'writeMesg');
  const before = spy.mock.calls.length;
  const bytes = encodeRideToFit(ride);
  const records = spy.mock.calls.slice(before).filter(([m]) => m.mesgNum === Profile.MesgNum.RECORD).length;
  return { bytes, fellBack: records >= ride.samples.length };
}

const outcome = (encode: () => Uint8Array): Uint8Array | string => {
  try {
    return encode();
  } catch (err) {
    return (err as Error).message;
  }
};

afterEach(() => vi.restoreAllMocks());

describe('FIT export', () => {
  for (const hr of ['all', 'none', 'mixed'] as const) {
    it(`writes the same file as the SDK alone (heart rate: ${hr})`, () => {
      for (const count of [0, 1, 2, 3, 17, 400]) {
        for (let seed = 1; seed <= 6; seed++) {
          const ride = makeRide(count, hr, seed * 7919);
          expect(firstDifference(encodeRideToFit(ride), encodeRideWithSdk(ride))).toBeNull();
        }
      }
    });
  }

  it('does not hand every sample to the SDK', () => {
    expect(encodeAndWatch(makeRide(100, 'mixed')).fellBack).toBe(false);
  });

  it('gives a file the SDK decodes without errors and with valid checksums', () => {
    const ride = makeRide(400, 'mixed', 5);
    const bytes = encodeRideToFit(ride);
    expect(new Decoder(Stream.fromByteArray(bytes)).checkIntegrity()).toBe(true);
    const { messages, errors } = decodeFitBytes(bytes);
    expect(errors).toHaveLength(0);
    expect(messages.recordMesgs).toHaveLength(400);
    expect(messages.sessionMesgs).toHaveLength(1);
    messages.recordMesgs.forEach((r, i) => {
      const s = ride.samples[i];
      expect(r.power).toBe(Math.max(0, Math.round(s.power)));
      expect(r.heartRate).toBe(s.hr ? Math.min(254, Math.round(s.hr)) : undefined);
      expect(r.enhancedAltitude as number).toBeCloseTo(s.elevationM, 0);
    });
    bytes[bytes.length >> 1] ^= 1;
    expect(new Decoder(Stream.fromByteArray(bytes)).checkIntegrity()).toBe(false);
  });

  it('treats pauses, repeated times and out-of-range values as the SDK does', () => {
    const patches: Array<Partial<RideSample>> = [
      { t: 5000 }, { t: 0 }, { t: -3.7 }, { t: 1.9996 },
      { power: 70000 }, { power: 65535 }, { power: -0.4 }, { cadence: 1e6 },
      { speedMps: -2.5 }, { speedMps: 65.535 }, { speedMps: 1e7 },
      { distanceM: -1 }, { distanceM: 5e7 }, { distanceM: 1.005 },
      { elevationM: -900 }, { elevationM: 13000 }, { elevationM: 0.05 },
      { gradePct: 400 }, { gradePct: -400 }, { gradePct: -0.005 },
      { lat: 91 }, { lon: 180 }, { lon: -540 },
      { hr: 0.2 }, { hr: 254.5 }, { hr: -10 }, { hr: NaN },
    ];
    const ride = makeRide(patches.length + 2, 'mixed', 3, (i) => patches[i - 2] ?? {});
    const { bytes, fellBack } = encodeAndWatch(ride);
    expect(fellBack).toBe(false);
    expect(firstDifference(bytes, encodeRideWithSdk(ride))).toBeNull();
  });

  it('gives the SDK result, or its error, for missing and non-finite values', () => {
    const keys = ['t', 'power', 'cadence', 'hr', 'speedMps', 'distanceM', 'lat', 'lon', 'elevationM', 'gradePct'] as const;
    for (const key of keys) {
      for (const value of [null, undefined, NaN, Infinity, -Infinity]) {
        const ride = makeRide(6, 'mixed', 11, (i) => (i === 4 ? ({ [key]: value } as Partial<RideSample>) : {}));
        expect(outcome(() => encodeRideToFit(ride)), `${key}=${value}`).toEqual(outcome(() => encodeRideWithSdk(ride)));
      }
    }
  });

  describe('when the SDK stores records differently', () => {
    const fields = Profile.messages[Profile.MesgNum.RECORD].fields as unknown as Record<string, Record<string, unknown>>;
    const field = (name: string) => Object.values(fields).find((f) => f.name === name)!;

    const expectFallback = () => {
      const ride = makeRide(50, 'mixed', 9);
      const { bytes, fellBack } = encodeAndWatch(ride);
      expect(fellBack).toBe(true);
      expect(firstDifference(bytes, encodeRideWithSdk(ride))).toBeNull();
      expect(new Decoder(Stream.fromByteArray(bytes)).checkIntegrity()).toBe(true);
    };

    it('falls back if two fields of equal size swap places', () => {
      const write = Encoder.prototype.writeMesg;
      vi.spyOn(Encoder.prototype, 'writeMesg').mockImplementation(function (this: Encoder, mesg) {
        if (mesg.mesgNum !== Profile.MesgNum.RECORD) return write.call(this, mesg);
        const { mesgNum, timestamp, positionLat, positionLong, ...rest } = mesg as unknown as Record<string, unknown>;
        const swapped = { mesgNum, timestamp, positionLong, positionLat, ...rest };
        return write.call(this, swapped as unknown as typeof mesg);
      });
      expectFallback();
    });

    for (const [name, key, value] of [
      ['altitude', 'scale', [10]],
      ['enhancedAltitude', 'offset', [0]],
      ['power', 'baseType', 'uint32'],
      ['grade', 'name', 'slope'],
    ] as const) {
      it(`falls back if the ${key} of ${name} changes`, () => {
        const f = field(name);
        const original = f[key];
        f[key] = value;
        try {
          expectFallback();
        } finally {
          f[key] = original;
        }
      });
    }
  });
});
