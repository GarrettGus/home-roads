import { BleTelemetry } from '../types';
import {
  QzConnectionState,
  QzParsedTelemetry,
  QzSocketLike,
  QzWebSocketAdapter,
} from './qzAdapter';

export const BLE_UUIDS = {
  FTMS_SERVICE: 0x1826,
  FTMS_INDOOR_BIKE_DATA: 0x2ad2,
  FTMS_FEATURE: 0x2acc,
  FTMS_STATUS: 0x2ada,
  CYCLING_POWER_SERVICE: 0x1818,
  CYCLING_POWER_MEAS: 0x2a63,
  CSC_SERVICE: 0x1816,
  CSC_MEAS: 0x2a5b,
  HEART_RATE_SERVICE: 0x180d,
  HEART_RATE_MEAS: 0x2a37,
  DEVICE_INFO_SERVICE: 0x180a,
  FIRMWARE_REV: 0x2a26,
} as const;

export const STALE_TIMEOUT_MS = 3000;
/** Cycling Power: no new crank revolution for this long means the rider stopped pedaling. */
export const CRANK_IDLE_MS = 2500;
/** Heart rate older than this is dropped instead of recorded. */
export const HR_STALE_TIMEOUT_MS = 5000;
export const BLE_RECONNECT_DELAYS_MS = [1500, 3000, 6000, 10000];
export const BLE_HINTS_STORAGE_KEY = 'home-roads-ble-hints-v1';

export interface BleDeviceHints {
  bridgeName?: string;
  bridgeId?: string;
  bridgePairedAt?: string;
  hrName?: string;
  hrId?: string;
  hrPairedAt?: string;
}

export function loadBleDeviceHints(): BleDeviceHints {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(BLE_HINTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as BleDeviceHints) : {};
  } catch {
    return {};
  }
}

export function saveBleDeviceHints(patch: Partial<BleDeviceHints>): BleDeviceHints {
  const merged: BleDeviceHints = { ...loadBleDeviceHints(), ...patch };
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(BLE_HINTS_STORAGE_KEY, JSON.stringify(merged));
    }
  } catch {
    // localStorage is best-effort
  }
  return merged;
}

export function clearBleDeviceHints(): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(BLE_HINTS_STORAGE_KEY);
    }
  } catch {
    // ignore
  }
}

export interface FtmsDecodedPacket {
  powerW?: number;
  cadenceRpm?: number;
  resistancePct?: number;
  hrBpm?: number;
  // Speed is intentionally ignored per Home Roads spec (computed from route grade)
}

/**
 * Decodes a Bluetooth GATT FTMS Indoor Bike Data (0x2AD2) notification payload.
 */
export function decodeFtmsIndoorBikeData(dv: DataView): FtmsDecodedPacket {
  if (dv.byteLength < 2) return {};
  const flags = dv.getUint16(0, true);
  let offset = 2;
  const out: FtmsDecodedPacket = {};

  // Bit 0: More Data == 0 means Instantaneous Speed (uint16) is present (skip it per spec)
  if ((flags & 0x0001) === 0 && offset + 2 <= dv.byteLength) {
    offset += 2;
  }
  // Bit 1: Average Speed present
  if ((flags & 0x0002) !== 0 && offset + 2 <= dv.byteLength) {
    offset += 2;
  }
  // Bit 2: Instantaneous Cadence present (uint16, 0.5 rpm resolution)
  if ((flags & 0x0004) !== 0 && offset + 2 <= dv.byteLength) {
    out.cadenceRpm = dv.getUint16(offset, true) * 0.5;
    offset += 2;
  }
  // Bit 3: Average Cadence present
  if ((flags & 0x0008) !== 0 && offset + 2 <= dv.byteLength) {
    offset += 2;
  }
  // Bit 4: Total Distance present (uint24)
  if ((flags & 0x0010) !== 0 && offset + 3 <= dv.byteLength) {
    offset += 3;
  }
  // Bit 5: Resistance Level present (sint16)
  if ((flags & 0x0020) !== 0 && offset + 2 <= dv.byteLength) {
    out.resistancePct = dv.getInt16(offset, true);
    offset += 2;
  }
  // Bit 6: Instantaneous Power present (sint16, watts)
  if ((flags & 0x0040) !== 0 && offset + 2 <= dv.byteLength) {
    out.powerW = Math.max(0, dv.getInt16(offset, true));
    offset += 2;
  }
  // Bit 7: Average Power present
  if ((flags & 0x0080) !== 0 && offset + 2 <= dv.byteLength) {
    offset += 2;
  }
  // Bit 8: Expended Energy present (2 + 2 + 1 = 5 bytes)
  if ((flags & 0x0100) !== 0 && offset + 5 <= dv.byteLength) {
    offset += 5;
  }
  // Bit 9: Heart Rate present (uint8)
  if ((flags & 0x0200) !== 0 && offset + 1 <= dv.byteLength) {
    const hr = dv.getUint8(offset);
    if (hr > 0) out.hrBpm = hr;
    offset += 1;
  }

  return out;
}

