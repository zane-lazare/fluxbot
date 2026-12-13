import BleManager from 'react-native-ble-manager';
import {Platform} from 'react-native';
import {UUIDS} from './UUIDs';
import {
  ConnectedDevice,
  DeviceConfig,
  DisconnectClassification,
  DISCONNECT_REASONS,
  LiveReading,
  LiveSample,
  ReconnectObserverState,
  ScannedDevice,
  DeviceMode,
  CO2CalStatus,
  DeviceAlarm,
} from '../models/types';
import {parseManufacturerData} from './AdvertParser';
import {ALARM_ACK_CODE, parseAlarm} from './alarm';
import {LastCalibration, parseCalRecord} from './calRecord';
import {IdentityRead, parseDataFileIdentity} from './fileIdentity';
import {FileListRead, encodeCycleRequest, parseDataFileList} from './fileList';
export {isInvalidLengthError} from './fileList';
import {isCardSwapReloadError} from '../data/cycleRestart';
import {parseLiveSample} from './LiveSampleParser';
import {parseLiveReadingPayload} from './readLiveParser';
import {Reconnect, ReconnectState} from './Reconnect';
import {sleep} from '../util/sleep';

// BleManager singleton extends NativeEventEmitter — use it directly for
// all event listeners. A standalone NativeEventEmitter may not receive
// events in bridgeless mode (RN 0.84+).
const bleEvents = BleManager as unknown as {
  addListener: (event: string, cb: (data: any) => void) => {remove: () => void};
};

// Android PHY constants (BluetoothDevice values, not ScanSettings masks)
const PHY_LE_CODED = 3; // BluetoothDevice.PHY_LE_CODED

/**
 * Per-read deadline for native BleManager.read() calls. If the native
 * promise has not resolved within this window, the read rejects so the
 * enqueue() chain can advance instead of stalling permanently behind a
 * hung op.
 */
export const READ_TIMEOUT_MS = 6000;

/**
 * Per-op deadline for native BleManager.write() and start/stopNotification()
 * calls. Same reason as READ_TIMEOUT_MS: a hung native promise would
 * otherwise block every later op in the enqueue() chain.
 */
export const WRITE_TIMEOUT_MS = 6000;

/**
 * Deadline for a write the firmware saves to config.txt on the SD card
 * before it answers (every config field, the servo saves, last_collected).
 * The firmware waits up to 10 s for that save (storage_save_config(), which
 * covers an op queued ahead, the card power ramp and a failing mount when
 * the card is missing) and then answers ATT 0x0E, so the app waits past it
 * to show "Save failed on the card" instead of a bare timeout.
 */
export const CARD_SAVE_WRITE_TIMEOUT_MS = 15_000;

// The characteristics whose write handler saves config.txt before answering
// (firmware ble_service.c: every handler returning through
// config_write_result()).
export const CARD_SAVE_CHARACTERISTICS: ReadonlySet<string> = new Set([
  UUIDS.DEVICE_ID,
  UUIDS.SITE_ID,
  UUIDS.LAST_COLLECTED,
  UUIDS.CHANGE_PASSKEY,
  UUIDS.SERVO_SAVE_OPEN,
  UUIDS.SERVO_SAVE_CLOSED,
  UUIDS.SERVO_SAVE_REST,
  UUIDS.SERVO_REST_ENABLED,
  UUIDS.SERVO_MOVE_DURATION,
  UUIDS.WAKE_INTERVAL_MIN,
  UUIDS.CYCLE_OFFSET_MIN,
  UUIDS.BASELINE_DURATION,
  UUIDS.BASELINE_INTERVAL,
  UUIDS.BURST_DURATION,
  UUIDS.BURST_INTERVAL,
  UUIDS.START_MODE,
  UUIDS.IDLE_TIMEOUT_SEC,
  // Answers after the card work, within 13 s.
  UUIDS.NEW_DATA_FILE,
]);

/**
 * How long disconnect() waits for queued GATT ops to drain before it
 * disconnects anyway. The link is going away, so a stuck op must not
 * keep the user from disconnecting.
 */
export const DISCONNECT_QUEUE_WAIT_MS = 3000;

/**
 * Deadline for the native BleManager.connect(). Android may never settle it:
 * when the adapter goes off mid-connect, ble-manager drops its peripheral
 * objects and the pending connect callback is never invoked. Without a
 * deadline the in-flight connect stays pending and every later connect()
 * to that unit coalesces onto it, so the app cannot reconnect until it is
 * restarted. A Coded PHY connect to an advertising unit takes a few seconds.
 */
export const CONNECT_TIMEOUT_MS = 20000;

/** What the user sees when the connect deadline passes (the raw error is logged). */
export const CONNECT_TIMEOUT_MESSAGE =
  `Could not reach the unit within ${CONNECT_TIMEOUT_MS / 1000} seconds. Swipe the magnet to wake it and try again.`;

/** Rejects if `op` has not settled within `ms`. Clears its timer either way. */
export async function withGattTimeout<T>(
  op: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`BLE ${label} timeout after ${ms}ms`)),
      ms,
    );
  });
  try {
    return await Promise.race([op, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** UTF-8 encode a string to a byte array (the firmware stores raw bytes). */
export function utf8Bytes(value: string): number[] {
  const out: number[] = [];
  for (const ch of value) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x80) {
      out.push(cp);
    } else if (cp < 0x800) {
      out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return out;
}

// GATT ATT error 0x13 (19): Value Not Allowed. Firmware v0.19.0+ rejects
// config writes that break cross-field rules and passkey writes containing
// non-digits; earlier firmware clamps silently and never returns this.
// Native Android format: "Error writing <UUID> status=19"
export function isValueNotAllowedError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /\bstatus=19\b|0x13|not allowed/i.test(msg);
}

// GATT ATT error 0x03 (3): Write Not Permitted. Firmware returns it on every
// config characteristic while the device runs on RAM defaults because its
// SD config never loaded. No value will be accepted until the card
// reads; the device retries at each idle entry.
// Native Android format: "Error writing <UUID> status=3"; iOS: "Writing is not permitted."
export function isWriteNotPermittedError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /\bstatus=3\b|not permitted/i.test(msg);
}

// GATT ATT error 0xFE (254): Procedure Already In Progress. Firmware returns
// it on CO2 Calibrate (0x001C) and Power Off (0x002D) while a test cycle or
// a calibration runs, and on New Data File (0x002E) also during a download.
// Native Android format: "Error writing <UUID> status=254"
export function isProcedureInProgressError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /\bstatus=254\b|in progress/i.test(msg);
}

// GATT ATT error 0x0E (14): Unlikely Error. Firmware older than v0.19.0
// returns it on CO2 Calibrate: its Sunrise driver had no calibration.
// Native Android format: "Error writing <UUID> status=14"
export function isUnlikelyError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /\bstatus=14\b|unlikely/i.test(msg);
}

// The same ATT 0x0E on a config write (firmware 0.20.0+): the value was valid
// but the device could not save it to config.txt on its SD card, so it kept
// the previous setting in RAM. Distinct from 0x13 (value rejected) and 0x03
// (running on defaults).
export function isCardSaveFailedError(e: unknown): boolean {
  return isUnlikelyError(e);
}

// A read of a characteristic the unit does not have (ble-manager rejects
// before any ATT exchange), e.g. Data Files 0x002C on older firmware.
export function isCharacteristicMissingError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /characteristic.*not found|not found.*characteristic|could not find characteristic/i.test(msg);
}

// Minimum firmware version, the one connect gate. 0.21.0 serves the data-file
// identity (0x002A) which every download keys its stored cycles on, and
// writes v3 data files; 0.17.0 was the earlier floor (LIVE_READINGS_STREAM
// 0x0027 push instead of LIVE_READING 0x0009 polling). Older firmware is
// refused at connect rather than connected but unable to download.
export const MIN_FIRMWARE = {major: 0, minor: 21, patch: 0};

// Power Off (0x002D, firmware 0.22.0) takes this one byte; any other value
// is refused (0x13).
export const POWER_OFF_CODE = 0xf0;
// New Data File (0x002E, firmware 0.23.0), likewise.
export const NEW_DATA_FILE_CODE = 0xdf;
// How long a failed Power Off write waits for the link to drop before it
// counts as a failure: the unit may disconnect before the write's answer
// reaches the phone.
const POWER_OFF_DROP_WAIT_MS = 2000;

type FirmwareVersion = {major: number; minor: number; patch: number};

/** True when `version` ("x.y.z") is at least `min`; false for an unparseable version. */
export function firmwareAtLeast(version: string, min: FirmwareVersion): boolean {
  const parts = version.split('.').map(s => parseInt(s, 10));
  if (parts.length < 3 || parts.some(n => Number.isNaN(n))) {
    return false;
  }
  const [major, minor, patch] = parts;
  if (major !== min.major) return major > min.major;
  if (minor !== min.minor) return minor > min.minor;
  return patch >= min.patch;
}

function isFirmwareTooOld(version: string): boolean {
  // Unknown / unparseable version — treat as too old to be safe.
  return !firmwareAtLeast(version, MIN_FIRMWARE);
}

