import { PMTiles, Source as PMTilesSource } from 'pmtiles';
import { VectorTile } from '@mapbox/vector-tile';
import Pbf from 'pbf';
import {
  BakedBuilding,
  BakedCrossRoad,
  BakedLamp,
  BakedLandmark,
  BakedTerrainGrid,
  BakedTree,
  BakedWater,
  BakeSourceAttribution,
  MapPart,
  Route,
  WorldBake,
} from '../types';
import { latLonToLocalXZ, localXZToLatLon } from '../engine/routeProcessor';
import { prepareCinematicWorld } from './cinematic/assets';

export interface BakeProgress {
  stage: string;
  pct: number;
}

export interface BakeOptions {
  mode: 'live-osm' | 'pmtiles' | 'curated-offline';
  corridorM?: number;
  pmtilesFile?: File;
  onProgress?: (p: BakeProgress) => void;
  /** Downloads already under way for this route, shared by every build that needs them. */
  downloads?: BakeDownloads;
  /** Build without the photo, or without relief and streets, once these settle. */
  giveUp?: { photo: Promise<unknown>; map: Promise<unknown> };
}

export interface BakeDownloads {
  startedAt: number;
  relief: Promise<unknown>;
  tiles: Map<string, Float32Array>;
  photo: Promise<string | undefined>;
  streets: Promise<{ pack: PrebakedOsmPack | null; live: boolean }>;
  /** Parts that did not fully arrive. Complete once the three promises have settled. */
  failed: Set<MapPart>;
}

// Nobody waits for these: a rider starts without a late part (see BakeOptions.giveUp).
// They only stop a dead host from holding the finished world back for good.
const TILE_TIMEOUT_MS = 20000;
const PACK_TIMEOUT_MS = 30000;

// 6 rebuilds main's corridor-coverage bake (5) and applies the terrain and water fixes.
export const BAKE_VERSION = 6;

// Loaded on demand: the five packs are ~1.2 MB, about half the app bundle when
// eager. A baked world is kept in IndexedDB, so a route opened once works offline.
const OSM_PACK_LOADERS = import.meta.glob('../data/osm-packs/*.json') as Record<
  string,
  () => Promise<{ default?: PrebakedOsmPack } | PrebakedOsmPack>
>;

interface PrebakedOsmPack {
  routeId: string;
  fetchedAt: string;
  source: string;
  buildings: Array<{
    c: Array<[number, number]>;
    h: number;
    k: string;
    col?: string | null;
    mat?: string | null;
    roof?: string | null;
    name?: string | null;
  }>;
  water: Array<{ c: Array<[number, number]>; name?: string | null }>;
  woods: Array<{ c: Array<[number, number]>; name?: string | null }>;
  roads: Array<{ c: Array<[number, number]>; hw: string; name?: string | null; bridge?: boolean }>;
  trees: Array<[number, number]>;
  landmarks: Array<{ lat: number; lon: number; name: string }>;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function latLonToTileFrac(lat: number, lon: number, zoom: number): { fx: number; fy: number } {
  const n = 2 ** zoom;
  const fx = ((lon + 180) / 360) * n;
  const latRad = (lat * Math.PI) / 180;
  const fy = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
  return { fx, fy };
}

function latLonToTile(lat: number, lon: number, zoom: number): { x: number; y: number } {
  const { fx, fy } = latLonToTileFrac(lat, lon, zoom);
  return { x: Math.floor(fx), y: Math.floor(fy) };
}

function tilePixelToLatLon(
  tx: number,
  ty: number,
  px: number,
  py: number,
  extent: number,
  zoom: number
): { lat: number; lon: number } {
  const n = 2 ** zoom;
  const lon = ((tx + px / extent) / n) * 360 - 180;
  const latRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * (ty + py / extent)) / n)));
  return { lat: (latRad * 180) / Math.PI, lon };
}

function pointInPolygon(px: number, pz: number, poly: number[]): boolean {
  let inside = false;
  const n = poly.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = poly[i * 2], zi = poly[i * 2 + 1];
    const xj = poly[j * 2], zj = poly[j * 2 + 1];
    const intersect = zi > pz !== zj > pz && px < ((xj - xi) * (pz - zi)) / (zj - zi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Fetches an AWS Terrain Tile (Terrarium PNG) and decodes elevation in meters:
 * elevation = (R * 256 + G + B / 256) - 32768
 */
async function fetchTerrariumTile(z: number, x: number, y: number, onFail: () => void): Promise<Float32Array | null> {
  const url = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TILE_TIMEOUT_MS);
  try {
    const resp = await fetch(url, { mode: 'cors', signal: ctrl.signal });
    if (!resp.ok) {
      if (resp.status !== 404) onFail();
      return null;
    }
    const blob = await resp.blob();
    const bitmap = await createImageBitmap(blob);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 256;
      canvas.height = 256;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(bitmap, 0, 0, 256, 256);
      const img = ctx.getImageData(0, 0, 256, 256).data;
      const out = new Float32Array(256 * 256);
      for (let i = 0; i < 256 * 256; i++) {
        out[i] = img[i * 4] * 256 + img[i * 4 + 1] + img[i * 4 + 2] / 256 - 32768;
      }
      return out;
    } finally {
      bitmap.close();
    }
  } catch {
    onFail();
    return null;
  } finally {
    clearTimeout(timer);
  }
}

type TerrainBounds = Pick<BakedTerrainGrid, 'minX' | 'maxX' | 'minZ' | 'maxZ'>;

/** Which aerial photo tiles cover the terrain, or null when the route is too large for one photo. */
function photoTilePlan(route: Route, terrain: TerrainBounds) {
  const nw = localXZToLatLon(terrain.minX, terrain.minZ, route.originLat, route.originLon);
  const se = localXZToLatLon(terrain.maxX, terrain.maxZ, route.originLat, route.originLon);

  // Pick crisp zoom level covering up to ~7x7 tiles (16 for neighborhood/shore, 15 for 8-mile commute)
  let z = 16;
  let tl = latLonToTileFrac(nw.lat, nw.lon, z);
  let br = latLonToTileFrac(se.lat, se.lon, z);
  if (Math.ceil(br.fx) - Math.floor(tl.fx) > 7 || Math.ceil(br.fy) - Math.floor(tl.fy) > 7) {
    z = 15;
    tl = latLonToTileFrac(nw.lat, nw.lon, z);
    br = latLonToTileFrac(se.lat, se.lon, z);
  }
  if (Math.ceil(br.fx) - Math.floor(tl.fx) > 7 || Math.ceil(br.fy) - Math.floor(tl.fy) > 7) {
    z = 14;
    tl = latLonToTileFrac(nw.lat, nw.lon, z);
    br = latLonToTileFrac(se.lat, se.lon, z);
  }

  const minTx = Math.floor(tl.fx);
  const maxTx = Math.floor(br.fx);
  const minTy = Math.floor(tl.fy);
  const maxTy = Math.floor(br.fy);

  const tilesX = maxTx - minTx + 1;
  const tilesY = maxTy - minTy + 1;
  if (tilesX * tilesY > 64) return null;
  return { z, tl, br, minTx, maxTx, minTy, maxTy, tilesX, tilesY };
}