/**
 * Decodes Bluetooth GATT Heart Rate Measurement (0x2A37).
 */
export function decodeHeartRateMeasurement(dv: DataView): number | null {
  if (dv.byteLength < 2) return null;
  const flags = dv.getUint8(0);
  const is16Bit = (flags & 0x01) !== 0;
  if (is16Bit && dv.byteLength >= 3) {
    const v = dv.getUint16(1, true);
    return v > 0 ? v : null;
  }
  const v = dv.getUint8(1);
  return v > 0 ? v : null;
}

/**
 * Realistic Peloton resistance/cadence -> watts curve for the built-in ESP32 Bridge Simulator.
 * Calibrated so 60% resistance at 85 rpm ≈ 180 W, 45% at 85 rpm ≈ 115 W.
 */
export function simulatePelotonWatts(resistancePct: number, cadenceRpm: number): number {
  if (cadenceRpm <= 5 || resistancePct <= 0) return 0;
  const r = Math.max(0, Math.min(100, resistancePct));
  const c = Math.max(0, Math.min(140, cadenceRpm));
  const watts = 0.00019 * Math.pow(c, 1.85) * Math.pow(r, 1.35);
  return Math.round(Math.max(0, watts));
}

type TelemetryListener = (telemetry: BleTelemetry) => void;

// Minimal Web Bluetooth typing so strict TS compiles cleanly without extra @types
export interface WebBluetoothDevice extends EventTarget {
  id: string;
  name?: string;
  gatt?: {
    connected: boolean;
    connect(): Promise<WebBluetoothRemoteGATTServer>;
    disconnect(): void;
  };
}
export interface WebBluetoothRemoteGATTServer {
  getPrimaryService(service: number | string): Promise<WebBluetoothRemoteGATTService>;
}
export interface WebBluetoothRemoteGATTService {
  getCharacteristic(char: number | string): Promise<WebBluetoothRemoteGATTCharacteristic>;
}
export interface WebBluetoothRemoteGATTCharacteristic extends EventTarget {
  value?: DataView;
  readValue(): Promise<DataView>;
  startNotifications(): Promise<WebBluetoothRemoteGATTCharacteristic>;
}

export class BluetoothManager {
  private listeners = new Set<TelemetryListener>();
  private bridgeDevice: WebBluetoothDevice | null = null;
  private bridgeChar: WebBluetoothRemoteGATTCharacteristic | null = null;
  private bridgeCharHandler: ((ev: Event) => void) | null = null;
  private hrDevice: WebBluetoothDevice | null = null;
  private hrChar: WebBluetoothRemoteGATTCharacteristic | null = null;
  private hrCharHandler: ((ev: Event) => void) | null = null;

  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private bridgeConnecting = false;
  private hrReconnectAttempt = 0;
  private hrReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;

  // WebSocket / QDomyos-Zwift (QZ) telemetry adapter
  private qzAdapter: QzWebSocketAdapter;

  // Built-in ESP32 Bridge + FR955 simulator state (500 ms updates)
  private simTimer: ReturnType<typeof setInterval> | null = null;
  public simEnabled = false;
  public simResistancePct = 55;
  public simCadenceRpm = 84;
  public simHrEnabled = true;
  public simDropout = false;
  private simHrCurrent = 148;
  private simLthr = 190;

  // Fallback crank rev state for Cycling Power (0x2A63)
  private lastCrankRevs: number | null = null;
  private lastCrankEventTime: number | null = null;

