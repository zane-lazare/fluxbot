import type {LastCalibration} from '../ble/calRecord';
import {
  DEFAULT_CHAMBER_DIAMETER_MM,
  DEFAULT_CHAMBER_HEIGHT_MM,
  cylinderGeometry,
} from './chamber';

export enum DeviceMode {
  Normal = 0x00,
  DfuReady = 0x01,
  Error = 0x02,
  LowPower = 0x03,
  GatewayPaired = 0x04,
  Defaults = 0x05,  // config never loaded from SD; config writes answer ATT 0x03
}

/** CO2 Calibrate (0x001C) read value, firmware v0.19.0+. */
export enum CO2CalStatus {
  Idle = 0x00, // nothing run since the device booted
  InProgress = 0x01,
  BackgroundOk = 0x02, // fresh-air calibration confirmed by the sensor
  Failed = 0x03, // reason is in the device log
  FactoryRestored = 0x04,
}

/**
 * Data-loss alarm flags: advert byte 11 and the Alarm characteristic
 * (0x0029), on firmware which has it. Sticky across device resets; cleared
 * only by an app acknowledge. Older firmware always advertises 0.
 */
export const ALARM_FLAGS = {
  SD_FAULT: 0x01,        // a write, read-back or presence check failed
  DATA_FILE_LOST: 0x02,  // a known data file was missing or corrupt at open
  CYCLES_DROPPED: 0x04,  // cycles were lost before reaching the card
  FILE_REFUSED: 0x08,    // data file refused: not format v3, or written by another unit
} as const;

/** Alarm characteristic (0x0029) read value. firstTs is device epoch seconds, 0 = none. */
export interface DeviceAlarm {
  flags: number;
  lostCycles: number;
  firstTs: number;
}

export interface ScannedDevice {
  mac: string;
  name: string;
  rssi: number;
  advertVersion: number;
  firmwareVersion: string;
  batteryVoltage: number;
  statusFlags: number;
  cycleCount: number;
  mode: DeviceMode;
  alarmFlags: number;
  lastSeen: Date;
}

// Every field below (plus the overridden cycleCount/mode) comes from a
// post-connect GATT read. null means the read failed — render an explicit
// unknown ("—"), never a fabricated zero. See FluxbotBLE safe reads.
export interface ConnectedDevice extends Omit<ScannedDevice, 'cycleCount' | 'mode'> {
  cycleCount: number | null;
  mode: DeviceMode | null;
  deviceId: string | null;
  siteId: string | null;
  batteryMv: number | null;
  lastCollected: number | null;
  pendingCycles: number | null;
  deviceTime: number | null;
  clockDrift: number | null;
  wakeIntervalMin: number | null;
  cycleOffsetMin: number | null;
  baselineDurationMin: number | null;
  baselineIntervalSec: number | null;
  burstDurationMin: number | null;
  burstIntervalSec: number | null;
  // null = the Alarm read failed or the firmware predates 0x0029.
  alarm: DeviceAlarm | null;
  // Last Calibration (0x002B): a record, 'none' when the device has recorded
  // no calibration, null when the firmware predates 0x002B or the read failed.
  lastCalibration: LastCalibration;
}

export interface LiveReading {
  co2Ppm: number;
  tempC: number;
  humidityPct: number;
  pressureHpa: number;
  timestamp: number;
  batteryMv: number | null;  // read separately from the stream payload; null when that read failed
  age: number;
  lidClosed: boolean | null;
  flags: number;  // SAMPLE_FLAG_* bits — see SAMPLE_FLAG_CO2_ERROR / SAMPLE_FLAG_ENV_ERROR
}

export interface CachedDevice {
  mac: string;
  deviceId: string;
  siteId: string;
  lastSeen: Date;
  lastSynced: Date | null;
  lastCollected: number;
  totalCycles: number;
  hidden: boolean;
}

export const STATUS_FLAGS = {
  LID_CLOSE_FAILED:  0x01,
  LID_OPEN_FAILED:   0x02,
  CO2_COMMS_ERROR:   0x04,
  CO2_RANGE_ERROR:   0x08,
  SD_WRITE_ERROR:    0x10,
  RTC_SYNC_NEEDED:   0x20,
  LOW_BATTERY:       0x40,
  INCOMPLETE:        0x80,
} as const;

