import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildPresetRoutes } from '../src/data/presets';
import { CINEMATIC_DATA } from '../src/data/cinematic';
import { TerrainField, decodeHeights } from '../src/world/cinematic/field';
import { roadStations } from '../src/world/cinematic/ground';
import { download, gunzip } from '../src/world/cinematic/assets';
import { Land, LandRequest, landBuffers, packSpots, shapeLand, unpackSpots } from '../src/world/cinematic/land';
import { inSlices } from '../src/world/cinematic/slices';
import { decodeTrees } from '../src/world/cinematic/trees';

const BINS = import.meta.glob('../src/data/cinematic/*.bin', { query: '?inline', import: 'default', eager: true }) as Record<string, string>;
const bin = async (name: string): Promise<Uint8Array> => gunzip(await fetch(BINS[`../src/data/cinematic/${name}.bin`]));
const finish = <S, T>(g: Generator<S, T>): T => {
  for (;;) {
    const s = g.next();
    if (s.done) return s.value;
  }
};

describe('Work in slices', () => {
  it('lets the browser in between pieces and still returns the result', async () => {
    let pieces = 0, breaks = 0;
    const timer = setInterval(() => breaks++, 0);
    function* job(): Generator<number, string> {
      for (; pieces < 5; pieces++) {
        const t = performance.now();
        while (performance.now() - t < 6);
        yield pieces;
      }
      return 'done';
    }
    const steps: number[] = [];
    expect(await inSlices(job(), undefined, (s) => steps.push(s), 1)).toBe('done');
    clearInterval(timer);
    expect(breaks).toBeGreaterThan(1);
    expect(steps).toEqual([0, 1, 2, 3, 4]);
  });

  it('stops an abandoned job and runs its clean-up', async () => {
    let live = true, cleaned = false, n = 0;
    function* job(): Generator<void, true> {
      try {
        for (;;) {
          if (++n === 3) live = false;
          yield;
        }
      } finally { cleaned = true; }
    }
    expect(await inSlices(job(), () => live, undefined, 0)).toBeNull();
    expect(cleaned).toBe(true);
    expect(n).toBe(3);
  });

  it('passes a failure on', async () => {
    // eslint-disable-next-line require-yield
    function* job(): Generator<void, void> { throw new Error('broken'); }
    await expect(inSlices(job())).rejects.toThrow('broken');
  });
});

describe('Scenery downloads', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
  const body = (signal: AbortSignal, ...parts: string[]): Response => new Response(new ReadableStream({
    start(c) {
      parts.forEach((p) => c.enqueue(new TextEncoder().encode(p)));
      signal.addEventListener('abort', () => c.error(signal.reason));
    },
  }));

  it('gives up on a connection that goes quiet, so the next try is not stuck behind it', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', async (_: string, o: RequestInit) => body(o.signal!, 'half'));
    const failed = expect(download('/x.bin')).rejects.toThrow(/stopped responding/);
    await vi.advanceTimersByTimeAsync(25_000);
    await failed;
  });

  it('waits as long as it takes while anything still arrives', async () => {
    vi.useFakeTimers();
    let feed!: ReadableStreamDefaultController<Uint8Array>;
    vi.stubGlobal('fetch', async () => new Response(new ReadableStream<Uint8Array>({ start(c) { feed = c; } })));
    const got = download('/x.bin');
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(15_000);
      feed.enqueue(new Uint8Array([i]));
    }
    await vi.advanceTimersByTimeAsync(0);
    feed.close();
    expect((await got).size).toBe(6);
  });

  it('reports a missing file', async () => {
    vi.stubGlobal('fetch', async () => new Response('', { status: 404 }));
    await expect(download('/x.bin')).rejects.toThrow(/404/);
  });
});

describe.each(buildPresetRoutes().filter((r) => r.cinematic).map((r) => [r.name, r] as const))('Land for %s', (_n, route) => {
  const id = route.cinematic!, data = CINEMATIC_DATA[id];
  let req: LandRequest, land: Land;
  beforeAll(async () => {
    const kinds = finish(decodeTrees(await bin('trees'))).map((k) => k.name);
    req = { id, data: { grid: data.grid, waterY: data.waterY }, points: route.points, bytes: await bin(`${id}.height`), kinds };
    // As in the app: over to the worker and back.
    const result = finish(shapeLand(structuredClone(req)));
    land = structuredClone(result, { transfer: landBuffers(result) });
  }, 60_000);

  it('gives the page the same field the worker planted on', () => {
    const field = new TerrainField(data, land.heights, route, true);
    const fresh = new TerrainField(data, decodeHeights(req.bytes, data.grid), route);
    expect(roadStations(field)).toEqual(roadStations(fresh));
    const spots = finish(unpackSpots(land.spots));
    expect(spots.length).toBeGreaterThan(10_000);
    // Height is computed from the grid, so this fails if any of it changed on the way.
    for (let i = 0; i < spots.length; i += 97) expect(spots[i].y).toBe(field.height(spots[i].x, spots[i].z) - 0.12);
    expect(land.tiles.length).toBeGreaterThan(100);
    expect(land.used.length).toBeGreaterThan(4);
  });

  it('packs trees without loss', () => {
    const spots = finish(unpackSpots(land.spots));
    expect(packSpots(spots)).toEqual(land.spots);
  });
});
