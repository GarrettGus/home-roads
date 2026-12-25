import { describe, expect, it, vi } from 'vitest';
import indexHtml from '../index.html?raw';
import {
  accessTokenNeedsRefresh,
  grantedScopeIncludes,
  parseStravaTokenResponse,
} from '../api/_lib/stravaTokens';
import { uploadFitToStrava } from '../api/_lib/stravaUpload';
import {
  consumeStravaOAuthReturn,
  fetchStravaOAuthStatus,
  manualTokenRejectedMessage,
  settlesWithin,
  stravaOAuthErrorMessage,
  uploadFitViaStravaSession,
} from '../src/engine/stravaAuth';
import { handleStravaRequest } from '../api/_lib/stravaApi';
import { parseCookieHeader, STRAVA_COOKIE } from '../api/_lib/stravaCookies';

const ENV = { clientId: '12345', clientSecret: 'server-secret' };

function cookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
}

function setCookieMap(resp: Response): Record<string, string> {
  const raw = typeof resp.headers.getSetCookie === 'function' ? resp.headers.getSetCookie() : [];
  const out: Record<string, string> = {};
  for (const line of raw) {
    const [pair] = line.split(';');
    const idx = pair.indexOf('=');
    out[pair.slice(0, idx)] = decodeURIComponent(pair.slice(idx + 1));
  }
  return out;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Strava token expiry helpers', () => {
  it('treats missing or soon-to-expire access tokens as needing refresh', () => {
    const now = 1_700_000_000;
    expect(accessTokenNeedsRefresh(null, now)).toBe(true);
    expect(accessTokenNeedsRefresh(now + 60, now)).toBe(true);
    expect(accessTokenNeedsRefresh(now + 6 * 3600, now)).toBe(false);
  });

  it('parses a token response and keeps the previous refresh token if Strava omitted a new one', () => {
    const parsed = parseStravaTokenResponse(
      { access_token: 'new-access', expires_at: 1_700_000_100 },
      { refreshToken: 'old-refresh', athleteName: 'Ada' }
    );
    expect(parsed).toMatchObject({
      accessToken: 'new-access',
      refreshToken: 'old-refresh',
      expiresAt: 1_700_000_100,
      athleteName: 'Ada',
    });
  });

  it('requires activity:write in the granted scope list', () => {
    expect(grantedScopeIncludes('read,activity:write', 'activity:write')).toBe(true);
    expect(grantedScopeIncludes('read activity:read', 'activity:write')).toBe(false);
  });
});

describe('Strava upload error handling', () => {
  it('marks HTTP 401 as an expired or rejected token', async () => {
    const result = await uploadFitToStrava(new Uint8Array([1, 2, 3]), 'stale-token', {
      name: 'Home Roads',
      description: 'test',
    }, {
      fetchImpl: (async () => jsonResponse({ message: 'Authorization Error' }, 401)) as typeof fetch,
    });
    expect(result.ok).toBe(false);
    expect(result.unauthorized).toBe(true);
    expect(result.message).toMatch(/expired/i);
  });

  it('marks a 401 during upload polling as unauthorized', async () => {
    const fetchImpl = (async (url: string) => {
      if (String(url).endsWith('/uploads')) {
        return jsonResponse({ id: 42, status: 'queued' }, 201);
      }
      return jsonResponse({ message: 'Authorization Error' }, 401);
    }) as typeof fetch;

    const result = await uploadFitToStrava(new Uint8Array([1]), 'stale-token', {
      name: 'Home Roads',
      description: 'test',
    }, {
      fetchImpl,
      sleep: async () => {},
      timeoutMs: 50,
      intervalMs: 1,
    });
    expect(result.ok).toBe(false);
    expect(result.unauthorized).toBe(true);
  });
});

describe('Strava OAuth client helpers', () => {
  it('treats a missing API as OAuth unavailable', async () => {
    const status = await fetchStravaOAuthStatus(async () => {
      throw new Error('Failed to fetch');
    }, '/');
    expect(status).toEqual({
      configured: false,
      connected: false,
      athleteName: null,
      expiresAt: null,
    });
  });

  it('reads the OAuth return query and maps user-facing errors', () => {
    expect(consumeStravaOAuthReturn('?strava=connected')).toEqual({ kind: 'connected', reason: undefined });
    expect(consumeStravaOAuthReturn('strava=error&reason=access_denied')).toEqual({
      kind: 'error',
      reason: 'access_denied',
    });
    expect(stravaOAuthErrorMessage('missing_scope')).toMatch(/activity:write/);
    expect(manualTokenRejectedMessage()).toMatch(/6 hours/);
    expect(manualTokenRejectedMessage()).not.toMatch(/Connect with Strava/);
    expect(manualTokenRejectedMessage(true)).toMatch(/Connect with Strava/);
  });

  it('surfaces a 401 from the session upload proxy', async () => {
    const result = await uploadFitViaStravaSession(new Uint8Array([1, 2]), {
      name: 'Ride',
      description: 'test',
    }, {
      baseUrl: '/',
      fetchImpl: (async () =>
        jsonResponse({ ok: false, unauthorized: true, message: 'Connect Strava again.' }, 401)) as typeof fetch,
    });
    expect(result.ok).toBe(false);
    expect(result.unauthorized).toBe(true);
    expect(result.message).toContain('Connect Strava again');
  });
});