export class FluxbotBLE {
  // Session-scoped subscription handle owned by connect()/disconnect(). The
  // session stream lives for the entire BLE session so that screen navigation
  // does not tear down the firmware's outbound notify traffic — without that
  // traffic the firmware's idle timer fires the 5-minute disconnect. The handle is keyed
  // by mac so a session switch (connect to a different device) re-subscribes
  // for the new device instead of silently reusing the old device's stream
  // (two-device contamination).
  private sessionLiveStreamHandle: {mac: string; remove: () => void} | null =
    null;
  // Number of live holders (useLiveReadings mounts). The stream runs only
  // while > 0 so the firmware idle timer runs whenever nothing shows it.
  private liveStreamHolders = 0;
  // Latest LiveReading parsed from the session stream + lid/battery wraparound
  // reads. Returned synchronously by getLatestLiveReadings() so a hook newly
  // subscribing mid-session has something to render immediately.
  private lastLiveReading: LiveReading | null = null;
  // Timestamp (ms epoch) of the last lastLiveReading update — paired with the
  // reading so the UI can show "live" / "stale" without each consumer keeping
  // its own Date.now() bookkeeping.
  private lastLiveReadingUpdatedAt: number | null = null;
  // Listeners subscribed via onLiveReadings(); each receives every parsed
  // reading. Listener lifetime is independent of the BLE session so the hook
  // can subscribe on mount and unsubscribe on unmount without disturbing the
  // session stream.
  private liveReadingsListeners: Array<(reading: LiveReading) => void> = [];
  private connectedDeviceId: string | null = null;
  get connectedMac(): string | null {
    return this.connectedDeviceId;
  }
  get isConnectingNow(): boolean {
    return this.isConnecting;
  }
  get isReconnectingNow(): boolean {
    return this.isReconnecting;
  }
  // Snapshot of the last successful connect()'s return value, kept so
  // re-entries (screen unmount/remount while the BLE link is still live)
  // can skip the full retrieveServices + 13-read pass and resume instantly.
  // Cleared whenever the link goes down (peer disconnect, intentional
  // disconnect, or connect() failure).
  private lastConnectedDevice: ConnectedDevice | null = null;
  getCachedDevice(mac: string): ConnectedDevice | null {
    if (this.connectedDeviceId === mac && this.lastConnectedDevice) {
      return this.lastConnectedDevice;
    }
    return null;
  }
  // Keep the snapshot's clock, schedule and IDs current after a later read
  // or write; no-op without a cached session for this mac.
  private patchCachedDevice(mac: string, patch: Partial<ConnectedDevice>): void {
    if (this.lastConnectedDevice?.mac === mac) {
      this.lastConnectedDevice = {...this.lastConnectedDevice, ...patch};
    }
  }
  // Per-mac cache of the most recent advertised name. Populated by
  // peripheralToScanned() during scan; read by connect() so the post-connect
  // ConnectedDevice snapshot carries the same name the user just saw on the
  // scan card (no flip from "FLUX-000" to a generic "Fluxbot" fallback).
  private lastAdvertisedNameByMac: Map<string, string> = new Map();
  private scanListener: {remove: () => void} | null = null;
  private disconnectListener: {remove: () => void} | null = null;
  private liveSampleListener: {remove: () => void} | null = null;
  private lidStateListener: {remove: () => void} | null = null;
  // Current cycle-data event listener. subscribeCycleData() replaces it
  // instead of stacking a second one — two live listeners would both parse
  // every chunk after a screen re-entry.
  private cycleDataListener: {remove: () => void} | null = null;
  // Dev GATT screen notify subscriptions, keyed by full char UUID (upper-case).
  private devNotifyListeners = new Map<string, {remove: () => void}>();
  private initialized = false;

  // FIFO queue — serializes all BLE GATT read/write operations.
  // Android allows only one GATT client op in-flight at a time.
  private queue: Promise<any> = Promise.resolve();
  private disconnectReason: number | null = null;
  private intentionalDisconnect = false;
  private backgroundDisconnect = false;
  // Set by the firmware update screen while an MCUmgr upgrade runs: the
  // unit resets at the end of it, and that disconnect must not start the
  // reconnect loop (the unit is swapping images).
  private dfuResetExpected = false;
  // Set while a Power Off write is out: the unit drops the link once it has
  // answered, and the disconnect reason notify may be lost with the link, so
  // the classification must not wait on it.
  private powerOffExpected = false;
  public lastConnectFailedAuth = false;
  private reconnect = new Reconnect(state => this.emitReconnectState(state));
  private reconnectListeners: Array<(state: ReconnectObserverState) => void> = [];
  private isReconnecting = false;
  // True from the moment connect() begins until it fully returns or throws.
  // Used to suppress the "unexpected disconnect → auto-reconnect" path for
  // disconnect events generated by connect() itself (e.g. the stale-link
  // clear below). Without this guard, that self-inflicted disconnect
  // triggers handleUnexpectedDisconnect → Reconnect.attempt → nested
  // connect() that races with the outer connect() still in flight.
  private isConnecting = false;
  // In-flight connect() promise + its target mac. Populated at the start
  // of connect() and cleared in its finally. A re-entrant call for the
  // same mac awaits this promise instead of running a parallel flow;.
  private inFlightConnect: Promise<ConnectedDevice> | null = null;
  private inFlightMac: string | null = null;
  private disconnectReasonListener: {remove: () => void} | null = null;

  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    // op runs on both resolve and reject so the queue advances
    // even if a previous operation failed
    const result = this.queue.then(op, op);
    // Swallow result to prevent rejected promise from breaking chain
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  private emitReconnectState(state: ReconnectState): void {
    const mapped: ReconnectObserverState = state.status === 'reconnecting'
      ? {status: 'reconnecting', attempt: state.attempt, maxAttempts: state.maxAttempts}
      : state.status === 'connected'
        ? {status: 'connected'}
        : state.status === 'failed'
          ? {status: 'failed', reason: state.reason}
          : {status: 'idle'};
    for (const listener of this.reconnectListeners) {
      listener(mapped);
    }
  }

  onReconnectState(listener: (state: ReconnectObserverState) => void): {remove: () => void} {
    this.reconnectListeners.push(listener);
    return {
      remove: () => {
        this.reconnectListeners = this.reconnectListeners.filter(l => l !== listener);
      },
    };
  }

