export interface StravaOAuthStatus {
  configured: boolean;
  connected: boolean;
  athleteName: string | null;
  expiresAt: number | null;
}

export interface StravaOAuthReturn {
  kind: 'connected' | 'error';
  reason?: string;
}

const EMPTY_STATUS: StravaOAuthStatus = {
  configured: false,
  connected: false,
  athleteName: null,
  expiresAt: null,
};

export function stravaApiUrl(path: string, baseUrl = import.meta.env.BASE_URL): string {
  const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  return `${base}api/strava/${path.replace(/^\//, '')}`;
}

export function stravaOAuthErrorMessage(reason: string | undefined): string {
  switch (reason) {
    case 'access_denied':
      return 'Strava authorization was cancelled.';
    case 'oauth_unconfigured':
      return 'Strava OAuth is not configured on this deployment. Paste a personal access token, or add the Vercel env vars.';
    case 'invalid_state':
      return 'Strava login expired or was interrupted. Try Connect with Strava again.';
    case 'missing_scope':
      return 'Home Roads needs Strava activity upload permission (activity:write). Reconnect and leave that box checked.';
    case 'token_exchange':
      return 'Could not finish Strava login. Check the Vercel Strava client ID, secret, and callback URL.';
    default:
      return reason
        ? `Strava login failed (${reason}).`
        : 'Strava login failed. Try Connect with Strava again.';
  }
}

export function consumeStravaOAuthReturn(
  search = typeof location === 'undefined' ? '' : location.search
): StravaOAuthReturn | null {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const flag = params.get('strava');
  if (flag !== 'connected' && flag !== 'error') return null;
  return { kind: flag, reason: params.get('reason') || undefined };
}

export function clearStravaOAuthReturnFromUrl(): void {
  if (typeof location === 'undefined' || typeof history === 'undefined') return;
  const url = new URL(location.href);
  if (!url.searchParams.has('strava') && !url.searchParams.has('reason')) return;
  url.searchParams.delete('strava');
  url.searchParams.delete('reason');
  history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
}

async function readJson(resp: Response): Promise<Record<string, unknown>> {
  try {
    return (await resp.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export async function fetchStravaOAuthStatus(
  fetchImpl: typeof fetch = fetch,
  baseUrl = import.meta.env.BASE_URL
): Promise<StravaOAuthStatus> {
  try {
    const resp = await fetchImpl(stravaApiUrl('session', baseUrl), {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (!resp.ok) return { ...EMPTY_STATUS };
    const body = await readJson(resp);
    return {
      configured: Boolean(body.configured),
      connected: Boolean(body.connected),
      athleteName: typeof body.athleteName === 'string' ? body.athleteName : null,
      expiresAt: typeof body.expiresAt === 'number' ? body.expiresAt : null,
    };
  } catch {
    return { ...EMPTY_STATUS };
  }
}

/** How long the app shows "checking" (and an upload waits) before it carries on without a status. */
export const STRAVA_STATUS_WAIT_MS = 10_000;

/**
 * True once `work` settles, false if it is still pending after `ms`.
 * It never cancels `work`: the session endpoint may be renewing tokens, and
 * aborting would throw away the Set-Cookie that carries the new refresh token.
 */
export function settlesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    const done = () => {
      clearTimeout(timer);
      resolve(true);
    };
    work.then(done, done);
  });
}

export async function disconnectStravaOAuth(
  fetchImpl: typeof fetch = fetch,
  baseUrl = import.meta.env.BASE_URL
): Promise<boolean> {
  try {
    const resp = await fetchImpl(stravaApiUrl('disconnect', baseUrl), {
      method: 'POST',
      credentials: 'same-origin',
    });
    return resp.ok;
  } catch {
    return false;
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export async function uploadFitViaStravaSession(
  bytes: Uint8Array,
  meta: { name: string; description: string },
  deps?: { fetchImpl?: typeof fetch; baseUrl?: string }
): Promise<{ ok: boolean; activityId?: number; pending?: boolean; unauthorized?: boolean; message: string }> {
  const fetchImpl = deps?.fetchImpl ?? fetch;
  const resp = await fetchImpl(stravaApiUrl('upload', deps?.baseUrl ?? import.meta.env.BASE_URL), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: meta.name,
      description: meta.description,
      fitBase64: bytesToBase64(bytes),
    }),
  });
  const body = await readJson(resp);
  if (typeof body.message === 'string' && typeof body.ok === 'boolean') {
    return {
      ok: body.ok,
      activityId: typeof body.activityId === 'number' ? body.activityId : undefined,
      pending: Boolean(body.pending),
      unauthorized: Boolean(body.unauthorized) || resp.status === 401,
      message: body.message,
    };
  }
  if (resp.status === 401) {
    return {
      ok: false,
      unauthorized: true,
      message: 'Strava session expired. Connect Strava again in Profiles & Fun.',
    };
  }
  return {
    ok: false,
    message: `Strava upload HTTP ${resp.status}`,
  };
}

export function manualTokenRejectedMessage(oauthConfigured = false): string {
  if (oauthConfigured) {
    return 'Strava rejected this access token. Personal tokens expire about every 6 hours. Connect with Strava, or paste a new token in Profiles & Fun.';
  }
  return 'Strava rejected this access token. Personal tokens expire about every 6 hours. Paste a new token in Profiles & Fun, or download the .FIT and upload it on Strava.';
}
