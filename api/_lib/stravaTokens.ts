/** Refresh this many seconds before Strava's `expires_at` so an upload does not start on a dying token. */
export const STRAVA_REFRESH_SKEW_SEC = 5 * 60;

export interface StravaTokenSet {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  athleteName: string;
  scope: string;
}

export interface StravaTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_at?: number;
  expires_in?: number;
  token_type?: string;
  scope?: string;
  athlete?: { firstname?: string; lastname?: string; username?: string } | null;
  message?: string;
  errors?: unknown;
}

export function athleteDisplayName(
  athlete: StravaTokenResponse['athlete'] | undefined
): string {
  if (!athlete) return '';
  const full = [athlete.firstname, athlete.lastname].filter(Boolean).join(' ').trim();
  return full || athlete.username || '';
}

export function parseStravaTokenResponse(
  body: StravaTokenResponse,
  previous?: Partial<StravaTokenSet>
): StravaTokenSet | null {
  const accessToken = body.access_token?.trim() || '';
  const refreshToken = body.refresh_token?.trim() || previous?.refreshToken || '';
  if (!accessToken || !refreshToken) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  const expiresAt =
    typeof body.expires_at === 'number' && body.expires_at > 0
      ? body.expires_at
      : nowSec + (typeof body.expires_in === 'number' ? body.expires_in : 6 * 3600);

  return {
    accessToken,
    refreshToken,
    expiresAt,
    athleteName: athleteDisplayName(body.athlete) || previous?.athleteName || '',
    scope: body.scope || previous?.scope || '',
  };
}

export function accessTokenNeedsRefresh(
  expiresAt: number | null | undefined,
  nowSec = Math.floor(Date.now() / 1000),
  skewSec = STRAVA_REFRESH_SKEW_SEC
): boolean {
  if (expiresAt == null || !Number.isFinite(expiresAt) || expiresAt <= 0) return true;
  return expiresAt - nowSec <= skewSec;
}

export function grantedScopeIncludes(scope: string, needed: string): boolean {
  return scope
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .includes(needed);
}

export function stravaTokenErrorMessage(status: number, body: StravaTokenResponse): string {
  if (typeof body.message === 'string' && body.message.trim()) {
    return `Strava token HTTP ${status}: ${body.message}`;
  }
  return `Strava token HTTP ${status}`;
}
