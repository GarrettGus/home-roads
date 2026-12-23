export interface StravaUploadBody {
  id?: number;
  status?: string;
  error?: string | null;
  activity_id?: number | null;
}

export type StravaUploadPhase =
  | { phase: 'ready'; activityId: number }
  | { phase: 'error'; message: string }
  | { phase: 'processing'; detail: string };

export interface StravaUploadResult {
  ok: boolean;
  activityId?: number;
  pending?: boolean;
  unauthorized?: boolean;
  message: string;
}

export function stravaUnauthorizedMessage(status: number, detail?: string | null): string {
  const suffix = detail ? `: ${detail}` : '';
  return `Strava HTTP ${status}${suffix}. The access token was rejected or has expired.`;
}

/**
 * A Strava upload POST returns 201 as soon as the file is queued.
 * `activity_id` means it was processed; `error` means Strava rejected it.
 */
export function classifyStravaUpload(body: StravaUploadBody): StravaUploadPhase {
  if (body.error) {
    return { phase: 'error', message: body.error };
  }
  if (body.activity_id) {
    return { phase: 'ready', activityId: body.activity_id };
  }
  return {
    phase: 'processing',
    detail: body.status || 'Strava is still processing the upload.',
  };
}

async function readUploadBody(resp: Response): Promise<StravaUploadBody> {
  try {
    return (await resp.json()) as StravaUploadBody;
  } catch {
    return {};
  }
}

/**
 * Uploads a FIT file and polls GET /uploads/:id until Strava reports an
 * activity id or an error, or until the timeout.
 */
export async function uploadFitToStrava(
  bytes: Uint8Array,
  token: string,
  meta: { name: string; description: string },
  deps?: {
    fetchImpl?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
    timeoutMs?: number;
    intervalMs?: number;
  }
): Promise<StravaUploadResult> {
  const fetchImpl = deps?.fetchImpl ?? fetch;
  const sleep = deps?.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const timeoutMs = deps?.timeoutMs ?? 30000;
  const intervalMs = deps?.intervalMs ?? 1000;

  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const form = new FormData();
  form.append('file', new Blob([copy.buffer], { type: 'application/octet-stream' }), 'ride.fit');
  form.append('data_type', 'fit');
  form.append('name', meta.name);
  form.append('description', meta.description);

  const posted = await fetchImpl('https://www.strava.com/api/v3/uploads', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  const postedBody = await readUploadBody(posted);
  if (!posted.ok) {
    const detail = postedBody.error || postedBody.status;
    if (posted.status === 401) {
      return {
        ok: false,
        unauthorized: true,
        message: stravaUnauthorizedMessage(posted.status, detail),
      };
    }
    return {
      ok: false,
      message: detail ? `Strava HTTP ${posted.status}: ${detail}` : `Strava HTTP ${posted.status}`,
    };
  }

  const uploadId = postedBody.id;
  if (uploadId == null) {
    return { ok: false, message: 'Strava accepted the file but did not return an upload id.' };
  }

  const first = classifyStravaUpload(postedBody);
  if (first.phase === 'ready') {
    return { ok: true, activityId: first.activityId, message: `Strava activity ${first.activityId} is ready.` };
  }
  if (first.phase === 'error') {
    return { ok: false, message: first.message };
  }

  const deadline = Date.now() + timeoutMs;
  let lastDetail = first.detail;
  while (Date.now() < deadline) {
    await sleep(intervalMs);
    const polled = await fetchImpl(`https://www.strava.com/api/v3/uploads/${uploadId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const body = await readUploadBody(polled);
    if (!polled.ok) {
      const detail = body.error || body.status;
      if (polled.status === 401) {
        return {
          ok: false,
          unauthorized: true,
          message: stravaUnauthorizedMessage(polled.status, detail),
        };
      }
      return {
        ok: false,
        message: detail
          ? `Strava status HTTP ${polled.status}: ${detail}`
          : `Strava status HTTP ${polled.status}`,
      };
    }
    const phase = classifyStravaUpload(body);
    if (phase.phase === 'ready') {
      return { ok: true, activityId: phase.activityId, message: `Strava activity ${phase.activityId} is ready.` };
    }
    if (phase.phase === 'error') {
      return { ok: false, message: phase.message };
    }
    lastDetail = phase.detail;
  }

  return {
    ok: false,
    pending: true,
    message: `Strava is still processing upload ${uploadId}. ${lastDetail}`,
  };
}