  public telemetry: BleTelemetry = {
    powerW: 0,
    cadenceRpm: 0,
    resistancePct: null,
    hrBpm: null,
    bridgeConnected: false,
    bridgeSource: 'none',
    bridgeFirmware: null,
    hrConnected: false,
    hrSource: 'none',
    lastPowerAt: null,
    lastCadenceAt: null,
    lastResistanceAt: null,
    lastHrAt: null,
    stale: false,
    reconnecting: false,
    hrReconnecting: false,
  };

  constructor(opts?: { qzWsFactory?: (url: string) => QzSocketLike }) {
    this.qzAdapter = new QzWebSocketAdapter({
      wsFactory: opts?.qzWsFactory,
      onTelemetry: (pkt) => this.handleQzTelemetry(pkt),
      onStateChange: (state) => this.handleQzStateChange(state),
    });
    if (typeof setInterval !== 'undefined') {
      this.watchdogTimer = setInterval(() => this.checkStale(), 500);
    }
  }

  public static isWebBluetoothSupported(): boolean {
    return typeof navigator !== 'undefined' && 'bluetooth' in navigator;
  }

  public getDeviceHints(): BleDeviceHints {
    return loadBleDeviceHints();
  }

  public get qzState(): QzConnectionState {
    return this.qzAdapter.state;
  }

  public get qzUrl(): string {
    return this.qzAdapter.url;
  }

  public get qzError(): string | null {
    return this.qzAdapter.lastError;
  }

  /**
   * True when a real BLE bridge or QZ WebSocket connection is connected, connecting,
   * or auto-reconnecting. Used to avoid tearing down real sensors with the simulator.
   */
  public hasActiveOrPendingRealBridge(): boolean {
    if (this.bridgeConnecting || this.bridgeDevice !== null) return true;
    const qz = this.qzAdapter.state;
    if (qz === 'connected' || qz === 'connecting' || qz === 'reconnecting') return true;
    if (this.telemetry.bridgeConnected && this.telemetry.bridgeSource !== 'simulator') return true;
    if (this.telemetry.reconnecting && this.telemetry.bridgeSource !== 'simulator') return true;
    return false;
  }

  /**
   * True when launching a ride should auto-start the built-in desk simulator
   * (no simulator running and no real BLE bridge or QZ connection active or in progress).
   */
  public shouldAutoStartSimulator(): boolean {
    return !this.simEnabled && !this.telemetry.bridgeConnected && !this.hasActiveOrPendingRealBridge();
  }

  public subscribe(fn: TelemetryListener): () => void {
    this.listeners.add(fn);
    fn({ ...this.telemetry });
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    const snap = { ...this.telemetry };
    for (const fn of this.listeners) fn(snap);
  }

  private checkStale(): void {
    const now = Date.now();
    if (
      this.telemetry.hrBpm != null &&
      this.telemetry.lastHrAt != null &&
      now - this.telemetry.lastHrAt > HR_STALE_TIMEOUT_MS
    ) {
      this.telemetry.hrBpm = null;
      this.emit();
    }
    if (!this.telemetry.bridgeConnected) return;
    const last = this.telemetry.lastPowerAt ?? this.telemetry.lastCadenceAt;
    if (last != null && now - last > STALE_TIMEOUT_MS) {
      if (!this.telemetry.stale || this.telemetry.powerW !== 0) {
        this.telemetry.stale = true;
        this.telemetry.powerW = 0;
        this.telemetry.cadenceRpm = 0;
        this.emit();
      }
    }
  }

  public setSimLthr(lthr: number): void {
    this.simLthr = lthr;
  }

  /**
   * Connects to a QDomyos-Zwift (QZ) or custom WebSocket telemetry feed (ws:// or wss://).
   */
  public connectQzWebSocket(url: string): string {
    this.stopSimulator();
    this.disconnectBridge();
    return this.qzAdapter.connect(url);
  }

