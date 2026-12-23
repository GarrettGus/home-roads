import { uploadFitToStrava } from '../engine/stravaUpload';
import {
  accessTokenNeedsRefresh,
  grantedScopeIncludes,
  parseStravaTokenResponse,
  stravaTokenErrorMessage,
  type StravaTokenResponse,
  type StravaTokenSet,
} from '../engine/stravaTokens';
import {
  appendCookies,
  clearCookie,
  clearTokenCookies,
  oauthStateCookie,
  parseCookieHeader,
  requestIsSecure,
  requestOrigin,
  serializeCookie,
  STRAVA_COOKIE,
  tokenCookies,
} from './stravaCookies';

const STRAVA_AUTHORIZE_URL = 'https://www.strava.com/oauth/authorize';
const STRAVA_TOKEN_URL = 'https://www.strava.com/oauth/token';
const STRAVA_REVOKE_URL = 'https://www.strava.com/oauth/revoke';
const STRAVA_SCOPE = 'activity:write';
const MAX_UPLOAD_JSON_BYTES = 4_000_000;

export interface StravaApiEnv {
  clientId: string;
  clientSecret: string;
  redirectUri?: string;
}

export interface StravaApiDeps {
  env?: StravaApiEnv | null;
  fetchImpl?: typeof fetch;
  nowSec?: () => number;
  randomState?: () => string;
}

interface SessionTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  athleteName: string;
  scope: string;
}

export function readStravaEnv(
  source: Record<string, string | undefined> = process.env
): StravaApiEnv | null {
  const clientId = source.STRAVA_CLIENT_ID?.trim() || '';
  const clientSecret = source.STRAVA_CLIENT_SECRET?.trim() || '';
  if (!clientId || !clientSecret) return null;
  const redirectUri = source.STRAVA_REDIRECT_URI?.trim() || undefined;
  return { clientId, clientSecret, redirectUri };
}

function json(data: unknown, status = 200, cookies: string[] = []): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  appendCookies(headers, cookies);
  return new Response(JSON.stringify(data), { status, headers });
}

function redirect(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ Location: location, 'Cache-Control': 'no-store' });
  appendCookies(headers, cookies);
  return new Response(null, { status: 302, headers });
}

function appRedirect(req: Request, query: Record<string, string>): string {
  const url = new URL('/', requestOrigin(req));
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  return url.toString();
}

function callbackUri(req: Request, env: StravaApiEnv): string {
  return env.redirectUri || `${requestOrigin(req)}/api/strava/callback`;
}

function randomState(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function readSession(req: Request): SessionTokens | null {
  const cookies = parseCookieHeader(req.headers.get('cookie'));
  const refreshToken = cookies[STRAVA_COOKIE.refresh] || '';
  if (!refreshToken) return null;
  return {
    accessToken: cookies[STRAVA_COOKIE.access] || '',
    refreshToken,
    expiresAt: Number(cookies[STRAVA_COOKIE.expires] || 0),
    athleteName: cookies[STRAVA_COOKIE.athlete] || '',
    scope: cookies[STRAVA_COOKIE.scope] || '',
  };
}

function sessionCookies(tokens: StravaTokenSet, secure: boolean): string[] {
  return tokenCookies(tokens).map((c) => serializeCookie(c, { secure }));
}

async function postStravaToken(
  params: Record<string, string>,
  fetchImpl: typeof fetch
): Promise<{ ok: boolean; status: number; body: StravaTokenResponse }> {
  const resp = await fetchImpl(STRAVA_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  let body: StravaTokenResponse = {};
  try {
    body = (await resp.json()) as StravaTokenResponse;
  } catch {
    body = {};
  }
  return { ok: resp.ok, status: resp.status, body };
}

async function refreshSession(
  session: SessionTokens,
  env: StravaApiEnv,
  fetchImpl: typeof fetch
): Promise<{ tokens: StravaTokenSet | null; error: string | null }> {
  const result = await postStravaToken(
    {
      client_id: env.clientId,
      client_secret: env.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: session.refreshToken,
    },
    fetchImpl
  );
  if (!result.ok) {
    return { tokens: null, error: stravaTokenErrorMessage(result.status, result.body) };
  }
  const tokens = parseStravaTokenResponse(result.body, session);
  if (!tokens) return { tokens: null, error: 'Strava refresh did not return a usable token pair.' };
  return { tokens, error: null };
}

async function ensureFreshSession(
  req: Request,
  env: StravaApiEnv,
  deps: StravaApiDeps
): Promise<{ session: SessionTokens | null; cookies: string[]; error: string | null; status: number }> {
  const session = readSession(req);
  if (!session) {
    return { session: null, cookies: [], error: 'Strava is not connected.', status: 401 };
  }
  const nowSec = deps.nowSec ?? (() => Math.floor(Date.now() / 1000));
  if (session.accessToken && !accessTokenNeedsRefresh(session.expiresAt, nowSec())) {
    return { session, cookies: [], error: null, status: 200 };
  }
  const fetchImpl = deps.fetchImpl ?? fetch;
  const refreshed = await refreshSession(session, env, fetchImpl);
  if (!refreshed.tokens) {
    const secure = requestIsSecure(req);
    return {
      session: null,
      cookies: clearTokenCookies({ secure }),
      error: refreshed.error || 'Could not refresh the Strava access token. Connect Strava again.',
      status: 401,
    };
  }
  return {
    session: refreshed.tokens,
    cookies: sessionCookies(refreshed.tokens, requestIsSecure(req)),
    error: null,
    status: 200,
  };
}

async function revokeRefreshToken(
  env: StravaApiEnv,
  refreshToken: string,
  fetchImpl: typeof fetch
): Promise<void> {
  const basic = btoa(`${env.clientId}:${env.clientSecret}`);
  try {
    await fetchImpl(STRAVA_REVOKE_URL, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ token: refreshToken, token_type_hint: 'refresh_token' }),
    });
  } catch {
    // Local disconnect still proceeds if Strava revoke is unreachable.
  }
}

