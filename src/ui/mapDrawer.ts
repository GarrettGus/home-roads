import { Route } from '../types';
import { haversineM, processRawRoute, RawWaypoint } from '../engine/routeProcessor';

export interface MapRegionPreset {
  name: string;
  lat: number;
  lon: number;
  zoom: number;
  baseEle: number;
  theme: Route['theme'];
}

export interface NominatimResult {
  displayName: string;
  lat: number;
  lon: number;
}

export const MAP_REGIONS: MapRegionPreset[] = [
  { name: 'Saint Anthony / Minneapolis, MN', lat: 45.016, lon: -93.235, zoom: 13, baseEle: 260, theme: 'midwest' },
  { name: 'Boston / Charles River, MA', lat: 42.356, lon: -71.081, zoom: 14, baseEle: 8, theme: 'boston' },
  { name: 'Manasquan, NJ', lat: 40.118, lon: -74.042, zoom: 14, baseEle: 5, theme: 'coastal' },
  { name: 'Mt. Hood / Government Camp, OR', lat: 45.325, lon: -121.725, zoom: 13, baseEle: 1250, theme: 'alpine' },
];

export const MIN_MAP_ZOOM = 4;
export const MAX_MAP_ZOOM = 18;
export const TERRARIUM_SAMPLE_ZOOM = 12;

/**
 * Decodes AWS Terrain Tiles (Terrarium PNG) RGB pixel into elevation in meters:
 * elevation = (R * 256 + G + B / 256) - 32768
 */
export function decodeTerrariumRgb(r: number, g: number, b: number): number {
  return r * 256 + g + b / 256 - 32768;
}

/**
 * Maps geographic coordinates to AWS Terrarium tile coordinates and pixel index (0..255).
 */
export function latLonToTerrariumPixel(
  lat: number,
  lon: number,
  zoom = TERRARIUM_SAMPLE_ZOOM
): { tx: number; ty: number; px: number; py: number } {
  const n = 2 ** zoom;
  const clampedLat = Math.max(-85.0511, Math.min(85.0511, lat));
  const fx = ((lon + 180) / 360) * n;
  const latRad = (clampedLat * Math.PI) / 180;
  const fy = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
  const tx = Math.max(0, Math.min(n - 1, Math.floor(fx)));
  const ty = Math.max(0, Math.min(n - 1, Math.floor(fy)));
  const px = Math.max(0, Math.min(255, Math.floor((fx - tx) * 256)));
  const py = Math.max(0, Math.min(255, Math.floor((fy - ty) * 256)));
  return { tx, ty, px, py };
}

/**
 * Searches OpenStreetMap Nominatim for a city, park, or address to re-center the map drawer.
 */
export async function searchNominatimLocation(
  query: string,
  fetchImpl: typeof fetch = fetch
): Promise<NominatimResult[]> {
  const q = query.trim();
  if (!q) return [];
  const url = `https://nominatim.openstreetmap.org/search?format=json&limit=5&q=${encodeURIComponent(q)}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const resp = await fetchImpl(url, {
      headers: { Accept: 'application/json' },
      signal: ctrl.signal,
    });
    if (!resp.ok) throw new Error(`Location search failed (HTTP ${resp.status})`);
    const raw = (await resp.json()) as Array<{ display_name?: string; lat?: string; lon?: string }>;
    if (!Array.isArray(raw)) return [];
    return raw
      .map((item) => ({
        displayName: String(item.display_name || '').trim(),
        lat: Number(item.lat),
        lon: Number(item.lon),
      }))
      .filter((r) => r.displayName && Number.isFinite(r.lat) && Number.isFinite(r.lon));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Requests a cycling road-snapped polyline between two points from public OSRM.
 * Falls back cleanly to a straight two-point segment when offline or on any network error.
 */
export async function fetchOsrmRouteSegment(
  from: { lat: number; lon: number },
  to: { lat: number; lon: number },
  fallbackEle: number,
  fetchImpl: typeof fetch = fetch
): Promise<{ points: RawWaypoint[]; snapped: boolean }> {
  const straight: RawWaypoint[] = [{ lat: to.lat, lon: to.lon, ele: fallbackEle }];
  const url = `https://router.project-osrm.org/route/v1/cycling/${from.lon.toFixed(6)},${from.lat.toFixed(6)};${to.lon.toFixed(6)},${to.lat.toFixed(6)}?overview=full&geometries=geojson`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const resp = await fetchImpl(url, { signal: ctrl.signal });
    if (!resp.ok) return { points: straight, snapped: false };
    const body = (await resp.json()) as {
      code?: string;
      routes?: Array<{ geometry?: { coordinates?: Array<[number, number]> } }>;
    };
    const coords = body?.routes?.[0]?.geometry?.coordinates;
    if (!Array.isArray(coords) || coords.length < 2) {
      return { points: straight, snapped: false };
    }
    // Skip index 0 because `from` is already the tail of the previous segment.
    const snappedPts: RawWaypoint[] = coords.slice(1).map(([lon, lat]) => ({
      lat,
      lon,
      ele: fallbackEle,
    }));
    return snappedPts.length > 0 ? { points: snappedPts, snapped: true } : { points: straight, snapped: false };
  } catch {
    return { points: straight, snapped: false };
  } finally {
    clearTimeout(timer);
  }
}