  public disconnectQzWebSocket(): void {
    this.qzAdapter.disconnect();
    if (this.telemetry.bridgeSource === 'qz-ws') {
      this.telemetry.bridgeConnected = false;
      this.telemetry.bridgeSource = 'none';
      this.telemetry.bridgeFirmware = null;
      this.telemetry.reconnecting = false;
      this.telemetry.powerW = 0;
      this.telemetry.cadenceRpm = 0;
      this.telemetry.resistancePct = null;
    }
    if (this.telemetry.hrSource === 'qz-ws' && !this.hrDevice) {
      this.telemetry.hrConnected = false;
      this.telemetry.hrSource = 'none';
      this.telemetry.hrBpm = null;
    }
    this.emit();
  }

  private handleQzTelemetry(pkt: QzParsedTelemetry): void {
    const now = Date.now();
    this.telemetry.bridgeConnected = true;
    this.telemetry.bridgeSource = 'qz-ws';
    this.telemetry.bridgeFirmware = 'QZ WebSocket';
    this.telemetry.reconnecting = false;
    this.telemetry.stale = false;

    if (pkt.powerW !== undefined) {
      this.telemetry.powerW = pkt.powerW;
      this.telemetry.lastPowerAt = now;
    }
    if (pkt.cadenceRpm !== undefined) {
      this.telemetry.cadenceRpm = pkt.cadenceRpm;
      this.telemetry.lastCadenceAt = now;
    }
    if (pkt.resistancePct !== undefined) {
      this.telemetry.resistancePct = pkt.resistancePct;
      this.telemetry.lastResistanceAt = now;
    }
    if (pkt.hrBpm !== undefined && !this.hrDevice) {
      this.telemetry.hrBpm = pkt.hrBpm;
      this.telemetry.lastHrAt = now;
      this.telemetry.hrConnected = true;
      this.telemetry.hrSource = 'qz-ws';
    }
    this.emit();
  }

  private handleQzStateChange(state: QzConnectionState): void {
    if (state === 'connected') {
      this.telemetry.bridgeConnected = true;
      this.telemetry.bridgeSource = 'qz-ws';
      this.telemetry.bridgeFirmware = 'QZ WebSocket';
      this.telemetry.reconnecting = false;
      this.telemetry.stale = false;
    } else if (state === 'connecting') {
      if (this.telemetry.bridgeSource === 'qz-ws' || this.telemetry.bridgeSource === 'none') {
        this.telemetry.bridgeConnected = false;
        this.telemetry.reconnecting = false;
      }
    } else if (state === 'reconnecting') {
      if (this.telemetry.bridgeSource === 'qz-ws' || this.telemetry.bridgeSource === 'none') {
        this.telemetry.bridgeConnected = false;
        this.telemetry.reconnecting = true;
        this.telemetry.powerW = 0;
        this.telemetry.cadenceRpm = 0;
      }
    } else if (state === 'error' || state === 'disconnected') {
      if (this.telemetry.bridgeSource === 'qz-ws' || this.telemetry.bridgeSource === 'none') {
        this.telemetry.bridgeConnected = false;
        if (this.telemetry.bridgeSource === 'qz-ws') {
          this.telemetry.bridgeSource = 'none';
          this.telemetry.bridgeFirmware = null;
        }
        this.telemetry.reconnecting = false;
        this.telemetry.powerW = 0;
        this.telemetry.cadenceRpm = 0;
        this.telemetry.resistancePct = null;
      }
      if (this.telemetry.hrSource === 'qz-ws' && !this.hrDevice) {
        this.telemetry.hrConnected = false;
        this.telemetry.hrSource = 'none';
        this.telemetry.hrBpm = null;
      }
    }
    this.emit();
  }

