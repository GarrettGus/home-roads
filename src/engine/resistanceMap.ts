import { ResistanceSample } from '../types';

export interface ResistanceEstimate {
  resistancePct: number;
  estimatedPowerW: number;
  sampleCount: number;
}

export type LearnedResistanceLookup = (
  targetPowerW: number,
  cadenceRpm: number
) => ResistanceEstimate | null;

export interface ResistanceCell {
  resBucket: number;     // 5% bucket (e.g. 40, 45, 50, 55, 60)
  cadenceBucket: number; // 5 rpm bucket (e.g. 75, 80, 85, 90)
  avgPowerW: number;
  count: number;
}

/**
 * Builds a learned table of (resistance %, cadence rpm) -> power (W) from recorded samples.
 * Used to give honest read-only shift advice: e.g. "About 60% at 85 rpm gives ~180 W".
 */
export class LearnedResistanceMap {
  private cells = new Map<string, { sumW: number; count: number; res: number; cad: number }>();

  constructor(initialSamples: ResistanceSample[] = []) {
    for (const s of initialSamples) {
      this.addSample(s.resistancePct, s.cadenceRpm, s.powerW);
    }
  }

  addSample(resistancePct: number, cadenceRpm: number, powerW: number): void {
    if (
      !Number.isFinite(resistancePct) ||
      !Number.isFinite(cadenceRpm) ||
      !Number.isFinite(powerW) ||
      resistancePct <= 0 ||
      cadenceRpm < 30 ||
      powerW <= 5
    ) {
      return;
    }
    const res = Math.round(resistancePct / 5) * 5;
    const cad = Math.round(cadenceRpm / 5) * 5;
    const key = `${res}:${cad}`;
    const existing = this.cells.get(key);
    if (existing) {
      existing.sumW += powerW;
      existing.count += 1;
    } else {
      this.cells.set(key, { sumW: powerW, count: 1, res, cad });
    }
  }

  getTable(): ResistanceCell[] {
    const out: ResistanceCell[] = [];
    for (const c of this.cells.values()) {
      out.push({
        resBucket: c.res,
        cadenceBucket: c.cad,
        avgPowerW: Math.round(c.sumW / c.count),
        count: c.count,
      });
    }
    return out.sort((a, b) => a.resBucket - b.resBucket || a.cadenceBucket - b.cadenceBucket);
  }

  get totalSamples(): number {
    let n = 0;
    for (const c of this.cells.values()) n += c.count;
    return n;
  }

  /**
   * Finds the resistance bucket near the given cadence whose learned power is closest to targetPowerW.
   * Requires at least 5 samples overall before making recommendations.
   */
  lookup(targetPowerW: number, cadenceRpm: number): ResistanceEstimate | null {
    if (this.totalSamples < 5) return null;

    let best: ResistanceEstimate | null = null;
    let bestScore = Infinity;

    for (const c of this.cells.values()) {
      const cadDiff = Math.abs(c.cad - cadenceRpm);
      if (cadDiff > 15) continue;
      const avgW = c.sumW / c.count;
      const powerDiff = Math.abs(avgW - targetPowerW);
      const score = powerDiff + cadDiff * 2.5;
      if (score < bestScore) {
        bestScore = score;
        best = {
          resistancePct: c.res,
          estimatedPowerW: avgW,
          sampleCount: c.count,
        };
      }
    }

    return best;
  }
}
