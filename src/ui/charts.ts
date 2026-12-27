import { PowerZoneBand, RideSample, Units, WorkoutStep } from '../types';
import { computePowerZoneBarPosition, DEFAULT_POWER_ZONES, getPowerZone } from '../engine/zones';
import { escapeHtml, formatDuration, formatElevation } from './format';

export interface LivePowerSparkPoint {
  t: number;
  power: number;
  targetW?: number | null;
}

function powerZoneBandsKey(bands: PowerZoneBand[]): string {
  return bands.map((b) => `${b.zone}:${b.color}`).join('|');
}

/**
 * Renders the Peloton-style 7-segment Power Zone bar with active segment glow,
 * smooth power marker, and optional workout target zone marker.
 */
export function buildPowerZoneBarHtml(
  powerW: number,
  ftpW: number,
  targetW: number | null = null,
  customBands?: PowerZoneBand[]
): string {
  const bands = customBands && customBands.length > 0 ? customBands : DEFAULT_POWER_ZONES;
  const pos = computePowerZoneBarPosition(powerW, ftpW, bands);
  const targetPos = targetW != null && targetW > 0 ? computePowerZoneBarPosition(targetW, ftpW, bands) : null;
  const bandsKey = powerZoneBandsKey(bands);

  const segments = bands
    .map((b, idx) => {
      const isActive = idx === pos.segmentIndex;
      const isTarget = targetPos != null && idx === targetPos.segmentIndex;
      return `
        <div class="pz-seg ${isActive ? 'active' : ''} ${isTarget ? 'target' : ''}" data-pz-idx="${idx}" style="--pz-color:${b.color};">
          <span class="pz-seg-lbl">Z${b.zone}</span>
        </div>
      `;
    })
    .join('');

  const pointerLeft = (pos.barFraction * 100).toFixed(1);
  const targetPointer =
    targetPos != null
      ? `<div class="pz-target-pin" style="left:${(targetPos.barFraction * 100).toFixed(1)}%;" title="Workout target ${Math.round(targetW!)} W"></div>`
      : '';

  return `
    <div class="pz-bar-wrap" data-pz-key="${escapeHtml(bandsKey)}">
      <div class="pz-bar-header">
        <span class="pz-active-tag" style="color:${pos.zone.color};">Z${pos.zone.zone} · ${pos.zone.name}</span>
        <span class="mono muted pz-bar-meta" style="font-size:11px;">${Math.round(powerW)} W (${Math.round((powerW / Math.max(50, ftpW)) * 100)}% FTP)${targetPos ? ` · Target Z${targetPos.zone.zone}` : ''}</span>
      </div>
      <div class="pz-bar-track">
        ${segments}
        ${targetPointer}
        <div class="pz-pointer" style="left:${pointerLeft}%;"></div>
      </div>
    </div>
  `;
}

/**
 * Updates an existing Power Zone bar element in place so CSS transitions on `.pz-pointer`
 * and `.pz-seg.active` glide smoothly instead of resetting on every HUD tick.
 * Rebuilds via `innerHTML` only on first render or if the zone band structure changed.
 */