  /**
   * Starts the realistic 500 ms ESP32 Peloton Bridge + FR955 desk simulator.
   */
  public startSimulator(initialResistance = 55, initialCadence = 84): void {
    this.disconnectQzWebSocket();
    this.disconnectBridge();
    this.simEnabled = true;
    this.simDropout = false;
    this.simResistancePct = initialResistance;
    this.simCadenceRpm = initialCadence;
    this.telemetry.bridgeConnected = true;
    this.telemetry.bridgeSource = 'simulator';
    this.telemetry.bridgeFirmware = '1.1.0-sim';
    this.telemetry.hrConnected = this.simHrEnabled;
    this.telemetry.hrSource = this.simHrEnabled ? 'simulator' : 'none';
    this.telemetry.stale = false;
    this.telemetry.reconnecting = false;

    const tick = () => {
      if (!this.simEnabled) return;
      if (this.simDropout) {
        this.telemetry.reconnecting = true;
        this.emit();
        return;
      }
      const now = Date.now();
      const jitterCad = this.simCadenceRpm > 0 ? (Math.random() - 0.5) * 1.4 : 0;
      const cad = Math.max(0, Math.round((this.simCadenceRpm + jitterCad) * 2) / 2);
      const baseW = simulatePelotonWatts(this.simResistancePct, cad);
      const jitterW = baseW > 0 ? Math.round((Math.random() - 0.5) * 4) : 0;
      const watts = Math.max(0, baseW + jitterW);

      this.telemetry.powerW = watts;
      this.telemetry.cadenceRpm = cad;
      this.telemetry.resistancePct = this.simResistancePct;
      this.telemetry.lastPowerAt = now;
      this.telemetry.lastCadenceAt = now;
      this.telemetry.lastResistanceAt = now;
      this.telemetry.stale = false;
      this.telemetry.reconnecting = false;

      if (this.simHrEnabled && !this.hrDevice) {
        // Realistic physiological HR drift toward power-implied effort
        const targetHr = Math.min(
          this.simLthr + 14,
          Math.max(92, 102 + watts * 0.34)
        );
        this.simHrCurrent += (targetHr - this.simHrCurrent) * 0.045 + (Math.random() - 0.5) * 0.8;
        this.telemetry.hrBpm = Math.round(this.simHrCurrent);
        this.telemetry.lastHrAt = now;
        this.telemetry.hrConnected = true;
        this.telemetry.hrSource = 'simulator';
      } else if (!this.hrDevice) {
        this.telemetry.hrBpm = null;
        this.telemetry.hrConnected = false;
        this.telemetry.hrSource = 'none';
      }
      this.emit();
    };

    tick();
    if (this.simTimer) clearInterval(this.simTimer);
    this.simTimer = setInterval(tick, 500);
  }

  public stopSimulator(): void {
    this.simEnabled = false;
    if (this.simTimer) {
      clearInterval(this.simTimer);
      this.simTimer = null;
    }
    if (this.telemetry.bridgeSource === 'simulator') {
      this.telemetry.bridgeConnected = false;
      this.telemetry.bridgeSource = 'none';
      this.telemetry.bridgeFirmware = null;
      this.telemetry.powerW = 0;
      this.telemetry.cadenceRpm = 0;
      this.telemetry.resistancePct = null;
    }
    if (this.telemetry.hrSource === 'simulator') {
      this.telemetry.hrConnected = false;
      this.telemetry.hrSource = 'none';
      this.telemetry.hrBpm = null;
    }
    this.emit();
  }

  public adjustSim(deltaRes: number, deltaCad: number): void {
    this.simResistancePct = Math.max(0, Math.min(100, this.simResistancePct + deltaRes));
    this.simCadenceRpm = Math.max(0, Math.min(130, this.simCadenceRpm + deltaCad));
  }

  public setSimTarget(resistancePct: number, cadenceRpm: number): void {
    this.simResistancePct = Math.max(0, Math.min(100, resistancePct));
    this.simCadenceRpm = Math.max(0, Math.min(130, cadenceRpm));
  }

