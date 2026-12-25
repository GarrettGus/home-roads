import { describe, expect, it } from 'vitest';
import workerSource from '../public/sw.js?raw';

type Files = Record<string, string>;
interface FakeEvent { request: { url: string; method: string; mode: string }; done: Promise<unknown>[]; answer?: Promise<Response> }

const text = async (res: Response | undefined) => (res ? res.text() : undefined);
const html = (n: string) => `<link href="/x.css"><script src="${n}.js"></script><link href="${n}.css">`;
/** One deploy: a page, its script and style, one lazily loaded file, and one that never changes. */
const deploy = (base: string, v: string): Files => ({
  [base]: html(`${base}assets/main-${v}`),
  [`${base}assets/main-${v}.js`]: `import("./pack-${v}.js"); "${base}assets/trees-same.bin"`,
  [`${base}assets/main-${v}.css`]: `css ${v}`,
  [`${base}assets/pack-${v}.js`]: `pack ${v}`,
  [`${base}assets/trees-same.bin`]: 'trees',
  [`${base}icon.svg`]: 'icon',
  [`${base}manifest.webmanifest`]: 'manifest',
});

/** Runs the real worker against a pretend server and pretend Cache API. */
function device(base = '/') {
  const origin = 'https://app.test';
  const stores = new Map<string, Map<string, Response>>();
  const net = { files: {} as Files, down: false, hang: null as RegExp | null, full: false, log: [] as string[] };
  const abs = (r: string | { url: string }) => new URL(typeof r === 'string' ? r : r.url, origin + base).href;
  const fetchFake = async (r: string | { url: string }) => {
    const path = new URL(abs(r)).pathname;
    net.log.push(path);
    if (net.hang?.test(path)) return new Promise<Response>(() => {});
    if (net.down) throw new TypeError('offline');
    const found = path in net.files;
    const res = new Response(found ? net.files[path] : 'missing', { status: found ? 200 : 404 });
    const basic = (x: Response): Response => {
      const clone = x.clone.bind(x);
      Object.defineProperty(x, 'type', { value: 'basic' });
      return Object.assign(x, { clone: () => basic(clone()) });
    };
    return basic(res);
  };
  const open = async (name: string) => {
    const m = stores.get(name) ?? stores.set(name, new Map()).get(name)!;
    const cache = {
      match: async (r: string | { url: string }) => m.get(abs(r))?.clone(),
      put: async (r: string | { url: string }, res: Response) => {
        if (net.full) throw new DOMException('full', 'QuotaExceededError');
        m.set(abs(r), res);
      },
      addAll: async (rs: string[]) => { for (const r of rs) await cache.put(r, await fetchFake(r)); },
      keys: async () => [...m.keys()].map((url) => ({ url })),
      delete: async (r: string | { url: string }) => m.delete(abs(r)),
    };
    return cache;
  };
  const caches = { open, keys: async () => [...stores.keys()], delete: async (k: string) => stores.delete(k) };
  const on: Record<string, (e: unknown) => void> = {};
  const self = {
    location: { href: `${origin}${base}sw.js`, origin },
    skipWaiting: () => {},
    clients: { claim: async () => {} },
    addEventListener: (type: string, fn: (e: unknown) => void) => { on[type] = fn; },
  };
  new Function('self', 'caches', 'fetch', 'console', workerSource)(self, caches, fetchFake, { warn: () => {} });

  const life = async (type: string) => {
    const done: Promise<unknown>[] = [];
    on[type]({ waitUntil: (p: Promise<unknown>) => done.push(p) });
    await Promise.all(done);
  };
  const request = (path: string, mode = 'cors') => {
    const e: FakeEvent & Record<string, unknown> = {
      request: { url: origin + path, method: 'GET', mode },
      done: [],
      waitUntil: (p: Promise<unknown>) => e.done.push(p),
      respondWith: (p: Promise<Response>) => { e.answer = p; },
    };
    on.fetch(e);
    return e;
  };
  return {
    net,
    stores,
    start: async () => { await life('install'); await life('activate'); },
    request,
    get: async (path: string, mode?: string) => {
      const e = request(path, mode);
      const res = await e.answer;
      await Promise.all(e.done);
      return res;
    },
    stored: () => [...(stores.get('home-roads-shell-v3')?.keys() ?? [])].map((u) => new URL(u).pathname).sort(),
  };
}