  async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    await BleManager.start({showAlert: false});
    this.initialized = true;
  }

  destroy(): void {
    for (const sub of this.devNotifyListeners.values()) {
      sub.remove();
    }
    this.devNotifyListeners.clear();
    this.teardownSessionLiveStream();
    this.liveReadingsListeners = [];
    this.scanListener?.remove();
    this.scanListener = null;
    this.disconnectListener?.remove();
    this.disconnectListener = null;
    this.removeSessionListeners();
    this.reconnect.cancel();
    this.reconnectListeners = [];
  }

  // Remove the four per-session characteristic listeners. The disconnect
  // listener is deliberately NOT included — each caller decides its fate:
  // teardownSession/disconnect/destroy remove it, while the disconnect
  // event listener keeps itself installed (connect()'s stale-link clear
  // fires it mid-connect, and the session still needs it afterwards).
  private removeSessionListeners(): void {
    this.disconnectReasonListener?.remove();
    this.disconnectReasonListener = null;
    this.liveSampleListener?.remove();
    this.liveSampleListener = null;
    this.lidStateListener?.remove();
    this.lidStateListener = null;
    this.cycleDataListener?.remove();
    this.cycleDataListener = null;
  }

  // Tear down the entire active session: reconnect loop, all per-session
  // event listeners, the session live stream, and the native link. Called
  // by connect() when switching to a different device — the app holds at
  // most ONE device session at a time (single-session invariant) —
  // and by handleUnexpectedDisconnect() when an abandoned reconnect loop
  // leaves a fresh link nobody owns. Idempotent: every step null-checks
  // its own state.
  private async teardownSession(): Promise<void> {
    // Kill any reconnect loop first so a backoff timer can't revive the
    // old session after we disconnect it.
    this.reconnect.cancel();
    this.teardownSessionLiveStream();
    // Remove the old session's disconnect listener BEFORE issuing the
    // native disconnect — otherwise the disconnect event we cause here
    // would be classified 'unexpected' and start a reconnect loop back to
    // the device we are deliberately leaving.
    this.disconnectListener?.remove();
    this.disconnectListener = null;
    this.removeSessionListeners();
    this.lastConnectedDevice = null;
    const target = this.connectedDeviceId ?? this.inFlightMac;
    this.connectedDeviceId = null;
    if (target) {
      console.log('BLE: tearing down session with', target);
      try {
        await BleManager.disconnect(target);
      } catch {
        // Already disconnected — teardown is best-effort.
      }
    }
  }

  // --- Scanning ---

  async startScan(
    onDevice: (device: ScannedDevice) => void,
    onError?: (error: Error) => void,
  ): Promise<void> {
    await this.ensureInitialized();

    // Remove previous scan listener if any, then listen for discovered devices
    this.scanListener?.remove();
    this.scanListener = bleEvents.addListener(
      'BleManagerDiscoverPeripheral',
      (peripheral: any) => {
        const scanned = this.peripheralToScanned(peripheral);
        if (scanned) {
          onDevice(scanned);
        }
      },
    );

    try {
      // Scan with Coded PHY on Android
      // scanMode 2 = SCAN_MODE_LOW_LATENCY (continuous scan, faster discovery)
      const options: any = {};
      if (Platform.OS === 'android') {
        options.phy = PHY_LE_CODED;
        options.legacy = false;
        options.scanMode = 2;
      }

      await BleManager.scan([], 30, true, options);
    } catch (e) {
      onError?.(e instanceof Error ? e : new Error(String(e)));
    }
  }

  async stopScan(): Promise<void> {
    // BleManager.stopScan() hangs forever if BleManager.start() has not run
    // yet (no native init). ensureInitialized() guarantees start() ran first.
    // Without this, ScanScreen's idempotent stopScan-before-startScan guard
    // deadlocks the very first scan after a cold boot.
    await this.ensureInitialized();
    await BleManager.stopScan();
  }

  private peripheralToScanned(peripheral: any): ScannedDevice | null {
    // Try to parse Fluxbot manufacturer data
    let advert = null;

    // Only parse manufacturer data from Fluxbot's company ID (0xFFFF)
    const mfrData = peripheral.advertising?.manufacturerData;
    if (mfrData?.ffff?.bytes) {
      const bytes = new Uint8Array(mfrData.ffff.bytes);
      advert = parseManufacturerData(bytes);
    }

    // Only show Fluxbot devices (valid advert or FLUX- name)
    const name = peripheral.localName || peripheral.name || '';
    if (!advert && !name.startsWith('FLUX')) return null;

    // Single source for the device label. Prefer whatever the firmware
    // actually advertised; only synthesize a per-device fallback when no
    // name was advertised at all (the old hard "Fluxbot" fallback hid the
    // per-device suffix and produced post-connect name flips).
    const id: string = peripheral.id ?? '';
    const tail = id.replace(/:/g, '').slice(-6);
    const resolvedName =
      peripheral.localName ||
      peripheral.name ||
      (tail ? `Fluxbot ${tail}` : 'Fluxbot');

    // Remember the advertised name so connect() can carry it through to the
    // post-connect snapshot instead of substituting a generic fallback.
    if (id) this.lastAdvertisedNameByMac.set(id, resolvedName);

    return {
      mac: peripheral.id,
      name: resolvedName,
      rssi: peripheral.rssi ?? -100,
      advertVersion: advert?.advertVersion ?? 0,
      firmwareVersion: advert?.firmwareVersion ?? '?',
      batteryVoltage: advert?.batteryVoltage ?? 0,
      statusFlags: advert?.statusFlags ?? 0,
      cycleCount: advert?.cycleCount ?? 0,
      mode: advert?.mode ?? DeviceMode.Normal,
      alarmFlags: advert?.alarmFlags ?? 0,
      lastSeen: new Date(),
    };
  }

  // --- Connection ---

  async connect(
    mac: string,
    onDisconnect?: () => void,
  ): Promise<ConnectedDevice> {
    await this.ensureInitialized();

    // In-flight guard: if a connect() is already running for this mac,
    // swap in the new onDisconnect (newest caller wins) and await the
    // in-flight promise instead of starting a parallel flow.
    if (
      this.isConnecting &&
      this.inFlightConnect &&
      this.inFlightMac === mac
    ) {
      // A caller explicitly asking to connect overrides any pending
      // intentional-disconnect intent — same newest-caller-wins rule as
      // the onDisconnect swap, and the same reset the full flow performs.
      // The in-flight flow already ran its own reset line, so it can't
      // clear a disconnect() that landed after it started; without this,
      // the abandoned-reconnect cleanup below would read the stale flag
      // and tear down the session this caller just re-established.
      this.intentionalDisconnect = false;
      this.backgroundDisconnect = false;
      this.installDisconnectListener(mac, onDisconnect);
      return this.inFlightConnect;
    }

    // Single-session invariant: connecting to a different device than the
    // one currently connected (or currently connecting) tears the old
    // session down completely first — reconnect loop, listeners, session
    // live stream, native link. Without this, connect(B) while A is live
    // leaves A pinned in BLE mode while B renders A's readings.
    if (
      (this.connectedDeviceId !== null && this.connectedDeviceId !== mac) ||
      (this.inFlightMac !== null && this.inFlightMac !== mac)
    ) {
      console.log(
        'BLE: connect to',
        mac,
        '— tearing down existing session with',
        this.connectedDeviceId ?? this.inFlightMac,
      );
      await this.teardownSession();

      // Re-check the in-flight guard: a concurrent connect() for this mac
      // may have started while we awaited the teardown. Coalesce onto it
      // instead of running a second parallel flow. Same intent reset as
      // the coalesce path above.
      if (
        this.isConnecting &&
        this.inFlightConnect &&
        this.inFlightMac === mac
      ) {
        this.intentionalDisconnect = false;
        this.backgroundDisconnect = false;
        this.installDisconnectListener(mac, onDisconnect);
        return this.inFlightConnect;
      }
    }

    // Mark connect() as in-flight so the disconnect listener below can tell
    // self-inflicted disconnects (e.g. the stale-link clear a few lines
    // down) apart from real peer-initiated ones. Cleared in the outer
    // finally so it is released on both success and failure paths.
    this.isConnecting = true;
    this.inFlightMac = mac;
    // Definite-assignment assertion: `thisConnect` is only read inside the
    // async IIFE's finally, which cannot run before the assignment below.
    let thisConnect!: Promise<ConnectedDevice>;

    // Adapter off during this attempt: ble-manager never settles the native
    // connect (see CONNECT_TIMEOUT_MS), so reject it now and release the
    // in-flight state at once, letting a later connect() start afresh
    // instead of coalescing onto an attempt which cannot finish. The
    // rejection uses the native "Device disconnected" text and takes the
    // same failure path as any other connect error.
    let rejectOnAdapterOff!: (e: Error) => void;
    const adapterOff = new Promise<never>((_resolve, reject) => {
      rejectOnAdapterOff = reject;
    });
    adapterOff.catch(() => {}); // only ever observed through the race below
    const adapterListener = bleEvents.addListener(
      'BleManagerDidUpdateState',
      (args: {state?: string}) => {
        if (args?.state !== 'off' && args?.state !== 'turning_off') return;
        console.log('BLE: adapter', args.state, 'during connect to', mac);
        adapterListener.remove();
        rejectOnAdapterOff(new Error('Device disconnected'));
        if (this.inFlightConnect === thisConnect) {
          this.isConnecting = false;
          this.inFlightConnect = null;
          this.inFlightMac = null;
        }
      },
    );

    thisConnect = (async () => {
      try {

    // Clear per-session state from any previous connection BEFORE adding
    // a new disconnect listener. The flags we reset here:
    //   - intentionalDisconnect: stale value from a prior user-initiated
    //     disconnect would mis-classify a new connection's disconnects.
    //   - backgroundDisconnect: same stale-value risk as intentionalDisconnect,
    //     for the background variant of a user-initiated disconnect.
    //   - lastConnectFailedAuth: stale value from a prior wrong-passkey
    //     attempt would carry over and corrupt the new attempt's
    //     auth-failure detection.
    //   - disconnectReason: stale notification value from a prior session
    //     would mis-classify a new disconnect until a fresh notification
    //     arrived to overwrite it.
    this.intentionalDisconnect = false;
    this.backgroundDisconnect = false;
    this.dfuResetExpected = false;
    this.powerOffExpected = false;
    this.lastConnectFailedAuth = false;
    this.disconnectReason = null;

    // Note on queue handling: this.queue is NOT reset here because the
    // fast-path resume below relies on the existing queue (polling,
    // useFocusEffect reads) continuing to serialize correctly across the
    // re-entry. For the non-resume paths, the queue is reset lower down
    // just before we actually issue new GATT traffic.

    // Install (or refresh) the disconnect listener for this connect attempt.
    this.installDisconnectListener(mac, onDisconnect);

    // Check for existing native connection before attempting a new one.
    // This handles two cases:
    //   1. Stale connection from a prior app session (JS state reset but
    //      native BLE layer still connected) — disconnect first.
    //   2. Already connected and JS knows (e.g. navigated away and back) —
    //      skip connect/bond, go straight to service discovery + reads.
    let needsConnect = true;
    const nativeConnected = await BleManager.isPeripheralConnected(mac, []);
    if (nativeConnected) {
      if (this.connectedDeviceId === mac) {
        console.log('BLE: already connected to', mac);
        // If we still have the device snapshot from the original connect(),
        // the BLE link is live and service discovery has already happened.
        // Return the cached snapshot immediately so the UI can resume
        // without blocking on a 15 s "Connecting…" re-read pass. The new
        // disconnect listener installed above already closes over the
        // fresh onDisconnect callback for the new caller; polling and the
        // screen's focus-effect refresh will bring stale fields current.
        if (this.lastConnectedDevice) {
          console.log('BLE: resuming from cached device snapshot');
          // Re-arm the session-scoped live stream if a previous teardown
          // left it unsubscribed, and only if a holder still wants it.
          // startLiveStreamIfHeld -> ensureSessionLiveStream is idempotent.
          this.startLiveStreamIfHeld(mac);
          return this.lastConnectedDevice;
        }
        needsConnect = false;
      } else {
        console.log('BLE: clearing stale connection to', mac);
        try { await BleManager.disconnect(mac); } catch {}
      }
    }

    // Reset the operation queue before we issue any new GATT traffic.
    // A prior disconnect may have left a BleManager.read/write promise
    // permanently pending, which would block all subsequent enqueue()
    // calls. Not done on the fast-path return above — that preserves
    // any in-flight polling reads.
    this.queue = Promise.resolve();

    if (needsConnect) {
      console.log('BLE: connecting to', mac);
      const connectDeadline = `BLE connect timeout after ${CONNECT_TIMEOUT_MS}ms`;
      try {
        await withGattTimeout(
          Promise.race([BleManager.connect(mac, {phy: PHY_LE_CODED}), adapterOff]),
          CONNECT_TIMEOUT_MS,
          'connect',
        );
      } catch (e) {
        console.log('BLE: connect failed:', e);
        // Drop the native attempt so it cannot complete behind our back.
        // Awaited while isConnecting still holds, so the disconnect event it
        // fires is not taken for a dropped link (which would start the
        // reconnect loop); bounded, since with the adapter off it may never
        // settle either.
        await withGattTimeout(
          BleManager.disconnect(mac),
          DISCONNECT_QUEUE_WAIT_MS,
          'disconnect',
        ).catch(() => {});
        // The deadline gets plain text; other failures (adapter off, native
        // errors) keep their own message.
        if (e instanceof Error && e.message === connectDeadline) {
          throw new Error(CONNECT_TIMEOUT_MESSAGE);
        }
        throw e;
      }
    }
    this.connectedDeviceId = mac;

    try {
      if (needsConnect) {
        console.log('BLE: connected, creating bond...');
        try {
          await BleManager.createBond(mac);
          console.log('BLE: bond created');
        } catch (e) {
        // With the firmware running in bondable mode, "already bonded" is
        // no longer reported as an error — Android returns instant success
        // when both sides have the bond cached. Any thrown error here is
        // a real failure, most commonly a wrong passkey ("Bond request has
        // been denied"). Mark the failure for downstream classification and
        // re-throw so the outer catch (~line 337) cleans up the connection.
          this.lastConnectFailedAuth = true;
          console.log('BLE: pairing failed:', e);
          throw e;
        }
      }
      console.log('BLE: discovering services...');
      await BleManager.retrieveServices(mac);
      // Short delay after service discovery — Android's GATT cache
      // isn't always ready immediately after bonding, causing status=133
      // on the first read without this.
      await sleep(400);

      // Negotiate larger MTU for data transfer (default 23 is too small
      // for cycle chunks — causes TX buffer exhaustion on firmware side)
      if (Platform.OS === 'android') {
        try {
          const mtu = await BleManager.requestMTU(mac, 247);
          console.log(`BLE: MTU negotiated: ${mtu}`);
        } catch (e) {
          console.log('BLE: MTU negotiation failed, using default:', e);
        }
      }

      // Subscribe to DISCONNECT_REASON for disconnect classification.
      // disconnectReason was already reset at the top of connect() — no need
      // to reset it again here.
      try {
        await this.enqueue(async () => {
          await this.gattStartNotification(mac, UUIDS.DISCONNECT_REASON);
        });
        console.log('BLE: subscribed to DISCONNECT_REASON');
      } catch {
        console.log('BLE: DISCONNECT_REASON not available (older firmware)');
      }

      // Listen for DISCONNECT_REASON notifications
      this.disconnectReasonListener?.remove();
      this.disconnectReasonListener = bleEvents.addListener(
        'BleManagerDidUpdateValueForCharacteristic',
        (data: any) => {
          if (
            data.peripheral === mac &&
            data.characteristic?.toLowerCase() === UUIDS.DISCONNECT_REASON.toLowerCase()
          ) {
            const bytes = new Uint8Array(data.value);
            if (bytes.length > 0) {
              this.disconnectReason = bytes[0];
              console.log('BLE: received disconnect reason:', this.disconnectReason);
            }
          }
        },
      );

      console.log('BLE: services discovered, reading characteristics...');

      // Read initial state — sequential to avoid overwhelming the BLE stack
      // Read firmware version from standard Device Information Service.
      // Retry once on transient failure / malformed read so a single BLE
      // blip doesn't mis-surface as "firmware too old" downstream.
      let firmwareVersion = '';
      for (let attempt = 0; attempt < 2 && !firmwareVersion; attempt++) {
        try {
          const fwBytes = await this.readBytes(
            mac,
            UUIDS.DIS_FW_REV,
            UUIDS.DIS_SERVICE,
          );
          const v = String.fromCharCode(...fwBytes);
          console.log(`BLE read DIS_FW_REV (attempt ${attempt + 1}): "${v}"`);
          if (v && /^\d+\.\d+\.\d+/.test(v)) {
            firmwareVersion = v;
          }
        } catch (e) {
          console.log(`BLE: DIS_FW_REV read failed (attempt ${attempt + 1}):`, e);
        }
      }
      if (!firmwareVersion) {
        throw new Error('Could not read firmware version. Try reconnecting.');
      }

      // Refuse to proceed on firmware older than MIN_FIRMWARE (0.21.0, see
      // there). The thrown error bubbles up to the caller's catch
      // (DeviceDetailScreen surfaces it as a Connection Failed alert).
      if (isFirmwareTooOld(firmwareVersion)) {
        const {major, minor, patch} = MIN_FIRMWARE;
        throw new Error(
          `Firmware ${firmwareVersion} is too old. Update to v${major}.${minor}.${patch}+.`,
        );
      }

      const deviceId = await this.readStringSafe(mac, UUIDS.DEVICE_ID, 'DEVICE_ID');
      const siteId = await this.readStringSafe(mac, UUIDS.SITE_ID, 'SITE_ID');
      const batteryMv = await this.readUint16Safe(mac, UUIDS.BATTERY_MV, 'BATTERY_MV');
      const cycleCount = await this.readUint32Safe(mac, UUIDS.CYCLE_COUNT, 'CYCLE_COUNT');
      const lastCollected = await this.readUint32Safe(mac, UUIDS.LAST_COLLECTED, 'LAST_COLLECTED');
      const status = await this.readUint8Safe(mac, UUIDS.STATUS, 'STATUS');
      const deviceTime = await this.readUint32Safe(mac, UUIDS.DEVICE_TIME, 'DEVICE_TIME');
      const wakeInterval = await this.readUint16Safe(mac, UUIDS.WAKE_INTERVAL_MIN, 'WAKE_INTERVAL');
      const cycleOffset = await this.readUint16Safe(mac, UUIDS.CYCLE_OFFSET_MIN, 'CYCLE_OFFSET');
      const baselineDuration = await this.readUint16Safe(mac, UUIDS.BASELINE_DURATION, 'BASELINE_DUR');
      const baselineInterval = await this.readUint16Safe(mac, UUIDS.BASELINE_INTERVAL, 'BASELINE_INT');
      const burstDuration = await this.readUint16Safe(mac, UUIDS.BURST_DURATION, 'BURST_DUR');
      const burstInterval = await this.readUint16Safe(mac, UUIDS.BURST_INTERVAL, 'BURST_INT');
      const alarm = await this.readAlarm(mac);
      const lastCalibration = await this.readCalRecord(mac);

      console.log('BLE: all reads complete');

      // Derived values are null when the reads they depend on failed —
      // never fabricate a drift or pending count from a fake zero.
      const phoneTime = Math.floor(Date.now() / 1000);
      const clockDrift = deviceTime === null ? null : phoneTime - deviceTime;
      const pendingCycles =
        cycleCount === null || lastCollected === null
          ? null
          : cycleCount - lastCollected;

      // Carry through whatever name the firmware actually advertised so the
      // DeviceCard label stays the same across the scan → connected transition.
      // Falls back to a derived per-device label when this mac was never seen
      // in a scan (e.g. direct-connect from a forget/relaunch path).
      const macTail = mac.replace(/:/g, '').slice(-6);
      const advertisedName =
        this.lastAdvertisedNameByMac.get(mac) ??
        (macTail ? `Fluxbot ${macTail}` : 'Fluxbot');
      const result: ConnectedDevice = {
        mac,
        name: advertisedName,
        rssi: 0,
        advertVersion: 0,
        firmwareVersion,
        batteryVoltage: 0,
        statusFlags: 0,
        cycleCount,
        mode: status === null ? null : (status as DeviceMode),
        alarmFlags: alarm?.flags ?? 0,
        lastSeen: new Date(),
        deviceId,
        siteId,
        batteryMv,
        lastCollected,
        pendingCycles,
        deviceTime,
        clockDrift,
        wakeIntervalMin: wakeInterval,
        cycleOffsetMin: cycleOffset,
        baselineDurationMin: baselineDuration,
        baselineIntervalSec: baselineInterval,
        burstDurationMin: burstDuration,
        burstIntervalSec: burstInterval,
        alarm,
        lastCalibration,
      };
      // Cache so a subsequent connect() call on the same live link (e.g.
      // screen remount after back-nav) can short-circuit the read pass.
      this.lastConnectedDevice = result;
      // Subscribe to LIVE_READINGS_STREAM as a session-scoped subscription,
      // started here only if a useLiveReadings holder already exists
      // (acquireLiveStream was called before this connect tail ran). The firmware
      // relies on outbound notify traffic (plus inbound writes) as session
      // activity for its idle timer; DeviceDetail stays mounted under its
      // child screens, so a holder acquired there keeps the stream running
      // across in-session navigation.
      //
      // Accepted race: a stale different-mac attempt that survived a
      // session switch could still reach this success tail and re-key the
      // session state to its own mac. The catch/finally paths below are
      // identity-guarded; this success path deliberately is not — the
      // switch already disconnected the stale peripheral, so its reads
      // fail within the read timeout and the window is sub-second, with a
      // bounded consequence (one stray re-key the next connect corrects).
      this.startLiveStreamIfHeld(mac);
      return result;
    } catch (e) {
      console.log('BLE: connect failed after BLE link established, cleaning up:', e);
      // Defensive: tear down the session live stream alongside the native
      // disconnect. Today the startLiveStreamIfHeld() call is the last
      // action before `return result`, so this catch can't be reached after
      // the subscription handle is installed — but any future code added
      // between the subscribe and the return that throws would otherwise
      // leak the handle. Guarded by mac so a stale attempt failing after a
      // session switch cannot tear down the NEW session's stream or state.
      if (this.sessionLiveStreamHandle?.mac === mac) {
        this.teardownSessionLiveStream();
      }
      try {
        await BleManager.disconnect(mac);
      } catch {
        // Ignore disconnect errors during cleanup
      }
      if (this.connectedDeviceId === mac) {
        this.connectedDeviceId = null;
      }
      if (this.lastConnectedDevice?.mac === mac) {
        this.lastConnectedDevice = null;
      }
      throw e;
    }

      } finally {
        adapterListener.remove();
        // Only clear the in-flight state if it still belongs to this
        // attempt — a newer connect() for a different device may have
        // already replaced it (session switch while this one was live).
        if (this.inFlightConnect === thisConnect) {
          this.isConnecting = false;
          this.inFlightConnect = null;
          this.inFlightMac = null;
        }
      }
    })();
    this.inFlightConnect = thisConnect;
    return thisConnect;
  }

  async disconnect(opts: {background?: boolean} = {}): Promise<void> {
    // Cancel any reconnect loop FIRST — a user-initiated disconnect during
    // a backoff must stop the loop, or the next attempt reconnects and
    // silently undoes the disconnect.
    this.reconnect.cancel();
    this.intentionalDisconnect = true;
    this.backgroundDisconnect = !!opts.background;
    this.teardownSessionLiveStream();
    this.lastConnectedDevice = null;
    const deviceId = this.connectedDeviceId;
    if (deviceId) {
      // Let queued GATT ops finish, but don't wait forever on a stuck one.
      let waitTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        this.queue,
        new Promise<void>(resolve => {
          waitTimer = setTimeout(resolve, DISCONNECT_QUEUE_WAIT_MS);
        }),
      ]);
      if (waitTimer) clearTimeout(waitTimer);
      this.connectedDeviceId = null;
      this.disconnectListener?.remove();
      this.disconnectListener = null;
      this.removeSessionListeners();
      console.log('BLE: disconnecting from', deviceId);
      await BleManager.disconnect(deviceId);
      console.log('BLE: disconnect complete');
    } else {
      console.log('BLE: disconnect called but no connectedDeviceId');
    }
  }

  /**
   * Marks the next disconnect as the reset at the end of a firmware update
   * (classified 'dfu_upload', no reconnect loop) without disconnecting: the
   * MCUmgr upload runs over this connection. Cleared by the next connect, or
   * by passing false when the update fails or is cancelled with the link up.
   */
  expectDfuReset(expected: boolean): void {
    this.dfuResetExpected = expected;
  }

  private classifyDisconnect(): DisconnectClassification {
    // Auth failure takes precedence over everything else — it is set
    // by the createBond catch in connect() when pairing was denied,
    // and we want it to surface even if a stale flag from another path
    // would have classified differently.
    if (this.lastConnectFailedAuth) {
      return 'auth_failed';
    }
    if (this.backgroundDisconnect) {
      return 'background';
    }
    if (this.dfuResetExpected) {
      return 'dfu_upload';
    }
    if (this.powerOffExpected) {
      return 'powered_off';
    }
    if (this.intentionalDisconnect) {
      return 'intentional';
    }
    switch (this.disconnectReason) {
      case DISCONNECT_REASONS.IDLE_TIMEOUT:
        return 'timeout';
      case DISCONNECT_REASONS.LOW_BATTERY:
        return 'shutdown';
      case DISCONNECT_REASONS.REED_SWITCH:
        return 'device_initiated';
      case DISCONNECT_REASONS.DFU_REBOOT:
        return 'shutdown';
      case DISCONNECT_REASONS.POWER_OFF:
        return 'powered_off';
      default:
        return 'unexpected';
    }
  }

  get lastDisconnectClassification(): DisconnectClassification {
    return this.classifyDisconnect();
  }

  // Install (or replace) the disconnect listener, closing over the provided
  // onDisconnect callback. Extracted so both connect() and its in-flight
  // guard re-entry path can swap in a fresh onDisconnect without duplicating
  // the full listener body. Caller is responsible for ensuring `mac` matches
  // the device the listener should filter on.
  private installDisconnectListener(
    mac: string,
    onDisconnect?: () => void,
  ): void {
    this.disconnectListener?.remove();
    this.disconnectListener = bleEvents.addListener(
      'BleManagerDisconnectPeripheral',
      (peripheral: any) => {
        if (peripheral.peripheral === mac) {
          this.connectedDeviceId = null;
          this.lastConnectedDevice = null;
          this.teardownSessionLiveStream();
          // Note: removeSessionListeners keeps THIS listener installed —
          // the stale-link clear inside connect() fires this handler
          // mid-connect and the session still needs it afterwards.
          this.removeSessionListeners();

          const classification = this.classifyDisconnect();
          console.log('BLE: disconnect classified as:', classification);

          if (classification === 'auth_failed') {
            // Auth failures are not recoverable by retrying the same passkey
            // automatically. Skip the reconnect loop entirely and surface
            // the failure to the screen so it can prompt the user to retry
            // deliberately.
            console.log('BLE: auth failed, skipping reconnect');
            if (!this.isReconnecting) {
              onDisconnect?.();
            }
          } else if (
            classification === 'unexpected' &&
            !this.isReconnecting &&
            !this.isConnecting
          ) {
            // Skip auto-reconnect while connect() is still in flight. The
            // disconnect here was almost certainly triggered by connect()'s
            // own stale-link clearing step (Android holds a zombie GATT
            // link after the user forgets the device); the outer connect()
            // will succeed or throw on its own. Letting this kick off a
            // Reconnect loop causes a nested connect() that races with the
            // outer one — duplicate service discovery, duplicate reads,
            // UI stuck on "connecting" until the user backs out and retries.
            this.handleUnexpectedDisconnect(mac, onDisconnect);
          } else if (!this.isReconnecting && !this.isConnecting) {
            // Also suppress the generic onDisconnect notification during
            // connect() so the if/else-if chain above does not silently
            // fall through to here when isConnecting gated the unexpected
            // branch. Real peer-initiated disconnects during connect() are
            // already surfaced via connect() throwing its own error.
            onDisconnect?.();
          }
          // If isReconnecting, the Reconnect.attempt() loop handles
          // the failure — don't trigger nested reconnects or callbacks
        }
      },
    );
  }

  private async handleUnexpectedDisconnect(
    mac: string,
    onDisconnect?: () => void,
  ): Promise<void> {
    this.isReconnecting = true;
    const success = await this.reconnect.attempt(
      async () => {
        await this.connect(mac, onDisconnect);
      },
      // Re-checked before each attempt: stop when the user intentionally
      // disconnected, or when this mac is no longer the wanted session
      // (a connect to a different device replaced it).
      () =>
        !this.intentionalDisconnect &&
        (this.connectedDeviceId === null || this.connectedDeviceId === mac) &&
        (this.inFlightMac === null || this.inFlightMac === mac),
    );
    this.isReconnecting = false;

    if (!success) {
      // The loop can be abandoned AFTER an attempt's connect() succeeded:
      // the user hit Disconnect while that connect was in flight, before
      // connectedDeviceId was set, so disconnect() skipped the native
      // disconnect. Nobody else owns the fresh link — if it's still ours,
      // drop it here. Otherwise the UI shows disconnected while the link
      // is up and the re-armed session stream feeds the firmware idle
      // timer, so it may never drop. Skipped when another connect() is
      // already in flight — that flow owns the session state now — and
      // when intentionalDisconnect is no longer set: in the true leak the
      // flag is still true at this point (disconnect() set it after the
      // in-flight connect passed its own reset line), while a user
      // re-connect that coalesced onto the abandoned attempt has reset it
      // and now owns the session.
      if (
        this.connectedDeviceId === mac &&
        !this.isConnecting &&
        this.intentionalDisconnect
      ) {
        console.log('BLE: reconnect abandoned after connect succeeded, dropping fresh link');
        await this.teardownSession();
      }
      onDisconnect?.();
    }
  }

  // --- Live Readings ---

  async readLive(mac: string): Promise<LiveReading | null> {
    const data = await this.readBytes(mac, UUIDS.LIVE_READING);
    console.log(`BLE readLive: ${data.length} bytes [${Array.from(data).slice(0, 16)}]`);

    // Single-byte responses are device-state errors only.
    // (0x02 "sensor fault" was retired in firmware v0.15.8 — sensor faults
    // now flow in-band via the flags byte of the 13-byte payload.)
    if (data.length === 1) {
      const errorCodes: Record<number, string> = {
        1: 'busy',
        3: 'rate limited',
      };
      console.log(`BLE readLive error: ${errorCodes[data[0]] || 'unknown'} (0x${data[0].toString(16)})`);
      return null;
    }

    const parsed = parseLiveReadingPayload(data);
    if (!parsed) return null;

    const batteryMv = await this.readUint16Safe(mac, UUIDS.BATTERY_MV, 'BATTERY_MV');
    const lidClosed = await this.readLidState(mac);

    return {
      co2Ppm: parsed.co2Ppm,
      tempC: parsed.tempC,
      humidityPct: parsed.humidityPct,
      pressureHpa: parsed.pressureHpa,
      timestamp: parsed.timestamp,
      batteryMv,
      age: Math.floor(Date.now() / 1000) - parsed.timestamp,
      lidClosed,
      flags: parsed.flags,
    };
  }

  // Subscribe to the LIVE_READINGS_STREAM (0x0027) notify characteristic.
  // Firmware pushes the 13-byte payload at the cadence configured by
  // live_readings_interval_sec. Battery and lid are still read inline here —
  // they aren't on the stream — but at one read per push instead of three
  // (which was the polling cost). Returns a handle whose .remove() unsubscribes
  // and detaches the event listener.
  subscribeLiveStream(
    mac: string,
    onReading: (reading: LiveReading) => void,
    onError?: (error: Error) => void,
  ): {remove: () => void} {
    let active = true;
    let handlerInFlight = false;
    const listener = bleEvents.addListener(
      'BleManagerDidUpdateValueForCharacteristic',
      async (event: any) => {
        if (!active) return;
        // RN-Android occasionally lowercases the characteristic UUID in the
        // event payload — compare case-insensitively.
        if (
          event.peripheral !== mac ||
          event.characteristic?.toLowerCase() !==
            UUIDS.LIVE_READINGS_STREAM.toLowerCase()
        ) {
          return;
        }
        // Drop notifications that arrive while a previous handler is still
        // resolving its inline battery+lid reads. Prevents handler stacking
        // if push cadence ever exceeds read throughput.
        if (handlerInFlight) return;
        handlerInFlight = true;
        try {
          const data = new Uint8Array(event.value);
          const parsed = parseLiveReadingPayload(data);
          if (parsed) {
            const batteryMv = await this.readUint16Safe(
              mac,
              UUIDS.BATTERY_MV,
              'BATTERY_MV',
            );
            const lidClosed = await this.readLidState(mac);
            if (active) {
              const reading: LiveReading = {
                co2Ppm: parsed.co2Ppm,
                tempC: parsed.tempC,
                humidityPct: parsed.humidityPct,
                pressureHpa: parsed.pressureHpa,
                timestamp: parsed.timestamp,
                batteryMv,
                age: Math.floor(Date.now() / 1000) - parsed.timestamp,
                lidClosed,
                flags: parsed.flags,
              };
              this.lastLiveReading = reading;
              this.lastLiveReadingUpdatedAt = Date.now();
              // Snapshot to a local before iterating — a listener may
              // remove itself during dispatch (e.g. a hook unmounting).
              const listeners = this.liveReadingsListeners.slice();
              for (const l of listeners) {
                try {
                  l(reading);
                } catch (le) {
                  console.error('liveReadings listener threw:', le);
                }
              }
              onReading(reading);
            }
          }
        } catch (e) {
          onError?.(e instanceof Error ? e : new Error(String(e)));
        } finally {
          handlerInFlight = false;
        }
      },
    );
    this.enqueue(async () => {
      await this.gattStartNotification(mac, UUIDS.LIVE_READINGS_STREAM);
    }).catch(e =>
      onError?.(e instanceof Error ? e : new Error(String(e))),
    );
    const handle: {remove: () => void} = {
      remove: () => {
        active = false;
        listener.remove();
        this.enqueue(async () => {
          try {
            await this.gattStopNotification(mac, UUIDS.LIVE_READINGS_STREAM);
          } catch {}
        });
      },
    };
    return handle;
  }

  // --- Session-scoped live stream ---

  // Idempotent per device: starts the session-scoped LIVE_READINGS_STREAM
  // subscription if one is not already active FOR THIS MAC. A handle left
  // over from a different device is torn down and replaced — the session
  // stream must always follow the current session's device.
  private ensureSessionLiveStream(mac: string): void {
    if (this.sessionLiveStreamHandle?.mac === mac) return;
    this.teardownSessionLiveStream();
    // Pass an empty per-call callback — listeners registered via
    // onLiveReadings() receive every reading through the emitter path
    // inside subscribeLiveStream's handler.
    const sub = this.subscribeLiveStream(
      mac,
      () => {},
      e => console.warn('session live stream error:', e),
    );
    this.sessionLiveStreamHandle = {mac, remove: () => sub.remove()};
  }

  private teardownSessionLiveStream(): void {
    if (!this.sessionLiveStreamHandle) return;
    const handle = this.sessionLiveStreamHandle;
    this.sessionLiveStreamHandle = null;
    handle.remove();
    // Clear cached reading + timestamp so a re-render after a disconnect
    // does not show stale data. Listeners stay registered — the next
    // connect() will start emitting again.
    this.lastLiveReading = null;
    this.lastLiveReadingUpdatedAt = null;
  }

  /** Hold the LIVE_READINGS_STREAM open until the returned fn is called. */
  acquireLiveStream(): () => void {
    this.liveStreamHolders++;
    // During an in-flight connect the link may still be bonding; the
    // connect tail's startLiveStreamIfHeld() starts the stream for us.
    if (this.connectedDeviceId && !this.isConnecting) {
      this.ensureSessionLiveStream(this.connectedDeviceId);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.liveStreamHolders--;
      if (this.liveStreamHolders <= 0) {
        this.liveStreamHolders = 0;
        this.teardownSessionLiveStream();
      }
    };
  }

  private startLiveStreamIfHeld(mac: string): void {
    if (this.liveStreamHolders > 0) {
      this.ensureSessionLiveStream(mac);
    }
  }

  // Public emitter API for useLiveReadings hook + any other consumer that
  // wants to observe live readings without owning the subscription lifecycle.
  onLiveReadings(listener: (reading: LiveReading) => void): void {
    this.liveReadingsListeners.push(listener);
  }

  offLiveReadings(listener: (reading: LiveReading) => void): void {
    this.liveReadingsListeners = this.liveReadingsListeners.filter(
      l => l !== listener,
    );
  }

  getLatestLiveReadings(): LiveReading | null {
    return this.lastLiveReading;
  }

  getLatestLiveReadingsUpdatedAt(): number | null {
    return this.lastLiveReadingUpdatedAt;
  }

  // --- Time Sync ---

  // deviceTimeBefore is null when the pre-write read failed — the time
  // write itself still happens (syncing does not depend on the read).
  async syncTime(mac: string): Promise<{ deviceTimeBefore: number | null; phoneTime: number }> {
    const deviceTimeBefore = await this.readUint32Safe(mac, UUIDS.DEVICE_TIME, 'DEVICE_TIME');
    const phoneTime = Math.floor(Date.now() / 1000);
    await this.writeUint32(mac, UUIDS.TIME_SYNC, phoneTime);
    this.patchCachedDevice(mac, {deviceTime: phoneTime, clockDrift: 0});
    return { deviceTimeBefore, phoneTime };
  }

  // --- Config reads ---

  // Returns null if ANY field read fails — a partially-read config cannot
  // be trusted (the form would silently show fabricated values for the
  // fields that failed).
  async readConfig(mac: string): Promise<DeviceConfig | null> {
    const deviceId = await this.readStringSafe(mac, UUIDS.DEVICE_ID, 'DEVICE_ID');
    const siteId = await this.readStringSafe(mac, UUIDS.SITE_ID, 'SITE_ID');
    const wakeIntervalMin = await this.readUint16Safe(mac, UUIDS.WAKE_INTERVAL_MIN, 'WAKE_INTERVAL');
    const cycleOffsetMin = await this.readUint16Safe(mac, UUIDS.CYCLE_OFFSET_MIN, 'CYCLE_OFFSET');
    const baselineDurationMin = await this.readUint16Safe(mac, UUIDS.BASELINE_DURATION, 'BASELINE_DUR');
    const baselineIntervalSec = await this.readUint16Safe(mac, UUIDS.BASELINE_INTERVAL, 'BASELINE_INT');
    const burstDurationMin = await this.readUint16Safe(mac, UUIDS.BURST_DURATION, 'BURST_DUR');
    const burstIntervalSec = await this.readUint16Safe(mac, UUIDS.BURST_INTERVAL, 'BURST_INT');
    const startMode = await this.readUint8Safe(mac, UUIDS.START_MODE, 'START_MODE');
    // Every field read goes into the snapshot, so the device screen shows a
    // save from the Config screen (whose verify re-read is this call) when it
    // regains focus. A failed field is stored as null: unknown, never the
    // value before a save.
    this.patchCachedDevice(mac, {
      deviceId, siteId, wakeIntervalMin, cycleOffsetMin,
      baselineDurationMin, baselineIntervalSec, burstDurationMin, burstIntervalSec,
    });
    if (
      deviceId === null ||
      siteId === null ||
      wakeIntervalMin === null ||
      cycleOffsetMin === null ||
      baselineDurationMin === null ||
      baselineIntervalSec === null ||
      burstDurationMin === null ||
      burstIntervalSec === null ||
      startMode === null
    ) {
      console.log('BLE readConfig: at least one field read failed — returning null');
      return null;
    }
    return { deviceId, siteId, wakeIntervalMin, cycleOffsetMin, baselineDurationMin, baselineIntervalSec, burstDurationMin, burstIntervalSec, startMode };
  }

  // --- Config writes ---

  async writeDeviceId(mac: string, value: string): Promise<void> { await this.writeString(mac, UUIDS.DEVICE_ID, value); }
  async writeSiteId(mac: string, value: string): Promise<void> { await this.writeString(mac, UUIDS.SITE_ID, value); }
  async writePasskey(mac: string, currentPasskey: string, newPasskey: string): Promise<void> {
    const bytes = [...Array.from(currentPasskey).map(c => c.charCodeAt(0)), ...Array.from(newPasskey).map(c => c.charCodeAt(0))];
    await this.writeBytes(mac, UUIDS.CHANGE_PASSKEY, bytes);
  }
  async writeWakeInterval(mac: string, minutes: number): Promise<void> { await this.writeUint16(mac, UUIDS.WAKE_INTERVAL_MIN, minutes); }
  async writeCycleOffset(mac: string, minutes: number): Promise<void> { await this.writeUint16(mac, UUIDS.CYCLE_OFFSET_MIN, minutes); }
  async writeBaselineDuration(mac: string, minutes: number): Promise<void> { await this.writeUint16(mac, UUIDS.BASELINE_DURATION, minutes); }
  async writeBaselineInterval(mac: string, seconds: number): Promise<void> { await this.writeUint16(mac, UUIDS.BASELINE_INTERVAL, seconds); }
  async writeBurstDuration(mac: string, minutes: number): Promise<void> { await this.writeUint16(mac, UUIDS.BURST_DURATION, minutes); }
  async writeBurstInterval(mac: string, seconds: number): Promise<void> { await this.writeUint16(mac, UUIDS.BURST_INTERVAL, seconds); }
  async writeStartMode(mac: string, value: number): Promise<void> { await this.writeUint8(mac, UUIDS.START_MODE, value); }
  // Chamber geometry from the card's config.txt (0x001A / 0x001B, uint16,
  // read-only). 5000 mL / 314 cm² are the firmware's compiled defaults. The
  // app shows it only as an unverified suggestion for a deployment.
  async readChamberVolume(mac: string): Promise<number | null> { return this.readUint16Safe(mac, UUIDS.CHAMBER_VOLUME_ML, 'CHAMBER_VOL'); }
  async readChamberArea(mac: string): Promise<number | null> { return this.readUint16Safe(mac, UUIDS.CHAMBER_AREA_CM2, 'CHAMBER_AREA'); }
  // BLE idle timeout (0x0028), seconds: 0 = never, else 60–3600. Read on its
  // own (not in readConfig) so a failed read hides only this field.
  async readIdleTimeout(mac: string): Promise<number | null> { return this.readUint16Safe(mac, UUIDS.IDLE_TIMEOUT_SEC, 'IDLE_TIMEOUT'); }
  async writeIdleTimeout(mac: string, seconds: number): Promise<void> { await this.writeUint16(mac, UUIDS.IDLE_TIMEOUT_SEC, seconds); }
  // Note: live_readings_interval_sec is currently a firmware-side config-only
  // field (set via config.txt on the SD card). v0.17.0 does not expose a BLE
  // write characteristic for it, so the app cannot mirror its
  // liveReadingIntervalSec setting to firmware over BLE. When firmware adds a
  // write characteristic for this field, add `writeLiveReadingsInterval(mac,
  // seconds)` here following the writeBaselineInterval pattern.

  // --- Last calibration (0x002B) ---

  // null = a failed or short read. Every connected unit serves 0x002B, since
  // MIN_FIRMWARE (0.21.0) is above 0.20.0, where it arrived.
  private async readCalRecord(mac: string): Promise<LastCalibration> {
    try {
      const bytes = await this.readBytes(mac, UUIDS.LAST_CALIBRATION);
      const rec = parseCalRecord(bytes);
      console.log(`BLE read LAST_CALIBRATION: ${rec === null ? `short read (${bytes.length} bytes)` : JSON.stringify(rec)}`);
      return rec;
    } catch (e) {
      console.log('BLE read LAST_CALIBRATION FAILED (older firmware?):', e);
      return null;
    }
  }

  // Re-read the latest calibration on a live session (after a calibration
  // runs) and refresh the cached snapshot; null when there is no cached
  // session for this mac.
  async readLastCalibration(mac: string): Promise<LastCalibration> {
    const cached = this.getCachedDevice(mac);
    if (!cached) {
      return null;
    }
    const lastCalibration = await this.readCalRecord(mac);
    if (this.lastConnectedDevice?.mac === mac) {
      this.lastConnectedDevice = {...this.lastConnectedDevice, lastCalibration};
    }
    return lastCalibration;
  }

  // --- Unit and data-file identity (0x002A) ---

  // Which data file the unit serves, read before every download (every
  // connected unit has it: MIN_FIRMWARE is 0.21.0). ATT 0x81 (card swap
  // pending) is told apart from other failures.
  async readDataFileIdentity(mac: string): Promise<IdentityRead> {
    try {
      const bytes = await this.readBytes(mac, UUIDS.DATA_FILE_IDENTITY);
      const identity = parseDataFileIdentity(bytes);
      console.log(`BLE read DATA_FILE_IDENTITY: ${identity === null ? `malformed (${bytes.length} bytes)` : JSON.stringify(identity)}`);
      return identity === null ? {kind: 'failed'} : {kind: 'ok', identity};
    } catch (e) {
      console.log('BLE read DATA_FILE_IDENTITY FAILED:', e);
      return isCardSwapReloadError(e) ? {kind: 'card-swap'} : {kind: 'failed'};
    }
  }

  // --- Data Files (0x002C) ---

  // Every data file on the unit's card, read at the start of every download
  // and every resume; files are matched on identity, never on index. ATT
  // 0x81 (card swap pending) and a missing characteristic (firmware without
  // multi-file download) are told apart from other failures.
  async readDataFiles(mac: string): Promise<FileListRead> {
    try {
      const bytes = await this.readBytes(mac, UUIDS.DATA_FILES);
      const list = parseDataFileList(bytes);
      console.log(`BLE read DATA_FILES: ${list === null ? `malformed (${bytes.length} bytes)` : JSON.stringify(list)}`);
      return list === null ? {kind: 'failed'} : {kind: 'ok', list};
    } catch (e) {
      console.log('BLE read DATA_FILES FAILED:', e);
      if (isCardSwapReloadError(e)) return {kind: 'card-swap'};
      return isCharacteristicMissingError(e) ? {kind: 'missing'} : {kind: 'failed'};
    }
  }

  // --- New Data File (0x002E) ---

  // The write alone; startNewDataFile() in newDataFile.ts reads the result.
  async writeNewDataFile(mac: string): Promise<void> {
    await this.writeUint8(mac, UUIDS.NEW_DATA_FILE, NEW_DATA_FILE_CODE);
  }

  // Read the counters and the alarm again into the session snapshot, which
  // the Scan card and the device page show. A failed counter read is kept as
  // null (unknown); a failed alarm read keeps the alarm last seen.
  async refreshFileState(mac: string): Promise<void> {
    const cycleCount = await this.readCycleCount(mac);
    const lastCollected = await this.readLastCollected(mac);
    const alarm = await this.readAlarm(mac);
    this.patchCachedDevice(mac, {
      cycleCount,
      lastCollected,
      pendingCycles:
        cycleCount === null || lastCollected === null ? null : cycleCount - lastCollected,
      ...(alarm && {alarm, alarmFlags: alarm.flags}),
    });
  }

  // --- Servo ---

  // --- CO2 Calibration ---

  // CO2 Calibrate (0x001C): write 0x01 = background (fresh-air, 400 ppm)
  // calibration, 0x02 = restore factory calibration. The write only queues
  // the operation on the device; poll readCO2CalStatus() for the result.
  // Firmware times the sensor out at 40 s; the app polls for up to 60 s.
  async calibrateCO2(mac: string): Promise<void> {
    await this.writeUint8(mac, UUIDS.CO2_CALIBRATE, 0x01);
  }

  async restoreCO2FactoryCalibration(mac: string): Promise<void> {
    await this.writeUint8(mac, UUIDS.CO2_CALIBRATE, 0x02);
  }

  // --- Power Off ---

  // Power Off (0x002D): the unit answers the write, sends disconnect reason
  // 0x05, closes its lid, drops the link and enters System OFF; only a reed
  // swipe wakes it. The disconnect is marked expected before the write, as
  // for a firmware update's reset, since the reason notify may be lost with
  // the link. A refusal (0x13, or 0xFE during a test cycle or calibration)
  // or a unit without 0x002D (firmware before 0.22.0) clears the mark and
  // throws; any other failure counts as success if the link drops within
  // POWER_OFF_DROP_WAIT_MS.
  async powerOff(mac: string): Promise<void> {
    this.powerOffExpected = true;
    try {
      await this.writeUint8(mac, UUIDS.POWER_OFF, POWER_OFF_CODE);
    } catch (e) {
      const refused =
        isValueNotAllowedError(e) ||
        isProcedureInProgressError(e) ||
        isCharacteristicMissingError(e);
      if (!refused) {
        const deadline = Date.now() + POWER_OFF_DROP_WAIT_MS;
        while (this.connectedDeviceId === mac && Date.now() < deadline) {
          await sleep(100);
        }
        if (this.connectedDeviceId !== mac) return;
      }
      this.powerOffExpected = false;
      throw e;
    }
  }

  // null = the read failed (link trouble, or firmware older than v0.19.0,
  // where 0x001C is write-only).
  async readCO2CalStatus(mac: string): Promise<CO2CalStatus | null> {
    const v = await this.readUint8Safe(mac, UUIDS.CO2_CALIBRATE, 'CO2_CAL_STATUS');
    if (v === null || v < CO2CalStatus.Idle || v > CO2CalStatus.FactoryRestored) {
      return null;
    }
    return v as CO2CalStatus;
  }

  // --- Data-loss alarm (0x0029) ---

  // null = the read failed, or firmware from before 0x0029 existed.
  async readAlarm(mac: string): Promise<DeviceAlarm | null> {
    try {
      const bytes = await this.readBytes(mac, UUIDS.ALARM);
      const alarm = parseAlarm(bytes);
      console.log(`BLE read ALARM: ${alarm ? JSON.stringify(alarm) : `short read (${bytes.length} bytes)`}`);
      return alarm;
    } catch (e) {
      console.log('BLE read ALARM FAILED:', e);
      return null;
    }
  }

  // Clears the device's sticky alarm, then re-reads it so the caller (and
  // the cached snapshot) see what the device now holds.
  async ackAlarm(mac: string): Promise<DeviceAlarm | null> {
    await this.writeUint8(mac, UUIDS.ALARM, ALARM_ACK_CODE);
    const alarm = await this.readAlarm(mac);
    if (this.lastConnectedDevice?.mac === mac) {
      this.lastConnectedDevice = {
        ...this.lastConnectedDevice,
        alarm,
        alarmFlags: alarm?.flags ?? 0,
      };
    }
    return alarm;
  }

  // --- Servo ---

  async writeServoPosition(mac: string, us: number): Promise<void> { await this.writeUint16(mac, UUIDS.SERVO_POSITION, us); }
  async writeServoHold(mac: string, hold: boolean): Promise<void> { await this.writeUint8(mac, UUIDS.SERVO_HOLD, hold ? 1 : 0); }
  async saveServoOpen(mac: string): Promise<void> { await this.writeUint8(mac, UUIDS.SERVO_SAVE_OPEN, 0x01); }
  async saveServoClosed(mac: string): Promise<void> { await this.writeUint8(mac, UUIDS.SERVO_SAVE_CLOSED, 0x01); }
  async saveServoRest(mac: string): Promise<void> { await this.writeUint8(mac, UUIDS.SERVO_SAVE_REST, 0x01); }
  async readServoPosition(mac: string): Promise<number | null> { return this.readUint16Safe(mac, UUIDS.SERVO_POSITION, 'SERVO_POS'); }
  async readServoHold(mac: string): Promise<boolean | null> {
    const v = await this.readUint8Safe(mac, UUIDS.SERVO_HOLD, 'SERVO_HOLD');
    return v === null ? null : v !== 0;
  }
  async readServoOpenUs(mac: string): Promise<number | null> { return this.readUint16Safe(mac, UUIDS.SERVO_OPEN_US, 'SERVO_OPEN_US'); }
  async readServoClosedUs(mac: string): Promise<number | null> { return this.readUint16Safe(mac, UUIDS.SERVO_CLOSED_US, 'SERVO_CLOSED_US'); }
  async readServoRestUs(mac: string): Promise<number | null> { return this.readUint16Safe(mac, UUIDS.SERVO_REST_US, 'SERVO_REST_US'); }
  async readServoRestEnabled(mac: string): Promise<boolean | null> {
    const v = await this.readUint8Safe(mac, UUIDS.SERVO_REST_ENABLED, 'SERVO_REST_EN');
    return v === null ? null : v !== 0;
  }
  async writeServoRestEnabled(mac: string, enabled: boolean): Promise<void> { await this.writeUint8(mac, UUIDS.SERVO_REST_ENABLED, enabled ? 1 : 0); }
  async readServoMoveDuration(mac: string): Promise<number | null> { return this.readUint16Safe(mac, UUIDS.SERVO_MOVE_DURATION, 'SERVO_MOVE_DUR'); }
  async writeServoMoveDuration(mac: string, ms: number): Promise<void> { await this.writeUint16(mac, UUIDS.SERVO_MOVE_DURATION, ms); }

  // --- Status reads ---

  async readStatus(mac: string): Promise<DeviceMode | null> {
    const v = await this.readUint8Safe(mac, UUIDS.STATUS, 'STATUS');
    return v === null ? null : (v as DeviceMode);
  }
  async readLastCycleStatus(mac: string): Promise<{status: number; ext: number}> {
    const bytes = await this.readBytes(mac, UUIDS.LAST_CYCLE_STATUS);
    const status = bytes.length > 0 ? bytes[0] : 0;
    const ext = bytes.length > 1 ? bytes[1] : 0;
    console.log(`BLE read LAST_CYCLE_STATUS: status=0x${status.toString(16)} ext=0x${ext.toString(16)} (${bytes.length} bytes)`);
    return {status, ext};
  }
  async readDeviceTime(mac: string): Promise<number | null> {
    const deviceTime = await this.readUint32Safe(mac, UUIDS.DEVICE_TIME, 'DEVICE_TIME');
    const clockDrift = deviceTime === null ? null : Math.floor(Date.now() / 1000) - deviceTime;
    this.patchCachedDevice(mac, {deviceTime, clockDrift});
    return deviceTime;
  }
  async readBatteryMv(mac: string): Promise<number | null> {
    return this.readUint16Safe(mac, UUIDS.BATTERY_MV, 'BATTERY_MV');
  }
  async readCycleCount(mac: string): Promise<number | null> {
    return this.readUint32Safe(mac, UUIDS.CYCLE_COUNT, 'CYCLE_COUNT');
  }
  async readLastCollected(mac: string): Promise<number | null> {
    return this.readUint32Safe(mac, UUIDS.LAST_COLLECTED, 'LAST_COLLECTED');
  }

  // --- Data Transfer ---

  async subscribeCycleData(
    mac: string,
    onChunk: (data: Uint8Array) => void,
  ): Promise<{remove: () => Promise<void>}> {
    // Replace, never stack: a second subscription (e.g. re-entering the
    // download screen) must detach the previous listener or both would
    // parse every chunk and garble the transfer.
    this.cycleDataListener?.remove();
    const listener = bleEvents.addListener(
      'BleManagerDidUpdateValueForCharacteristic',
      (event: any) => {
        if (
          event.peripheral === mac &&
          event.characteristic.toUpperCase() ===
            UUIDS.CYCLE_DATA.toUpperCase()
        ) {
          const raw = new Uint8Array(event.value);
          onChunk(raw);
        }
      },
    );

    this.cycleDataListener = listener;

    await this.enqueue(() =>
      this.gattStartNotification(mac, UUIDS.CYCLE_DATA),
    );

    return {
      remove: async () => {
        listener.remove();
        // Only clear the shared field if it still points at THIS listener —
        // a later subscribeCycleData may have replaced it already.
        if (this.cycleDataListener === listener) {
          this.cycleDataListener = null;
        }
        await this.enqueue(() =>
          this.gattStopNotification(mac, UUIDS.CYCLE_DATA),
        ).catch(() => {});
      },
    };
  }

  // The 9-byte Cycle Request {u8 index, u32 first, u32 last}: download
  // cycles first..last of the 0x002C list entry `index`, with chunk header
  // v2. last above the file's count is clamped (CYCLE_TO_END = to the end).
  async requestCycleRange(
    mac: string,
    index: number,
    first: number,
    last: number,
  ): Promise<void> {
    await this.enqueue(() =>
      this.gattWrite(mac, UUIDS.CYCLE_REQUEST, encodeCycleRequest(index, first, last)),
    );
  }

  async writeLastCollected(mac: string, cycleNum: number): Promise<void> {
    const buf = new Uint8Array(4);
    new DataView(buf.buffer).setUint32(0, cycleNum, true);
    await this.enqueue(() =>
      this.gattWrite(mac, UUIDS.LAST_COLLECTED, Array.from(buf)),
    );
  }

  // --- Live Sample Notifications (Test Cycle) ---

  async subscribeLiveSample(
    mac: string,
    onSample: (sample: LiveSample) => void,
  ): Promise<void> {
    this.liveSampleListener?.remove();
    this.liveSampleListener = bleEvents.addListener(
      'BleManagerDidUpdateValueForCharacteristic',
      (event: any) => {
        if (
          event.peripheral === mac &&
          event.characteristic.toUpperCase() ===
            UUIDS.LIVE_SAMPLE.toUpperCase()
        ) {
          try {
            const sample = parseLiveSample(new Uint8Array(event.value));
            onSample(sample);
          } catch (e) {
            console.error('LiveSample parse error:', e);
          }
        }
      },
    );

    await this.enqueue(() =>
      this.gattStartNotification(mac, UUIDS.LIVE_SAMPLE),
    );
  }

  async unsubscribeLiveSample(mac: string): Promise<void> {
    this.liveSampleListener?.remove();
    this.liveSampleListener = null;
    await this.enqueue(() =>
      this.gattStopNotification(mac, UUIDS.LIVE_SAMPLE),
    ).catch(() => {});
  }

  // --- Lid State Notifications (live from hall sensor) ---

  async subscribeLidState(
    mac: string,
    onChange: (closed: boolean) => void,
  ): Promise<void> {
    this.lidStateListener?.remove();
    this.lidStateListener = bleEvents.addListener(
      'BleManagerDidUpdateValueForCharacteristic',
      (event: any) => {
        if (
          event.peripheral === mac &&
          event.characteristic.toUpperCase() ===
            UUIDS.LID_STATE.toUpperCase()
        ) {
          try {
            const bytes = new Uint8Array(event.value);
            onChange(bytes.length > 0 && bytes[0] === 0x01);
          } catch (e) {
            console.error('LidState parse error:', e);
          }
        }
      },
    );

    await this.enqueue(() =>
      this.gattStartNotification(mac, UUIDS.LID_STATE),
    );
  }

  // Read current lid state on demand. Returns null if the characteristic
  // is unreadable (firmware <v0.15.3 — notify-only). Callers use the null
  // to render "Lid unknown" rather than a false "open".
  async readLidState(mac: string): Promise<boolean | null> {
    try {
      const bytes = await this.readBytes(mac, UUIDS.LID_STATE);
      if (bytes.length === 0) return null;
      return bytes[0] === 0x01;
    } catch (e) {
      console.log('BLE read LID_STATE FAILED:', e);
      return null;
    }
  }

  async unsubscribeLidState(mac: string): Promise<void> {
    this.lidStateListener?.remove();
    this.lidStateListener = null;
    await this.enqueue(() =>
      this.gattStopNotification(mac, UUIDS.LID_STATE),
    ).catch(() => {});
  }

  async triggerTestCycle(mac: string): Promise<void> {
    await this.writeUint8(mac, UUIDS.TEST_CYCLE, 0x01);
  }

  // --- Dev GATT screen: byte-level access, debug builds only ---
  //
  // Thin wrappers over the private helpers so timeouts and the op queue are
  // unchanged. No value interpretation here; the DevGatt screen shows hex.
  // Only src/screens/DevGattScreen.tsx calls these.

  static devCharUuid(charSuffix: string): string {
    return `464C5558-${charSuffix.toUpperCase()}-1000-8000-00805F9B34FB`;
  }

  async devReadBytes(mac: string, charSuffix: string): Promise<Uint8Array> {
    return this.readBytes(mac, FluxbotBLE.devCharUuid(charSuffix));
  }

  async devWriteBytes(mac: string, charSuffix: string, bytes: number[]): Promise<void> {
    const uuid = FluxbotBLE.devCharUuid(charSuffix);
    await this.enqueue(() => this.gattWrite(mac, uuid, bytes));
  }

  async devSetNotify(
    mac: string,
    charSuffix: string,
    on: boolean,
    onValue?: (bytes: Uint8Array) => void,
  ): Promise<void> {
    const uuid = FluxbotBLE.devCharUuid(charSuffix);
    this.devNotifyListeners.get(uuid)?.remove();
    this.devNotifyListeners.delete(uuid);
    if (!on) {
      await this.enqueue(() => this.gattStopNotification(mac, uuid));
      return;
    }
    const sub = bleEvents.addListener(
      'BleManagerDidUpdateValueForCharacteristic',
      (event: any) => {
        if (
          event.peripheral === mac &&
          typeof event.characteristic === 'string' &&
          event.characteristic.toUpperCase() === uuid
        ) {
          onValue?.(new Uint8Array(event.value));
        }
      },
    );
    this.devNotifyListeners.set(uuid, sub);
    await this.enqueue(() => this.gattStartNotification(mac, uuid));
  }

  // --- Characteristic helpers ---

  private async readBytes(
    deviceId: string,
    charUuid: string,
    serviceUuid: string = UUIDS.SERVICE,
  ): Promise<Uint8Array> {
    return this.enqueue(async () => {
      const data = await withGattTimeout(
        BleManager.read(deviceId, serviceUuid, charUuid),
        READ_TIMEOUT_MS,
        `read ${charUuid}`,
      );
      return new Uint8Array(data);
    });
  }

  private gattWrite(mac: string, charUuid: string, bytes: number[]): Promise<void> {
    return withGattTimeout(
      BleManager.write(mac, UUIDS.SERVICE, charUuid, bytes),
      CARD_SAVE_CHARACTERISTICS.has(charUuid) ? CARD_SAVE_WRITE_TIMEOUT_MS : WRITE_TIMEOUT_MS,
      `write ${charUuid}`,
    );
  }

  private gattStartNotification(mac: string, charUuid: string): Promise<void> {
    return withGattTimeout(
      BleManager.startNotification(mac, UUIDS.SERVICE, charUuid),
      WRITE_TIMEOUT_MS,
      `startNotification ${charUuid}`,
    );
  }

  private gattStopNotification(mac: string, charUuid: string): Promise<void> {
    return withGattTimeout(
      BleManager.stopNotification(mac, UUIDS.SERVICE, charUuid),
      WRITE_TIMEOUT_MS,
      `stopNotification ${charUuid}`,
    );
  }

  // --- Safe read wrappers with logging ---
  //
  // "Safe" means the promise never rejects — a failed or short read resolves
  // to null. It does NOT mean a fabricated value: returning 0/'' here once
  // rewound a device's last_collected pointer in the field and
  // rendered 1970 device times and zero-filled config forms.
  // Callers must handle null explicitly.

  private async readStringSafe(
    deviceId: string,
    charUuid: string,
    label: string,
  ): Promise<string | null> {
    try {
      const bytes = await this.readBytes(deviceId, charUuid);
      const val = String.fromCharCode(...bytes);
      console.log(`BLE read ${label}: "${val}" (${bytes.length} bytes)`);
      return val;
    } catch (e) {
      console.log(`BLE read ${label} FAILED:`, e);
      return null;
    }
  }

  private async readUint8Safe(
    deviceId: string,
    charUuid: string,
    label: string,
  ): Promise<number | null> {
    try {
      const bytes = await this.readBytes(deviceId, charUuid);
      if (bytes.length < 1) {
        console.log(`BLE read ${label} FAILED: short read (0 bytes)`);
        return null;
      }
      const val = bytes[0];
      console.log(`BLE read ${label}: ${val} (${bytes.length} bytes)`);
      return val;
    } catch (e) {
      console.log(`BLE read ${label} FAILED:`, e);
      return null;
    }
  }

  private async readUint16Safe(
    deviceId: string,
    charUuid: string,
    label: string,
  ): Promise<number | null> {
    try {
      const bytes = await this.readBytes(deviceId, charUuid);
      if (bytes.length < 2) {
        console.log(`BLE read ${label} FAILED: short read (${bytes.length} bytes)`);
        return null;
      }
      const val = bytes[0] | (bytes[1] << 8);
      console.log(`BLE read ${label}: ${val} (${bytes.length} bytes: [${Array.from(bytes)}])`);
      return val;
    } catch (e) {
      console.log(`BLE read ${label} FAILED:`, e);
      return null;
    }
  }

  private async readUint32Safe(
    deviceId: string,
    charUuid: string,
    label: string,
  ): Promise<number | null> {
    try {
      const bytes = await this.readBytes(deviceId, charUuid);
      if (bytes.length < 4) {
        console.log(`BLE read ${label} FAILED: short read (${bytes.length} bytes)`);
        return null;
      }
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const val = view.getUint32(0, true);
      console.log(`BLE read ${label}: ${val} (${bytes.length} bytes: [${Array.from(bytes)}])`);
      return val;
    } catch (e) {
      console.log(`BLE read ${label} FAILED:`, e);
      return null;
    }
  }

  private async writeUint32(
    deviceId: string,
    charUuid: string,
    value: number,
  ): Promise<void> {
    return this.enqueue(async () => {
      const bytes = [
        value & 0xff,
        (value >> 8) & 0xff,
        (value >> 16) & 0xff,
        (value >> 24) & 0xff,
      ];
      await this.gattWrite(deviceId, charUuid, bytes);
    });
  }

  private async writeUint16(deviceId: string, charUuid: string, value: number): Promise<void> {
    return this.enqueue(async () => {
      const bytes = [value & 0xff, (value >> 8) & 0xff];
      await this.gattWrite(deviceId, charUuid, bytes);
    });
  }

  private async writeUint8(deviceId: string, charUuid: string, value: number): Promise<void> {
    return this.enqueue(async () => {
      await this.gattWrite(deviceId, charUuid, [value & 0xff]);
    });
  }

  private async writeString(deviceId: string, charUuid: string, value: string): Promise<void> {
    return this.enqueue(async () => {
      const bytes = utf8Bytes(value);
      await this.gattWrite(deviceId, charUuid, bytes);
    });
  }

  private async writeBytes(deviceId: string, charUuid: string, bytes: number[]): Promise<void> {
    return this.enqueue(async () => {
      await this.gattWrite(deviceId, charUuid, bytes);
    });
  }
}