async function defaultFetchTerrariumTile(z: number, x: number, y: number, fetchImpl: typeof fetch = fetch): Promise<Float32Array | null> {
  if (typeof document === 'undefined' || typeof createImageBitmap === 'undefined') return null;
  const url = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const resp = await fetchImpl(url, { mode: 'cors', signal: ctrl.signal });
    if (!resp.ok) return null;
    const blob = await resp.blob();
    const bitmap = await createImageBitmap(blob);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 256;
      canvas.height = 256;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(bitmap, 0, 0, 256, 256);
      const data = ctx.getImageData(0, 0, 256, 256).data;
      const out = new Float32Array(256 * 256);
      for (let i = 0; i < 256 * 256; i++) {
        out[i] = decodeTerrariumRgb(data[i * 4], data[i * 4 + 1], data[i * 4 + 2]);
      }
      return out;
    } finally {
      bitmap.close();
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Samples real AWS Terrarium elevation (meters) along drawn route points.
 * Falls back gracefully to `fallbackEle` (no synthetic sine wave) if offline or tiles fail.
 */
export async function sampleTerrariumElevations(
  points: RawWaypoint[],
  fallbackEle: number,
  deps?: {
    zoom?: number;
    fetchTile?: (z: number, tx: number, ty: number) => Promise<Float32Array | null>;
    fetchImpl?: typeof fetch;
  }
): Promise<{ points: RawWaypoint[]; sampledCount: number }> {
  if (points.length === 0) return { points: [], sampledCount: 0 };
  const zoom = deps?.zoom ?? TERRARIUM_SAMPLE_ZOOM;
  const fetchTile = deps?.fetchTile ?? ((z, tx, ty) => defaultFetchTerrariumTile(z, tx, ty, deps?.fetchImpl));

  const coords = points.map((pt) => latLonToTerrariumPixel(pt.lat, pt.lon, zoom));
  const uniqueTiles = new Map<string, { tx: number; ty: number }>();
  for (const c of coords) {
    const key = `${zoom}/${c.tx}/${c.ty}`;
    if (!uniqueTiles.has(key)) uniqueTiles.set(key, { tx: c.tx, ty: c.ty });
  }

  // Cap tile fetches for gigantic routes so we stay fast and polite.
  const tileEntries = [...uniqueTiles.entries()].slice(0, 24);
  const tiles = new Map<string, Float32Array>();
  await Promise.all(
    tileEntries.map(async ([key, { tx, ty }]) => {
      const grid = await fetchTile(zoom, tx, ty).catch(() => null);
      if (grid && grid.length >= 256 * 256) {
        tiles.set(key, grid);
      }
    })
  );

  let sampledCount = 0;
  let lastValidEle = fallbackEle;
  const out: RawWaypoint[] = points.map((pt, idx) => {
    const c = coords[idx];
    const grid = tiles.get(`${zoom}/${c.tx}/${c.ty}`);
    if (grid) {
      const ele = grid[c.py * 256 + c.px];
      if (Number.isFinite(ele) && ele > -500 && ele < 9000) {
        sampledCount++;
        lastValidEle = Number(ele.toFixed(1));
        return { ...pt, ele: lastValidEle };
      }
    }
    return { ...pt, ele: Number(lastValidEle.toFixed(1)) };
  });

  return { points: out, sampledCount };
}

interface DrawnAnchor {
  lat: number;
  lon: number;
  segment: RawWaypoint[];
  snapped: boolean;
}

export interface MapDrawerStats {
  anchorCount: number;
  pointCount: number;
  distM: number;
  zoom: number;
  snapping: boolean;
  lastSnapFallback: boolean;
}

/**
 * Interactive OpenStreetMap tile-backed canvas route drawer with pan/zoom controls,
 * Nominatim location search, optional OSRM road-snapping (with offline fallback),
 * and real AWS Terrarium elevation sampling.
 */
export class MapRouteDrawer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private region: MapRegionPreset;
  private centerLat: number;
  private centerLon: number;
  private zoom: number;
  private snapToRoads = true;
  private snappingInFlight = false;
  private lastSnapFallback = false;
  private anchors: DrawnAnchor[] = [];
  private tileCache = new Map<string, HTMLImageElement>();
  private onChange: (stats: MapDrawerStats) => void;

  // Pointer drag-to-pan state
  private dragging = false;
  private dragMoved = false;
  private dragStartX = 0;
  private dragStartY = 0;
  private dragStartWorldX = 0;
  private dragStartWorldY = 0;

  constructor(
    canvas: HTMLCanvasElement,
    region: MapRegionPreset,
    onChange: (stats: MapDrawerStats) => void
  ) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d')!;
    this.region = { ...region };
    this.centerLat = region.lat;
    this.centerLon = region.lon;
    this.zoom = region.zoom;
    this.onChange = onChange;

    this.bindPointerEvents();
    this.loadTilesAndDraw();
    this.emitChange();
  }

  private bindPointerEvents(): void {
    this.canvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      this.dragging = true;
      this.dragMoved = false;
      this.dragStartX = e.clientX;
      this.dragStartY = e.clientY;
      const w = this.latLonToWorldPx(this.centerLat, this.centerLon, this.zoom);
      this.dragStartWorldX = w.x;
      this.dragStartWorldY = w.y;
      try {
        this.canvas.setPointerCapture(e.pointerId);
      } catch {
        // ignore in synthetic environments
      }
    });

    this.canvas.addEventListener('pointermove', (e) => {
      if (!this.dragging) return;
      const dxCss = e.clientX - this.dragStartX;
      const dyCss = e.clientY - this.dragStartY;
      if (!this.dragMoved && Math.hypot(dxCss, dyCss) >= 6) {
        this.dragMoved = true;
        this.canvas.style.cursor = 'grabbing';
      }
      if (!this.dragMoved) return;

      const rect = this.canvas.getBoundingClientRect();
      const scaleX = this.canvas.width / Math.max(1, rect.width);
      const scaleY = this.canvas.height / Math.max(1, rect.height);
      const next = this.worldPxToLatLon(
        this.dragStartWorldX - dxCss * scaleX,
        this.dragStartWorldY - dyCss * scaleY,
        this.zoom
      );
      this.centerLat = Math.max(-85, Math.min(85, next.lat));
      this.centerLon = ((next.lon + 540) % 360) - 180;
      this.draw();
    });

    const finishDrag = (e: PointerEvent) => {
      if (!this.dragging) return;
      const wasDrag = this.dragMoved;
      this.dragging = false;
      this.dragMoved = false;
      this.canvas.style.cursor = '';
      try {
        this.canvas.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      if (wasDrag) {
        this.loadTilesAndDraw();
      } else {
        void this.handlePlaceWaypoint(e);
      }
    };

    this.canvas.addEventListener('pointerup', finishDrag);
    this.canvas.addEventListener('pointercancel', () => {
      this.dragging = false;
      this.dragMoved = false;
      this.canvas.style.cursor = '';
    });

    this.canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        if (e.deltaY < 0) this.zoomIn();
        else if (e.deltaY > 0) this.zoomOut();
      },
      { passive: false }
    );
  }

  public setRegion(region: MapRegionPreset): void {
    this.region = { ...region };
    this.centerLat = region.lat;
    this.centerLon = region.lon;
    this.zoom = region.zoom;
    this.anchors = [];
    this.lastSnapFallback = false;
    this.emitChange();
    this.loadTilesAndDraw();
  }

  public setCenter(lat: number, lon: number, zoom?: number, regionName?: string): void {
    this.centerLat = Math.max(-85, Math.min(85, lat));
    this.centerLon = ((lon + 540) % 360) - 180;
    if (zoom != null) {
      this.zoom = Math.max(MIN_MAP_ZOOM, Math.min(MAX_MAP_ZOOM, Math.round(zoom)));
    }
    if (regionName) {
      this.region = {
        ...this.region,
        name: regionName,
        lat: this.centerLat,
        lon: this.centerLon,
        zoom: this.zoom,
      };
    }
    this.emitChange();
    this.loadTilesAndDraw();
  }

  public panByPixels(dx: number, dy: number): void {
    const w = this.latLonToWorldPx(this.centerLat, this.centerLon, this.zoom);
    const next = this.worldPxToLatLon(w.x + dx, w.y + dy, this.zoom);
    this.centerLat = Math.max(-85, Math.min(85, next.lat));
    this.centerLon = ((next.lon + 540) % 360) - 180;
    this.loadTilesAndDraw();
  }

  public zoomIn(): void {
    if (this.zoom >= MAX_MAP_ZOOM) return;
    this.zoom++;
    this.emitChange();
    this.loadTilesAndDraw();
  }

  public zoomOut(): void {
    if (this.zoom <= MIN_MAP_ZOOM) return;
    this.zoom--;
    this.emitChange();
    this.loadTilesAndDraw();
  }

  public setSnapToRoads(enabled: boolean): void {
    this.snapToRoads = enabled;
    this.emitChange();
  }

  public getSnapToRoads(): boolean {
    return this.snapToRoads;
  }

  public getZoom(): number {
    return this.zoom;
  }

  public undo(): void {
    this.anchors.pop();
    this.lastSnapFallback = false;
    this.emitChange();
    this.draw();
  }

  public clear(): void {
    this.anchors = [];
    this.lastSnapFallback = false;
    this.emitChange();
    this.draw();
  }

  public getWaypoints(): RawWaypoint[] {
    const out: RawWaypoint[] = [];
    for (const a of this.anchors) {
      for (const pt of a.segment) out.push(pt);
    }
    return out;
  }

  public getTotalDistanceM(): number {
    const pts = this.getWaypoints();
    let d = 0;
    for (let i = 1; i < pts.length; i++) {
      d += haversineM(pts[i - 1].lat, pts[i - 1].lon, pts[i].lat, pts[i].lon);
    }
    return d;
  }

  public buildRoute(name: string, sampledPoints?: RawWaypoint[]): Route {
    const pts = sampledPoints ?? this.getWaypoints();
    if (pts.length < 2) {
      throw new Error('Click at least 2 points on the map to draw a route.');
    }
    return processRawRoute(pts, {
      id: `drawn-${Date.now()}`,
      name: name.trim() || `${this.region.name.split(',')[0]} Custom Route`,
      region: this.region.name,
      description: `Drawn on OpenStreetMap (${this.anchors.length} waypoints${this.snapToRoads ? ', OSRM road-snapped' : ''}, resampled to 10 m).`,
      source: 'drawn',
      theme: this.region.theme,
      finishLandmark: 'Custom Route Finish',
    });
  }

  /**
   * Samples real AWS Terrarium elevation along the drawn route before building the final 10 m Route.
   * Gracefully falls back to flat region base elevation when offline.
   */
  public async buildRouteAsync(name: string): Promise<{ route: Route; elevationSampled: boolean }> {
    const rawPts = this.getWaypoints();
    if (rawPts.length < 2) {
      throw new Error('Click at least 2 points on the map to draw a route.');
    }
    // Pre-densify long straight segments so elevation sampling captures hills between clicks too.
    const dense: RawWaypoint[] = [rawPts[0]];
    for (let i = 1; i < rawPts.length; i++) {
      const a = rawPts[i - 1];
      const b = rawPts[i];
      const segM = haversineM(a.lat, a.lon, b.lat, b.lon);
      const steps = Math.max(1, Math.min(80, Math.ceil(segM / 40)));
      for (let k = 1; k <= steps; k++) {
        const f = k / steps;
        dense.push({
          lat: a.lat + (b.lat - a.lat) * f,
          lon: a.lon + (b.lon - a.lon) * f,
          ele: this.region.baseEle,
        });
      }
    }
    const { points, sampledCount } = await sampleTerrariumElevations(dense, this.region.baseEle);
    const route = this.buildRoute(name, points);
    return { route, elevationSampled: sampledCount > 0 };
  }

  private emitChange(): void {
    const pts = this.getWaypoints();
    this.onChange({
      anchorCount: this.anchors.length,
      pointCount: pts.length,
      distM: this.getTotalDistanceM(),
      zoom: this.zoom,
      snapping: this.snappingInFlight,
      lastSnapFallback: this.lastSnapFallback,
    });
  }

  private latLonToWorldPx(lat: number, lon: number, zoom: number): { x: number; y: number } {
    const scale = 256 * 2 ** zoom;
    const x = ((lon + 180) / 360) * scale;
    const clampedLat = Math.max(-85.0511, Math.min(85.0511, lat));
    const sinLat = Math.sin((clampedLat * Math.PI) / 180);
    const y = (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * scale;
    return { x, y };
  }

  private worldPxToLatLon(wx: number, wy: number, zoom: number): { lat: number; lon: number } {
    const scale = 256 * 2 ** zoom;
    const lon = (wx / scale) * 360 - 180;
    const n = Math.PI - (2 * Math.PI * wy) / scale;
    const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
    return { lat, lon };
  }

  private async handlePlaceWaypoint(e: MouseEvent): Promise<void> {
    const rect = this.canvas.getBoundingClientRect();
    const cx = ((e.clientX - rect.left) / rect.width) * this.canvas.width;
    const cy = ((e.clientY - rect.top) / rect.height) * this.canvas.height;

    const centerWorld = this.latLonToWorldPx(this.centerLat, this.centerLon, this.zoom);
    const wx = centerWorld.x + (cx - this.canvas.width / 2);
    const wy = centerWorld.y + (cy - this.canvas.height / 2);
    const { lat, lon } = this.worldPxToLatLon(wx, wy, this.zoom);

    const prevAnchor = this.anchors[this.anchors.length - 1];
    const newAnchor: DrawnAnchor = {
      lat,
      lon,
      segment: [{ lat, lon, ele: this.region.baseEle }],
      snapped: false,
    };
    this.anchors.push(newAnchor);
    this.lastSnapFallback = false;
    this.emitChange();
    this.draw();

    if (prevAnchor && this.snapToRoads) {
      this.snappingInFlight = true;
      this.emitChange();
      try {
        const res = await fetchOsrmRouteSegment(prevAnchor, { lat, lon }, this.region.baseEle);
        // Only apply if this anchor wasn't undone or cleared while OSRM was in flight
        if (this.anchors.includes(newAnchor)) {
          newAnchor.segment = res.points;
          newAnchor.snapped = res.snapped;
          this.lastSnapFallback = !res.snapped;
        }
      } finally {
        this.snappingInFlight = false;
        this.emitChange();
        this.draw();
      }
    }
  }

  private loadTilesAndDraw(): void {
    this.draw();
    const z = this.zoom;
    const maxTile = 2 ** z - 1;
    const center = this.latLonToWorldPx(this.centerLat, this.centerLon, z);
    const minTx = Math.floor((center.x - this.canvas.width / 2) / 256);
    const maxTx = Math.floor((center.x + this.canvas.width / 2) / 256);
    const minTy = Math.max(0, Math.floor((center.y - this.canvas.height / 2) / 256));
    const maxTy = Math.min(maxTile, Math.floor((center.y + this.canvas.height / 2) / 256));

    for (let tx = minTx; tx <= maxTx; tx++) {
      const wrappedTx = ((tx % (maxTile + 1)) + (maxTile + 1)) % (maxTile + 1);
      for (let ty = minTy; ty <= maxTy; ty++) {
        const key = `${z}/${wrappedTx}/${ty}`;
        if (this.tileCache.has(key)) continue;
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => {
          this.tileCache.set(key, img);
          this.draw();
        };
        img.src = `https://tile.openstreetmap.org/${z}/${wrappedTx}/${ty}.png`;
      }
    }
  }

  public draw(): void {
    const ctx = this.ctx;
    const w = this.canvas.width;
    const h = this.canvas.height;
    ctx.clearRect(0, 0, w, h);

    // Offline topographic backdrop
    ctx.fillStyle = '#15222c';
    ctx.fillRect(0, 0, w, h);

    // Subtle coordinate grid while tiles load or offline
    ctx.strokeStyle = 'rgba(244,241,234,0.06)';
    ctx.lineWidth = 1;
    for (let x = 0; x < w; x += 64) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }
    for (let y = 0; y < h; y += 64) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    const z = this.zoom;
    const maxTile = 2 ** z - 1;
    const center = this.latLonToWorldPx(this.centerLat, this.centerLon, z);
    const minTx = Math.floor((center.x - w / 2) / 256);
    const maxTx = Math.floor((center.x + w / 2) / 256);
    const minTy = Math.max(0, Math.floor((center.y - h / 2) / 256));
    const maxTy = Math.min(maxTile, Math.floor((center.y + h / 2) / 256));

    for (let tx = minTx; tx <= maxTx; tx++) {
      const wrappedTx = ((tx % (maxTile + 1)) + (maxTile + 1)) % (maxTile + 1);
      for (let ty = minTy; ty <= maxTy; ty++) {
        const img = this.tileCache.get(`${z}/${wrappedTx}/${ty}`);
        if (img && img.complete && img.naturalWidth > 0) {
          const dx = tx * 256 - (center.x - w / 2);
          const dy = ty * 256 - (center.y - h / 2);
          ctx.save();
          ctx.filter = 'brightness(0.84) contrast(1.06)';
          ctx.drawImage(img, dx, dy, 256, 256);
          ctx.restore();
        }
      }
    }

    // Draw full polyline (including OSRM road-snapped vertices)
    const allPts = this.getWaypoints();
    if (allPts.length > 0) {
      ctx.beginPath();
      allPts.forEach((pt, idx) => {
        const wp = this.latLonToWorldPx(pt.lat, pt.lon, z);
        const sx = wp.x - (center.x - w / 2);
        const sy = wp.y - (center.y - h / 2);
        if (idx === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      });
      ctx.strokeStyle = '#e88c30';
      ctx.lineWidth = 4;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.stroke();

      // Draw clicked anchor waypoint markers
      this.anchors.forEach((anchor, idx) => {
        const wp = this.latLonToWorldPx(anchor.lat, anchor.lon, z);
        const sx = wp.x - (center.x - w / 2);
        const sy = wp.y - (center.y - h / 2);
        ctx.beginPath();
        ctx.arc(sx, sy, idx === 0 || idx === this.anchors.length - 1 ? 6 : 4.5, 0, Math.PI * 2);
        ctx.fillStyle = idx === 0 ? '#34a86e' : idx === this.anchors.length - 1 ? '#e88c30' : '#f4f1ea';
        ctx.fill();
        ctx.strokeStyle = '#0f1419';
        ctx.lineWidth = 2;
        ctx.stroke();
      });
    }

    // Hint & zoom badge
    ctx.fillStyle = 'rgba(15, 20, 25, 0.72)';
    ctx.fillRect(8, 8, 224, 20);
    ctx.fillStyle = '#d4dce3';
    ctx.font = '11px Plus Jakarta Sans, sans-serif';
    ctx.fillText(`Click to plot · Drag to pan · Zoom ${z}`, 14, 22);

    // Mandatory OSM tile attribution in map corner
    ctx.fillStyle = 'rgba(15, 20, 25, 0.72)';
    ctx.fillRect(w - 196, h - 22, 192, 18);
    ctx.fillStyle = '#d4dce3';
    ctx.font = '11px Plus Jakarta Sans, sans-serif';
    ctx.fillText('© OpenStreetMap contributors', w - 188, h - 9);
  }
}