export function decodeStatusFlags(flags: number): string[] {
  const labels: string[] = [];
  if (flags & STATUS_FLAGS.LID_CLOSE_FAILED) labels.push('Lid close failed');
  if (flags & STATUS_FLAGS.LID_OPEN_FAILED) labels.push('Lid open failed');
  if (flags & STATUS_FLAGS.CO2_COMMS_ERROR) labels.push('CO₂ sensor error');
  if (flags & STATUS_FLAGS.CO2_RANGE_ERROR) labels.push('CO₂ range error');
  if (flags & STATUS_FLAGS.SD_WRITE_ERROR) labels.push('SD write error');
  if (flags & STATUS_FLAGS.RTC_SYNC_NEEDED) labels.push('Clock needs sync');
  if (flags & STATUS_FLAGS.LOW_BATTERY) labels.push('Low battery');
  if (flags & STATUS_FLAGS.INCOMPLETE) labels.push('Incomplete cycle');
  return labels;
}

export const EXT_FLAGS = {
  TEST_CYCLE:   0x01,
  LID_DRIFTED:  0x02,
} as const;

export function decodeExtFlags(ext: number): string[] {
  const labels: string[] = [];
  if (ext & EXT_FLAGS.TEST_CYCLE) labels.push('Test cycle');
  if (ext & EXT_FLAGS.LID_DRIFTED) labels.push('Lid drifted');
  return labels;
}

// Subset of ConnectedDevice — only the editable config fields.
// Passkey is write-only (CHANGE_PASSKEY 0x000C) and cannot be read back.
export interface DeviceConfig {
  deviceId: string;
  siteId: string;
  wakeIntervalMin: number;
  cycleOffsetMin: number;
  baselineDurationMin: number;
  baselineIntervalSec: number;
  burstDurationMin: number;
  burstIntervalSec: number;
  startMode: number;            // 0=wait for next slot, 1=immediate
}

export interface ServoState {
  currentPosition: number;     // µs (500–2500)
  holdActive: boolean;
}

export const DEVICE_MODE_LABELS: Record<DeviceMode, { label: string; color: string }> = {
  [DeviceMode.Normal]:        { label: 'OK',        color: 'green' },
  [DeviceMode.DfuReady]:      { label: 'DFU',       color: 'blue' },
  [DeviceMode.Error]:         { label: 'Error',     color: 'red' },
  [DeviceMode.LowPower]:      { label: 'Low Power', color: 'amber' },
  [DeviceMode.GatewayPaired]: { label: 'Gateway',   color: 'purple' },
  [DeviceMode.Defaults]:      { label: 'Defaults',  color: 'amber' },
};

// --- Phase 3: Data Transfer types ---

// Sample flag constants (match firmware/include/sensors.h)
// Valid = 0x00 (no error bits set)
export const SAMPLE_FLAG_CO2_ERROR   = 0x01;  // BIT(0)
export const SAMPLE_FLAG_ENV_ERROR   = 0x02;  // BIT(1) — BME280 failure
export const SAMPLE_FLAG_RANGE_ERROR = 0x04;  // BIT(2)
export const SAMPLE_FLAG_BLE_GAP          = 0x08;  // BIT(3)
export const SAMPLE_FLAG_LID_UNEXPECTED   = 0x10;  // BIT(4) — hall disagrees with expected lid state; CO2 untrusted, env still valid
export const SAMPLE_FLAG_RESET_GAP        = 0x20;  // BIT(5) — sample missed due to device reset; zero-valued backfill like BLE_GAP

export interface Sample {
  timestamp: number;       // Unix seconds
  co2Ppm: number;
  tempC: number;           // int16 / 100
  humidityPct: number;     // uint16 / 100
  pressureHpa: number;     // uint16 / 10
  flags: number;
  isValid: boolean;        // flags === 0x00
  isBleGap: boolean;       // (flags & 0x08) !== 0
  phase?: 'baseline' | 'burst';
}

export interface CycleRecord {
  cycleNumber: number;
  startTimestamp: number;
  baselineCount: number;
  burstCount: number;
  statusFlags: number;
  extFlags: number;
  isTestCycle: boolean;    // (extFlags & 0x01) !== 0
  batteryMv: number | null;          // median over the lid-open ring buffer (sensors on, lid open); null on v2 cycles
  baselineSamples: Sample[];
  burstSamples: Sample[];
  crcValid: boolean;
  rawData: Uint8Array;
  deviceId?: string;  // populated at DB insert time from devices row; optional on the in-memory assembly type
  siteId?: string;    // populated at DB insert time from devices row; optional on the in-memory assembly type
}