/**
 * Fetches real sub-meter aerial photography from Esri World Imagery and stitches it
 * cleanly at 2048x2048 onto the exact bounding box of the 3D terrain grid (minX..maxX, minZ..maxZ).
 */
async function stitchSatelliteTexture(
  route: Route,
  terrain: TerrainBounds,
  onFail: () => void
): Promise<string | undefined> {
  if (typeof document === 'undefined') return undefined;

  const plan = photoTilePlan(route, terrain);
  if (!plan) return undefined;
  const { z, tl, br, minTx, maxTx, minTy, maxTy, tilesX, tilesY } = plan;

  const jobs: Array<Promise<{ tx: number; ty: number; bmp: ImageBitmap | null }>> = [];
  for (let tx = minTx; tx <= maxTx; tx++) {
    for (let ty = minTy; ty <= maxTy; ty++) {
      const url = `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${ty}/${tx}`;
      jobs.push(
        (async () => {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), TILE_TIMEOUT_MS);
          try {
            const resp = await fetch(url, { mode: 'cors', signal: ctrl.signal, priority: 'low' });
            if (!resp.ok) {
              if (resp.status !== 404) onFail();
              return { tx, ty, bmp: null };
            }
            const blob = await resp.blob();
            const bmp = await createImageBitmap(blob);
            return { tx, ty, bmp };
          } catch {
            onFail();
            return { tx, ty, bmp: null };
          } finally {
            clearTimeout(timer);
          }
        })()
      );
    }
  }

  const results = await Promise.all(jobs);
  const loaded = results.filter((r) => r.bmp != null);
  if (loaded.length === 0) {
    onFail();
    return undefined;
  }

  const stitchW = tilesX * 256;
  const stitchH = tilesY * 256;
  const stitch = document.createElement('canvas');
  stitch.width = stitchW;
  stitch.height = stitchH;
  const sctx = stitch.getContext('2d');
  try {
    if (!sctx) return undefined;
    sctx.fillStyle = '#3d523a';
    sctx.fillRect(0, 0, stitchW, stitchH);

    for (const r of loaded) {
      sctx.drawImage(r.bmp!, (r.tx - minTx) * 256, (r.ty - minTy) * 256, 256, 256);
    }
  } finally {
    for (const r of loaded) r.bmp?.close();
  }

  const cropX = (tl.fx - minTx) * 256;
  const cropY = (tl.fy - minTy) * 256;
  const cropW = Math.max(1, (br.fx - tl.fx) * 256);
  const cropH = Math.max(1, (br.fy - tl.fy) * 256);

  const outSize = 2048;
  const out = document.createElement('canvas');
  out.width = outSize;
  out.height = outSize;
  const octx = out.getContext('2d');
  if (!octx) return undefined;
  octx.filter = 'contrast(1.10) saturate(1.14)';
  octx.drawImage(stitch, cropX, cropY, cropW, cropH, 0, 0, outSize, outSize);

  // Compressed off the main thread: a rider may already be moving. Same bytes as toDataURL.
  const blob = await new Promise<Blob | null>((res) => out.toBlob(res, 'image/jpeg', 0.86));
  if (!blob) return undefined;
  return new Promise((res) => {
    const reader = new FileReader();
    reader.onload = () => res(reader.result as string);
    reader.onerror = () => res(undefined);
    reader.readAsDataURL(blob);
  });
}

/**
 * Loads pre-fetched real OpenStreetMap corridor pack via Vite lazy module import
 * (works reliably across dev server, production bundle, GitHub Pages subpaths, and offline PWA).
 */
async function loadPrebakedOsmPack(routeId: string): Promise<PrebakedOsmPack | null> {
  const loader = OSM_PACK_LOADERS[packKey(routeId)];
  if (!loader) return null;
  let mod: { default?: PrebakedOsmPack } | PrebakedOsmPack;
  try {
    mod = await Promise.race([
      loader(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), PACK_TIMEOUT_MS)),
    ]);
  } catch {
    return null; // offline before this pack was ever fetched: bake without it
  }
  const pack = 'default' in mod && mod.default ? mod.default : (mod as PrebakedOsmPack);
  if (!pack || !Array.isArray(pack.buildings)) return null;
  return pack;
}

/**
 * Queries live OpenStreetMap Overpass API along the actual route polyline (`around:160`)
 * so custom GPX / FIT / drawn routes get real buildings evenly from start to finish.
 */