export function updatePowerZoneBarElement(
  container: Element,
  powerW: number,
  ftpW: number,
  targetW: number | null = null,
  customBands?: PowerZoneBand[]
): void {
  const bands = customBands && customBands.length > 0 ? customBands : DEFAULT_POWER_ZONES;
  const bandsKey = powerZoneBandsKey(bands);
  const wrap = container.querySelector('.pz-bar-wrap');

  if (!wrap || wrap.getAttribute('data-pz-key') !== bandsKey) {
    container.innerHTML = buildPowerZoneBarHtml(powerW, ftpW, targetW, customBands);
    return;
  }

  const pos = computePowerZoneBarPosition(powerW, ftpW, bands);
  const targetPos = targetW != null && targetW > 0 ? computePowerZoneBarPosition(targetW, ftpW, bands) : null;

  const activeTag = wrap.querySelector('.pz-active-tag') as HTMLElement | null;
  if (activeTag) {
    activeTag.textContent = `Z${pos.zone.zone} · ${pos.zone.name}`;
    activeTag.style.color = pos.zone.color;
  }

  const metaEl = wrap.querySelector('.pz-bar-meta');
  if (metaEl) {
    metaEl.textContent = `${Math.round(powerW)} W (${Math.round((powerW / Math.max(50, ftpW)) * 100)}% FTP)${targetPos ? ` · Target Z${targetPos.zone.zone}` : ''}`;
  }

  const segEls = wrap.querySelectorAll('.pz-seg');
  segEls.forEach((seg, idx) => {
    seg.classList.toggle('active', idx === pos.segmentIndex);
    seg.classList.toggle('target', targetPos != null && idx === targetPos.segmentIndex);
  });

  const track = wrap.querySelector('.pz-bar-track');
  const pointer = wrap.querySelector('.pz-pointer') as HTMLElement | null;
  if (pointer) {
    pointer.style.left = `${(pos.barFraction * 100).toFixed(1)}%`;
  }

  const existingPin = wrap.querySelector('.pz-target-pin') as HTMLElement | null;
  if (targetPos != null) {
    const leftStr = `${(targetPos.barFraction * 100).toFixed(1)}%`;
    const titleStr = `Workout target ${Math.round(targetW!)} W`;
    if (existingPin) {
      existingPin.style.left = leftStr;
      existingPin.title = titleStr;
    } else if (track && typeof document !== 'undefined') {
      const pin = document.createElement('div');
      pin.className = 'pz-target-pin';
      pin.style.left = leftStr;
      pin.title = titleStr;
      track.insertBefore(pin, pointer);
    }
  } else if (existingPin) {
    existingPin.remove();
  }
}

/**
 * Renders a scrolling 2-minute live power & optional workout target sparkline SVG.
 */
export function buildLivePowerSparklineSvg(
  points: LivePowerSparkPoint[],
  ftpW: number,
  windowSec = 120
): string {
  const w = 320;
  const h = 58;
  const padT = 6;
  const padB = 6;
  const plotH = h - padT - padB;

  const latestT = points.length > 0 ? points[points.length - 1].t : 0;
  const minT = Math.max(0, latestT - windowSec);
  const spanT = Math.max(10, latestT - minT);

  let maxW = Math.max(ftpW * 1.25, 220);
  for (const pt of points) {
    if (pt.power > maxW) maxW = pt.power * 1.1;
    if (pt.targetW && pt.targetW > maxW) maxW = pt.targetW * 1.1;
  }

  const xOf = (t: number) => ((t - minT) / spanT) * w;
  const yOf = (watts: number) => h - padB - (Math.max(0, watts) / maxW) * plotH;

  // FTP reference line
  const ftpY = yOf(ftpW).toFixed(1);

  if (points.length < 2) {
    return `<svg class="power-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">
      <line x1="0" y1="${ftpY}" x2="${w}" y2="${ftpY}" stroke="rgba(232,140,48,0.3)" stroke-dasharray="4 3" stroke-width="1" />
      <text x="6" y="${Math.max(11, Number(ftpY) - 3)}" fill="rgba(244,241,234,0.45)" font-size="9" font-family="monospace">FTP ${ftpW}W</text>
    </svg>`;
  }

  const coords = points.map((pt) => [xOf(pt.t), yOf(pt.power)] as const);
  const linePath = coords
    .map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`)
    .join(' ');
  const areaPath = `${linePath} L${coords[coords.length - 1][0].toFixed(1)},${h} L${coords[0][0].toFixed(1)},${h} Z`;

  // Target wattage dashed path when workout steps are present
  const targetCoords = points
    .filter((pt) => pt.targetW != null && pt.targetW > 0)
    .map((pt) => [xOf(pt.t), yOf(pt.targetW!)] as const);
  const targetPath =
    targetCoords.length >= 2
      ? `<path d="${targetCoords
          .map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`)
          .join(' ')}" fill="none" stroke="#34a86e" stroke-width="1.8" stroke-dasharray="5 3" />`
      : '';

  const last = coords[coords.length - 1];

  return `<svg class="power-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">
    <line x1="0" y1="${ftpY}" x2="${w}" y2="${ftpY}" stroke="rgba(232,140,48,0.28)" stroke-dasharray="4 3" stroke-width="1" />
    <path d="${areaPath}" fill="rgba(232,140,48,0.16)" />
    ${targetPath}
    <path d="${linePath}" fill="none" stroke="#e88c30" stroke-width="2" stroke-linejoin="round" />
    <circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="3.5" fill="#f4f1ea" stroke="#e88c30" stroke-width="1.8" />
  </svg>`;
}