export interface AssemblerEvent {
  // end: the unit's end marker (the transfer ended without a final record
  // chunk); keepAlive: the unit is still scanning a file; wrongIndex: a chunk
  // for another list entry than the one requested, dropped.
  type: 'cycleComplete' | 'chunkReceived' | 'end' | 'keepAlive' | 'wrongIndex';
  cycleNum: number;
  data?: Uint8Array;       // Present when type === 'cycleComplete'
  moreCycles?: boolean;    // Present when type === 'cycleComplete'
  progress?: number;       // Bytes received so far
}

export interface TransferState {
  status: 'idle' | 'downloading' | 'complete' | 'error' | 'cancelled';
  startCycle: number;
  endCycle: number;
  currentCycle: number;
  totalCycles: number;
  // Cycles processed (stored or not); drives the progress bar.
  completedCycles: number;
  // Cycles actually written to the local database; the summary counts these.
  savedCycles: number;
  receivedCycles: number;
  bytesReceived: number;
  cycleResults: CycleResult[];
  errorMessage?: string;
  resumedFromCycle?: number;
  // The device's last_collected pointer could not be read or written at
  // the end of the transfer, so the next sync re-offers these cycles.
  pointerNotUpdated?: boolean;
  // A cycle stored this session belongs to a deployment whose chamber
  // geometry is not set, so its flux is blank until it is set.
  geometryNotSet?: boolean;
  // Chunks dropped because their header named another file than the one
  // requested.
  wrongIndexChunks?: number;
  // The file's cycles were written by another unit, so they are stored under
  // that unit (this address) with no deployment and so no flux.
  foreignWriter?: string;
}

export interface CycleResult {
  cycleNumber: number;
  crcValid: boolean;
  sampleCount: number;
  stored: boolean;
  // CRC-invalid, and byte-identical to the CRC-invalid copy already stored:
  // the damage is on the card, so re-downloading cannot fix it and the
  // pointer may move past it.
  corruptOnCard?: boolean;
}

// --- Phase 4: Visualisation & Export types ---

export interface FluxResult {
  flux: number | null;       // µmol CO₂ m⁻² s⁻¹, null if geometry unavailable
  slope: number;             // ppm/min
  slopePpmSec: number;       // ppm/sec (used in formula)
  // Least-squares intercept in RAW epoch-second coordinates: the fitted line
  // is co2(t) = slopePpmSec * t + intercept, with t the sample timestamp as
  // stored/charted. NaN when the regression could not run. Not persisted to
  // the cycles table (flux_umol/slope_ppm_min/r_squared only) — chart
  // overlays consume it directly.
  intercept: number;
  r2: number;                // R² of burst regression
  chamberVolumeMl: number | null;
  chamberAreaCm2: number | null;
  // Pressure correction factor applied to flux (1.58 %/kPa vs 101.325 kPa),
  // null when flux is null. Optional: the CycleChart stored-meta path fills
  // it from the samples, older callers may omit it.
  pressureCorrection?: number | null;
  // Water-vapour dilution factor applied to flux (dry-CO2 slope × (1 − w₀)
  // over the raw slope; 1 at constant humidity), null when flux is null or
  // the raw slope is 0. slope and r2 above stay the raw fit. Optional for the
  // same reason as pressureCorrection.
  dilutionCorrection?: number | null;
}

export interface LiveSample {
  timestamp: number;
  co2Ppm: number;
  tempC: number;
  humidityPct: number;
  pressureHpa: number;
  flags: number;
  phase: 'baseline' | 'burst';
  sampleIndex: number;
  sampleTotal: number;
}

/** A published app version and the address of its APK. */
export interface AppRelease {
  version: string; // "x.y.z"
  url: string;
}

export interface AppSettings {
  clockDriftThresholdSec: number;
  liveReadingIntervalSec: number;
  chamberVolumeMlDefault: number;    // computed from diameter + height
  chamberAreaCm2Default: number;     // computed from diameter
  chamberDiameterMm: number;         // cylinder inner diameter in mm
  chamberHeightMm: number;           // cylinder height in mm
  tempUnit: 'C' | 'F';
  pressureUnit: 'hPa' | 'mbar' | 'mmHg';
  timestampFormat: 'unix' | 'iso';
  csvDelimiter: ',' | '\t';
  themeMode: 'system' | 'light' | 'dark';
  // Set once the first-launch walkthrough has been closed (Skip, Done or back).
  walkthroughSeen: boolean;
  // The update check's record (src/data/updateCheck.ts), phone time in ms;
  // absent until the first check. latest is null when no app release was found.
  updateCheck?: {
    lastSuccess: number | null;
    lastAttempt: number | null;
    latest: AppRelease | null;
  };
  // The version whose Scan banner was dismissed.
  updateDismissedVersion?: string;
}

