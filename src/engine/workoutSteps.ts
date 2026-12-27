import { PowerZoneBand, Workout, WorkoutCategory, WorkoutStep } from '../types';
import { getPowerZone } from './zones';

export const WORKOUT_BIAS_MIN_PCT = 70;
export const WORKOUT_BIAS_MAX_PCT = 130;
export const WORKOUT_BIAS_STEP_PCT = 5;

export function clampWorkoutBiasPct(biasPct: number): number {
  if (!Number.isFinite(biasPct)) return 100;
  return Math.max(WORKOUT_BIAS_MIN_PCT, Math.min(WORKOUT_BIAS_MAX_PCT, Math.round(biasPct)));
}

export function adjustWorkoutBiasPct(currentPct: number, deltaPct: number): number {
  return clampWorkoutBiasPct(clampWorkoutBiasPct(currentPct) + deltaPct);
}

export function getEffectiveStepFtpPct(step: Pick<WorkoutStep, 'targetFtpPct'>, biasPct = 100): number {
  const scale = clampWorkoutBiasPct(biasPct) / 100;
  return step.targetFtpPct * scale;
}

export function getEffectiveStepTargetWatts(
  step: Pick<WorkoutStep, 'targetFtpPct'>,
  ftpW: number,
  biasPct = 100
): number {
  const safeFtp = Math.max(50, ftpW);
  return Math.max(10, Math.round(safeFtp * getEffectiveStepFtpPct(step, biasPct)));
}

export function formatStepDurationCompact(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (h > 0) return `${h}:${pad(m)}:${pad(rem)}`;
  return `${m}:${pad(rem)}`;
}

/**
 * Formats the "Up Next" step preview string shown on the live workout HUD bar.
 * Returns "Final interval" when on the last step.
 */
export function formatUpNextStepPreview(
  nextStep: WorkoutStep | null,
  ftpW: number,
  customBands?: PowerZoneBand[],
  biasPct = 100,
  currentClassTitle?: string
): string {
  if (!nextStep) return 'Final interval';
  const targetW = getEffectiveStepTargetWatts(nextStep, ftpW, biasPct);
  const zone = getPowerZone(targetW, ftpW, customBands);
  const dur = formatStepDurationCompact(nextStep.durationSec);
  const label = nextStep.label.trim();
  const hasZonePrefix = /\bZ[1-7]\b/i.test(label);
  const isWarmCool = /\b(warm[\s-]?up|cool[\s-]?down|recovery|spin)\b/i.test(label);
  const stepText = hasZonePrefix || isWarmCool ? label : `Z${zone.zone} ${label}`;
  if (nextStep.classTitle && nextStep.classTitle !== currentClassTitle) {
    return `Next class: ${nextStep.classTitle} · ${stepText} · ${dur}`;
  }
  return `Next: ${stepText} · ${dur}`;
}

export interface ActiveWorkoutStepInfo {
  step: WorkoutStep;
  stepIdx: number;
  nextStep: WorkoutStep | null;
  stepStartSec: number;
  stepElapsedSec: number;
  remainingSec: number;
  totalSec: number;
  workoutElapsedSec: number;
}

/**
 * Resolves the active step, upcoming step, and step timing for a workout at `workoutElapsedSec`.
 */
export function getWorkoutStepAtElapsed(
  steps: WorkoutStep[],
  workoutElapsedSec: number
): ActiveWorkoutStepInfo | null {
  if (!steps || steps.length === 0) return null;
  const clamped = Math.max(0, workoutElapsedSec);
  const totalSec = steps.reduce((s, st) => s + Math.max(0, st.durationSec), 0);
  let accum = 0;
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    const dur = Math.max(0, st.durationSec);
    if (clamped < accum + dur) {
      return {
        step: st,
        stepIdx: i,
        nextStep: i + 1 < steps.length ? steps[i + 1] : null,
        stepStartSec: accum,
        stepElapsedSec: clamped - accum,
        remainingSec: Math.ceil(accum + dur - clamped),
        totalSec,
        workoutElapsedSec: clamped,
      };
    }
    accum += dur;
  }
  return null;
}