/** Downsamples a 1 Hz sample array cleanly to at most `maxPts` points for crisp SVG rendering. */
function downsample<T>(items: T[], maxPts = 280): T[] {
  if (items.length <= maxPts) return items;
  const stride = items.length / maxPts;
  const out: T[] = [];
  for (let i = 0; i < maxPts - 1; i++) {
    out.push(items[Math.floor(i * stride)]);
  }
  out.push(items[items.length - 1]);
  return out;
}

/**
 * Post-ride Power telemetry graph with translucent 7-zone background shading and NP reference line.
 */
export function buildPowerTelemetrySvg(
  samples: RideSample[],
  ftpW: number,
  normalizedPowerW: number,
  customBands?: PowerZoneBand[]
): string {
  const w = 760;
  const h = 190;
  const padL = 44;
  const padR = 14;
  const padT = 12;
  const padB = 24;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  if (samples.length < 2) {
    return `<div class="muted" style="padding:18px;text-align:center;">Not enough telemetry samples to plot power graph.</div>`;
  }

  const pts = downsample(samples, 320);
  const bands = customBands && customBands.length > 0 ? customBands : DEFAULT_POWER_ZONES;
  const maxSampleW = Math.max(...pts.map((s) => s.power), 100);
  const maxW = Math.ceil(Math.max(maxSampleW * 1.08, ftpW * 1.15) / 25) * 25;
  const t0 = pts[0].t;
  const tSpan = Math.max(1, pts[pts.length - 1].t - t0);

  const xOf = (t: number) => padL + ((t - t0) / tSpan) * plotW;
  const yOf = (watts: number) => padT + plotH - (Math.max(0, Math.min(maxW, watts)) / maxW) * plotH;

  // Power zone horizontal bands
  const zoneRects = bands
    .map((b, i) => {
      const loPct = i === 0 ? 0 : bands[i - 1].maxPct;
      const hiPct = i === bands.length - 1 ? (maxW / Math.max(50, ftpW)) * 100 : b.maxPct;
      const loW = (loPct / 100) * ftpW;
      const hiW = Math.min(maxW, (hiPct / 100) * ftpW);
      if (loW >= maxW || hiW <= loW) return '';
      const yTop = yOf(hiW);
      const yBot = yOf(loW);
      const rectH = Math.max(0, yBot - yTop);
      return `
        <rect x="${padL}" y="${yTop.toFixed(1)}" width="${plotW}" height="${rectH.toFixed(1)}" fill="${b.color}" fill-opacity="0.13" />
        ${rectH > 12 ? `<text x="${w - padR - 4}" y="${(yTop + 11).toFixed(1)}" text-anchor="end" fill="${b.color}" fill-opacity="0.8" font-size="9" font-family="monospace">Z${b.zone}</text>` : ''}
      `;
    })
    .join('');

  // Y-axis grid ticks
  const yTicks = [0, 0.25, 0.5, 0.75, 1]
    .map((f) => {
      const val = Math.round(maxW * f);
      const y = yOf(val).toFixed(1);
      return `
        <line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="rgba(244,241,234,0.08)" stroke-width="1" />
        <text x="${padL - 6}" y="${Number(y) + 3}" text-anchor="end" fill="#98a6b3" font-size="10" font-family="monospace">${val}</text>
      `;
    })
    .join('');

  // X-axis time ticks
  const xTicks = [0, 0.25, 0.5, 0.75, 1]
    .map((f) => {
      const tVal = Math.round(t0 + tSpan * f);
      const x = (padL + plotW * f).toFixed(1);
      return `<text x="${x}" y="${h - 6}" text-anchor="${f === 0 ? 'start' : f === 1 ? 'end' : 'middle'}" fill="#98a6b3" font-size="10" font-family="monospace">${formatDuration(tVal)}</text>`;
    })
    .join('');

  const linePath = pts
    .map((s, i) => `${i === 0 ? 'M' : 'L'}${xOf(s.t).toFixed(1)},${yOf(s.power).toFixed(1)}`)
    .join(' ');
  const npY = yOf(normalizedPowerW).toFixed(1);

  return `<svg class="telemetry-svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="Power graph with Power Zone shading">
    ${zoneRects}
    ${yTicks}
    ${xTicks}
    <line x1="${padL}" y1="${npY}" x2="${w - padR}" y2="${npY}" stroke="#f4f1ea" stroke-opacity="0.65" stroke-dasharray="5 4" stroke-width="1.2" />
    <text x="${padL + 6}" y="${Math.max(padT + 10, Number(npY) - 4)}" fill="#f4f1ea" fill-opacity="0.85" font-size="10" font-family="monospace">NP ${normalizedPowerW} W</text>
    <path d="${linePath}" fill="none" stroke="#e88c30" stroke-width="1.8" stroke-linejoin="round" />
  </svg>`;
}