async function fetchLiveOverpassPack(
  route: Route,
  bbox: { south: number; west: number; north: number; east: number },
  onFail: () => void
): Promise<PrebakedOsmPack | null> {
  const latSpan = bbox.north - bbox.south;
  const lonSpan = bbox.east - bbox.west;
  if (latSpan > 0.14 || lonSpan > 0.18) return null;

  // Subsample route polyline to ~24 waypoints for polite `around:` query
  const stride = Math.max(1, Math.floor(route.points.length / 24));
  const samplePts = route.points.filter((_, idx) => idx % stride === 0 || idx === route.points.length - 1);
  const coordStr = samplePts.map((p) => `${p.lat.toFixed(5)},${p.lon.toFixed(5)}`).join(',');
  const b = `${bbox.south.toFixed(5)},${bbox.west.toFixed(5)},${bbox.north.toFixed(5)},${bbox.east.toFixed(5)}`;
  const query = `[out:json][timeout:14];(way["building"](around:160,${coordStr});way["natural"="water"](${b});way["waterway"="riverbank"](${b});way["natural"="wood"](around:200,${coordStr});way["leisure"="park"](around:200,${coordStr});way["highway"~"^(primary|secondary|tertiary|residential|cycleway)$"](around:120,${coordStr}););out body geom qt 1500;`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 11000);
  try {
    const resp = await fetch('https://overpass-api.de/api/interpreter', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `data=${encodeURIComponent(query)}`,
      signal: ctrl.signal,
    });
    if (!resp.ok) {
      onFail();
      return null;
    }
    const data = await resp.json();
    const elements = Array.isArray(data.elements) ? data.elements : [];

    const buildings: PrebakedOsmPack['buildings'] = [];
    const water: PrebakedOsmPack['water'] = [];
    const woods: PrebakedOsmPack['woods'] = [];
    const roads: PrebakedOsmPack['roads'] = [];
    const landmarks: PrebakedOsmPack['landmarks'] = [];

    for (const el of elements) {
      if (el.type !== 'way' || !Array.isArray(el.geometry) || el.geometry.length < 2) continue;
      const tags = el.tags || {};
      const coords: Array<[number, number]> = el.geometry.map(
        (g: { lat: number; lon: number }) => [g.lat, g.lon]
      );
      if (tags.building && coords.length >= 3 && buildings.length < 950) {
        let h = parseFloat(String(tags.height || ''));
        if (!Number.isFinite(h) || h <= 2) {
          const lv = parseFloat(String(tags['building:levels'] || ''));
          h = Number.isFinite(lv) && lv > 0 ? lv * 3.4 : 7.5;
        }
        buildings.push({
          c: coords,
          h: Math.min(80, Math.max(3.5, h)),
          k: String(tags.building),
          col: tags['building:colour'] || null,
          mat: tags['building:material'] || null,
          roof: tags['roof:shape'] || null,
          name: tags.name || null,
        });
      } else if ((tags.natural === 'water' || tags.waterway === 'riverbank') && coords.length >= 3) {
        water.push({ c: coords, name: tags.name || null });
      } else if ((tags.natural === 'wood' || tags.leisure === 'park') && coords.length >= 3) {
        woods.push({ c: coords, name: tags.name || null });
      } else if (tags.highway && roads.length < 280) {
        roads.push({ c: coords, hw: String(tags.highway), name: tags.name || null, bridge: tags.bridge === 'yes' });
      }
      if (tags.name && (tags.bridge === 'yes' || tags.leisure === 'park' || tags.tourism) && landmarks.length < 20) {
        const mid = coords[Math.floor(coords.length / 2)];
        landmarks.push({ lat: mid[0], lon: mid[1], name: String(tags.name) });
      }
    }

    return {
      routeId: route.id,
      fetchedAt: new Date().toISOString(),
      source: 'OpenStreetMap Live Overpass Corridor API (ODbL 1.0)',
      buildings,
      water,
      woods,
      roads,
      trees: [],
      landmarks,
    };
  } catch {
    onFail();
    return null;
  } finally {
    clearTimeout(timer); // only now: the answer can stall after its headers
  }
}

async function extractFromPMTiles(
  file: File,
  bbox: { south: number; west: number; north: number; east: number }
): Promise<PrebakedOsmPack> {
  const source: PMTilesSource = {
    getKey: () => file.name,
    async getBytes(offset: number, length: number) {
      const slice = file.slice(offset, offset + length);
      return { data: await slice.arrayBuffer() };
    },
  };
  const archive = new PMTiles(source);
  const zoom = 14;
  const tl = latLonToTile(bbox.north, bbox.west, zoom);
  const br = latLonToTile(bbox.south, bbox.east, zoom);

  const buildings: PrebakedOsmPack['buildings'] = [];
  const water: PrebakedOsmPack['water'] = [];

  for (let tx = tl.x; tx <= br.x; tx++) {
    for (let ty = tl.y; ty <= br.y; ty++) {
      const tileResp = await archive.getZxy(zoom, tx, ty);
      if (!tileResp?.data) continue;
      const vt = new VectorTile(new Pbf(new Uint8Array(tileResp.data)));
      const bLayer = vt.layers.buildings || vt.layers.building;
      if (bLayer) {
        for (let i = 0; i < bLayer.length; i++) {
          const feat = bLayer.feature(i);
          if (feat.type !== 3) continue;
          const ring = feat.loadGeometry()[0];
          if (!ring || ring.length < 3) continue;
          const c: Array<[number, number]> = ring.map((pt) => {
            const ll = tilePixelToLatLon(tx, ty, pt.x, pt.y, feat.extent, zoom);
            return [ll.lat, ll.lon];
          });
          const rawH = Number(feat.properties.height || feat.properties.render_height || 0);
          buildings.push({ c, h: rawH > 2 ? Math.min(75, rawH) : 8.0, k: 'yes' });
        }
      }
      const wLayer = vt.layers.water;
      if (wLayer) {
        for (let i = 0; i < wLayer.length; i++) {
          const feat = wLayer.feature(i);
          if (feat.type !== 3) continue;
          const ring = feat.loadGeometry()[0];
          if (!ring || ring.length < 3) continue;
          const c: Array<[number, number]> = ring.map((pt) => {
            const ll = tilePixelToLatLon(tx, ty, pt.x, pt.y, feat.extent, zoom);
            return [ll.lat, ll.lon];
          });
          water.push({ c, name: String(feat.properties.name || '') || null });
        }
      }
    }
  }
  return {
    routeId: file.name,
    fetchedAt: new Date().toISOString(),
    source: `Protomaps PMTiles (${file.name})`,
    buildings,
    water,
    woods: [],
    roads: [],
    trees: [],
    landmarks: [],
  };
}

function terrainBounds(route: Route, corridorM: number): TerrainBounds {
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const p of route.points) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.z < minZ) minZ = p.z;
    if (p.z > maxZ) maxZ = p.z;
  }
  const pad = Math.min(corridorM, 420);
  return { minX: minX - pad, maxX: maxX + pad, minZ: minZ - pad, maxZ: maxZ + pad };
}