/**
 * Computes the new `workoutOffsetSec` needed to jump cleanly to the previous or next step
 * without altering the ride's true `elapsedActiveSec`.
 */
export function computeWorkoutStepJumpOffset(
  steps: WorkoutStep[],
  elapsedActiveSec: number,
  currentOffsetSec: number,
  direction: 'prev' | 'next'
): { offsetSec: number; targetStepIdx: number } | null {
  if (!steps || steps.length === 0) return null;
  const starts: number[] = [];
  let accum = 0;
  for (const st of steps) {
    starts.push(accum);
    accum += Math.max(0, st.durationSec);
  }
  const currentWorkoutSec = Math.max(0, elapsedActiveSec + currentOffsetSec);
  const active = getWorkoutStepAtElapsed(steps, currentWorkoutSec);

  let targetIdx: number;
  if (direction === 'next') {
    if (!active) return null;
    if (active.stepIdx >= steps.length - 1) return null;
    targetIdx = active.stepIdx + 1;
  } else {
    if (!active) {
      // Past the end of the workout -> jump back to the last step
      targetIdx = steps.length - 1;
    } else if (active.stepIdx > 0) {
      targetIdx = active.stepIdx - 1;
    } else {
      // On step 0: restart step 0
      targetIdx = 0;
    }
  }

  return {
    offsetSec: starts[targetIdx] - elapsedActiveSec,
    targetStepIdx: targetIdx,
  };
}

/**
 * Flattens an ordered queue of workouts (e.g., Warmup -> Main -> Cooldown) into
 * a single continuous stacked Workout while annotating each step with its source class.
 */
export function buildStackedWorkout(workouts: Workout[]): Workout {
  const valid = workouts.filter((w) => w && Array.isArray(w.steps) && w.steps.length > 0);
  if (valid.length === 0) {
    throw new Error('Add at least one structured workout to start a stack.');
  }
  if (valid.length === 1) {
    const only = valid[0];
    return {
      ...only,
      steps: only.steps.map((st) => ({
        ...st,
        classTitle: only.name,
        classIndex: 0,
        classTotal: 1,
      })),
    };
  }

  const totalClasses = valid.length;
  const flattened: WorkoutStep[] = [];
  for (let ci = 0; ci < valid.length; ci++) {
    const wk = valid[ci];
    for (const st of wk.steps) {
      flattened.push({
        ...st,
        classTitle: wk.name,
        classIndex: ci,
        classTotal: totalClasses,
      });
    }
  }

  const totalMin = Math.round(flattened.reduce((s, st) => s + st.durationSec, 0) / 60);
  const joinedNames = valid.map((w) => w.name).join(' → ');
  return {
    id: `stack-${valid.map((w) => w.id).join('__')}`,
    name: `Stack (${totalMin}m): ${joinedNames}`,
    description: `${totalClasses} stacked classes: ${joinedNames}`,
    category: 'custom',
    steps: flattened,
  };
}

/** Extracts ordered unique class names from a workout's steps if stacked. */
export function getStackedClassNames(steps: WorkoutStep[] | undefined): string[] {
  if (!steps || steps.length === 0) return [];
  const names: string[] = [];
  for (const st of steps) {
    if (st.classTitle && names[names.length - 1] !== st.classTitle) {
      names.push(st.classTitle);
    }
  }
  return names.length > 1 ? names : [];
}

export const WORKOUT_CATEGORY_LABELS: Record<WorkoutCategory, string> = {
  free: 'Free Ride',
  pze: 'Power Zone Endurance',
  pz: 'Power Zone',
  'pz-max': 'PZ Max',
  hiit: 'Tabata / HIIT',
  climb: 'Climb',
  'low-impact': 'Low Impact',
  'warmup-cooldown': 'Warmup / Cooldown',
  endurance: 'Endurance',
  intervals: 'Intervals',
  'ftp-test': 'FTP Test',
  kid: 'Kid Ride',
  custom: 'Custom',
};

export type WorkoutDurationFilter = 'all' | '15' | '20' | '30' | '45' | '60';

export function getWorkoutDurationSec(workout: Pick<Workout, 'steps'>): number {
  return workout.steps.reduce((sum, st) => sum + Math.max(0, st.durationSec), 0);
}

