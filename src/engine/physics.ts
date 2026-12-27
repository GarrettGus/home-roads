import { CDA_PRESET_VALUES, PowerZoneBand, Profile, Route, Workout, WorkoutStep } from '../types';
import type { LearnedResistanceLookup } from './resistanceMap';
import { getPowerZone } from './zones';
import { getEffectiveStepTargetWatts } from './workoutSteps';

export const GRAVITY = 9.80665; // m/s^2
export const AIR_DENSITY_SEA_LEVEL = 1.225; // kg/m^3
export const DRIVETRAIN_EFFICIENCY = 0.975;
export const MPS_TO_MPH = 2.2369362921;
export const MPS_TO_KPH = 3.6;
export const MAX_COAST_SPEED_MPS = 20.12; // ~45 mph descent cap
/** Road pace the read-only grade cue tries to hold (~16 mph). */
export const CUE_TARGET_SPEED_MPS = 7.15;

export interface PhysicsParams {
  totalMassKg: number;
  cda: number;
  crr: number;
  rho?: number;
  eta?: number;
  difficultyPct?: number; // 50 to 150, scales grade
}

export interface PhysicsState {
  speedMps: number;
  distanceM: number;
  paused: boolean;
}

export interface GradeCue {
  action: 'add' | 'hold' | 'ease';
  headline: string;
  targetMinW: number;
  targetMaxW: number;
  learnedAdvice: string | null;
}

export function physicsParamsFromProfile(
  profile: Profile,
  difficultyPct = 100
): PhysicsParams {
  return {
    totalMassKg: Math.max(20, profile.riderMassKg + profile.bikeMassKg),
    cda: CDA_PRESET_VALUES[profile.cdaPreset]?.cda ?? 0.35,
    crr: profile.crr || 0.005,
    rho: AIR_DENSITY_SEA_LEVEL,
    eta: DRIVETRAIN_EFFICIENCY,
    difficultyPct,
  };
}

/**
 * Computes required pedal power (W) to hold a steady speed v (m/s) on grade (fraction, e.g. 0.06 for 6%).
 * Spec Eq (1): eta * P = 0.5 * rho * CdA * v^3 + m * g * (Crr * cos(theta) + sin(theta)) * v
 */
export function wattsForSteadySpeed(
  speedMps: number,
  gradeFrac: number,
  params: PhysicsParams
): number {
  const v = Math.max(0, speedMps);
  const rho = params.rho ?? AIR_DENSITY_SEA_LEVEL;
  const eta = params.eta ?? DRIVETRAIN_EFFICIENCY;
  const effGrade = gradeFrac * ((params.difficultyPct ?? 100) / 100);
  const theta = Math.atan(effGrade);

  const aeroPower = 0.5 * rho * params.cda * v * v * v;
  const gravityRollingPower =
    params.totalMassKg * GRAVITY * (params.crr * Math.cos(theta) + Math.sin(theta)) * v;

  return Math.max(0, (aeroPower + gravityRollingPower) / eta);
}

/**
 * Solves steady-state speed (m/s) for a given power (W) and fractional grade via Newton-Raphson.
 */
export function steadySpeedMps(
  powerW: number,
  gradeFrac: number,
  params: PhysicsParams
): number {
  const rho = params.rho ?? AIR_DENSITY_SEA_LEVEL;
  const eta = params.eta ?? DRIVETRAIN_EFFICIENCY;
  const effGrade = gradeFrac * ((params.difficultyPct ?? 100) / 100);
  const theta = Math.atan(effGrade);

  const a = 0.5 * rho * params.cda;
  const b = params.totalMassKg * GRAVITY * (params.crr * Math.cos(theta) + Math.sin(theta));
  const c = eta * Math.max(0, powerW);

  // If coasting at 0 W on flat/uphill, steady speed is 0
  if (c <= 0 && b >= 0) {
    return 0;
  }

  // If descending steeply at 0 W (b < 0), terminal velocity is sqrt(-b / a)
  if (c <= 0 && b < 0) {
    return Math.min(MAX_COAST_SPEED_MPS, Math.sqrt(-b / Math.max(a, 1e-6)));
  }

  // Solve f(v) = a*v^3 + b*v - c = 0 for v > 0
  let v = b > 0 ? Math.min(c / b, Math.cbrt(c / a)) : Math.max(5, Math.sqrt(-b / a));
  if (!Number.isFinite(v) || v <= 0.05) v = 2.0;

  for (let i = 0; i < 25; i++) {
    const f = a * v * v * v + b * v - c;
    const df = 3 * a * v * v + b;
    if (Math.abs(df) < 1e-9) break;
    const next = v - f / df;
    if (Math.abs(next - v) < 1e-5) {
      v = next;
      break;
    }
    v = Math.max(0.01, next);
  }

  return Math.min(MAX_COAST_SPEED_MPS, Math.max(0, v));
}