function buildTerrainGrid(
  route: Route,
  corridorM: number,
  terrariumSampler: ((lat: number, lon: number) => number | null) | null
): BakedTerrainGrid {
  const { minX, maxX, minZ, maxZ } = terrainBounds(route, corridorM);

  const cols = 88;
  const rows = 88;
  const heights = new Array<number>(cols * rows);
  const baseEle = route.points[0]?.ele ?? 250;

  const stride = Math.max(1, Math.floor(route.points.length / 200));
  const refPts = route.points.filter((_, idx) => idx % stride === 0 || idx === route.points.length - 1);
  const isAlpine = route.theme === 'alpine';
  const isCoastal = route.theme === 'coastal';

  for (let r = 0; r < rows; r++) {
    const z = minZ + ((maxZ - minZ) * r) / (rows - 1);
    for (let c = 0; c < cols; c++) {
      const x = minX + ((maxX - minX) * c) / (cols - 1);

      let bestDistSq = Infinity;
      let nearestPt = refPts[0];
      for (const rp of refPts) {
        const dx = x - rp.x;
        const dz = z - rp.z;
        const d2 = dx * dx + dz * dz;
        if (d2 < bestDistSq) {
          bestDistSq = d2;
          nearestPt = rp;
        }
      }

      const dist = Math.sqrt(bestDistSq);
      // Road ribbon sits ~0.16 m above route elevation and uses polygon offset,
      // so the mesh can meet the asphalt without a trench under streets and trees.
      let relY = nearestPt.ele - baseEle;

      // Blend RELATIVE AWS Terrarium relief outside the 50 m road corridor
      if (terrariumSampler && dist > 50) {
        const ll = localXZToLatLon(x, z, route.originLat, route.originLon);
        const sampledHere = terrariumSampler(ll.lat, ll.lon);
        const sampledRoad = terrariumSampler(nearestPt.lat, nearestPt.lon);
        if (sampledHere != null && sampledRoad != null && Number.isFinite(sampledHere) && Number.isFinite(sampledRoad)) {
          const blend = Math.min(1, (dist - 50) / 90);
          const relDelta = Math.max(-45, Math.min(85, sampledHere - sampledRoad));
          relY += relDelta * blend;
        }
      } else if (!terrariumSampler && dist > 50) {
        const hillScale = isAlpine ? 16 : isCoastal ? 1.2 : 3.2;
        const wave =
          Math.sin(x * 0.0085) * Math.cos(z * 0.0075) * hillScale +
          Math.sin((x + z) * 0.021) * (hillScale * 0.3);
        relY += wave * Math.min(1, (dist - 50) / 80);
      }

      if (nearestPt.isBridge && dist < 130) {
        const valley = Math.cos((dist / 130) * (Math.PI / 2));
        relY -= 6.5 * valley;
      }

      heights[r * cols + c] = Number(relY.toFixed(2));
    }
  }

  return { minX, maxX, minZ, maxZ, cols, rows, heights };
}

export function sampleTerrainHeight(grid: BakedTerrainGrid, x: number, z: number): number {
  const u = ((x - grid.minX) / Math.max(1, grid.maxX - grid.minX)) * (grid.cols - 1);
  const v = ((z - grid.minZ) / Math.max(1, grid.maxZ - grid.minZ)) * (grid.rows - 1);
  const c0 = Math.max(0, Math.min(grid.cols - 2, Math.floor(u)));
  const r0 = Math.max(0, Math.min(grid.rows - 2, Math.floor(v)));
  const fx = Math.max(0, Math.min(1, u - c0));
  const fz = Math.max(0, Math.min(1, v - r0));

  const h00 = grid.heights[r0 * grid.cols + c0];
  const h10 = grid.heights[r0 * grid.cols + c0 + 1];
  const h01 = grid.heights[(r0 + 1) * grid.cols + c0];
  const h11 = grid.heights[(r0 + 1) * grid.cols + c0 + 1];

  return h00 + (h10 - h00) * fx + (h01 + (h11 - h01) * fx - (h00 + (h10 - h00) * fx)) * fz;
}

/** True when a trunk, or a point a few meters around it, sits inside a water polygon. */
export function pointOverlapsWater(
  x: number,
  z: number,
  polygons: number[][],
  padM = 3
): boolean {
  const samples: Array<[number, number]> = [
    [0, 0],
    [padM, 0],
    [-padM, 0],
    [0, padM],
    [0, -padM],
  ];
  for (const poly of polygons) {
    if (poly.length < 6) continue;
    for (const [dx, dz] of samples) {
      if (pointInPolygon(x + dx, z + dz, poly)) return true;
    }
  }
  return false;
}

function cellsInsidePolygon(terrain: BakedTerrainGrid, polygon: number[]): number[] {
  const inside: number[] = [];
  const { minX, maxX, minZ, maxZ, cols, rows } = terrain;
  for (let r = 0; r < rows; r++) {
    const z = minZ + ((maxZ - minZ) * r) / Math.max(1, rows - 1);
    for (let c = 0; c < cols; c++) {
      const x = minX + ((maxX - minX) * c) / Math.max(1, cols - 1);
      if (pointInPolygon(x, z, polygon)) inside.push(r * cols + c);
    }
  }
  return inside;
}

/** Sheet elevation for a water polygon, from the upper-middle of the terrain it covers. */
function waterSheetY(terrain: BakedTerrainGrid, polygon: number[]): number {
  const inside = cellsInsidePolygon(terrain, polygon);
  const sampled = inside.length
    ? inside.map((i) => terrain.heights[i])
    : Array.from({ length: polygon.length / 2 }, (_, i) =>
        sampleTerrainHeight(terrain, polygon[i * 2], polygon[i * 2 + 1])
      );
  if (sampled.length === 0) return 0.2;
  sampled.sort((a, b) => a - b);
  const level = sampled[Math.min(sampled.length - 1, Math.floor(sampled.length * 0.65))];
  return level + 0.08;
}

/**
 * Drops terrain inside each water polygon so the satellite riverbed
 * sits under the blue sheet instead of covering it. Streets are meshed first.
 */
function lowerWaterBeds(terrain: BakedTerrainGrid, polygons: number[][], sheetY: number[]): void {
  polygons.forEach((polygon, idx) => {
    const bed = (sheetY[idx] ?? 0) - 1.5;
    for (const i of cellsInsidePolygon(terrain, polygon)) {
      terrain.heights[i] = Math.min(terrain.heights[i], bed);
    }
  });
}

function getThemePalettes(theme: Route['theme']) {
  switch (theme) {
    case 'boston':
      return {
        walls: ['#9a523e', '#864232', '#b36b52', '#c8bba7', '#7b4335'],
        roofs: ['#353d47', '#49525e', '#2c333c'],
        pineRatio: 0.14,
      };
    case 'coastal':
      return {
        walls: ['#d8cfc1', '#c7d5dc', '#e3dacb', '#b8c8c5', '#d9c0a3'],
        roofs: ['#576570', '#4b5b69', '#776152'],
        pineRatio: 0.30,
      };
    case 'alpine':
      return {
        walls: ['#7a5539', '#664731', '#8c6648', '#5b4534'],
        roofs: ['#354049', '#2b343c', '#4c5962'],
        pineRatio: 0.96,
      };
    case 'midwest':
    default:
      return {
        walls: ['#c5baa7', '#b59d84', '#985845', '#cbd1d6', '#b1b5a0', '#a37758'],
        roofs: ['#3e4752', '#524741', '#48525c', '#5e493d'],
        pineRatio: 0.36,
      };
  }
}