/**
 * Filters workouts by category, duration bucket, and optional text query.
 */
export function filterWorkouts(
  workouts: Workout[],
  opts: { category?: string; duration?: WorkoutDurationFilter | string; search?: string }
): Workout[] {
  const cat = opts.category && opts.category !== 'all' ? opts.category : null;
  const dur = opts.duration && opts.duration !== 'all' ? opts.duration : null;
  const q = (opts.search || '').trim().toLowerCase();

  return workouts.filter((w) => {
    if (cat) {
      if (cat === 'pze' && w.category !== 'pze' && w.category !== 'endurance') return false;
      else if (cat === 'pz' && w.category !== 'pz' && w.category !== 'intervals') return false;
      else if (cat !== 'pze' && cat !== 'pz' && w.category !== cat) return false;
    }

    if (dur) {
      const mins = getWorkoutDurationSec(w) / 60;
      if (mins <= 0) return false; // Free ride has no fixed duration
      if (dur === '15' && mins > 16) return false;
      if (dur === '20' && (mins <= 16 || mins > 25)) return false;
      if (dur === '30' && (mins <= 25 || mins > 38)) return false;
      if (dur === '45' && (mins <= 38 || mins > 52)) return false;
      if (dur === '60' && mins <= 52) return false;
    }

    if (q) {
      const hay = `${w.name} ${w.description} ${WORKOUT_CATEGORY_LABELS[w.category] || w.category}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }

    return true;
  });
}

/**
 * Parses and checks the Steps JSON a rider types for a custom workout.
 * Throws an Error naming the first bad step. Accepts targetFtpPct as a fraction
 * (0.75) or, for convenience, a whole percent (75), and stores the fraction.
 */
export function parseCustomWorkoutSteps(json: string): WorkoutStep[] {
  const raw: unknown = JSON.parse(json);
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('Provide a non-empty JSON array of steps.');
  }
  return raw.map((item, i) => {
    const n = i + 1;
    if (typeof item !== 'object' || item === null) {
      throw new Error(`Step ${n} must be an object.`);
    }
    const s = item as Record<string, unknown>;
    const durationSec = Number(s.durationSec);
    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      throw new Error(`Step ${n}: durationSec must be a positive number of seconds.`);
    }
    let targetFtpPct = Number(s.targetFtpPct);
    if (!Number.isFinite(targetFtpPct) || targetFtpPct <= 0) {
      throw new Error(`Step ${n}: targetFtpPct must be a positive number, e.g. 0.75 for 75% FTP.`);
    }
    if (targetFtpPct > 3) targetFtpPct /= 100;
    if (targetFtpPct > 3) {
      throw new Error(`Step ${n}: targetFtpPct is too high.`);
    }
    const step: WorkoutStep = {
      label: typeof s.label === 'string' && s.label.trim() ? s.label.trim() : `Step ${n}`,
      durationSec: Math.round(durationSec),
      targetFtpPct,
    };
    if (s.cadenceTarget != null && s.cadenceTarget !== '') {
      const cad = Number(s.cadenceTarget);
      if (!Number.isFinite(cad) || cad <= 0 || cad > 200) {
        throw new Error(`Step ${n}: cadenceTarget must be an rpm between 1 and 200.`);
      }
      step.cadenceTarget = Math.round(cad);
    }
    if (s.isFtpTestBlock === true) step.isFtpTestBlock = true;
    return step;
  });
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim();
}

function extractXmlTagText(xml: string, tag: string): string {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const m = xml.match(re);
  return m ? decodeXmlEntities(m[1]) : '';
}

function parseXmlAttributes(attrStr: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrStr)) !== null) {
    attrs[m[1].toLowerCase()] = decodeXmlEntities(m[2] ?? m[3] ?? '');
  }
  return attrs;
}

function normalizeFtpFraction(raw: number, fallback = 0.65): number {
  if (!Number.isFinite(raw) || raw <= 0) return fallback;
  const frac = raw > 3 ? raw / 100 : raw;
  return Math.max(0.25, Math.min(2.5, Number(frac.toFixed(3))));
}

function parseOptionalCadence(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Math.round(Number(raw));
  return Number.isFinite(n) && n > 20 && n <= 200 ? n : undefined;
}

/**
 * Expands a linear power ramp into clean discrete WorkoutSteps so the HUD and SVG
 * profile display the progression smoothly.
 */
function expandRampSteps(
  baseLabel: string,
  durationSec: number,
  startPct: number,
  endPct: number,
  cadenceTarget?: number
): WorkoutStep[] {
  const totalSec = Math.max(10, Math.round(durationSec));
  if (Math.abs(endPct - startPct) < 0.03 || totalSec < 60) {
    const mid = Number(((startPct + endPct) / 2).toFixed(3));
    return [
      {
        label: baseLabel,
        durationSec: totalSec,
        targetFtpPct: normalizeFtpFraction(mid),
        ...(cadenceTarget ? { cadenceTarget } : {}),
      },
    ];
  }
  const segments = Math.max(2, Math.min(6, Math.round(totalSec / 90) || 3));
  const baseDur = Math.floor(totalSec / segments);
  let remainder = totalSec - baseDur * segments;
  const out: WorkoutStep[] = [];
  for (let i = 0; i < segments; i++) {
    const segDur = baseDur + (remainder > 0 ? 1 : 0);
    if (remainder > 0) remainder--;
    const frac = (i + 0.5) / segments;
    const pct = Number((startPct + (endPct - startPct) * frac).toFixed(3));
    out.push({
      label: `${baseLabel} (${i + 1}/${segments})`,
      durationSec: segDur,
      targetFtpPct: normalizeFtpFraction(pct),
      ...(cadenceTarget ? { cadenceTarget } : {}),
    });
  }
  return out;
}

export interface ParsedWorkoutData {
  name: string;
  description: string;
  steps: WorkoutStep[];
}

/**
 * Parses a Zwift Workout XML (.zwo) file into Home Roads WorkoutSteps.
 * Supports SteadyState, Warmup, Cooldown, Ramp, IntervalsT, and FreeRide blocks.
 */
export function parseZwoWorkout(xml: string, fallbackName = 'Imported Zwift Workout'): ParsedWorkoutData {
  const cleanXml = xml.replace(/<!--[\s\S]*?-->/g, '');
  const workoutMatch = cleanXml.match(/<workout\b[^>]*>([\s\S]*?)<\/workout>/i);
  if (!workoutMatch) {
    throw new Error('Missing <workout> section in .zwo file.');
  }

  const name = extractXmlTagText(cleanXml, 'name') || fallbackName;
  const description = extractXmlTagText(cleanXml, 'description') || 'Imported from Zwift .zwo workout file.';
  const body = workoutMatch[1];

  const steps: WorkoutStep[] = [];
  const blockRe = /<(SteadyState|Warmup|Cooldown|Ramp|IntervalsT|FreeRide)\b([^>]*?)(?:\/>|>[\s\S]*?<\/\1>)/gi;
  let m: RegExpExecArray | null;

  while ((m = blockRe.exec(body)) !== null) {
    const tag = m[1].toLowerCase();
    const attrs = parseXmlAttributes(m[2] || '');

    if (tag === 'steadystate') {
      const durationSec = Math.round(Number(attrs.duration));
      if (!Number.isFinite(durationSec) || durationSec <= 0) continue;
      const pVal =
        attrs.power !== undefined
          ? Number(attrs.power)
          : attrs.powerlow !== undefined && attrs.powerhigh !== undefined
          ? (Number(attrs.powerlow) + Number(attrs.powerhigh)) / 2
          : 0.7;
      const cadenceTarget = parseOptionalCadence(attrs.cadence);
      steps.push({
        label: attrs.name || `Steady (${Math.round(normalizeFtpFraction(pVal) * 100)}%)`,
        durationSec,
        targetFtpPct: normalizeFtpFraction(pVal),
        ...(cadenceTarget ? { cadenceTarget } : {}),
      });
    } else if (tag === 'warmup' || tag === 'cooldown' || tag === 'ramp') {
      const durationSec = Math.round(Number(attrs.duration));
      if (!Number.isFinite(durationSec) || durationSec <= 0) continue;
      const defaultLow = tag === 'cooldown' ? 0.65 : 0.45;
      const defaultHigh = tag === 'cooldown' ? 0.42 : 0.75;
      const pLow = normalizeFtpFraction(Number(attrs.powerlow), defaultLow);
      const pHigh = normalizeFtpFraction(Number(attrs.powerhigh), defaultHigh);
      // Zwift Cooldown sometimes sets PowerLow higher than PowerHigh or vice versa; keep descending for Cooldown if user put low < high
      const startPct = tag === 'cooldown' && pLow < pHigh ? pHigh : pLow;
      const endPct = tag === 'cooldown' && pLow < pHigh ? pLow : pHigh;
      const baseLabel =
        attrs.name || (tag === 'warmup' ? 'Warmup' : tag === 'cooldown' ? 'Cooldown' : 'Ramp');
      const cadenceTarget = parseOptionalCadence(attrs.cadence);
      steps.push(...expandRampSteps(baseLabel, durationSec, startPct, endPct, cadenceTarget));
    } else if (tag === 'intervalst') {
      const repeat = Math.max(1, Math.min(100, Math.round(Number(attrs.repeat) || 1)));
      const onDur = Math.round(Number(attrs.onduration));
      const offDur = Math.round(Number(attrs.offduration));
      const onPower = normalizeFtpFraction(Number(attrs.onpower), 1.05);
      const offPower = normalizeFtpFraction(Number(attrs.offpower), 0.55);
      const onCad = parseOptionalCadence(attrs.cadence);
      const offCad = parseOptionalCadence(attrs.cadenceresting);

      for (let i = 0; i < repeat; i++) {
        if (Number.isFinite(onDur) && onDur > 0) {
          steps.push({
            label: `Interval ${i + 1}/${repeat} On`,
            durationSec: onDur,
            targetFtpPct: onPower,
            ...(onCad ? { cadenceTarget: onCad } : {}),
          });
        }
        if (Number.isFinite(offDur) && offDur > 0) {
          steps.push({
            label: `Interval ${i + 1}/${repeat} Rest`,
            durationSec: offDur,
            targetFtpPct: offPower,
            ...(offCad ? { cadenceTarget: offCad } : {}),
          });
        }
      }
    } else if (tag === 'freeride') {
      const durationSec = Math.round(Number(attrs.duration));
      if (!Number.isFinite(durationSec) || durationSec <= 0) continue;
      const pVal = attrs.power !== undefined ? normalizeFtpFraction(Number(attrs.power), 0.65) : 0.65;
      const cadenceTarget = parseOptionalCadence(attrs.cadence);
      steps.push({
        label: attrs.name || 'Free Ride',
        durationSec,
        targetFtpPct: pVal,
        ...(cadenceTarget ? { cadenceTarget } : {}),
      });
    }
  }

  if (steps.length === 0) {
    throw new Error('No supported workout steps found in .zwo file.');
  }

  return { name, description, steps };
}

/**
 * Parses a TrainerRoad / ErgDB `.mrc` (% FTP) or `.erg` (absolute watts) workout file.
 * Handles flat blocks, repeated timestamps for instantaneous jumps, and sloped ramps.
 */
export function parseMrcErgWorkout(
  text: string,
  ftpW: number,
  fallbackName = 'Imported MRC/ERG Workout',
  forceMode?: 'percent' | 'watts'
): ParsedWorkoutData {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let section = '';
  let fileName = '';
  let description = '';
  let fileFtp = Math.max(50, ftpW || 200);
  let mode: 'percent' | 'watts' = forceMode ?? 'percent';
  const points: Array<{ min: number; val: number }> = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const upper = line.toUpperCase();
    if (upper.startsWith('[') && upper.endsWith(']')) {
      section = upper;
      continue;
    }

    if (section === '[COURSE HEADER]') {
      if (upper.startsWith('FILE NAME')) {
        fileName = line.split('=').slice(1).join('=').trim();
      } else if (upper.startsWith('DESCRIPTION')) {
        description = line.split('=').slice(1).join('=').trim();
      } else if (upper.startsWith('FTP')) {
        const parsedFtp = Number(line.split('=').slice(1).join('=').trim());
        if (Number.isFinite(parsedFtp) && parsedFtp >= 50) fileFtp = parsedFtp;
      } else if (upper.includes('MINUTES') && upper.includes('WATTS')) {
        mode = 'watts';
      } else if (upper.includes('MINUTES') && upper.includes('PERCENT')) {
        mode = 'percent';
      }
    } else if (section === '[COURSE DATA]') {
      const parts = line.split(/[\s,\t]+/).filter(Boolean);
      if (parts.length >= 2) {
        const min = Number(parts[0]);
        const val = Number(parts[1]);
        if (Number.isFinite(min) && Number.isFinite(val)) {
          points.push({ min, val });
        }
      }
    }
  }

  if (points.length < 2) {
    throw new Error('Could not find at least 2 data points in [COURSE DATA].');
  }

  const toPct = (v: number) =>
    mode === 'watts'
      ? normalizeFtpFraction(v / Math.max(50, fileFtp))
      : normalizeFtpFraction(v / 100);

  const steps: WorkoutStep[] = [];
  let blockIdx = 0;

  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    const durSec = Math.round((curr.min - prev.min) * 60);
    if (durSec <= 0) continue; // Instantaneous jump between adjacent blocks

    blockIdx++;
    const p0 = toPct(prev.val);
    const p1 = toPct(curr.val);
    if (Math.abs(p1 - p0) <= 0.015) {
      const avgPct = Number(((p0 + p1) / 2).toFixed(3));
      steps.push({
        label: `Block ${blockIdx} (${Math.round(avgPct * 100)}%)`,
        durationSec: durSec,
        targetFtpPct: avgPct,
      });
    } else {
      const dir = p1 > p0 ? 'Ramp Up' : 'Ramp Down';
      steps.push(...expandRampSteps(`${dir} #${blockIdx}`, durSec, p0, p1));
    }
  }

  if (steps.length === 0) {
    throw new Error('No positive-duration intervals found in .mrc/.erg file.');
  }

  const cleanFileName = fileName.replace(/\.(mrc|erg)$/i, '').trim();
  return {
    name: cleanFileName || fallbackName,
    description:
      description ||
      `Imported from ${mode === 'watts' ? '.erg' : '.mrc'} workout file (${steps.length} blocks).`,
    steps,
  };
}

/**
 * Unified workout file importer supporting `.zwo`, `.mrc`, `.erg`, and `.json`.
 */
export function parseWorkoutFile(filename: string, content: string, ftpW: number): Workout {
  const lower = filename.toLowerCase();
  const baseName = filename.replace(/\.(zwo|mrc|erg|json)$/i, '').trim() || 'Imported Workout';

  if (lower.endsWith('.zwo') || content.trim().startsWith('<')) {
    const parsed = parseZwoWorkout(content, baseName);
    return {
      id: `custom-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: parsed.name,
      description: parsed.description,
      category: 'custom',
      steps: parsed.steps,
    };
  }

  if (lower.endsWith('.mrc') || lower.endsWith('.erg') || /\[COURSE DATA\]/i.test(content)) {
    const parsed = parseMrcErgWorkout(
      content,
      ftpW,
      baseName,
      lower.endsWith('.erg') ? 'watts' : lower.endsWith('.mrc') ? 'percent' : undefined
    );
    return {
      id: `custom-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: parsed.name,
      description: parsed.description,
      category: 'custom',
      steps: parsed.steps,
    };
  }

  // JSON workout file (either full Workout object or WorkoutStep[] array)
  const raw: unknown = JSON.parse(content);
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && Array.isArray((raw as Record<string, unknown>).steps)) {
    const obj = raw as Record<string, unknown>;
    const steps = parseCustomWorkoutSteps(JSON.stringify(obj.steps));
    return {
      id: `custom-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : baseName,
      description:
        typeof obj.description === 'string' && obj.description.trim()
          ? obj.description.trim()
          : `Imported JSON workout (${steps.length} steps).`,
      category: 'custom',
      steps,
    };
  }

  const steps = parseCustomWorkoutSteps(content);
  return {
    id: `custom-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    name: baseName,
    description: `Imported JSON workout (${steps.length} steps).`,
    category: 'custom',
    steps,
  };
}