/**
 * Reusable single-series post-ride telemetry SVG graph (Cadence, Resistance, HR, Elevation).
 */
export function buildMetricTelemetrySvg(
  samples: RideSample[],
  opts: {
    label: string;
    unit: string;
    color: string;
    fillArea?: boolean;
    getValue: (s: RideSample) => number | null;
    formatTick?: (v: number) => string;
  }
): string {
  const valid = samples.filter((s) => {
    const v = opts.getValue(s);
    return v != null && Number.isFinite(v);
  });
  if (valid.length < 2) {
    return `<div class="muted" style="padding:12px 0;font-size:12px;">No ${opts.label.toLowerCase()} data recorded for this ride.</div>`;
  }

  const pts = downsample(valid, 280);
  const vals = pts.map((s) => opts.getValue(s)!);
  const rawMin = Math.min(...vals);
  const rawMax = Math.max(...vals);
  const padVal = Math.max(2, (rawMax - rawMin) * 0.12);
  const minV = opts.fillArea ? rawMin - padVal * 0.5 : Math.max(0, rawMin - padVal);
  const maxV = rawMax + padVal;
  const spanV = Math.max(1, maxV - minV);
  const avgV = vals.reduce((a, b) => a + b, 0) / vals.length;

  const w = 760;
  const h = 122;
  const padL = 44;
  const padR = 14;
  const padT = 10;
  const padB = 22;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const t0 = pts[0].t;
  const tSpan = Math.max(1, pts[pts.length - 1].t - t0);

  const xOf = (t: number) => padL + ((t - t0) / tSpan) * plotW;
  const yOf = (v: number) => padT + plotH - ((v - minV) / spanV) * plotH;

  const fmt = opts.formatTick ?? ((v: number) => String(Math.round(v)));
  const yTicks = [0, 0.5, 1]
    .map((f) => {
      const v = minV + spanV * f;
      const y = yOf(v).toFixed(1);
      return `
        <line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="rgba(244,241,234,0.08)" stroke-width="1" />
        <text x="${padL - 6}" y="${Number(y) + 3}" text-anchor="end" fill="#98a6b3" font-size="10" font-family="monospace">${fmt(v)}</text>
      `;
    })
    .join('');

  const xTicks = [0, 0.5, 1]
    .map((f) => {
      const tVal = Math.round(t0 + tSpan * f);
      const x = (padL + plotW * f).toFixed(1);
      return `<text x="${x}" y="${h - 5}" text-anchor="${f === 0 ? 'start' : f === 1 ? 'end' : 'middle'}" fill="#98a6b3" font-size="10" font-family="monospace">${formatDuration(tVal)}</text>`;
    })
    .join('');

  const linePath = pts
    .map((s, i) => `${i === 0 ? 'M' : 'L'}${xOf(s.t).toFixed(1)},${yOf(opts.getValue(s)!).toFixed(1)}`)
    .join(' ');
  const areaPath = opts.fillArea
    ? `<path d="${linePath} L${xOf(pts[pts.length - 1].t).toFixed(1)},${(padT + plotH).toFixed(1)} L${xOf(pts[0].t).toFixed(1)},${(padT + plotH).toFixed(1)} Z" fill="${opts.color}" fill-opacity="0.18" />`
    : '';
  const avgY = yOf(avgV).toFixed(1);

  return `<svg class="telemetry-svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="${opts.label} telemetry graph">
    ${yTicks}
    ${xTicks}
    ${areaPath}
    <line x1="${padL}" y1="${avgY}" x2="${w - padR}" y2="${avgY}" stroke="${opts.color}" stroke-opacity="0.45" stroke-dasharray="4 3" stroke-width="1" />
    <path d="${linePath}" fill="none" stroke="${opts.color}" stroke-width="1.8" stroke-linejoin="round" />
    <text x="${w - padR - 4}" y="${padT + 10}" text-anchor="end" fill="#98a6b3" font-size="10" font-family="monospace">avg ${fmt(avgV)} ${opts.unit} · max ${fmt(rawMax)} ${opts.unit}</text>
  </svg>`;
}