const DEFAULT_CHAMBER = cylinderGeometry(DEFAULT_CHAMBER_DIAMETER_MM, DEFAULT_CHAMBER_HEIGHT_MM);

// Stored settings are merged over these (loadSettings), so a value the user
// saved is never replaced by a changed default.
export const DEFAULT_SETTINGS: AppSettings = {
  clockDriftThresholdSec: 30,
  liveReadingIntervalSec: 5,
  chamberVolumeMlDefault: DEFAULT_CHAMBER.volumeMl,
  chamberAreaCm2Default: DEFAULT_CHAMBER.areaCm2,
  chamberDiameterMm: DEFAULT_CHAMBER_DIAMETER_MM,
  chamberHeightMm: DEFAULT_CHAMBER_HEIGHT_MM,
  tempUnit: 'C',
  pressureUnit: 'hPa',
  timestampFormat: 'iso',
  csvDelimiter: ',',
  themeMode: 'system',
  walkthroughSeen: false,
};

export type CycleFilter = {
  type: 'preset';
  preset: '7d' | '30d' | 'all';
} | {
  type: 'custom';
  from: number;
  to: number;
}

export interface CycleSummary {
  id: number;
  cycleNumber: number;
  startTimestamp: number;
  baselineCount: number;
  burstCount: number;
  statusFlags: number;
  extFlags: number;
  isTestCycle: boolean;
  batteryMv: number | null;
  crcValid: boolean;
  fluxUmol: number | null;
  slopePpmMin: number | null;
  rSquared: number | null;
  downloadedAt: number;
  deviceId: string;        // IDs the cycle was downloaded under (may be '')
  siteId: string;
  // Geometry the stored flux was computed with (NULL = not set); deployment.
  chamberVolumeMl: number | null;
  chamberAreaCm2: number | null;
  deploymentId: number | null;
  // Data file the cycle came from (0x002A): writer address ("E2:BC:..."),
  // file created time (device epoch s) and whether the RTC was set then.
  fileWriter: string;
  fileCreated: number;
  fileCreatedRtcSet: boolean;
  // Identity fields the unit marked absent are null.
  fileDeviceIdHash: number | null;
  settingsHash: number | null;
  settingsSince: number | null;
  settingsSinceRtcSet: boolean | null;
  geometrySource: number | null;
}

export interface CrossDeviceCycleSummary extends CycleSummary {
  deviceMac: string;
}

export type TrendMode = 'overlay' | 'spanning';

export type TrendMeasurement = 'co2' | 'temp' | 'humidity' | 'pressure';

// One cycle's sample-level data, with phase-break offset already computed.
export interface CycleTrace {
  cycleId: number;
  cycleNumber: number;
  deviceMac: string;
  // Wall-clock timestamp (seconds since epoch) of the first burst sample.
  // null if the cycle has no burst phase.
  phaseBreakTimestamp: number | null;
  samples: Sample[];
}

// One bin in the overlay aggregate. tSec is the bin center in seconds
// from the phase break (negative = baseline, 0 = lid event, positive = burst).
export interface TrendBin {
  tSec: number;
  median: number;
  q25: number;
  q75: number;
  count: number;
}

export type DisconnectClassification =
  | 'intentional'
  | 'background'
  | 'timeout'
  | 'shutdown'
  | 'device_initiated'
  | 'auth_failed'
  | 'dfu_upload'
  | 'powered_off'
  | 'unexpected';

export type ReconnectObserverState =
  | {status: 'idle'}
  | {status: 'reconnecting'; attempt: number; maxAttempts: number}
  | {status: 'connected'}
  | {status: 'failed'; reason: string};

export const DISCONNECT_REASONS = {
  IDLE_TIMEOUT: 0x01,
  LOW_BATTERY: 0x02,
  DFU_REBOOT: 0x03,
  REED_SWITCH: 0x04,
  POWER_OFF: 0x05,
} as const;