/**
 * Advances speed and distance with realistic inertia (sub-stepped Euler integration of Eq 1).
 * Handles coasting on descents (speed rises with gravity up to cap), flat decay, and auto-pause.
 */
export function stepPhysics(
  state: PhysicsState,
  powerW: number,
  cadenceRpm: number,
  gradeFrac: number,
  dtSec: number,
  params: PhysicsParams,
  stale = false
): PhysicsState {
  if (dtSec <= 0) return state;

  const rho = params.rho ?? AIR_DENSITY_SEA_LEVEL;
  const eta = params.eta ?? DRIVETRAIN_EFFICIENCY;
  const effGrade = gradeFrac * ((params.difficultyPct ?? 100) / 100);
  const theta = Math.atan(effGrade);

  // A dropped sensor is "no pedaling", not an emergency stop. Coast with the
  // current speed and let drag, rolling resistance, and grade bleed it off.
  const pedalPower = stale ? 0 : powerW;
  const pedalCadence = stale ? 0 : cadenceRpm;

  // Auto-pause at 0 cadence & 0 power when essentially stopped on non-descent
  const isDescending = effGrade < -0.008;
  if (pedalCadence <= 0 && pedalPower <= 0 && state.speedMps < 0.25 && !isDescending) {
    return {
      speedMps: 0,
      distanceM: state.distanceM,
      paused: true,
    };
  }

  // Sub-step to keep integration rock-solid even at 1 Hz steps
  const steps = Math.max(1, Math.ceil(dtSec / 0.1));
  const h = dtSec / steps;
  let v = state.speedMps;
  let dist = state.distanceM;
  const m = params.totalMassKg;
  const pEff = eta * Math.max(0, pedalPower);

  for (let i = 0; i < steps; i++) {
    const fAero = 0.5 * rho * params.cda * v * v;
    const fGravRoll = m * GRAVITY * (params.crr * Math.cos(theta) + Math.sin(theta));
    // Avoid divide-by-zero singularity near standstill using a small wheel-torque clamp
    const vDrive = Math.max(v, 0.8);
    const fDrive = pEff > 0 ? pEff / vDrive : 0;
    const accel = (fDrive - fAero - fGravRoll) / m;

    v = v + accel * h;
    if (v < 0) v = 0;
    if (v > MAX_COAST_SPEED_MPS) v = MAX_COAST_SPEED_MPS;
    dist += v * h;
  }

  const paused = v < 0.08 && pedalPower <= 0 && pedalCadence <= 0;
  return {
    speedMps: paused ? 0 : v,
    distanceM: dist,
    paused,
  };
}

/**
 * Read-only shift cue: watts to hold ~16 mph on this grade, from the same
 * steady-state model as the ride. The learned Peloton table is advice only.
 * ftpW only changes the headline when that pace sits above threshold.
 */
export function computeGradeCue(
  gradePct: number,
  ftpW: number,
  cadenceRpm: number,
  params: PhysicsParams,
  lookup: LearnedResistanceLookup | null
): GradeCue {
  const difficultyPct = params.difficultyPct ?? 100;
  const effGradePct = gradePct * (difficultyPct / 100);
  const steadyW = wattsForSteadySpeed(CUE_TARGET_SPEED_MPS, gradePct / 100, params);
  const refCadence = cadenceRpm > 40 ? Math.round(cadenceRpm / 5) * 5 : 85;
  const paceMph = Math.round(CUE_TARGET_SPEED_MPS * MPS_TO_MPH);

  let action: GradeCue['action'] = 'hold';
  let headline = `Hold about ${paceMph} mph`;
  let targetMinW: number;
  let targetMaxW: number;

  if (effGradePct <= -2) {
    action = 'ease';
    headline = 'Descent — ease off or spin easy';
    if (steadyW < 25) {
      targetMinW = 0;
      targetMaxW = 40;
    } else {
      targetMinW = Math.round((steadyW * 0.92) / 5) * 5;
      targetMaxW = Math.max(targetMinW + 5, Math.round((steadyW * 1.08) / 5) * 5);
    }
  } else {
    targetMinW = Math.max(0, Math.round((steadyW * 0.92) / 5) * 5);
    targetMaxW = Math.max(targetMinW + 5, Math.round((steadyW * 1.08) / 5) * 5);
    const aboveFtp = ftpW > 0 && steadyW > ftpW;
    if (effGradePct >= 6) {
      action = 'add';
      headline = aboveFtp
        ? `Steep climb — above FTP to hold ${paceMph} mph`
        : `Steep climb — power to hold ${paceMph} mph`;
    } else if (effGradePct >= 3) {
      action = 'add';
      headline = aboveFtp
        ? `Climb — above FTP to hold ${paceMph} mph`
        : `Climb — power to hold ${paceMph} mph`;
    } else if (effGradePct >= 1.5) {
      action = 'add';
      headline = `False flat — power to hold ${paceMph} mph`;
    }
  }

  const midTargetW = Math.round((targetMinW + targetMaxW) / 2);

  let learnedAdvice: string | null = null;
  if (lookup) {
    const est = lookup(midTargetW, refCadence);
    if (est) {
      learnedAdvice = `About ${Math.round(est.resistancePct)}% at ${refCadence} rpm gives ~${Math.round(est.estimatedPowerW)} W`;
    }
  }

  return {
    action,
    headline,
    targetMinW,
    targetMaxW,
    learnedAdvice,
  };
}

