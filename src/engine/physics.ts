import { CDA_PRESET_VALUES, Profile } from '../types';
import type { LearnedResistanceLookup } from './resistanceMap';

export const GRAVITY = 9.80665; // m/s^2
export const AIR_DENSITY_SEA_LEVEL = 1.225; // kg/m^3
export const DRIVETRAIN_EFFICIENCY = 0.975;
export const MPS_TO_MPH = 2.2369362921;
export const MPS_TO_KPH = 3.6;
export const MAX_COAST_SPEED_MPS = 20.12; // ~45 mph descent cap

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

  // Stale bridge data -> auto-pause
  if (stale) {
    return {
      speedMps: 0,
      distanceM: state.distanceM,
      paused: true,
    };
  }

  // Auto-pause at 0 cadence & 0 power when essentially stopped on non-descent
  const isDescending = effGrade < -0.008;
  if (cadenceRpm <= 0 && powerW <= 0 && state.speedMps < 0.25 && !isDescending) {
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
  const pEff = eta * Math.max(0, powerW);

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

  const paused = v < 0.08 && powerW <= 0 && cadenceRpm <= 0;
  return {
    speedMps: paused ? 0 : v,
    distanceM: dist,
    paused,
  };
}

/**
 * Generates an honest read-only shift cue from the route grade, rider FTP, and learned resistance map.
 */
export function computeGradeCue(
  gradePct: number,
  ftpW: number,
  cadenceRpm: number,
  difficultyPct: number,
  lookup: LearnedResistanceLookup | null
): GradeCue {
  const effGrade = gradePct * (difficultyPct / 100);
  const safeFtp = Math.max(80, ftpW);
  const refCadence = cadenceRpm > 40 ? Math.round(cadenceRpm / 5) * 5 : 85;

  let action: GradeCue['action'] = 'hold';
  let headline = 'Hold steady cadence';
  let minPct = 0.65;
  let maxPct = 0.78;

  if (effGrade >= 6.0) {
    action = 'add';
    headline = 'Steep climb — add resistance';
    minPct = 0.92;
    maxPct = 1.08;
  } else if (effGrade >= 3.0) {
    action = 'add';
    headline = 'Climb — add resistance';
    minPct = 0.82;
    maxPct = 0.95;
  } else if (effGrade >= 1.5) {
    action = 'add';
    headline = 'False flat — add slight resistance';
    minPct = 0.72;
    maxPct = 0.84;
  } else if (effGrade <= -2.0) {
    action = 'ease';
    headline = 'Descent — ease off or spin easy';
    minPct = 0.40;
    maxPct = 0.58;
  }

  const targetMinW = Math.round((safeFtp * minPct) / 5) * 5;
  const targetMaxW = Math.round((safeFtp * maxPct) / 5) * 5;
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