describe.each(['/', '/home-roads/'])('Offline start at %s', (base) => {
  it('works after one visit, without storing files that visit did not need', async () => {
    const d = device(base);
    d.net.files = deploy(base, 'a');
    await d.start();
    d.net.down = true;
    expect(await text(await d.get(base, 'navigate'))).toBe(d.net.files[base]);
    expect(await text(await d.get(`${base}?strava=connected`, 'navigate'))).toBe(d.net.files[base]);
    expect(await text(await d.get(`${base}assets/main-a.js`))).toContain('pack-a');
    expect(await text(await d.get(`${base}assets/main-a.css`))).toBe('css a');
    expect(d.stored().some((u) => /pack|trees/.test(u))).toBe(false);
  });

  it('opens a new deploy straight away and keeps only the last two', async () => {
    const d = device(base);
    d.net.files = deploy(base, 'a');
    await d.start();
    await d.get(`${base}assets/pack-a.js`);
    await d.get(`${base}assets/trees-same.bin`);
    d.net.files = deploy(base, 'b');
    expect(await text(await d.get(base, 'navigate'))).toContain('main-b');
    // A tab still running the old version can load its files, which the server no longer has.
    expect(await text(await d.get(`${base}assets/pack-a.js`))).toBe('pack a');
    d.net.files = deploy(base, 'c');
    expect(await text(await d.get(base, 'navigate'))).toContain('main-c');
    expect(d.stored().filter((u) => /-a\./.test(u))).toEqual([]);
    expect(d.stored()).toEqual(expect.arrayContaining([`${base}assets/main-b.js`, `${base}assets/main-c.js`, `${base}assets/trees-same.bin`]));
  });
});

describe('Bad connections', () => {
  const ready = async () => {
    const d = device();
    d.net.files = deploy('/', 'a');
    await d.start();
    return d;
  };

  it('opens the stored page when the network never answers', async () => {
    const d = await ready();
    d.net.hang = /./;
    expect(await text(await d.request('/', 'navigate').answer)).toContain('main-a');
  });

  it.each([['hangs', /main-b\.js/], ['is missing', null]])('keeps the old version while a file of the new one %s', async (_name, hang) => {
    const d = await ready();
    d.net.files = deploy('/', 'b');
    d.net.hang = hang;
    if (!hang) delete d.net.files['/assets/main-b.js'];
    expect(await text(await d.request('/', 'navigate').answer)).toContain('main-a');
    d.net.hang = null;
    d.net.files = deploy('/', 'b');
    expect(await text(await d.get('/', 'navigate'))).toContain('main-b');
  });

  it('never opens a stored page whose files are gone', async () => {
    const d = await ready();
    d.stores.get('home-roads-shell-v3')!.delete('https://app.test/assets/main-a.js');
    d.net.down = true;
    await expect(d.request('/', 'navigate').answer).rejects.toThrow('offline');
    d.net.down = false;
    await d.get('/', 'navigate');
    expect(d.stored()).toContain('/assets/main-a.js');
  });

  it('still opens a new deploy when the device is full', async () => {
    const d = await ready();
    d.net.files = deploy('/', 'b');
    d.net.full = true;
    expect(await text(await d.get('/', 'navigate'))).toContain('main-b');
    d.net.down = true;
    expect(await text(await d.get('/', 'navigate'))).toContain('main-a');
  });
});

describe('Requests', () => {
  it('asks for a hashed file once, and leaves the API and other sites alone', async () => {
    const d = device();
    d.net.files = deploy('/', 'a');
    await d.start();
    await d.get('/assets/pack-a.js');
    d.net.log.length = 0;
    await d.get('/assets/pack-a.js');
    await d.get('/assets/main-a.js');
    expect(d.net.log).toEqual([]);
    expect(d.request('/api/strava/status').answer).toBeUndefined();
    expect(d.request('/api/strava/callback', 'navigate').answer).toBeUndefined();
    expect(d.stored().some((u) => u.includes('/api/'))).toBe(false);
  });

  it('removes only its own old caches', async () => {
    const d = device();
    d.stores.set('home-roads-shell-v2', new Map()).set('another-app', new Map());
    d.net.files = deploy('/', 'a');
    await d.start();
    expect([...d.stores.keys()].sort()).toEqual(['another-app', 'home-roads-shell-v3']);
  });
});
