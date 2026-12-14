import { MPS_TO_KPH, MPS_TO_MPH } from '../engine/physics';
import { Route, Units } from '../types';

export function formatSpeed(mps: number, units: Units): string {
  const v = units === 'metric' ? mps * MPS_TO_KPH : mps * MPS_TO_MPH;
  return v.toFixed(1);
}

export function speedUnit(units: Units): string {
  return units === 'metric' ? 'km/h' : 'mph';
}

export function formatDistance(meters: number, units: Units, decimals = 2): string {
  const v = units === 'metric' ? meters / 1000 : meters / 1609.344;
  return v.toFixed(decimals);
}

export function distUnit(units: Units): string {
  return units === 'metric' ? 'km' : 'mi';
}

export function formatElevation(meters: number, units: Units): string {
  if (units === 'metric') return `${Math.round(meters)} m`;
  return `${Math.round(meters * 3.28084)} ft`;
}

export function formatDuration(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(rem)}` : `${pad(m)}:${pad(rem)}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function triggerBinaryDownload(bytes: Uint8Array, filename: string, mime = 'application/octet-stream'): void {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy.buffer], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export function triggerTextDownload(text: string, filename: string, mime = 'application/gpx+xml'): void {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

/**
 * Generates an SVG elevation sparkline for route cards and live ride HUD.
 */
export function buildElevationSparklineSvg(
  route: Route,
  riderProgress?: number,
  ghostProgress?: number | null
): string {
  const pts = route.points;
  if (pts.length < 2) return '';
  const w = 320;
  const h = 54;
  const padY = 6;

  let minE = Infinity;
  let maxE = -Infinity;
  for (const p of pts) {
    if (p.ele < minE) minE = p.ele;
    if (p.ele > maxE) maxE = p.ele;
  }
  const span = Math.max(8, maxE - minE);
  const stride = Math.max(1, Math.floor(pts.length / 80));

  const coords: Array<[number, number]> = [];
  for (let i = 0; i < pts.length; i += stride) {
    const p = pts[i];
    const x = (p.distM / Math.max(1, route.lengthM)) * w;
    const y = h - padY - ((p.ele - minE) / span) * (h - padY * 2);
    coords.push([x, y]);
  }
  const last = pts[pts.length - 1];
  coords.push([w, h - padY - ((last.ele - minE) / span) * (h - padY * 2)]);

  const linePath = coords
    .map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`)
    .join(' ');
  const areaPath = `${linePath} L${w},${h} L0,${h} Z`;

  let markers = '';
  if (ghostProgress != null && ghostProgress >= 0 && ghostProgress <= 1) {
    const gx = (ghostProgress * w).toFixed(1);
    const gi = Math.min(pts.length - 1, Math.floor(ghostProgress * (pts.length - 1)));
    const gy = (h - padY - ((pts[gi].ele - minE) / span) * (h - padY * 2)).toFixed(1);
    markers += `<circle cx="${gx}" cy="${gy}" r="3.5" fill="#38bdf8" stroke="#0f1419" stroke-width="1.5" />`;
  }
  if (riderProgress != null && riderProgress >= 0 && riderProgress <= 1) {
    const rx = (riderProgress * w).toFixed(1);
    const ri = Math.min(pts.length - 1, Math.floor(riderProgress * (pts.length - 1)));
    const ry = (h - padY - ((pts[ri].ele - minE) / span) * (h - padY * 2)).toFixed(1);
    markers += `<line x1="${rx}" y1="0" x2="${rx}" y2="${h}" stroke="rgba(232,140,48,0.45)" stroke-width="1" />`;
    markers += `<circle cx="${rx}" cy="${ry}" r="4.5" fill="#e88c30" stroke="#f4f1ea" stroke-width="1.5" />`;
  }

  return `<svg class="elevation-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">
    <path d="${areaPath}" fill="rgba(232, 140, 48, 0.16)" />
    <path d="${linePath}" fill="none" stroke="#e88c30" stroke-width="2" stroke-linejoin="round" />
    ${markers}
  </svg>`;
}