function resolveOsmColor(raw: string | null | undefined, fallback: string): string {
  if (!raw) return fallback;
  const s = raw.trim().toLowerCase();
  if (/^#[0-9a-f]{3,6}$/.test(s)) return s;
  const named: Record<string, string> = {
    red: '#9d483a', brown: '#7c5640', beige: '#d2c5ae', white: '#e4e0d8',
    grey: '#8d969e', gray: '#8d969e', tan: '#c7b293', yellow: '#cfb478',
    blue: '#6b859e', green: '#6d826e', black: '#353a40', orange: '#b86b42',
  };
  return named[s] || fallback;
}

function classifyBuilding(
  osmKind: string,
  osmMat: string | null | undefined,
  theme: Route['theme'],
  height: number
): { kind: BakedBuilding['kind']; roofShape: 'flat' | 'gabled' } {
  const k = osmKind.toLowerCase();
  const m = (osmMat || '').toLowerCase();
  if (theme === 'alpine') return { kind: 'lodge', roofShape: 'gabled' };
  if (theme === 'boston' && (k === 'apartments' || k === 'terrace' || k === 'residential' || m === 'brick' || height >= 10)) {
    return { kind: 'brownstone', roofShape: 'flat' };
  }
  if (k === 'commercial' || k === 'office' || k === 'retail' || k === 'industrial' || height >= 14) {
    return { kind: 'commercial', roofShape: 'flat' };
  }
  if (k === 'school' || k === 'university' || k === 'civic' || k === 'church') {
    return { kind: 'civic', roofShape: height > 12 ? 'flat' : 'gabled' };
  }
  return { kind: 'house', roofShape: 'gabled' };
}

/**
 * Invented routes ship with their own world, so nothing is downloaded from map services:
 * this assembles it in memory and returns an empty bake for the parts of the app that expect one.
 */
async function bakeCinematicWorld(route: Route, options: BakeOptions): Promise<WorldBake> {
  await prepareCinematicWorld(route, (stage, pct) => options.onProgress?.({ stage, pct }));
  return {
    routeId: route.id,
    bakeVersion: BAKE_VERSION,
    mode: 'curated-offline',
    bbox: { south: route.originLat, west: route.originLon, north: route.originLat, east: route.originLon },
    corridorM: 0,
    sources: [],
    bakedAt: new Date().toISOString(),
    sizeBytes: 0,
    terrain: { minX: 0, maxX: 0, minZ: 0, maxZ: 0, cols: 0, rows: 0, heights: [] },
    buildings: [],
    water: [],
    trees: [],
    lamps: [],
  };
}

function routeBbox(route: Route, corridorM: number) {
  let south = 90, north = -90, west = 180, east = -180;
  for (const p of route.points) {
    if (p.lat < south) south = p.lat;
    if (p.lat > north) north = p.lat;
    if (p.lon < west) west = p.lon;
    if (p.lon > east) east = p.lon;
  }
  const latPad = corridorM / 111132;
  const lonPad = corridorM / (111319 * Math.cos((route.originLat * Math.PI) / 180));
  return { south: south - latPad, north: north + latPad, west: west - lonPad, east: east + lonPad };
}

const TERRAIN_ZOOM = 12;
const ESRI_SOURCE = {
  name: 'Esri World Imagery (Maxar / Earthstar Geographics / USGS)',
  license: 'Esri Master License / Attribution Required',
  url: 'https://www.arcgis.com/home/item.html?id=10df2279f9684e4a9f6a7f08febac2a9',
};
const packKey = (routeId: string) => `../data/osm-packs/${routeId}.json`;

/** Starts every map download at once: none of them needs another's result. */
export function startBakeDownloads(
  route: Route,
  mode: BakeOptions['mode'],
  corridorM = 500,
  reuse?: Partial<BakeDownloads>
): BakeDownloads {
  const bbox = routeBbox(route, corridorM);
  const failed = new Set<MapPart>();
  const tiles = reuse?.tiles ?? new Map<string, Float32Array>();

  const loadRelief = async () => {
    const tl = latLonToTile(bbox.north, bbox.west, TERRAIN_ZOOM);
    const br = latLonToTile(bbox.south, bbox.east, TERRAIN_ZOOM);
    const fetches: Array<Promise<void>> = [];
    const maxTx = Math.min(br.x, tl.x + 3);
    const maxTy = Math.min(br.y, tl.y + 3);
    for (let tx = tl.x; tx <= maxTx; tx++) {
      for (let ty = tl.y; ty <= maxTy; ty++) {
        fetches.push(
          fetchTerrariumTile(TERRAIN_ZOOM, tx, ty, () => failed.add('relief')).then((h) => {
            if (h) tiles.set(`${tx}:${ty}`, h);
          })
        );
      }
    }
    await Promise.all(fetches);
    if (tiles.size === 0) failed.add('relief');
  };

  const loadStreets = async () => {
    if (mode === 'pmtiles') return { pack: null, live: false };
    // Try instant prebaked real OSM corridor pack first (100% real Overpass data!)
    const pack = await loadPrebakedOsmPack(route.id);
    if (pack && mode !== 'live-osm') return { pack, live: false };
    let liveFailed = false;
    const live = await fetchLiveOverpassPack(route, bbox, () => (liveFailed = true));
    if (live && (live.buildings.length > 0 || live.roads.length > 0 || live.water.length > 0)) {
      return { pack: live, live: true };
    }
    if (!pack && (liveFailed || packKey(route.id) in OSM_PACK_LOADERS)) failed.add('streets');
    return { pack, live: false };
  };

  return {
    startedAt: Date.now(),
    relief: reuse?.relief ?? loadRelief().catch(() => failed.add('relief')),
    tiles,
    photo:
      reuse?.photo ??
      stitchSatelliteTexture(route, terrainBounds(route, corridorM), () => failed.add('photo')).catch(() => {
        failed.add('photo');
        return undefined;
      }),
    streets: reuse?.streets ?? loadStreets(),
    failed,
  };
}

/**
 * Full Photorealistic World Baker:
 * Route -> Corridor -> AWS Terrarium Elevation + Esri Satellite Imagery + Real OSM Geometry (Prebaked Pack / Live Overpass / PMTiles)
 */
export async function bakeWorldForRoute(
  route: Route,
  options: BakeOptions
): Promise<WorldBake> {
  if (route.cinematic) return bakeCinematicWorld(route, options);
  const corridorM = options.corridorM ?? 500;
  const progress = options.onProgress ?? (() => {});
  const nowIso = new Date().toISOString();
  const rand = mulberry32(hashString(route.id + route.name));

  progress({ stage: 'Buffering 500 m corridor…', pct: 8 });

  const bbox = routeBbox(route, corridorM);
  const dl = options.downloads ?? startBakeDownloads(route, options.mode, corridorM);
  const missing = new Set<MapPart>();
  const LATE = Symbol('late');
  /** The part, or undefined when the rider should not wait for it any longer. */
  const arrived = async <T>(job: Promise<T>, giveUp: Promise<unknown> | undefined, part: MapPart): Promise<T | undefined> => {
    const got = await (giveUp ? Promise.race([job, giveUp.then((): typeof LATE => LATE)]) : job);
    if (got !== LATE) return got as T;
    missing.add(part);
    return undefined;
  };

  const sources: BakeSourceAttribution[] = [
    {
      name: 'OpenStreetMap contributors',
      license: 'ODbL 1.0',
      url: 'https://www.openstreetmap.org/copyright',
      fetchedAt: nowIso,
    },
  ];

  // 1. Fetch real AWS Terrarium 3D Elevation Tiles (USGS 3DEP / SRTM)
  progress({ stage: 'Downloading AWS Terrain Tiles (USGS 3DEP)…', pct: 20 });
  let terrariumSampler: ((lat: number, lon: number) => number | null) | null = null;
  let hasTerrarium = false;
  try {
    const z = TERRAIN_ZOOM;
    await arrived(dl.relief, options.giveUp?.map, 'relief');
    // Half the tiles would leave a cliff where they end, so late relief is left out whole.
    const tileCache = missing.has('relief') ? new Map<string, Float32Array>() : dl.tiles;
    if (tileCache.size > 0) {
      hasTerrarium = true;
      sources.push({
        name: 'AWS Terrain Tiles (USGS 3DEP / SRTM / Mapzen Joerd)',
        license: 'Public Domain / Open Data',
        url: 'https://registry.opendata.aws/terrain-tiles/',
        fetchedAt: nowIso,
      });
      const n = 2 ** z;
      terrariumSampler = (lat: number, lon: number) => {
        const fx = ((lon + 180) / 360) * n;
        const latRad = (lat * Math.PI) / 180;
        const fy = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
        const tx = Math.floor(fx), ty = Math.floor(fy);
        const tile = tileCache.get(`${tx}:${ty}`);
        if (!tile) return null;
        const px = Math.min(255, Math.max(0, Math.floor((fx - tx) * 256)));
        const py = Math.min(255, Math.max(0, Math.floor((fy - ty) * 256)));
        return tile[py * 256 + px];
      };
    }
  } catch {
    // Graceful offline fallback
  }

  progress({ stage: 'Building 3D terrain elevation grid…', pct: 34 });
  const terrain = buildTerrainGrid(route, corridorM, terrariumSampler);

  // 2. Stitch real sub-meter Esri World Imagery aerial photography onto the terrain!
  progress({ stage: 'Draping real Esri World Imagery aerial photos onto 3D terrain…', pct: 52 });
  const satUrl = await arrived(dl.photo, options.giveUp?.photo, 'photo');
  if (satUrl) {
    terrain.satelliteDataUrl = satUrl;
    sources.push({ ...ESRI_SOURCE, fetchedAt: nowIso });
  }

  // 3. Load Real OpenStreetMap Geometry (PMTiles -> Prebaked Pack -> Live Overpass)
  progress({ stage: 'Loading real OpenStreetMap buildings, roads, rivers & parks…', pct: 70 });
  let osmPack: PrebakedOsmPack | null = null;
  let effectiveMode: WorldBake['mode'] = options.mode;

  if (options.mode === 'pmtiles' && options.pmtilesFile) {
    osmPack = await extractFromPMTiles(options.pmtilesFile, bbox);
    sources.push({
      name: `Protomaps PMTiles (${options.pmtilesFile.name})`,
      license: 'ODbL / Protomaps',
      url: 'https://docs.protomaps.com/',
      fetchedAt: nowIso,
    });
  } else {
    const streets = await arrived(dl.streets, options.giveUp?.map, 'streets');
    osmPack = streets?.pack ?? null;
    // Report where the geometry actually came from: the bundled pack unless a
    // live Overpass fetch replaced it.
    effectiveMode = streets?.live ? 'live-osm' : 'curated-offline';
    if (osmPack) {
      sources.push({
        name: osmPack.source || 'OpenStreetMap Overpass API',
        license: 'ODbL 1.0',
        url: 'https://dev.overpass-api.de/',
        fetchedAt: osmPack.fetchedAt || nowIso,
      });
    }
  }

  progress({ stage: 'Extruding real OSM footprints, cross-streets & forests…', pct: 86 });

  const palette = getThemePalettes(route.theme);
  const buildings: BakedBuilding[] = [];
  const water: BakedWater[] = [];
  const waterPolys: number[][] = [];
  const crossRoads: BakedCrossRoad[] = [];
  const landmarks: BakedLandmark[] = [];
  const trees: BakedTree[] = [];
  const lamps: BakedLamp[] = [];

  const pts = route.points;
  const baseEle = pts[0]?.ele ?? 250;
  const roadStride = Math.max(1, Math.floor(pts.length / 260));
  const roadSamples = pts.filter((_, i) => i % roadStride === 0);
  const nearRoute = (x: number, z: number, maxDist: number): boolean => {
    const m2 = maxDist * maxDist;
    for (const rp of roadSamples) {
      const dx = x - rp.x, dz = z - rp.z;
      if (dx * dx + dz * dz <= m2) return true;
    }
    return false;
  };
  const clearOfRoute = (x: number, z: number, minDist: number): boolean => {
    const m2 = minDist * minDist;
    for (const rp of roadSamples) {
      const dx = x - rp.x, dz = z - rp.z;
      if (dx * dx + dz * dz < m2) return false;
    }
    return true;
  };

  if (osmPack) {
    // Real OSM Buildings (within 420 m of the route so GPU stays crisp at 60 fps)
    for (const b of osmPack.buildings) {
      if (b.c.length < 3) continue;
      let sumX = 0, sumZ = 0;
      const fp: number[] = [];
      for (const [lat, lon] of b.c) {
        const xz = latLonToLocalXZ(lat, lon, route.originLat, route.originLon);
        fp.push(Number(xz.x.toFixed(1)), Number(xz.z.toFixed(1)));
        sumX += xz.x;
        sumZ += xz.z;
      }
      const cx = sumX / b.c.length;
      const cz = sumZ / b.c.length;
      if (!nearRoute(cx, cz, 420) || !clearOfRoute(cx, cz, 9)) continue;

      const cls = classifyBuilding(b.k, b.mat, route.theme, b.h);
      const defaultWall = palette.walls[Math.floor(rand() * palette.walls.length)];
      buildings.push({
        footprint: fp,
        baseY: Number((sampleTerrainHeight(terrain, cx, cz) - 2.2).toFixed(2)),
        height: Number((b.h + 2.2).toFixed(1)),
        wallColor: resolveOsmColor(b.col, defaultWall),
        roofColor: palette.roofs[Math.floor(rand() * palette.roofs.length)],
        kind: cls.kind,
        roofShape: b.roof === 'flat' ? 'flat' : cls.roofShape,
        name: b.name || undefined,
      });
    }

    // Real OSM Water Polygons (rivers, lakes, inlets)
    for (const w of osmPack.water) {
      if (w.c.length < 3) continue;
      const poly: number[] = [];
      for (const [lat, lon] of w.c) {
        const xz = latLonToLocalXZ(lat, lon, route.originLat, route.originLon);
        poly.push(Number(xz.x.toFixed(1)), Number(xz.z.toFixed(1)));
      }
      water.push({
        polygon: poly,
        elevationY: Number(waterSheetY(terrain, poly).toFixed(2)),
        name: w.name || undefined,
      });
      waterPolys.push(poly);
    }

    // Ensure Atlantic Ocean shoreline sits right off Manasquan Beachfront
    // Local coordinates are only valid for the preset route's origin.
    const addAtlantic = route.id === 'manasquan-coastal-loop';
    if (addAtlantic) {
      const ocean = [120, -1400, 560, -1400, 560, 1600, 120, 1600];
      water.push({
        polygon: ocean,
        elevationY: -1.8,
        name: 'Atlantic Ocean',
      });
      waterPolys.push(ocean);
    }

    // Real OSM Intersecting Cross-Streets & Bike Paths
    for (const rd of osmPack.roads) {
      if (rd.c.length < 2) continue;
      const roadPts: number[] = [];
      let anyNear = false;
      for (const [lat, lon] of rd.c) {
        const xz = latLonToLocalXZ(lat, lon, route.originLat, route.originLon);
        if (nearRoute(xz.x, xz.z, 260)) anyNear = true;
        const y = sampleTerrainHeight(terrain, xz.x, xz.z) + 0.08;
        roadPts.push(Number(xz.x.toFixed(1)), Number(y.toFixed(2)), Number(xz.z.toFixed(1)));
      }
      if (!anyNear) continue;
      const width =
        rd.hw === 'primary' ? 9.5 :
        rd.hw === 'secondary' ? 7.8 :
        rd.hw === 'tertiary' ? 6.5 :
        rd.hw === 'cycleway' || rd.hw === 'path' ? 3.0 : 5.4;
      crossRoads.push({ points: roadPts, width, kind: rd.hw, name: rd.name || undefined });
    }

    const osmWaterCount = addAtlantic ? water.length - 1 : water.length;
    lowerWaterBeds(
      terrain,
      waterPolys.slice(0, osmWaterCount),
      water.slice(0, osmWaterCount).map((w) => w.elevationY)
    );

    // Real OSM Tagged Individual Trees
    for (const [lat, lon] of osmPack.trees) {
      const xz = latLonToLocalXZ(lat, lon, route.originLat, route.originLon);
      if (!nearRoute(xz.x, xz.z, 240) || !clearOfRoute(xz.x, xz.z, 6.5)) continue;
      if (pointOverlapsWater(xz.x, xz.z, waterPolys)) continue;
      trees.push({
        x: Number(xz.x.toFixed(1)),
        y: Number(sampleTerrainHeight(terrain, xz.x, xz.z).toFixed(2)),
        z: Number(xz.z.toFixed(1)),
        scale: Number((0.85 + rand() * 0.65).toFixed(2)),
        kind: rand() < palette.pineRatio ? 'pine' : 'deciduous',
      });
    }

    // Scatter Trees Inside Real OSM Wood / Forest / Park Polygons!
    for (const wd of osmPack.woods) {
      if (wd.c.length < 3 || trees.length >= 1400) continue;
      const poly: number[] = [];
      let bMinX = Infinity, bMaxX = -Infinity, bMinZ = Infinity, bMaxZ = -Infinity;
      for (const [lat, lon] of wd.c) {
        const xz = latLonToLocalXZ(lat, lon, route.originLat, route.originLon);
        poly.push(xz.x, xz.z);
        if (xz.x < bMinX) bMinX = xz.x;
        if (xz.x > bMaxX) bMaxX = xz.x;
        if (xz.z < bMinZ) bMinZ = xz.z;
        if (xz.z > bMaxZ) bMaxZ = xz.z;
      }
      const spanX = Math.min(500, bMaxX - bMinX);
      const spanZ = Math.min(500, bMaxZ - bMinZ);
      const attempts = Math.min(85, Math.max(10, Math.floor((spanX * spanZ) / 600)));
      for (let a = 0; a < attempts && trees.length < 1400; a++) {
        const tx = bMinX + rand() * (bMaxX - bMinX);
        const tz = bMinZ + rand() * (bMaxZ - bMinZ);
        if (!nearRoute(tx, tz, 280) || !clearOfRoute(tx, tz, 8)) continue;
        if (pointOverlapsWater(tx, tz, waterPolys)) continue;
        if (!pointInPolygon(tx, tz, poly)) continue;
        trees.push({
          x: Number(tx.toFixed(1)),
          y: Number(sampleTerrainHeight(terrain, tx, tz).toFixed(2)),
          z: Number(tz.toFixed(1)),
          scale: Number((0.8 + rand() * 0.9).toFixed(2)),
          kind: rand() < palette.pineRatio ? 'pine' : 'deciduous',
        });
      }
    }

    // Real OSM Named Landmarks along the route
    const seenNames = new Set<string>();
    for (const lm of osmPack.landmarks) {
      if (seenNames.has(lm.name) || landmarks.length >= 16) continue;
      const xz = latLonToLocalXZ(lm.lat, lm.lon, route.originLat, route.originLon);
      if (!nearRoute(xz.x, xz.z, 180)) continue;
      seenNames.add(lm.name);
      landmarks.push({
        x: Number(xz.x.toFixed(1)),
        y: Number(sampleTerrainHeight(terrain, xz.x, xz.z).toFixed(2)),
        z: Number(xz.z.toFixed(1)),
        name: lm.name,
      });
    }
  }

  // Ensure Alpine evergreen forest & roadside street lamps are always rich even in rural Mt. Hood
  const sparseOsmTrees = trees.length < 320;
  for (let idx = 4; idx < pts.length - 4; idx += 4) {
    const p = pts[idx];
    const next = pts[Math.min(pts.length - 1, idx + 2)];
    const dx = next.x - p.x, dz = next.z - p.z;
    const len = Math.hypot(dx, dz) || 1;
    const rx = -dz / len, rz = dx / len;
    const roadAngle = Math.atan2(dx / len, dz / len);

    if (idx % 8 === 0 && !p.isBridge && route.theme !== 'alpine') {
      const side = idx % 16 === 0 ? 1 : -1;
      const lx = p.x + rx * side * 6.0;
      const lz = p.z + rz * side * 6.0;
      if (!pointOverlapsWater(lx, lz, waterPolys, 1.5)) {
        lamps.push({
          x: Number(lx.toFixed(1)),
          y: Number(sampleTerrainHeight(terrain, lx, lz).toFixed(2)),
          z: Number(lz.toFixed(1)),
          rotationY: roadAngle + (side > 0 ? Math.PI / 2 : -Math.PI / 2),
        });
      }
    }

    // Add alpine evergreens or light boulevard trees if OSM had sparse tree nodes
    if (sparseOsmTrees && !p.isBridge && trees.length < 950) {
      const count = route.theme === 'alpine' ? 4 : 1;
      for (let t = 0; t < count && trees.length < 950; t++) {
        const side = rand() > 0.5 ? 1 : -1;
        const distOut = 13 + rand() * 90;
        const tx = p.x + rx * side * distOut;
        const tz = p.z + rz * side * distOut;
        if (!clearOfRoute(tx, tz, 11) || pointOverlapsWater(tx, tz, waterPolys)) continue;
        const ty = sampleTerrainHeight(terrain, tx, tz);
        if (ty < p.ele - baseEle - 4.5) continue;
        trees.push({
          x: Number(tx.toFixed(1)),
          y: Number(ty.toFixed(2)),
          z: Number(tz.toFixed(1)),
          scale: Number((0.85 + rand() * 0.95).toFixed(2)),
          kind: rand() < palette.pineRatio ? 'pine' : 'deciduous',
        });
      }
    }
  }

  const bake: WorldBake = {
    routeId: route.id,
    bakeVersion: BAKE_VERSION,
    mode: effectiveMode,
    bbox,
    corridorM,
    sources,
    bakedAt: nowIso,
    sizeBytes: 0,
    terrain,
    buildings,
    water,
    crossRoads,
    landmarks,
    trees,
    lamps,
    realOsmCount: {
      buildings: buildings.length,
      water: water.length,
      roads: crossRoads.length,
      trees: trees.length,
      landmarks: landmarks.length,
      hasSatellite: Boolean(satUrl),
      hasTerrarium,
    },
  };

  for (const part of dl.failed) missing.add(part);
  if (missing.size > 0) bake.partial = { missing: [...missing], tries: 1, retryAt: nowIso };

  bake.sizeBytes = JSON.stringify(bake).length;
  progress({ stage: 'Real OSM + Satellite 3D world cached!', pct: 100 });
  return bake;
}

const HOUR_MS = 3600000;

/** The same world with its aerial photo added. Nothing else depends on the photo. */
function withPhoto(bake: WorldBake, url: string): WorldBake {
  const sources = bake.sources.filter((s) => s.url !== ESRI_SOURCE.url);
  const next: WorldBake = {
    ...bake,
    sources: [...sources, { ...ESRI_SOURCE, fetchedAt: new Date().toISOString() }],
    sizeBytes: 0,
    terrain: { ...bake.terrain, satelliteDataUrl: url },
  };
  if (bake.realOsmCount) next.realOsmCount = { ...bake.realOsmCount, hasSatellite: true };
  delete next.partial;
  next.sizeBytes = JSON.stringify(next).length;
  return next;
}

/**
 * Parts a stored world still lacks. Worlds stored before `partial` existed are judged by
 * what they contain, so one made during an outage is completed too.
 */
export function missingParts(route: Route, bake: WorldBake): MapPart[] {
  if (route.cinematic) return [];
  let missing = bake.partial?.missing;
  if (!missing) {
    missing = [];
    const count = bake.realOsmCount;
    if (count && !count.hasTerrarium) missing.push('relief');
    if (count && !count.hasSatellite && photoTilePlan(route, bake.terrain)) missing.push('photo');
    if (count && count.buildings + count.roads === 0 && packKey(route.id) in OSM_PACK_LOADERS) missing.push('streets');
  }
  // A PMTiles file is gone after its bake, and a live bake the rider asked for must not turn
  // back into the bundled streets, so those worlds can only gain the photo.
  const keepStreets = bake.mode === 'pmtiles' || (bake.mode === 'live-osm' && packKey(route.id) in OSM_PACK_LOADERS);
  return keepStreets ? missing.filter((p) => p === 'photo') : missing;
}

export function repairIsDue(route: Route, bake: WorldBake, now = Date.now()): boolean {
  return missingParts(route, bake).length > 0 && !(now < Date.parse(bake.partial?.retryAt ?? ''));
}

/** Downloads only what the world lacks: with everything else there, that is just the photo. */
export function startRepairDownloads(route: Route, bake: WorldBake): BakeDownloads {
  const missing = missingParts(route, bake);
  const none: Partial<BakeDownloads> = {};
  if (!missing.includes('photo')) none.photo = Promise.resolve(bake.terrain.satelliteDataUrl);
  if (missing.every((p) => p === 'photo')) {
    none.relief = Promise.resolve();
    none.streets = Promise.resolve({ pack: null, live: false });
  }
  return startBakeDownloads(route, 'curated-offline', bake.corridorM, none);
}

/**
 * Completes a stored world. Never returns less than it was given: what is still missing is
 * asked for again on the next visit, then after an hour, six hours, 36 hours and weekly, so a
 * host that is blocked for good costs next to nothing.
 */
export async function repairBake(route: Route, bake: WorldBake, downloads: BakeDownloads): Promise<WorldBake> {
  const missing = missingParts(route, bake);
  let best = bake;
  let still = missing;
  if (missing.some((p) => p !== 'photo')) {
    const next = await bakeWorldForRoute(route, { mode: 'curated-offline', corridorM: bake.corridorM, downloads });
    const lacks = next.partial?.missing ?? [];
    if (lacks.every((p) => missing.includes(p)) && (lacks.length < missing.length || next.sizeBytes > bake.sizeBytes)) {
      best = next;
      still = lacks;
    }
  }
  const url = await downloads.photo;
  if (url && !best.terrain.satelliteDataUrl) best = withPhoto(best, url);
  if (url && !downloads.failed.has('photo')) {
    if (best.terrain.satelliteDataUrl !== url) best = withPhoto(best, url);
    still = still.filter((p) => p !== 'photo');
  }
  if (still.length === 0) {
    const { partial: _done, ...whole } = best;
    return whole;
  }
  const tries = (bake.partial?.tries ?? 0) + 1;
  const waitMs = tries < 2 ? 0 : Math.min(168 * HOUR_MS, HOUR_MS * 6 ** (tries - 2));
  return { ...best, partial: { missing: still, tries, retryAt: new Date(Date.now() + waitMs).toISOString() } };
}
