import * as THREE from 'three';
import { CinematicWorldId, Route } from '../../types';
import { CinematicWorldData, TerrainField } from './field';
import { AsphaltTextures, RoadStation, TileData, createFieldTextures, paintAsphalt, roadStations } from './ground';
import { Land, LandRequest, LandStep, SeaRock, shapeLand, unpackSpots } from './land';
import { TreeKind, TreeSpot, createForestTexture, decodeTrees } from './trees';
import { WORLD_LOOKS } from './looks';
import { paintNoise, painted } from './noise';
import type { PrepJob, PrepReply } from './prep.worker';
import { inSlices } from './slices';
import { StoneTextures, paintStone } from './structures';
import { CINEMATIC_DATA } from '../../data/cinematic';

const BIN_URLS = import.meta.glob('../../data/cinematic/*.bin', { query: '?url', import: 'default', eager: true }) as Record<string, string>;
const TEX_URLS = import.meta.glob('../../data/cinematic/tex/*.webp', { query: '?url', import: 'default', eager: true }) as Record<string, string>;

/** Everything about a world that is worth computing once: no GPU resources of its own. */
export interface CinematicAssets {
  id: CinematicWorldId;
  data: CinematicWorldData;
  field: TerrainField;
  stations: RoadStation[];
  tiles: TileData[];
  kinds: TreeKind[];
  used: number[];
  spots: TreeSpot[];
  rocks: SeaRock[];
  tex: Record<string, THREE.Texture>;
  /** Painted once: a world that is disposed only drops their GPU copies. */
  height: THREE.Texture;
  normal: THREE.Texture;
  forest: THREE.Texture;
  asphalt: AsphaltTextures;
  stone: StoneTextures;
}

const STALL_SEC = 20;
let arrivals = 0;

/** A file, or an error if the connection goes quiet: a request that hangs would otherwise block every retry behind it. */
export async function download(url: string): Promise<Blob> {
  const stop = new AbortController();
  // Any scenery file moving counts, as browsers queue requests. Counting ticks, not time, ignores sleep.
  let seen = arrivals, quiet = 0;
  const watch = setInterval(() => {
    quiet = arrivals === seen ? quiet + 1 : 0;
    seen = arrivals;
    if (quiet >= STALL_SEC) stop.abort();
  }, 1000);
  try {
    const res = await fetch(url, { signal: stop.signal });
    if (!res.ok || !res.body) throw new Error(`Could not load scenery (${res.status}).`);
    const parts: Uint8Array<ArrayBuffer>[] = [], reader = res.body.getReader();
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      arrivals++;
      parts.push(r.value as Uint8Array<ArrayBuffer>);
    }
    return new Blob(parts, { type: res.headers.get('content-type') ?? '' });
  } catch (err) {
    throw stop.signal.aborted ? new Error('Could not load scenery: the connection stopped responding.') : err;
  } finally {
    clearInterval(watch);
  }
}

export async function gunzip(res: Response): Promise<Uint8Array> {
  if (!res.ok || !res.body) throw new Error(`Could not load scenery (${res.status}).`);
  const raw = new Uint8Array(await res.arrayBuffer());
  // Some static hosts unzip on the way through.
  if (raw[0] !== 0x1f || raw[1] !== 0x8b) return raw;
  const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const loadBin = async (name: string): Promise<Uint8Array> => {
  const url = BIN_URLS[`../../data/cinematic/${name}`];
  if (!url) throw new Error(`Missing scenery file ${name}.`);
  return gunzip(new Response(await download(url)));
};

/** Whether pictures can be unpacked off the main thread the right way up; older Safari and Firefox ignore the request. */
let flips: Promise<boolean> | null = null;
async function canFlip(): Promise<boolean> {
  try {
    const redOverBlue = new ImageData(new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 255, 255]), 1, 2);
    const ctx = document.createElement('canvas').getContext('2d')!;
    ctx.drawImage(await createImageBitmap(redOverBlue, { imageOrientation: 'flipY' }), 0, 0);
    return ctx.getImageData(0, 0, 1, 1).data[2] === 255;
  } catch {
    return false;
  }
}

/** An <img> is unpacked while it is sent to the GPU, which holds the page up. An ImageBitmap comes ready, pixel for pixel the same. */
async function decodeTexture(file: Blob, seeThrough: boolean): Promise<THREE.Texture> {
  // Browsers disagree about colour under transparent pixels in bitmaps, so leaves go the slow way.
  if (!seeThrough && (await (flips ??= canFlip()))) {
    const t = new THREE.Texture(await createImageBitmap(file, { imageOrientation: 'flipY', premultiplyAlpha: 'none', colorSpaceConversion: 'none' }));
    t.flipY = false;
    t.needsUpdate = true;
    return t;
  }
  const url = URL.createObjectURL(file);
  return new THREE.TextureLoader().loadAsync(url).finally(() => URL.revokeObjectURL(url));
}

