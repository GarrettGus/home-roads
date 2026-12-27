export interface QzParsedTelemetry {
  powerW?: number;
  cadenceRpm?: number;
  resistancePct?: number;
  hrBpm?: number;
}

export type QzConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'error';

export interface QzSocketLike {
  readyState: number;
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  close(code?: number, reason?: string): void;
}

const DEFAULT_RECONNECT_DELAYS_MS = [1500, 3000, 6000, 10000, 15000];
export const DEFAULT_MAX_RECONNECT_ATTEMPTS = 5;

/**
 * Returns a Mixed Content warning when the app is served over HTTPS and the user
 * enters an insecure ws:// WebSocket URL (browsers block ws:// from https:// pages).
 */
export function getQzMixedContentWarning(
  wsUrl: string,
  pageProtocol = typeof location !== 'undefined' ? location.protocol : ''
): string | null {
  if (pageProtocol !== 'https:') return null;
  const trimmed = wsUrl.trim().toLowerCase();
  if (!trimmed.startsWith('ws://')) return null;
  return 'Mixed Content: this page is on HTTPS, so browsers block ws:// connections (e.g. ws://192.168.x.x:7681). Run Home Roads over local HTTP on your LAN, or put QZ behind a TLS wss:// reverse proxy.';
}

/**
 * Validates and normalizes a WebSocket URL (must use ws:// or wss://).
 */
export function validateWebSocketUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Enter a WebSocket URL (for example ws://192.168.1.50:7681).');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid WebSocket URL. Expected ws://host:port or wss://host/path.');
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error('WebSocket URL must start with ws:// or wss://.');
  }
  return parsed.toString();
}

function extractNumeric(val: unknown): number | undefined {
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : undefined;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return undefined;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : undefined;
  }
  if (val && typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    for (const key of ['value', 'val', 'current', 'avg', 'raw']) {
      if (key in obj) {
        const n = extractNumeric(obj[key]);
        if (n !== undefined) return n;
      }
    }
  }
  return undefined;
}

function readFirstField(sources: Record<string, unknown>[], keys: string[]): number | undefined {
  for (const src of sources) {
    for (const key of keys) {
      if (key in src) {
        const n = extractNumeric(src[key]);
        if (n !== undefined) return n;
      }
    }
    // Case-insensitive fallback
    const lowerMap = new Map<string, unknown>();
    for (const [k, v] of Object.entries(src)) {
      lowerMap.set(k.toLowerCase(), v);
    }
    for (const key of keys) {
      const kLower = key.toLowerCase();
      if (lowerMap.has(kLower)) {
        const n = extractNumeric(lowerMap.get(kLower));
        if (n !== undefined) return n;
      }
    }
  }
  return undefined;
}

/**
 * Parses common JSON telemetry frames from QDomyos-Zwift (QZ), Peloton WebSocket relays,
 * and generic bike telemetry WebSockets. Returns null if the message carries no bike metrics.
 */
export function parseQzTelemetryFrame(raw: string | Record<string, unknown>): QzParsedTelemetry | null {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;

  const root = obj as Record<string, unknown>;
  const sources: Record<string, unknown>[] = [];
  for (const nestedKey of ['content', 'data', 'telemetry', 'metrics', 'bike', 'values']) {
    const candidate = root[nestedKey];
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      sources.push(candidate as Record<string, unknown>);
    }
  }
  sources.push(root);

  const out: QzParsedTelemetry = {};

  const power = readFirstField(sources, [
    'watts',
    'watt',
    'power',
    'powerW',
    'power_w',
    'instantaneous_power',
    'instantaneousPower',
    'output',
    'watts_instant',
  ]);
  if (power !== undefined && power >= 0 && power <= 3000) {
    out.powerW = Math.round(power);
  }

  const cadence = readFirstField(sources, [
    'cadence',
    'cadenceRpm',
    'cadence_rpm',
    'rpm',
    'instantaneous_cadence',
    'instantaneousCadence',
  ]);
  if (cadence !== undefined && cadence >= 0 && cadence <= 250) {
    out.cadenceRpm = Math.round(cadence * 2) / 2;
  }

  const resistance = readFirstField(sources, [
    'peloton_resistance',
    'pelotonResistance',
    'resistancePct',
    'resistance_pct',
    'resistance',
    'res',
    'requested_peloton_resistance',
  ]);
  if (resistance !== undefined && resistance >= 0 && resistance <= 100) {
    out.resistancePct = Math.round(resistance);
  }

  const hr = readFirstField(sources, [
    'hrBpm',
    'hr',
    'heart',
    'heartrate',
    'heartRate',
    'heart_rate',
    'bpm',
  ]);
  if (hr !== undefined && hr > 25 && hr <= 240) {
    out.hrBpm = Math.round(hr);
  }

  if (
    out.powerW === undefined &&
    out.cadenceRpm === undefined &&
    out.resistancePct === undefined &&
    out.hrBpm === undefined
  ) {
    return null;
  }
  return out;
}

export interface QzAdapterCallbacks {
  onTelemetry: (pkt: QzParsedTelemetry) => void;
  onStateChange: (state: QzConnectionState, error?: string | null) => void;
  wsFactory?: (url: string) => QzSocketLike;
  reconnectDelaysMs?: number[];
  maxReconnectAttempts?: number;
}

