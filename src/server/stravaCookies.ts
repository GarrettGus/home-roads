export const STRAVA_COOKIE = {
  access: 'hr_strava_at',
  refresh: 'hr_strava_rt',
  expires: 'hr_strava_exp',
  athlete: 'hr_strava_ath',
  scope: 'hr_strava_scp',
  state: 'hr_strava_state',
} as const;

const REFRESH_MAX_AGE_SEC = 180 * 24 * 3600;
const STATE_MAX_AGE_SEC = 10 * 60;

export interface CookieWrite {
  name: string;
  value: string;
  maxAgeSec: number;
  httpOnly?: boolean;
}

export function parseCookieHeader(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const raw = part.slice(idx + 1).trim();
    if (!name) continue;
    try {
      out[name] = decodeURIComponent(raw);
    } catch {
      out[name] = raw;
    }
  }
  return out;
}

export function serializeCookie(
  cookie: CookieWrite,
  opts: { secure: boolean }
): string {
  const pieces = [
    `${cookie.name}=${encodeURIComponent(cookie.value)}`,
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(cookie.maxAgeSec))}`,
  ];
  if (cookie.httpOnly !== false) pieces.push('HttpOnly');
  if (opts.secure) pieces.push('Secure');
  return pieces.join('; ');
}

export function clearCookie(name: string, opts: { secure: boolean }): string {
  return serializeCookie({ name, value: '', maxAgeSec: 0 }, opts);
}

export function oauthStateCookie(state: string): CookieWrite {
  return { name: STRAVA_COOKIE.state, value: state, maxAgeSec: STATE_MAX_AGE_SEC };
}

export function tokenCookies(tokens: {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  athleteName: string;
  scope: string;
}): CookieWrite[] {
  const accessMaxAge = Math.max(60, tokens.expiresAt - Math.floor(Date.now() / 1000));
  return [
    { name: STRAVA_COOKIE.access, value: tokens.accessToken, maxAgeSec: accessMaxAge },
    { name: STRAVA_COOKIE.refresh, value: tokens.refreshToken, maxAgeSec: REFRESH_MAX_AGE_SEC },
    { name: STRAVA_COOKIE.expires, value: String(tokens.expiresAt), maxAgeSec: REFRESH_MAX_AGE_SEC },
    { name: STRAVA_COOKIE.athlete, value: tokens.athleteName, maxAgeSec: REFRESH_MAX_AGE_SEC },
    { name: STRAVA_COOKIE.scope, value: tokens.scope, maxAgeSec: REFRESH_MAX_AGE_SEC },
  ];
}

export function clearTokenCookies(opts: { secure: boolean }): string[] {
  return [
    STRAVA_COOKIE.access,
    STRAVA_COOKIE.refresh,
    STRAVA_COOKIE.expires,
    STRAVA_COOKIE.athlete,
    STRAVA_COOKIE.scope,
    STRAVA_COOKIE.state,
  ].map((name) => clearCookie(name, opts));
}

export function appendCookies(headers: Headers, cookies: string[]): void {
  for (const cookie of cookies) headers.append('Set-Cookie', cookie);
}

export function requestIsSecure(req: Request): boolean {
  const forwarded = req.headers.get('x-forwarded-proto');
  if (forwarded) return forwarded.split(',')[0].trim() === 'https';
  try {
    return new URL(req.url).protocol === 'https:';
  } catch {
    return false;
  }
}

export function requestOrigin(req: Request): string {
  const url = new URL(req.url);
  const proto = (req.headers.get('x-forwarded-proto') || url.protocol.replace(':', '')).split(',')[0].trim();
  const host = (req.headers.get('x-forwarded-host') || req.headers.get('host') || url.host).split(',')[0].trim();
  return `${proto}://${host}`;
}