function decodeFitBase64(fitBase64: string): Uint8Array | null {
  try {
    const binary = atob(fitBase64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

async function handleStatus(req: Request, env: StravaApiEnv | null): Promise<Response> {
  return json({
    configured: Boolean(env),
    redirectUri: env ? callbackUri(req, env) : null,
  });
}

async function handleSession(req: Request, env: StravaApiEnv | null, deps: StravaApiDeps): Promise<Response> {
  if (!env) {
    return json({ configured: false, connected: false, athleteName: null, expiresAt: null });
  }
  const fresh = await ensureFreshSession(req, env, deps);
  if (!fresh.session) {
    return json(
      { configured: true, connected: false, athleteName: null, expiresAt: null, error: fresh.error },
      200,
      fresh.cookies
    );
  }
  return json(
    {
      configured: true,
      connected: true,
      athleteName: fresh.session.athleteName || null,
      expiresAt: fresh.session.expiresAt,
    },
    200,
    fresh.cookies
  );
}

async function handleAuthorize(req: Request, env: StravaApiEnv | null, deps: StravaApiDeps): Promise<Response> {
  if (!env) {
    return redirect(appRedirect(req, { strava: 'error', reason: 'oauth_unconfigured' }));
  }
  const state = (deps.randomState ?? randomState)();
  const secure = requestIsSecure(req);
  const authorize = new URL(STRAVA_AUTHORIZE_URL);
  authorize.searchParams.set('client_id', env.clientId);
  authorize.searchParams.set('redirect_uri', callbackUri(req, env));
  authorize.searchParams.set('response_type', 'code');
  authorize.searchParams.set('approval_prompt', 'auto');
  authorize.searchParams.set('scope', STRAVA_SCOPE);
  authorize.searchParams.set('state', state);
  return redirect(authorize.toString(), [serializeCookie(oauthStateCookie(state), { secure })]);
}

async function handleCallback(req: Request, env: StravaApiEnv | null, deps: StravaApiDeps): Promise<Response> {
  const secure = requestIsSecure(req);
  const clearState = clearCookie(STRAVA_COOKIE.state, { secure });
  if (!env) {
    return redirect(appRedirect(req, { strava: 'error', reason: 'oauth_unconfigured' }), [clearState]);
  }

  const url = new URL(req.url);
  const error = url.searchParams.get('error');
  if (error) {
    return redirect(appRedirect(req, { strava: 'error', reason: error }), [clearState]);
  }

  const code = url.searchParams.get('code') || '';
  const state = url.searchParams.get('state') || '';
  const cookies = parseCookieHeader(req.headers.get('cookie'));
  if (!code || !state || state !== cookies[STRAVA_COOKIE.state]) {
    return redirect(appRedirect(req, { strava: 'error', reason: 'invalid_state' }), [clearState]);
  }

  const granted = url.searchParams.get('scope') || '';
  if (granted && !grantedScopeIncludes(granted, 'activity:write')) {
    return redirect(appRedirect(req, { strava: 'error', reason: 'missing_scope' }), [clearState]);
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const exchanged = await postStravaToken(
    {
      client_id: env.clientId,
      client_secret: env.clientSecret,
      code,
      grant_type: 'authorization_code',
    },
    fetchImpl
  );
  if (!exchanged.ok) {
    return redirect(appRedirect(req, { strava: 'error', reason: 'token_exchange' }), [clearState]);
  }
  const tokens = parseStravaTokenResponse(exchanged.body);
  if (!tokens) {
    return redirect(appRedirect(req, { strava: 'error', reason: 'token_exchange' }), [clearState]);
  }
  if (tokens.scope && !grantedScopeIncludes(tokens.scope, 'activity:write')) {
    return redirect(appRedirect(req, { strava: 'error', reason: 'missing_scope' }), [clearState]);
  }

  return redirect(appRedirect(req, { strava: 'connected' }), [
    clearState,
    ...sessionCookies(tokens, secure),
  ]);
}

async function handleDisconnect(req: Request, env: StravaApiEnv | null, deps: StravaApiDeps): Promise<Response> {
  const secure = requestIsSecure(req);
  const session = readSession(req);
  if (env && session?.refreshToken) {
    await revokeRefreshToken(env, session.refreshToken, deps.fetchImpl ?? fetch);
  }
  return json({ ok: true, connected: false }, 200, clearTokenCookies({ secure }));
}

async function handleUpload(req: Request, env: StravaApiEnv | null, deps: StravaApiDeps): Promise<Response> {
  if (!env) {
    return json({ ok: false, message: 'Strava OAuth is not configured on this deployment.' }, 503);
  }
  const fresh = await ensureFreshSession(req, env, deps);
  if (!fresh.session) {
    return json({ ok: false, unauthorized: true, message: fresh.error || 'Connect Strava first.' }, 401, fresh.cookies);
  }

  const raw = await req.text();
  if (raw.length > MAX_UPLOAD_JSON_BYTES) {
    return json({ ok: false, message: 'Ride file is too large to upload.' }, 413, fresh.cookies);
  }

  let payload: { name?: string; description?: string; fitBase64?: string };
  try {
    payload = JSON.parse(raw) as { name?: string; description?: string; fitBase64?: string };
  } catch {
    return json({ ok: false, message: 'Upload request was not valid JSON.' }, 400, fresh.cookies);
  }

  const bytes = payload.fitBase64 ? decodeFitBase64(payload.fitBase64) : null;
  if (!bytes || bytes.byteLength === 0) {
    return json({ ok: false, message: 'Upload request did not include a FIT file.' }, 400, fresh.cookies);
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const meta = {
    name: payload.name?.trim() || 'Home Roads ride',
    description: payload.description?.trim() || 'Recorded with Home Roads',
  };

  let result = await uploadFitToStrava(bytes, fresh.session.accessToken, meta, { fetchImpl });
  let cookies = fresh.cookies;

  if (!result.ok && result.unauthorized) {
    const retried = await refreshSession(fresh.session, env, fetchImpl);
    if (!retried.tokens) {
      return json(
        {
          ok: false,
          unauthorized: true,
          message: retried.error || 'Strava rejected the access token. Connect Strava again.',
        },
        401,
        clearTokenCookies({ secure: requestIsSecure(req) })
      );
    }
    cookies = sessionCookies(retried.tokens, requestIsSecure(req));
    result = await uploadFitToStrava(bytes, retried.tokens.accessToken, meta, { fetchImpl });
  }

  return json(result, result.ok ? 200 : result.unauthorized ? 401 : 502, cookies);
}

export async function handleStravaRequest(req: Request, deps: StravaApiDeps = {}): Promise<Response> {
  const env = deps.env === undefined ? readStravaEnv() : deps.env;
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method.toUpperCase();

  if (path.endsWith('/api/strava/status') && method === 'GET') return handleStatus(req, env);
  if (path.endsWith('/api/strava/session') && method === 'GET') return handleSession(req, env, deps);
  if (path.endsWith('/api/strava/authorize') && method === 'GET') return handleAuthorize(req, env, deps);
  if (path.endsWith('/api/strava/callback') && method === 'GET') return handleCallback(req, env, deps);
  if (path.endsWith('/api/strava/disconnect') && method === 'POST') return handleDisconnect(req, env, deps);
  if (path.endsWith('/api/strava/upload') && method === 'POST') return handleUpload(req, env, deps);

  if (path.includes('/api/strava/')) {
    return json({ ok: false, message: 'Method not allowed.' }, 405);
  }
  return json({ ok: false, message: 'Not found.' }, 404);
}