describe('First screen does not wait on third parties', () => {
  it('gives up waiting on a hung status request but still delivers a late answer', async () => {
    vi.useFakeTimers();
    try {
      let answer!: (resp: Response) => void;
      const signals: unknown[] = [];
      const status = fetchStravaOAuthStatus(((_url: string, init?: RequestInit) => {
        signals.push(init?.signal);
        return new Promise<Response>((resolve) => (answer = resolve));
      }) as typeof fetch, '/');
      const settled = settlesWithin(status, 10_000);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await settled).toBe(false);
      // Aborting could lose a rotated refresh-token cookie.
      expect(signals).toEqual([undefined]);

      answer(jsonResponse({ configured: true, connected: true, athleteName: 'Ada', expiresAt: 5 }));
      expect(await status).toEqual({ configured: true, connected: true, athleteName: 'Ada', expiresAt: 5 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports work that settles in time, including failures, and leaves no timer behind', async () => {
    vi.useFakeTimers();
    try {
      expect(await settlesWithin(Promise.resolve(1), 10_000)).toBe(true);
      expect(await settlesWithin(Promise.reject(new Error('offline')), 10_000)).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('loads no render-blocking stylesheet from another host', () => {
    const external = (indexHtml.match(/<link\b[^>]*>/g) ?? []).filter(
      (tag) => /rel="stylesheet"/.test(tag) && /href="https?:/.test(tag)
    );
    expect(external).toHaveLength(1);
    expect(external[0]).toContain('media="print"');
    expect(external[0]).toContain("this.media='all'");
  });
});

describe('Strava serverless OAuth and refresh', () => {
  it('reports when OAuth env vars are missing and never returns a client secret', async () => {
    const resp = await handleStravaRequest(new Request('https://home-roads.test/api/strava/status'), {
      env: null,
    });
    const body = await resp.json();
    expect(body).toEqual({ configured: false, redirectUri: null });
    expect(JSON.stringify(body)).not.toContain('server-secret');
  });

  it('starts OAuth with a state cookie and the activity:write scope', async () => {
    const resp = await handleStravaRequest(new Request('https://home-roads.test/api/strava/authorize'), {
      env: ENV,
      randomState: () => 'abc123',
    });
    expect(resp.status).toBe(302);
    const location = resp.headers.get('Location') || '';
    expect(location).toContain('https://www.strava.com/oauth/authorize');
    expect(location).toContain('client_id=12345');
    expect(location).toContain('scope=activity%3Awrite');
    expect(location).toContain('state=abc123');
    expect(location).not.toContain('server-secret');
    expect(setCookieMap(resp)[STRAVA_COOKIE.state]).toBe('abc123');
  });

  it('rejects a callback with a mismatched state', async () => {
    const resp = await handleStravaRequest(
      new Request('https://home-roads.test/api/strava/callback?code=tok&state=wrong', {
        headers: { cookie: cookieHeader({ [STRAVA_COOKIE.state]: 'abc123' }) },
      }),
      { env: ENV }
    );
    expect(resp.status).toBe(302);
    expect(resp.headers.get('Location')).toContain('reason=invalid_state');
  });

  it('exchanges the callback code and stores tokens in HttpOnly cookies', async () => {
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      expect(String(url)).toBe('https://www.strava.com/oauth/token');
      const body = String(init?.body);
      expect(body).toContain('grant_type=authorization_code');
      expect(body).toContain('client_secret=server-secret');
      return jsonResponse({
        access_token: 'access-1',
        refresh_token: 'refresh-1',
        expires_at: Math.floor(Date.now() / 1000) + 21600,
        athlete: { firstname: 'Ada', lastname: 'Lovelace' },
        scope: 'activity:write',
      });
    }) as typeof fetch;

    const resp = await handleStravaRequest(
      new Request('https://home-roads.test/api/strava/callback?code=once&state=abc123&scope=activity:write', {
        headers: { cookie: cookieHeader({ [STRAVA_COOKIE.state]: 'abc123' }) },
      }),
      { env: ENV, fetchImpl }
    );
    expect(resp.status).toBe(302);
    expect(resp.headers.get('Location')).toContain('strava=connected');
    const cookies = setCookieMap(resp);
    expect(cookies[STRAVA_COOKIE.access]).toBe('access-1');
    expect(cookies[STRAVA_COOKIE.refresh]).toBe('refresh-1');
    expect(cookies[STRAVA_COOKIE.athlete]).toBe('Ada Lovelace');
    const setCookie = resp.headers.getSetCookie().join('\n');
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).not.toContain('server-secret');
  });

  it('refreshes an expired access token during session lookup and persists the rotated refresh token', async () => {
    const now = 1_800_000_000;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      const body = String(init?.body);
      expect(body).toContain('grant_type=refresh_token');
      expect(body).toContain('refresh_token=refresh-old');
      return jsonResponse({
        access_token: 'access-2',
        refresh_token: 'refresh-2',
        expires_at: now + 21600,
      });
    }) as typeof fetch;

    const resp = await handleStravaRequest(
      new Request('https://home-roads.test/api/strava/session', {
        headers: {
          cookie: cookieHeader({
            [STRAVA_COOKIE.access]: 'access-old',
            [STRAVA_COOKIE.refresh]: 'refresh-old',
            [STRAVA_COOKIE.expires]: String(now - 10),
            [STRAVA_COOKIE.athlete]: 'Ada Lovelace',
          }),
        },
      }),
      { env: ENV, fetchImpl, nowSec: () => now }
    );
    const body = await resp.json();
    expect(body.connected).toBe(true);
    expect(body.athleteName).toBe('Ada Lovelace');
    expect(body.expiresAt).toBe(now + 21600);
    const cookies = setCookieMap(resp);
    expect(cookies[STRAVA_COOKIE.access]).toBe('access-2');
    expect(cookies[STRAVA_COOKIE.refresh]).toBe('refresh-2');
  });

  it('clears cookies when refresh fails so the rider is asked to reconnect', async () => {
    const now = 1_800_000_000;
    const resp = await handleStravaRequest(
      new Request('https://home-roads.test/api/strava/session', {
        headers: {
          cookie: cookieHeader({
            [STRAVA_COOKIE.refresh]: 'refresh-dead',
            [STRAVA_COOKIE.expires]: String(now - 10),
          }),
        },
      }),
      {
        env: ENV,
        nowSec: () => now,
        fetchImpl: (async () => jsonResponse({ message: 'Bad Request' }, 400)) as typeof fetch,
      }
    );
    const body = await resp.json();
    expect(body.connected).toBe(false);
    expect(setCookieMap(resp)[STRAVA_COOKIE.refresh]).toBe('');
  });

  it('refreshes before upload and retries once after a 401', async () => {
    const now = 1_800_000_000;
    let uploads = 0;
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const href = String(url);
      if (href === 'https://www.strava.com/oauth/token') {
        const body = String(init?.body);
        if (body.includes('refresh-1')) {
          return jsonResponse({
            access_token: 'access-fresh',
            refresh_token: 'refresh-2',
            expires_at: now + 21600,
          });
        }
        return jsonResponse({
          access_token: 'access-retry',
          refresh_token: 'refresh-3',
          expires_at: now + 21600,
        });
      }
      if (href.endsWith('/uploads')) {
        uploads += 1;
        const auth = new Headers(init?.headers).get('Authorization');
        if (uploads === 1) {
          expect(auth).toBe('Bearer access-fresh');
          return jsonResponse({ message: 'Authorization Error' }, 401);
        }
        expect(auth).toBe('Bearer access-retry');
        return jsonResponse({ id: 9, activity_id: 77, status: 'ready' }, 201);
      }
      throw new Error(`unexpected fetch ${href}`);
    }) as typeof fetch;

    const fitBase64 = btoa('fit');
    const resp = await handleStravaRequest(
      new Request('https://home-roads.test/api/strava/upload', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          cookie: cookieHeader({
            [STRAVA_COOKIE.access]: 'access-stale',
            [STRAVA_COOKIE.refresh]: 'refresh-1',
            [STRAVA_COOKIE.expires]: String(now - 5),
          }),
        },
        body: JSON.stringify({ name: 'Ride', description: 'test', fitBase64 }),
      }),
      { env: ENV, fetchImpl, nowSec: () => now }
    );
    const body = await resp.json();
    expect(body.ok).toBe(true);
    expect(body.activityId).toBe(77);
    expect(uploads).toBe(2);
    expect(setCookieMap(resp)[STRAVA_COOKIE.refresh]).toBe('refresh-3');
  });

  it('parses cookie headers used by the OAuth session', () => {
    expect(parseCookieHeader('a=1; hr_strava_rt=xyz')).toEqual({ a: '1', hr_strava_rt: 'xyz' });
  });
});