/**
 * Workout-mode cue card: replaces the ~16 mph terrain cue whenever a structured
 * workout step is active, passing the workout step's (optionally biased) target
 * watts into the learned Peloton resistance table so shift advice matches the target.
 */
export function computeWorkoutCue(
  step: WorkoutStep,
  currentPowerW: number,
  ftpW: number,
  cadenceRpm: number,
  lookup: LearnedResistanceLookup | null,
  biasPct = 100,
  customBands?: PowerZoneBand[]
): GradeCue & { targetW: number; targetZone: number; targetZoneName: string; targetZoneColor: string } {
  const targetW = getEffectiveStepTargetWatts(step, ftpW, biasPct);
  const targetMinW = Math.max(0, Math.round(targetW * 0.92));
  const targetMaxW = Math.max(targetMinW + 5, Math.round(targetW * 1.08));
  const zone = getPowerZone(targetW, ftpW, customBands);

  let action: GradeCue['action'] = 'hold';
  let headline = `${step.label} · Hold Z${zone.zone}`;
  if (currentPowerW < targetMinW) {
    action = 'add';
    headline = `${step.label} · Add power to Z${zone.zone}`;
  } else if (currentPowerW > targetMaxW) {
    action = 'ease';
    headline = `${step.label} · Ease slightly to Z${zone.zone}`;
  }

  const refCadence =
    step.cadenceTarget && step.cadenceTarget > 30
      ? Math.round(step.cadenceTarget / 5) * 5
      : cadenceRpm > 40
      ? Math.round(cadenceRpm / 5) * 5
      : 85;

  let learnedAdvice: string | null = null;
  if (lookup) {
    const est = lookup(targetW, refCadence);
    if (est) {
      learnedAdvice = `About ${Math.round(est.resistancePct)}% at ${refCadence} rpm gives ~${Math.round(est.estimatedPowerW)} W`;
    }
  }

  return {
    action,
    headline,
    targetMinW,
    targetMaxW,
    learnedAdvice,
    targetW,
    targetZone: zone.zone,
    targetZoneName: zone.name,
    targetZoneColor: zone.color,
  };
}

/**
 * Maps cumulative ridden distance to route position distance, lap count, and
 * finish state. When `loopRoute` is enabled, distance wraps seamlessly across
 * laps so structured workouts or endless free rides never auto-terminate early.
 */
export function resolveRouteDistance(
  totalDistanceM: number,
  routeLengthM: number,
  loopRoute: boolean
): { routeDistM: number; lap: number; finished: boolean } {
  const safeDist = Math.max(0, totalDistanceM);
  if (routeLengthM <= 0) {
    return { routeDistM: 0, lap: 1, finished: false };
  }
  if (!loopRoute) {
    const finished = safeDist >= routeLengthM;
    return {
      routeDistM: Math.min(safeDist, routeLengthM),
      lap: 1,
      finished,
    };
  }
  const lap = Math.floor(safeDist / routeLengthM) + 1;
  const routeDistM = safeDist % routeLengthM;
  return { routeDistM, lap, finished: false };
}

/**
 * Estimates whether a structured workout is longer than the selected route so
 * Loop Route defaults ON automatically when the workout would outlast one lap.
 */
export function shouldDefaultLoopRoute(
  route: Pick<Route, 'lengthM'>,
  workout: Pick<Workout, 'steps'>,
  profile: Profile
): boolean {
  if (!workout.steps || workout.steps.length === 0 || route.lengthM <= 0) return false;
  const params = physicsParamsFromProfile(profile, 100);
  let estimatedDistM = 0;
  for (const step of workout.steps) {
    const stepW = Math.max(40, profile.ftpW * step.targetFtpPct);
    const vMps = steadySpeedMps(stepW, 0, params);
    estimatedDistM += vMps * step.durationSec;
  }
  return estimatedDistM > route.lengthM;
}