  /**
   * Pairs the ESP32 Peloton Bridge via Web Bluetooth (FTMS 0x1826 primary, Cycling Power 0x1818 fallback).
   * Strictly read-only: NEVER writes resistance/target commands to FTMS Control Point (0x2AD9).
   */
  public async connectBridge(): Promise<string> {
    if (!BluetoothManager.isWebBluetoothSupported()) {
      throw new Error(
        'Web Bluetooth is unavailable in this browser (use Chrome/Edge on desktop, or on iPad/iOS use Bluefy or QZ WebSocket telemetry).'
      );
    }
    const bt = (navigator as unknown as { bluetooth: { requestDevice(opts: unknown): Promise<WebBluetoothDevice> } }).bluetooth;

    this.bridgeConnecting = true;
    try {
      const device = await bt.requestDevice({
        filters: [
          { services: [BLE_UUIDS.FTMS_SERVICE] },
          { services: [BLE_UUIDS.CYCLING_POWER_SERVICE] },
        ],
        optionalServices: [
          BLE_UUIDS.FTMS_SERVICE,
          BLE_UUIDS.CYCLING_POWER_SERVICE,
          BLE_UUIDS.CSC_SERVICE,
          BLE_UUIDS.DEVICE_INFO_SERVICE,
        ],
      });

      this.stopSimulator();
      this.disconnectQzWebSocket();
      this.disconnectBridge();
      this.bridgeDevice = device;
      this.reconnectAttempt = 0;
      this.lastCrankRevs = null;
      this.lastCrankEventTime = null;
      device.addEventListener('gattserverdisconnected', () => {
        if (this.bridgeDevice === device) this.handleBridgeDisconnect();
      });
      await this.attachBridgeGatt(device);
      const label = device.name || 'Peloton ESP32 Bridge';
      saveBleDeviceHints({
        bridgeName: label,
        bridgeId: device.id,
        bridgePairedAt: new Date().toISOString(),
      });
      return label;
    } finally {
      this.bridgeConnecting = false;
    }
  }

  private detachBridgeChar(): void {
    if (this.bridgeChar && this.bridgeCharHandler) {
      this.bridgeChar.removeEventListener('characteristicvaluechanged', this.bridgeCharHandler);
    }
    this.bridgeChar = null;
    this.bridgeCharHandler = null;
  }

  private async attachBridgeGatt(device: WebBluetoothDevice): Promise<void> {
    if (!device.gatt) throw new Error('Selected device has no GATT server.');
    this.detachBridgeChar();
    const server = await device.gatt.connect();

    // Read Device Information firmware version (0x180A / 0x2A26) if available
    try {
      const infoSvc = await server.getPrimaryService(BLE_UUIDS.DEVICE_INFO_SERVICE);
      const fwChar = await infoSvc.getCharacteristic(BLE_UUIDS.FIRMWARE_REV);
      const val = await fwChar.readValue();
      const fwText = new TextDecoder().decode(val.buffer).replace(/\0/g, '').trim();
      this.telemetry.bridgeFirmware = fwText || 'unknown';
    } catch {
      this.telemetry.bridgeFirmware = null;
    }

    // Primary: FTMS Indoor Bike Data (0x1826 / 0x2AD2)
    try {
      const ftms = await server.getPrimaryService(BLE_UUIDS.FTMS_SERVICE);
      const bikeData = await ftms.getCharacteristic(BLE_UUIDS.FTMS_INDOOR_BIKE_DATA);
      const onFtmsData = (ev: Event) => {
        const dv = (ev.target as WebBluetoothRemoteGATTCharacteristic).value;
        if (!dv) return;
        const pkt = decodeFtmsIndoorBikeData(dv);
        const now = Date.now();
        if (pkt.powerW !== undefined) {
          this.telemetry.powerW = pkt.powerW;
          this.telemetry.lastPowerAt = now;
        }
        if (pkt.cadenceRpm !== undefined) {
          this.telemetry.cadenceRpm = pkt.cadenceRpm;
          this.telemetry.lastCadenceAt = now;
        }
        if (pkt.resistancePct !== undefined) {
          this.telemetry.resistancePct = pkt.resistancePct;
          this.telemetry.lastResistanceAt = now;
        }
        if (pkt.hrBpm !== undefined && !this.hrDevice) {
          this.telemetry.hrBpm = pkt.hrBpm;
          this.telemetry.lastHrAt = now;
        }
        this.telemetry.stale = false;
        this.emit();
      };
      this.bridgeChar = bikeData;
      this.bridgeCharHandler = onFtmsData;
      bikeData.addEventListener('characteristicvaluechanged', onFtmsData);
      await bikeData.startNotifications();

      // Read-only Feature check (never write to 0x2AD9)
      try {
        const feat = await ftms.getCharacteristic(BLE_UUIDS.FTMS_FEATURE);
        await feat.readValue();
      } catch {
        // optional
      }

      this.telemetry.bridgeConnected = true;
      this.telemetry.bridgeSource = 'ftms';
      this.telemetry.reconnecting = false;
      this.telemetry.stale = false;
      this.emit();
      return;
    } catch {
      this.detachBridgeChar();
      // Fall back to Cycling Power Service (0x1818 / 0x2A63)
    }

    const cpSvc = await server.getPrimaryService(BLE_UUIDS.CYCLING_POWER_SERVICE);
    const cpMeas = await cpSvc.getCharacteristic(BLE_UUIDS.CYCLING_POWER_MEAS);
    const onCpData = (ev: Event) => {
      const dv = (ev.target as WebBluetoothRemoteGATTCharacteristic).value;
      if (!dv || dv.byteLength < 4) return;
      const flags = dv.getUint16(0, true);
      const watts = Math.max(0, dv.getInt16(2, true));
      const now = Date.now();
      this.telemetry.powerW = watts;
      this.telemetry.lastPowerAt = now;

      // Optional Crank Revolution Data (bit 5)
      if ((flags & 0x0020) !== 0 && dv.byteLength >= 8) {
        let off = 4;
        if (flags & 0x0001) off += 1;
        if (flags & 0x0004) off += 2;
        if (flags & 0x0010) off += 6;
        if (off + 4 <= dv.byteLength) {
          const revs = dv.getUint16(off, true);
          const evTime = dv.getUint16(off + 2, true);
          if (this.lastCrankRevs != null && this.lastCrankEventTime != null) {
            const dRevs = (revs - this.lastCrankRevs + 65536) % 65536;
            const dTime = (evTime - this.lastCrankEventTime + 65536) % 65536;
            if (dTime > 0 && dRevs < 20) {
              this.telemetry.cadenceRpm = Math.round((dRevs / (dTime / 1024)) * 60);
              this.telemetry.lastCadenceAt = now;
            } else if (
              dRevs === 0 &&
              this.telemetry.lastCadenceAt != null &&
              now - this.telemetry.lastCadenceAt > CRANK_IDLE_MS
            ) {
              // The crank event time only advances on a new revolution, so a
              // stopped crank repeats the last values. Report 0 rpm, not the last cadence.
              this.telemetry.cadenceRpm = 0;
            }
          }
          this.lastCrankRevs = revs;
          this.lastCrankEventTime = evTime;
        }
      }
      this.telemetry.stale = false;
      this.emit();
    };
    this.bridgeChar = cpMeas;
    this.bridgeCharHandler = onCpData;
    cpMeas.addEventListener('characteristicvaluechanged', onCpData);
    await cpMeas.startNotifications();

    this.telemetry.bridgeConnected = true;
    this.telemetry.bridgeSource = 'cycling-power';
    this.telemetry.reconnecting = false;
    this.telemetry.stale = false;
    this.emit();
  }

