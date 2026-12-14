import { WorkoutStep } from '../types';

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
    if (s.cadenceTarget != null) {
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
