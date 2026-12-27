import { Profile, Route } from '../types';

export type RouteFilterKind = 'all' | 'favorites' | 'kid' | 'custom' | 'cinematic' | 'real';

/**
 * Returns true when launching a ride for this profile must pass through the Parent Start Gate.
 */
export function requiresParentStartGate(
  profile: Pick<Profile, 'kidMode' | 'requireParentStart'> | null | undefined
): boolean {
  return Boolean(profile && profile.kidMode && profile.requireParentStart);
}

/**
 * Filters and sorts routes by search text, filter category, and favorite route IDs.
 * Favorite routes sort ahead of non-favorites while preserving relative order within each group.
 */
export function filterAndSortRoutes(
  routes: Route[],
  opts: {
    search?: string;
    filter?: RouteFilterKind | string;
    favoriteIds?: Iterable<string>;
  }
): Route[] {
  const favSet = new Set(opts.favoriteIds ?? []);
  const filter = opts.filter && opts.filter !== 'all' ? opts.filter : 'all';
  const q = (opts.search || '').trim().toLowerCase();

  const filtered = routes.filter((r) => {
    if (filter === 'favorites' && !favSet.has(r.id)) return false;
    if (filter === 'kid' && !r.kidFriendly) return false;
    if (filter === 'custom' && r.source === 'preset') return false;
    if (filter === 'cinematic' && !r.cinematic) return false;
    if (filter === 'real' && r.cinematic) return false;

    if (q) {
      const hay = `${r.name} ${r.region} ${r.description} ${r.finishLandmark || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  return filtered.sort((a, b) => {
    const af = favSet.has(a.id) ? 0 : 1;
    const bf = favSet.has(b.id) ? 0 : 1;
    return af - bf;
  });
}