  private handleBridgeDisconnect(): void {
    if (!this.bridgeDevice) return;
    this.telemetry.bridgeConnected = false;
    this.telemetry.reconnecting = true;
    // Do not leave the last packet's watts/cadence in place while the link is down:
    // the recorder and the learned resistance table would keep logging them.
    this.telemetry.powerW = 0;
    this.telemetry.cadenceRpm = 0;
    this.lastCrankRevs = null;
    this.lastCrankEventTime = null;
    this.emit();

    const delay = BLE_RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, BLE_RECONNECT_DELAYS_MS.length - 1)];
    this.reconnectAttempt++;

    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(async () => {
      if (!this.bridgeDevice) return;
      try {
        await this.attachBridgeGatt(this.bridgeDevice);
        this.reconnectAttempt = 0;
      } catch {
        this.handleBridgeDisconnect();
      }
    }, delay);
  }

  private detachHrChar(): void {
    if (this.hrChar && this.hrCharHandler) {
      this.hrChar.removeEventListener('characteristicvaluechanged', this.hrCharHandler);
    }
    this.hrChar = null;
    this.hrCharHandler = null;
  }

  private async attachHrGatt(device: WebBluetoothDevice): Promise<void> {
    if (!device.gatt) throw new Error('Selected heart rate device has no GATT server.');
    this.detachHrChar();
    const server = await device.gatt.connect();
    const hrSvc = await server.getPrimaryService(BLE_UUIDS.HEART_RATE_SERVICE);
    const hrChar = await hrSvc.getCharacteristic(BLE_UUIDS.HEART_RATE_MEAS);
    const onHrData = (ev: Event) => {
      const dv = (ev.target as WebBluetoothRemoteGATTCharacteristic).value;
      if (!dv) return;
      const hr = decodeHeartRateMeasurement(dv);
      if (hr != null) {
        this.telemetry.hrBpm = hr;
        this.telemetry.lastHrAt = Date.now();
        this.telemetry.hrConnected = true;
        this.telemetry.hrSource = 'ble-hr';
        this.telemetry.hrReconnecting = false;
        this.emit();
      }
    };
    this.hrChar = hrChar;
    this.hrCharHandler = onHrData;
    hrChar.addEventListener('characteristicvaluechanged', onHrData);
    await hrChar.startNotifications();

    this.telemetry.hrConnected = true;
    this.telemetry.hrSource = 'ble-hr';
    this.telemetry.hrReconnecting = false;
    this.emit();
  }

  private handleHrDisconnect(): void {
    if (!this.hrDevice) return;
    this.detachHrChar();
    this.telemetry.hrConnected = false;
    this.telemetry.hrBpm = null;
    this.telemetry.hrReconnecting = true;
    this.emit();

    const delay =
      BLE_RECONNECT_DELAYS_MS[Math.min(this.hrReconnectAttempt, BLE_RECONNECT_DELAYS_MS.length - 1)];
    this.hrReconnectAttempt++;

    if (this.hrReconnectTimer) clearTimeout(this.hrReconnectTimer);
    this.hrReconnectTimer = setTimeout(async () => {
      if (!this.hrDevice) return;
      try {
        await this.attachHrGatt(this.hrDevice);
        this.hrReconnectAttempt = 0;
      } catch {
        this.handleHrDisconnect();
      }
    }, delay);
  }

  /**
   * Pairs a Garmin Forerunner 955 (broadcasting HR) or Bluetooth chest strap (0x180D / 0x2A37),
   * with exponential-backoff auto-reconnect matching connectBridge().
   */
  public async connectHeartRate(): Promise<string> {
    if (!BluetoothManager.isWebBluetoothSupported()) {
      throw new Error('Web Bluetooth is unavailable in this browser.');
    }
    const bt = (navigator as unknown as { bluetooth: { requestDevice(opts: unknown): Promise<WebBluetoothDevice> } }).bluetooth;
    const device = await bt.requestDevice({
      filters: [{ services: [BLE_UUIDS.HEART_RATE_SERVICE] }],
    });

    this.disconnectHeartRate();
    this.hrDevice = device;
    this.hrReconnectAttempt = 0;
    device.addEventListener('gattserverdisconnected', () => {
      if (this.hrDevice === device) this.handleHrDisconnect();
    });

    await this.attachHrGatt(device);
    const label = device.name || 'Heart Rate Sensor';
    saveBleDeviceHints({
      hrName: label,
      hrId: device.id,
      hrPairedAt: new Date().toISOString(),
    });
    return label;
  }

  public disconnectHeartRate(): void {
    if (this.hrReconnectTimer) {
      clearTimeout(this.hrReconnectTimer);
      this.hrReconnectTimer = null;
    }
    this.detachHrChar();
    const device = this.hrDevice;
    this.hrDevice = null;
    if (device?.gatt?.connected) {
      device.gatt.disconnect();
    }
    if (this.telemetry.hrSource === 'ble-hr') {
      this.telemetry.hrConnected = false;
      this.telemetry.hrSource = 'none';
      this.telemetry.hrBpm = null;
    }
    this.telemetry.hrReconnecting = false;
    this.emit();
  }

  public disconnectBridge(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.detachBridgeChar();
    const device = this.bridgeDevice;
    this.bridgeDevice = null;
    if (device?.gatt?.connected) {
      device.gatt.disconnect();
    }
    this.telemetry.bridgeConnected = false;
    this.telemetry.bridgeSource = 'none';
    this.telemetry.reconnecting = false;
    this.telemetry.powerW = 0;
    this.telemetry.cadenceRpm = 0;
    this.telemetry.resistancePct = null;
    this.emit();
  }

  public dispose(): void {
    this.stopSimulator();
    this.disconnectQzWebSocket();
    this.disconnectBridge();
    this.disconnectHeartRate();
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
  }
}
