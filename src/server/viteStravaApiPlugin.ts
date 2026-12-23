import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';
import { loadEnv } from 'vite';
import { handleStravaRequest } from '../../api/_lib/stravaApi';

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

async function writeNodeResponse(res: ServerResponse, response: Response): Promise<void> {
  res.statusCode = response.status;
  const setCookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() === 'set-cookie') return;
    res.setHeader(key, value);
  });
  if (setCookies.length > 0) res.setHeader('Set-Cookie', setCookies);
  res.end(Buffer.from(await response.arrayBuffer()));
}

function applyStravaEnv(mode: string, root: string): void {
  const loaded = loadEnv(mode, root, '');
  for (const key of ['STRAVA_CLIENT_ID', 'STRAVA_CLIENT_SECRET', 'STRAVA_REDIRECT_URI']) {
    if (!process.env[key] && loaded[key]) process.env[key] = loaded[key];
  }
}

async function serveStravaApi(req: IncomingMessage, res: ServerResponse, next: () => void): Promise<void> {
  const url = req.url || '';
  if (!url.startsWith('/api/strava')) {
    next();
    return;
  }

  const host = req.headers.host || 'localhost';
  const protoHeader = req.headers['x-forwarded-proto'];
  const proto = Array.isArray(protoHeader) ? protoHeader[0] : protoHeader || 'http';
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value == null) continue;
    headers.set(key, Array.isArray(value) ? value.join(', ') : value);
  }

  const method = req.method || 'GET';
  const rawBody = method === 'GET' || method === 'HEAD' ? undefined : await readBody(req);
  const request = new Request(`${proto}://${host}${url}`, {
    method,
    headers,
    body: rawBody ? new Uint8Array(rawBody) : undefined,
  });
  const response = await handleStravaRequest(request);
  await writeNodeResponse(res, response);
}

export function viteStravaApiPlugin(): Plugin {
  return {
    name: 'home-roads-strava-api',
    configureServer(server) {
      applyStravaEnv(server.config.mode, server.config.root);
      server.middlewares.use((req, res, next) => {
        void serveStravaApi(req, res, next).catch(next);
      });
    },
    configurePreviewServer(server) {
      applyStravaEnv(server.config.mode, server.config.root);
      server.middlewares.use((req, res, next) => {
        void serveStravaApi(req, res, next).catch(next);
      });
    },
  };
}