let shared: Promise<{ kinds: TreeKind[]; tex: Record<string, THREE.Texture> }> | null = null;
function loadShared(): Promise<{ kinds: TreeKind[]; tex: Record<string, THREE.Texture> }> {
  shared ??= (async () => {
    const tex: Record<string, THREE.Texture> = {};
    const [kinds] = await Promise.all([
      loadBin('trees.bin').then((b) => inSlices(decodeTrees(b))),
      ...Object.entries(TEX_URLS).map(async ([path, url]) => {
        const name = path.split('/').pop()!.replace('.webp', '');
        const t = await decodeTexture(await download(url), name.startsWith('leaf-'));
        t.wrapS = t.wrapT = THREE.RepeatWrapping;
        t.anisotropy = 8;
        if (!name.endsWith('-normal')) t.colorSpace = THREE.SRGBColorSpace;
        tex[name] = t;
      }),
    ]);
    return { kinds: kinds!, tex };
  })().catch((err) => {
    shared = null; // let the next attempt try again
    throw err;
  });
  return shared;
}

const START_MS = 8000;

/** Runs one job in a worker of its own. Rejects if the worker cannot be had; the caller then does the work here. */
function offThread<T>(): { run(job: PrepJob, onStep?: (s: LandStep) => void): Promise<T>; stop(): void } {
  let w: Worker | null = null;
  let onReply: (m: PrepReply) => void = () => {}, onFail: (e: Error) => void = () => {};
  let ready = false, failed = false;
  const fail = (): void => {
    failed = true;
    w?.terminate();
    onFail(new Error('No worker.'));
  };
  try {
    w = new Worker(new URL('./prep.worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (e: MessageEvent<PrepReply>) => {
      if ('ready' in e.data) ready = true;
      else onReply(e.data);
    };
    w.onerror = w.onmessageerror = fail;
  } catch { failed = true; }
  return {
    stop: () => w?.terminate(),
    run: (job, onStep) => new Promise<T>((done, no) => {
      onFail = no;
      if (failed) return fail();
      // Its script is a download too, and may never come.
      const late = setTimeout(() => { if (!ready) fail(); }, START_MS);
      onReply = (m) => {
        if ('step' in m) onStep?.(m.step);
        else if ('done' in m) {
          clearTimeout(late);
          w!.terminate();
          done(m.done as T);
        }
      };
      w!.postMessage(job);
    }),
  };
}

let painting: Promise<void> | null = null;
/** Fills `painted`. Whatever is missing afterwards is painted by whoever needs it. */
const paintAhead = (): Promise<void> =>
  (painting ??= offThread<ReturnType<typeof paintNoise>>().run({ noise: true }).then((p) => { Object.assign(painted, p); }, () => {}));

let surfaces: { asphalt: AsphaltTextures; stone: StoneTextures } | null = null;
const paintSurfaces = async (): Promise<NonNullable<typeof surfaces>> =>
  (surfaces ??= { asphalt: (await inSlices(paintAsphalt(16)))!, stone: (await inSlices(paintStone()))! });

let current: { key: string; job: Promise<CinematicAssets>; done: CinematicAssets | null } | null = null;

/** The world for this route if it is already in memory. */
export function preparedCinematicWorld(route: Route): CinematicAssets | null {
  return current?.key === route.id ? current.done : null;
}

/** Loads and assembles a world. Only the latest is kept: each holds ~100 MB of geometry. */
export function prepareCinematicWorld(route: Route, onProgress: (stage: string, pct: number) => void = () => {}): Promise<CinematicAssets> {
  if (current?.key === route.id) return current.job;
  const entry: NonNullable<typeof current> = { key: route.id, job: build(route, onProgress), done: null };
  current = entry;
  entry.job.then(
    (a) => { entry.done = a; },
    () => { if (current === entry) current = null; }
  );
  return entry.job;
}

async function build(route: Route, onProgress: (stage: string, pct: number) => void): Promise<CinematicAssets> {
  const id = route.cinematic;
  if (!id) throw new Error('This route has no cinematic world.');
  onProgress('Loading terrain and foliage…', 5);
  const data = CINEMATIC_DATA[id];
  const noise = paintAhead(), worker = offThread<Land>();
  try {
    const [bytes, { kinds, tex }] = await Promise.all([loadBin(`${id}.height.bin`), loadShared()]);
    onProgress('Shaping the land…', 25);
    const req: LandRequest = { id, data: { grid: data.grid, waterY: data.waterY }, points: route.points, bytes, kinds: kinds.map((k) => k.name) };
    const step = (s: LandStep): void => onProgress(s.stage, s.pct);
    const shaping = worker.run({ land: req }, step).catch(async () => (await inSlices(shapeLand(req), undefined, step))!);
    const [land, { asphalt, stone }] = await Promise.all([shaping, paintSurfaces()]);
    onProgress('Waiting for the light…', 97);
    const field = new TerrainField(data, land.heights, route, true);
    const spots = (await inSlices(unpackSpots(land.spots)))!;
    await noise;
    onProgress('Waiting for the light…', 99);
    return {
      id, data, field, stations: roadStations(field), tiles: land.tiles, kinds, used: land.used, spots, rocks: land.rocks, tex,
      ...createFieldTextures(field.n, land.field), forest: createForestTexture(land.forest), asphalt, stone,
    };
  } finally {
    worker.stop();
  }
}

export { WORLD_LOOKS };
