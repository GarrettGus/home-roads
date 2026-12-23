import { CinematicWorldId } from '../../types';
import type { CinematicWorldData } from '../../world/cinematic/field';
import AURELIA from './aurelia-pass.json';
import CELESTRA from './celestra-coast.json';

/** Road lines and terrain grids of the invented worlds (built by scripts/build-cinematic-worlds.mjs). */
export const CINEMATIC_DATA: Record<CinematicWorldId, CinematicWorldData> = {
  'aurelia-pass': AURELIA as unknown as CinematicWorldData,
  'celestra-coast': CELESTRA as unknown as CinematicWorldData,
};
