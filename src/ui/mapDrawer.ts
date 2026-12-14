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

export const MAP_REGIONS: MapRegionPreset[] = [
  { name: 'Saint Anthony / Minneapolis, MN', lat: 45.016, lon: -93.235, zoom: 13, baseEle: 260, theme: 'midwest' },
  { name: 'Boston / Charles River, MA', lat: 42.356, lon: -71.081, zoom: 14, baseEle: 8, theme: 'boston' },
  { name: 'Manasquan, NJ', lat: 40.118, lon: -74.042, zoom: 14, baseEle: 5, theme: 'coastal' },
  { name: 'Mt. Hood / Government Camp, OR', lat: 45.325, lon: -121.725, zoom: 13, baseEle: 1250, theme: 'alpine' },
];

/**
 * Lightweight interactive OpenStreetMap tile-backed canvas route drawer.
 * Lets the user click points on a real OSM slippy map (or offline graticule fallback),
 * preview total distance, and save a resampled 10 m Home Roads Route.
 */
export class MapRouteDrawer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private region: MapRegionPreset;
  private waypoints: RawWaypoint[] = [];
  private tileCache = new Map<string, HTMLImageElement>();
  private onChange: (count: number, distM: number) => void;

  constructor(
    canvas: HTMLCanvasElement,
    region: MapRegionPreset,
    onChange: (count: number, distM: number) => void
  ) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d')!;
    this.region = region;
    this.onChange = onChange;

    this.canvas.addEventListener('click', (e) => this.handleClick(e));
    this.loadTilesAndDraw();
  }

  public setRegion(region: MapRegionPreset): void {
    this.region = region;
    this.waypoints = [];
    this.onChange(0, 0);
    this.loadTilesAndDraw();
  }

  public undo(): void {
    this.waypoints.pop();
    this.onChange(this.waypoints.length, this.getTotalDistanceM());
    this.draw();
  }

  public clear(): void {
    this.waypoints = [];
    this.onChange(0, 0);
    this.draw();
  }

  public getWaypoints(): RawWaypoint[] {
    return [...this.waypoints];
  }

  public getTotalDistanceM(): number {
    let d = 0;
    for (let i = 1; i < this.waypoints.length; i++) {
      d += haversineM(
        this.waypoints[i - 1].lat,
        this.waypoints[i - 1].lon,
        this.waypoints[i].lat,
        this.waypoints[i].lon
      );
    }
    return d;
  }

  public buildRoute(name: string): Route {
    if (this.waypoints.length < 2) {
      throw new Error('Click at least 2 points on the map to draw a route.');
    }
    return processRawRoute(this.waypoints, {
      id: `drawn-${Date.now()}`,
      name: name.trim() || `${this.region.name.split(',')[0]} Custom Route`,
      region: this.region.name,
      description: `Drawn on OpenStreetMap (${this.waypoints.length} waypoints, resampled to 10 m).`,
      source: 'drawn',
      theme: this.region.theme,
      finishLandmark: 'Custom Route Finish',
    });
  }

  private latLonToWorldPx(lat: number, lon: number, zoom: number): { x: number; y: number } {
    const scale = 256 * 2 ** zoom;
    const x = ((lon + 180) / 360) * scale;
    const sinLat = Math.sin((lat * Math.PI) / 180);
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

  private handleClick(e: MouseEvent): void {
    const rect = this.canvas.getBoundingClientRect();
    const cx = ((e.clientX - rect.left) / rect.width) * this.canvas.width;
    const cy = ((e.clientY - rect.top) / rect.height) * this.canvas.height;

    const centerWorld = this.latLonToWorldPx(this.region.lat, this.region.lon, this.region.zoom);
    const wx = centerWorld.x + (cx - this.canvas.width / 2);
    const wy = centerWorld.y + (cy - this.canvas.height / 2);
    const { lat, lon } = this.worldPxToLatLon(wx, wy, this.region.zoom);

    // Subtle elevation estimate based on region + distance
    const idx = this.waypoints.length;
    const ele = this.region.baseEle + Math.sin(idx * 0.9) * (this.region.theme === 'alpine' ? 35 : 6);
    this.waypoints.push({ lat, lon, ele });
    this.onChange(this.waypoints.length, this.getTotalDistanceM());
    this.draw();
  }

  private loadTilesAndDraw(): void {
    this.draw();
    const z = this.region.zoom;
    const center = this.latLonToWorldPx(this.region.lat, this.region.lon, z);
    const minTx = Math.floor((center.x - this.canvas.width / 2) / 256);
    const maxTx = Math.floor((center.x + this.canvas.width / 2) / 256);
    const minTy = Math.floor((center.y - this.canvas.height / 2) / 256);
    const maxTy = Math.floor((center.y + this.canvas.height / 2) / 256);

    for (let tx = minTx; tx <= maxTx; tx++) {
      for (let ty = minTy; ty <= maxTy; ty++) {
        const key = `${z}/${tx}/${ty}`;
        if (this.tileCache.has(key)) continue;
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => {
          this.tileCache.set(key, img);
          this.draw();
        };
        img.src = `https://tile.openstreetmap.org/${z}/${tx}/${ty}.png`;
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

    // Subtle coordinate lines if tiles are still loading or offline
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

    const z = this.region.zoom;
    const center = this.latLonToWorldPx(this.region.lat, this.region.lon, z);
    const minTx = Math.floor((center.x - w / 2) / 256);
    const maxTx = Math.floor((center.x + w / 2) / 256);
    const minTy = Math.floor((center.y - h / 2) / 256);
    const maxTy = Math.floor((center.y + h / 2) / 256);

    for (let tx = minTx; tx <= maxTx; tx++) {
      for (let ty = minTy; ty <= maxTy; ty++) {
        const img = this.tileCache.get(`${z}/${tx}/${ty}`);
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

    // Draw polyline
    if (this.waypoints.length > 0) {
      ctx.beginPath();
      this.waypoints.forEach((pt, idx) => {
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

      // Draw waypoint dots
      this.waypoints.forEach((pt, idx) => {
        const wp = this.latLonToWorldPx(pt.lat, pt.lon, z);
        const sx = wp.x - (center.x - w / 2);
        const sy = wp.y - (center.y - h / 2);
        ctx.beginPath();
        ctx.arc(sx, sy, idx === 0 || idx === this.waypoints.length - 1 ? 6 : 4, 0, Math.PI * 2);
        ctx.fillStyle = idx === 0 ? '#34a86e' : idx === this.waypoints.length - 1 ? '#e88c30' : '#f4f1ea';
        ctx.fill();
        ctx.strokeStyle = '#0f1419';
        ctx.lineWidth = 2;
        ctx.stroke();
      });
    }

    // Mandatory OSM tile attribution in map corner
    ctx.fillStyle = 'rgba(15, 20, 25, 0.72)';
    ctx.fillRect(w - 196, h - 22, 192, 18);
    ctx.fillStyle = '#d4dce3';
    ctx.font = '11px Plus Jakarta Sans, sans-serif';
    ctx.fillText('© OpenStreetMap contributors', w - 188, h - 9);
  }
}