/**
 * Convenience helper for elevation chart using profile units.
 */
export function buildElevationTelemetrySvg(samples: RideSample[], units: Units): string {
  return buildMetricTelemetrySvg(samples, {
    label: 'Elevation',
    unit: units === 'metric' ? 'm' : 'ft',
    color: '#34a86e',
    fillArea: true,
    getValue: (s) => (units === 'metric' ? s.elevationM : s.elevationM * 3.28084),
    formatTick: (v) => `${Math.round(v)}`,
  });
}

export function formatElevationRange(samples: RideSample[], units: Units): string {
  if (samples.length === 0) return '—';
  let minE = Infinity;
  let maxE = -Infinity;
  for (const s of samples) {
    if (s.elevationM < minE) minE = s.elevationM;
    if (s.elevationM > maxE) maxE = s.elevationM;
  }
  return `${formatElevation(minE, units)} – ${formatElevation(maxE, units)}`;
}

/**
 * Renders a clean 7-zone color-coded SVG interval profile thumbnail for workout cards
 * and the visual workout builder preview.
 */
export function buildWorkoutProfileSvg(
  steps: WorkoutStep[],
  ftpW = 200,
  customBands?: PowerZoneBand[]
): string {
  const w = 280;
  const h = 54;
  const padT = 6;
  const padB = 4;
  const plotH = h - padT - padB;

  if (!steps || steps.length === 0) {
    return `<svg class="workout-profile-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="Open free ride profile">
      <line x1="0" y1="${(h * 0.58).toFixed(1)}" x2="${w}" y2="${(h * 0.58).toFixed(1)}" stroke="rgba(56,189,248,0.45)" stroke-width="2" stroke-dasharray="6 4" />
      <text x="${w / 2}" y="${(h * 0.44).toFixed(1)}" text-anchor="middle" fill="#98a6b3" font-size="10" font-family="monospace">Open Pace · Terrain Driven</text>
    </svg>`;
  }

  const totalSec = steps.reduce((s, st) => s + Math.max(1, st.durationSec), 0);
  const peakPct = Math.max(1.25, ...steps.map((st) => st.targetFtpPct));
  const maxPct = Math.min(2.6, peakPct * 1.08);
  const ftpY = (padT + plotH - (1.0 / maxPct) * plotH).toFixed(1);

  let cursor = 0;
  const gap = steps.length > 24 ? 0.4 : 1.0;
  const rects = steps
    .map((st) => {
      const dur = Math.max(1, st.durationSec);
      const x = (cursor / totalSec) * w;
      const bw = Math.max(1.2, (dur / totalSec) * w - gap);
      cursor += dur;
      const frac = Math.max(0.08, Math.min(1, st.targetFtpPct / maxPct));
      const bh = Math.max(4, frac * plotH);
      const y = padT + plotH - bh;
      const zone = getPowerZone(st.targetFtpPct * ftpW, ftpW, customBands);
      return `<rect x="${x.toFixed(2)}" y="${y.toFixed(1)}" width="${bw.toFixed(2)}" height="${bh.toFixed(1)}" rx="1.5" fill="${zone.color}" fill-opacity="0.9"><title>${escapeHtml(st.label)}: ${Math.round(st.targetFtpPct * 100)}% FTP (${formatDuration(st.durationSec)})</title></rect>`;
    })
    .join('');

  return `<svg class="workout-profile-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="Structured workout power profile">
    <line x1="0" y1="${ftpY}" x2="${w}" y2="${ftpY}" stroke="rgba(244,241,234,0.22)" stroke-dasharray="4 3" stroke-width="1" />
    ${rects}
  </svg>`;
}
