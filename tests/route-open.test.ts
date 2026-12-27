import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { processRawRoute } from '../src/engine/routeProcessor';
import { Route, WorldBake } from '../src/types';
import {
  bakeWorldForRoute,
  missingParts,
  repairBake,
  repairIsDue,
  startBakeDownloads,
  startRepairDownloads,
} from '../src/world/baker';

const route: Route = makeRoute(0.02);

function makeRoute(size: number): Route {
  const pts = Array.from({ length: 60 }, (_, i) => ({ lat: 45 + (size * i) / 60, lon: -93, ele: 280 }));
  return processRawRoute(pts, {
    id: 'gpx-test',
    name: 'Test',
    region: 'Test',
    description: '',
    source: 'gpx',
  } as Parameters<typeof processRawRoute>[1]);
}

type Answer = 'ok' | 'hang' | 'fail' | 'stall' | 404;
let answers: { relief: Answer; photo: Answer; streets: Answer };
let requests: string[];
const PHOTO = 'data:image/jpeg;base64,AAAA';

const STREET = {
  type: 'way',
  tags: { building: 'yes', height: '9' },
  geometry: [
    { lat: 45.005, lon: -92.9995 },
    { lat: 45.0052, lon: -92.9995 },
    { lat: 45.0052, lon: -92.9992 },
  ],
};

beforeEach(() => {
  vi.useFakeTimers();
  answers = { relief: 'ok', photo: 'ok', streets: 'ok' };
  requests = [];
  const never = (signal?: AbortSignal) =>
    new Promise<never>((_, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted'))));
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const part = url.includes('arcgis') ? 'photo' : url.includes('amazonaws') ? 'relief' : 'streets';
    requests.push(part);
    const answer = answers[part];
    const signal = init.signal ?? undefined;
    if (answer === 'hang') return never(signal);
    if (answer === 'fail') throw new Error('offline');
    if (answer === 404) return { ok: false, status: 404 };
    const body = (v: unknown) => () => (answer === 'stall' ? never(signal) : Promise.resolve(v));
    return { ok: true, status: 200, blob: body({}), json: body({ elements: [STREET] }) };
  });
  vi.stubGlobal('createImageBitmap', async () => ({ close() {} }));
  vi.stubGlobal('document', {
    createElement: () => ({
      getContext: () => ({
        drawImage() {},
        fillRect() {},
        getImageData: () => ({ data: new Uint8ClampedArray(256 * 256 * 4).fill(128) }),
      }),
      toBlob: (cb: (b: unknown) => void) => cb({}),
    }),
  });
  vi.stubGlobal(
    'FileReader',
    class {
      result = PHOTO;
      onload: (() => void) | null = null;
      readAsDataURL() {
        this.onload?.();
      }
    }
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function fullBake(): Promise<WorldBake> {
  const job = bakeWorldForRoute(route, { mode: 'curated-offline' });
  await vi.advanceTimersByTimeAsync(40000);
  return job;
}

describe('opening a route while map servers are stuck', () => {
  it('leaves a complete world without a partial mark', async () => {
    const bake = await fullBake();
    expect(bake.partial).toBeUndefined();
    expect(bake.terrain.satelliteDataUrl).toBe(PHOTO);
    expect(bake.buildings).toHaveLength(1);
    expect(missingParts(route, bake)).toEqual([]);
  });

  it('builds from what has arrived, and shares the downloads with the full bake', async () => {
    answers.photo = 'hang';
    const downloads = startBakeDownloads(route, 'curated-offline');
    await vi.advanceTimersByTimeAsync(1);
    const asked = requests.length;
    const quick = bakeWorldForRoute(route, {
      mode: 'curated-offline',
      downloads,
      giveUp: { photo: wait(800), map: wait(3000) },
    });
    const full = bakeWorldForRoute(route, { mode: 'curated-offline', downloads });
    await vi.advanceTimersByTimeAsync(810);
    const world = await quick;
    expect(world.terrain.satelliteDataUrl).toBeUndefined();
    expect(world.realOsmCount?.hasTerrarium).toBe(true);
    expect(world.buildings).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30000);
    expect((await full).partial?.missing).toEqual(['photo']);
    expect((await full).terrain.heights).toEqual(world.terrain.heights);
    expect(requests).toHaveLength(asked);
  });

  it('ends a bake whose street server stalls after answering', async () => {
    answers.streets = 'stall';
    expect((await fullBake()).partial?.missing).toEqual(['streets']);
  });

  it('completes a stored world on the next visit', async () => {
    const whole = await fullBake();
    answers = { relief: 'fail', photo: 'fail', streets: 'fail' };
    const stored = await fullBake();
    expect(stored.partial?.missing.sort()).toEqual(['photo', 'relief', 'streets']);
    expect(repairIsDue(route, stored)).toBe(true);
    answers = { relief: 'ok', photo: 'ok', streets: 'ok' };
    const fixed = await repairBake(route, stored, startRepairDownloads(route, stored));
    expect(fixed.partial).toBeUndefined();
    const plain = (b: WorldBake) => ({ ...b, bakedAt: '', sources: b.sources.map((s) => s.name) });
    expect(plain(fixed)).toEqual(plain(whole));
  });

  it('downloads only the photo when only the photo is missing', async () => {
    answers.photo = 'fail';
    const stored = await fullBake();
    answers.photo = 'ok';
    requests = [];
    const fixed = await repairBake(route, stored, startRepairDownloads(route, stored));
    expect(new Set(requests)).toEqual(new Set(['photo']));
    expect(fixed.terrain).toEqual({ ...stored.terrain, satelliteDataUrl: PHOTO });
    expect(fixed.realOsmCount?.hasSatellite).toBe(true);
    expect(fixed.partial).toBeUndefined();
  });

  it('asks a blocked host less and less often, and never drops what is there', async () => {
    answers.photo = 'fail';
    answers.relief = 'fail';
    let bake = await fullBake();
    answers.streets = 'fail';
    let tried = 0;
    for (let hour = 0; hour < 24 * 30; hour++) {
      if (repairIsDue(route, bake)) {
        tried++;
        bake = await repairBake(route, bake, startRepairDownloads(route, bake));
        expect(bake.buildings).toHaveLength(1);
      }
      await vi.advanceTimersByTimeAsync(3600000);
    }
    expect(tried).toBeLessThanOrEqual(9);
  });

  it('accepts worlds stored by earlier versions and only completes those made in an outage', async () => {
    const whole = await fullBake();
    expect(repairIsDue(route, whole)).toBe(false);
    answers.photo = 404;
    const { partial: _none, ...old } = await fullBake();
    expect(missingParts(route, old)).toEqual(['photo']);
    const tried = await repairBake(route, old, startRepairDownloads(route, old));
    expect(tried.partial?.tries).toBe(1);
  });

  it('does not ask again for a photo of a route too large for one', async () => {
    const big = makeRoute(1.5);
    const job = bakeWorldForRoute(big, { mode: 'curated-offline' });
    await vi.advanceTimersByTimeAsync(40000);
    const bake = await job;
    expect(bake.terrain.satelliteDataUrl).toBeUndefined();
    expect(missingParts(big, bake)).toEqual([]);
  });
});
