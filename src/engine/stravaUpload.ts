import {
  classifyStravaUpload,
  stravaUnauthorizedMessage,
  uploadFitToStrava,
  type StravaUploadBody,
  type StravaUploadPhase,
  type StravaUploadResult,
} from '../../api/_lib/stravaUpload';
import {
  accessTokenNeedsRefresh,
  parseStravaTokenResponse,
  stravaTokenErrorMessage,
  type StravaTokenResponse,
} from './stravaTokens';
import type { IntervalsIcuCredentials, StravaLocalOAuthCredentials } from '../types';

export {
  classifyStravaUpload,
  stravaUnauthorizedMessage,
  uploadFitToStrava,
  type StravaUploadBody,
  type StravaUploadPhase,
  type StravaUploadResult,
};

export interface IntervalsIcuUploadResult {
  ok: boolean;
  activityId?: string;
  unauthorized?: boolean;
  message: string;
}

export const STRAVA_BROWSER_CORS_NOTE =
  'Strava blocks direct browser requests to strava.com/oauth/token (CORS). Use server-side "Connect with Strava" (Vercel or local dev server with STRAVA_CLIENT_ID/STRAVA_CLIENT_SECRET) for automatic 6-hour token refresh, or paste a fresh personal access token / upload the .FIT manually on static hosts.';

/**
 * Exchanges a locally stored Strava OAuth refresh token (clientId + clientSecret + refreshToken)
 * for a fresh 6-hour access token.
 * Note: In standard browsers, Strava blocks cross-origin POSTs to https://www.strava.com/oauth/token
 * via CORS. Prefer the server-side `/api/strava/*` OAuth flow whenever available; if a browser
 * CORS/network TypeError occurs here, we surface a clear explanation without echoing any secrets.
 */
export async function refreshStravaAccessToken(
  creds: StravaLocalOAuthCredentials,
  deps?: { fetchImpl?: typeof fetch; nowSec?: () => number; tokenEndpoint?: string }
): Promise<StravaLocalOAuthCredentials> {
  const clientId = creds.clientId.trim();
  const clientSecret = creds.clientSecret.trim();
  const refreshToken = creds.refreshToken.trim();
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error('Strava Client ID, Client Secret, and Refresh Token are all required to auto-refresh.');
  }

  const fetchImpl = deps?.fetchImpl ?? fetch;
  const endpoint = deps?.tokenEndpoint ?? 'https://www.strava.com/oauth/token';
  const form = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });

  let resp: Response;
  try {
    resp = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
  } catch (err) {
    if (err instanceof TypeError || /failed to fetch|networkerror|load failed|cors/i.test(String(err))) {
      throw new Error(STRAVA_BROWSER_CORS_NOTE);
    }
    throw new Error('Could not reach Strava token endpoint. Check your network connection or use server-side Connect with Strava.');
  }

  let body: StravaTokenResponse = {};
  try {
    body = (await resp.json()) as StravaTokenResponse;
  } catch {
    body = {};
  }

  if (!resp.ok) {
    throw new Error(stravaTokenErrorMessage(resp.status, body));
  }

  const parsed = parseStravaTokenResponse(body, { refreshToken });
  if (!parsed) {
    throw new Error('Strava token endpoint returned an incomplete response.');
  }

  return {
    clientId,
    clientSecret,
    refreshToken: parsed.refreshToken,
    accessToken: parsed.accessToken,
    expiresAt: parsed.expiresAt,
  };
}

/**
 * Uploads a `.fit` ride using locally stored Strava OAuth credentials, automatically refreshing
 * expired 6-hour access tokens beforehand and retrying once if Strava returns HTTP 401.
 */
export async function uploadFitToStravaWithAutoRefresh(
  bytes: Uint8Array,
  creds: StravaLocalOAuthCredentials,
  meta: { name: string; description: string },
  deps?: {
    fetchImpl?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
    timeoutMs?: number;
    intervalMs?: number;
    nowSec?: () => number;
  }
): Promise<{ result: StravaUploadResult; updatedCreds: StravaLocalOAuthCredentials }> {
  const nowSec = deps?.nowSec ? deps.nowSec() : Math.floor(Date.now() / 1000);
  let activeCreds: StravaLocalOAuthCredentials = { ...creds };

  if (!activeCreds.accessToken || accessTokenNeedsRefresh(activeCreds.expiresAt, nowSec)) {
    activeCreds = await refreshStravaAccessToken(activeCreds, deps);
  }

  let result = await uploadFitToStrava(bytes, activeCreds.accessToken!, meta, deps);
  if (result.unauthorized) {
    activeCreds = await refreshStravaAccessToken(activeCreds, deps);
    result = await uploadFitToStrava(bytes, activeCreds.accessToken!, meta, deps);
  }

  return { result, updatedCreds: activeCreds };
}

/**
 * Encodes HTTP Basic Auth header for Intervals.icu (`API_KEY:<apiKey>`).
 */
export function encodeBasicAuthHeader(username: string, password: string): string {
  const raw = `${username}:${password}`;
  if (typeof btoa === 'function') {
    return `Basic ${btoa(raw)}`;
  }
  return `Basic ${Buffer.from(raw, 'utf8').toString('base64')}`;
}

/**
 * Uploads a binary `.fit` file directly to Intervals.icu via API Key + Athlete ID.
 * Endpoint: POST https://intervals.icu/api/v1/athlete/{athleteId}/activities
 */
export async function uploadFitToIntervalsIcu(
  bytes: Uint8Array,
  creds: IntervalsIcuCredentials,
  meta: { name: string; description?: string; filename?: string },
  deps?: { fetchImpl?: typeof fetch }
): Promise<IntervalsIcuUploadResult> {
  const athleteId = creds.athleteId.trim() || '0';
  const apiKey = creds.apiKey.trim();
  if (!apiKey) {
    return {
      ok: false,
      unauthorized: true,
      message: 'Add your Intervals.icu API key in Profiles & Fun → Sync Settings first.',
    };
  }

  const fetchImpl = deps?.fetchImpl ?? fetch;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const form = new FormData();
  form.append(
    'file',
    new Blob([copy.buffer], { type: 'application/octet-stream' }),
    meta.filename || 'ride.fit'
  );
  if (meta.name) form.append('name', meta.name);
  if (meta.description) form.append('description', meta.description);

  const url = `https://intervals.icu/api/v1/athlete/${encodeURIComponent(athleteId)}/activities`;
  const resp = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Authorization: encodeBasicAuthHeader('API_KEY', apiKey),
    },
    body: form,
  });

  let body: Record<string, unknown> = {};
  try {
    body = (await resp.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }

  if (!resp.ok) {
    const detail =
      typeof body.error === 'string'
        ? body.error
        : typeof body.message === 'string'
        ? body.message
        : '';
    if (resp.status === 401 || resp.status === 403) {
      return {
        ok: false,
        unauthorized: true,
        message: detail
          ? `Intervals.icu HTTP ${resp.status}: ${detail}`
          : `Intervals.icu HTTP ${resp.status}: check your API key and Athlete ID.`,
      };
    }
    return {
      ok: false,
      message: detail ? `Intervals.icu HTTP ${resp.status}: ${detail}` : `Intervals.icu HTTP ${resp.status}`,
    };
  }

  const activityId =
    typeof body.id === 'string' || typeof body.id === 'number' ? String(body.id) : undefined;
  return {
    ok: true,
    activityId,
    message: activityId
      ? `Uploaded to Intervals.icu (activity ${activityId}).`
      : 'Uploaded to Intervals.icu!',
  };
}