/**
 * WebSocket / QDomyos-Zwift (QZ) telemetry adapter with capped exponential-backoff auto-reconnect.
 * Allows iPad / iOS Safari users without Web Bluetooth (or riders running QZ) to stream live
 * watts, cadence, resistance, and HR into Home Roads.
 */
export class QzWebSocketAdapter {
  private socket: QzSocketLike | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private wantConnected = false;
  private _url = '';
  private _state: QzConnectionState = 'disconnected';
  private _lastError: string | null = null;
  private cb: QzAdapterCallbacks;
  private delays: number[];
  private maxReconnectAttempts: number;

  constructor(callbacks: QzAdapterCallbacks) {
    this.cb = callbacks;
    this.delays = callbacks.reconnectDelaysMs ?? DEFAULT_RECONNECT_DELAYS_MS;
    this.maxReconnectAttempts = Math.max(
      0,
      callbacks.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS
    );
  }

  public get state(): QzConnectionState {
    return this._state;
  }

  public get url(): string {
    return this._url;
  }

  public get lastError(): string | null {
    return this._lastError;
  }

  public connect(rawUrl: string): string {
    const normalized = validateWebSocketUrl(rawUrl);
    this.disconnect();
    this._url = normalized;
    this.wantConnected = true;
    this.reconnectAttempt = 0;
    this._lastError = null;
    this.openSocket();
    return normalized;
  }

  public disconnect(): void {
    this.wantConnected = false;
    this.clearReconnectTimer();
    if (this.socket) {
      const sock = this.socket;
      this.socket = null;
      sock.onopen = null;
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
      try {
        sock.close(1000, 'User disconnected');
      } catch {
        // ignore
      }
    }
    this.setState('disconnected', null);
  }

  public dispose(): void {
    this.disconnect();
  }

  private setState(state: QzConnectionState, error: string | null = this._lastError): void {
    this._state = state;
    this._lastError = error;
    this.cb.onStateChange(state, error);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer != null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private openSocket(): void {
    if (!this.wantConnected || !this._url) return;
    this.clearReconnectTimer();
    this.setState(this.reconnectAttempt === 0 ? 'connecting' : 'reconnecting', this._lastError);

    let sock: QzSocketLike;
    try {
      const factory = this.cb.wsFactory ?? ((url: string) => new WebSocket(url) as unknown as QzSocketLike);
      sock = factory(this._url);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setState('error', msg);
      this.scheduleReconnect();
      return;
    }

    this.socket = sock;

    sock.onopen = () => {
      if (this.socket !== sock) return;
      this.reconnectAttempt = 0;
      this.setState('connected', null);
    };

    sock.onmessage = (ev: MessageEvent) => {
      if (this.socket !== sock) return;
      this.handleRawMessage(ev.data, sock);
    };

    sock.onerror = () => {
      if (this.socket !== sock) return;
      this._lastError = 'WebSocket connection error (check host, port, and ws/wss scheme).';
    };

    sock.onclose = () => {
      if (this.socket !== sock) return;
      this.socket = null;
      if (!this.wantConnected) {
        this.setState('disconnected', null);
        return;
      }
      this.scheduleReconnect();
    };
  }

  private handleRawMessage(rawData: unknown, sock: QzSocketLike): void {
    const dispatchText = (text: string) => {
      if (this.socket !== sock) return;
      const pkt = parseQzTelemetryFrame(text);
      if (pkt) this.cb.onTelemetry(pkt);
    };

    if (typeof rawData === 'string') {
      dispatchText(rawData);
      return;
    }

    if (rawData instanceof ArrayBuffer || ArrayBuffer.isView(rawData)) {
      try {
        const bytes =
          rawData instanceof ArrayBuffer
            ? new Uint8Array(rawData)
            : new Uint8Array(rawData.buffer, rawData.byteOffset, rawData.byteLength);
        const decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
        dispatchText(decoded);
      } catch {
        // Ignore malformed binary frames
      }
      return;
    }

    if (typeof Blob !== 'undefined' && rawData instanceof Blob) {
      const readBlob =
        typeof rawData.text === 'function'
          ? rawData.text()
          : typeof rawData.arrayBuffer === 'function'
          ? rawData.arrayBuffer().then((buf) => new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(buf)))
          : Promise.resolve('');
      void readBlob
        .then((text) => dispatchText(text))
        .catch(() => {
          // Ignore malformed or unreadable Blob frames
        });
      return;
    }

    if (rawData && typeof rawData === 'object' && !Array.isArray(rawData)) {
      const pkt = parseQzTelemetryFrame(rawData as Record<string, unknown>);
      if (pkt) this.cb.onTelemetry(pkt);
    }
  }

  private scheduleReconnect(): void {
    if (!this.wantConnected) return;
    if (this.reconnectAttempt >= this.maxReconnectAttempts) {
      this.wantConnected = false;
      this.clearReconnectTimer();
      const baseErr = this._lastError ? `${this._lastError} ` : '';
      this.setState(
        'error',
        `${baseErr}Stopped after ${this.maxReconnectAttempts} ${this.maxReconnectAttempts === 1 ? 'retry' : 'retries'}. Check the host/port and click Connect to try again.`
      );
      return;
    }
    const delay = this.delays[Math.min(this.reconnectAttempt, this.delays.length - 1)];
    this.reconnectAttempt++;
    this.setState(
      'reconnecting',
      `${this._lastError || 'Connection closed'} (retry ${this.reconnectAttempt}/${this.maxReconnectAttempts}…)`
    );
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delay);
  }
}
