import { GhostConfig, Profile, Ride } from '../types';

/** Rides made by "Load sample week": 20 samples standing in for 30 minutes. */
export function isDemoRide(ride: Ride): boolean {
  return ride.id.startsWith('demo-');
}

/**
 * Chooses the recorded ride a ghost replays on this route, or null for the
 * steady synthetic pacer. Only rides on the same route qualify: a ride from
 * another route has distances that mean nothing here. `rides` is newest first.
 *
 * - last-ride: this rider's latest ride on the route, else anyone's.
 * - dad-handicap: the latest ride on the route by an adult (non-kid) profile,
 *   preferring someone other than the current rider.
 */
export function pickGhostRide(
  rides: Ride[],
  profiles: Profile[],
  routeId: string,
  riderProfileId: string,
  source: GhostConfig['source']
): Ride | null {
  const onRoute = rides.filter((r) => r.routeId === routeId && !isDemoRide(r) && r.samples.length > 0);
  if (source === 'dad-handicap') {
    const adultIds = new Set(profiles.filter((p) => !p.kidMode).map((p) => p.id));
    const adultRides = onRoute.filter((r) => adultIds.has(r.profileId));
    return adultRides.find((r) => r.profileId !== riderProfileId) ?? adultRides[0] ?? null;
  }
  return onRoute.find((r) => r.profileId === riderProfileId) ?? onRoute[0] ?? null;
}
