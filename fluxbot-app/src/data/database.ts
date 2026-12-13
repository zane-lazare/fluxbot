import {runMigrations} from './migrations';
import {CachedDevice, CycleRecord, LiveReading, CycleFilter, CycleSummary, CrossDeviceCycleSummary, Sample} from '../models/types';
import {CalibrationRecord} from '../ble/calRecord';
import {CycleFileIdentity, settingsForCycle} from '../ble/fileIdentity';
import type {FileKey} from '../ble/fileList';

// Database abstraction — wraps the chosen SQLite library.
// Callers must call init() before any queries.

export type ExecFn = (sql: string, params?: any[]) => Promise<void>;
export type QueryFn = (sql: string, params?: any[]) => Promise<any[]>;
export type BatchFn = (commands: [string, any[]][]) => Promise<void>;

let execFn: ExecFn | null = null;
let queryFn: QueryFn | null = null;
let batchFn: BatchFn | null = null;

export function setDriver(
  execDriver: ExecFn,
  queryDriver: QueryFn,
  batchDriver?: BatchFn,
): void {
  execFn = execDriver;
  queryFn = queryDriver;
  batchFn = batchDriver ?? null;
}

export function sqlExec(sql: string, params?: any[]): Promise<void> {
  if (!execFn)
    throw new Error('Database not initialized — call setDriver() first');
  return execFn(sql, params);
}

export function sqlQuery(sql: string, params?: any[]): Promise<any[]> {
  if (!queryFn)
    throw new Error('Database not initialized — call setDriver() first');
  return queryFn(sql, params);
}

export async function sqlBatch(commands: [string, any[]][]): Promise<void> {
  if (batchFn) {
    return batchFn(commands);
  }
  // Fallback: execute sequentially
  for (const [sql, params] of commands) {
    await sqlExec(sql, params);
  }
}

export async function init(): Promise<number> {
  return runMigrations(sqlExec, sqlQuery);
}

export async function upsertDevice(device: {
  mac: string;
  deviceId: string;
  siteId: string;
  firmwareVersion?: string;
  lastCollected?: number;
  totalCycles?: number;
  wakeIntervalMin?: number;
  cycleOffsetMin?: number;
  baselineDurationMin?: number;
  baselineIntervalSec?: number;
  burstDurationMin?: number;
  burstIntervalSec?: number;
}): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await sqlExec(
    `INSERT INTO devices (mac, device_id, site_id, firmware_version, last_seen, last_collected, total_cycles,
      wake_interval_min, cycle_offset_min, baseline_duration_min, baseline_interval_sec,
      burst_duration_min, burst_interval_sec)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(mac) DO UPDATE SET
       device_id = excluded.device_id,
       site_id = excluded.site_id,
       firmware_version = COALESCE(excluded.firmware_version, devices.firmware_version),
       last_seen = excluded.last_seen,
       last_collected = excluded.last_collected,
       total_cycles = excluded.total_cycles,
       wake_interval_min = COALESCE(excluded.wake_interval_min, devices.wake_interval_min),
       cycle_offset_min = COALESCE(excluded.cycle_offset_min, devices.cycle_offset_min),
       baseline_duration_min = COALESCE(excluded.baseline_duration_min, devices.baseline_duration_min),
       baseline_interval_sec = COALESCE(excluded.baseline_interval_sec, devices.baseline_interval_sec),
       burst_duration_min = COALESCE(excluded.burst_duration_min, devices.burst_duration_min),
       burst_interval_sec = COALESCE(excluded.burst_interval_sec, devices.burst_interval_sec)`,
    [
      device.mac,
      device.deviceId,
      device.siteId,
      device.firmwareVersion ?? null,
      now,
      device.lastCollected ?? 0,
      device.totalCycles ?? 0,
      device.wakeIntervalMin ?? null,
      device.cycleOffsetMin ?? null,
      device.baselineDurationMin ?? null,
      device.baselineIntervalSec ?? null,
      device.burstDurationMin ?? null,
      device.burstIntervalSec ?? null,
    ],
  );
}

export async function getAllDevices(): Promise<CachedDevice[]> {
  const rows = await sqlQuery(
    `SELECT mac, device_id, site_id, last_seen, last_synced, last_collected, total_cycles, hidden
     FROM devices
     WHERE hidden = 0 AND last_seen > 0
     ORDER BY last_seen DESC`,
  );
  return rows.map(row => ({
    mac: row.mac,
    deviceId: row.device_id,
    siteId: row.site_id,
    lastSeen: new Date(row.last_seen * 1000),
    lastSynced: row.last_synced ? new Date(row.last_synced * 1000) : null,
    lastCollected: row.last_collected,
    totalCycles: row.total_cycles,
    hidden: !!row.hidden,
  }));
}

export async function forgetDevice(mac: string): Promise<void> {
  await sqlExec(`UPDATE devices SET hidden = 1 WHERE mac = ?`, [mac]);
}

export async function unhideDevice(mac: string): Promise<void> {
  await sqlExec(`UPDATE devices SET hidden = 0 WHERE mac = ?`, [mac]);
}

export async function getHiddenDevices(): Promise<CachedDevice[]> {
  const rows = await sqlQuery(
    `SELECT mac, device_id, site_id, last_seen, last_synced, last_collected, total_cycles, hidden
     FROM devices
     WHERE hidden = 1
     ORDER BY last_seen DESC`,
  );
  return rows.map(row => ({
    mac: row.mac,
    deviceId: row.device_id,
    siteId: row.site_id,
    lastSeen: new Date(row.last_seen * 1000),
    lastSynced: row.last_synced ? new Date(row.last_synced * 1000) : null,
    lastCollected: row.last_collected,
    totalCycles: row.total_cycles,
    hidden: !!row.hidden,
  }));
}

export async function logReading(
  mac: string,
  reading: LiveReading,
): Promise<void> {
  await sqlExec(
    `INSERT INTO readings (device_mac, timestamp, co2_ppm, temp_c, humidity_pct, pressure_hpa, battery_mv)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      mac,
      reading.timestamp,
      reading.co2Ppm,
      reading.tempC,
      reading.humidityPct,
      reading.pressureHpa,
      reading.batteryMv,
    ],
  );
}

export async function logConnection(
  mac: string,
  rssi: number,
  clockDrift: number,
): Promise<number> {
  const now = Math.floor(Date.now() / 1000);
  await sqlExec(
    `INSERT INTO connections (device_mac, connected_at, rssi, clock_drift_sec)
     VALUES (?, ?, ?, ?)`,
    [mac, now, rssi, clockDrift],
  );
  const rows = await sqlQuery(`SELECT last_insert_rowid() as id`);
  return rows[0]?.id ?? 0;
}

export async function logDisconnection(connectionId: number): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  await sqlExec(`UPDATE connections SET disconnected_at = ? WHERE id = ?`, [
    now,
    connectionId,
  ]);
}

// Outcome of a cycle insert: how many cycles were written, which were
// kept as-is because the stored copy is CRC-valid and the incoming one is
// not (never downgrade a cycle), and which arrived CRC-invalid byte for byte
// as the CRC-invalid copy already stored. A transit error would not repeat
// exactly, so those are corrupt on the card; they are not rewritten.
export interface CycleInsertOutcome {
  inserted: number;
  skippedCrcDowngrade: number;
  skippedCycleNumbers: number[];
  corruptOnCardNumbers: number[];
}

// A stored cycle is keyed on the data file it came from (writer address and
// file created time, from 0x002A) and its cycle number in that file, so a new
// file's cycle 1 is stored beside the old file's, never over it.
const IN_FILE = 'file_writer = ? AND file_created = ? AND cycle_number = ?';

function fileKey(file: CycleFileIdentity, cycleNumber: number): [string, number, number] {
  return [file.writerAddr, file.createdTimestamp, cycleNumber];
}

const INSERT_CYCLE_SQL = `INSERT OR REPLACE INTO cycles
       (device_mac, file_writer, file_created, file_created_rtc, file_device_id_hash,
        settings_hash, settings_since, settings_since_rtc, geometry_source,
        cycle_number, start_timestamp, baseline_count, burst_count,
        status_flags, ext_flags, is_test_cycle, crc_valid, raw_data, downloaded_at,
        battery_mv,
        device_id, site_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
               COALESCE((SELECT device_id FROM devices WHERE mac = ?), ''),
               COALESCE((SELECT site_id  FROM devices WHERE mac = ?), ''))`;

function insertCycleParams(
  mac: string,
  file: CycleFileIdentity,
  cycle: CycleRecord,
  now: number,
): any[] {
  const st = settingsForCycle(file, cycle.startTimestamp);
  const bool = (b: boolean | null) => (b === null ? null : b ? 1 : 0);
  return [
    mac,
    file.writerAddr,
    file.createdTimestamp,
    file.createdRtcSet ? 1 : 0,
    file.deviceIdHash,
    st.settingsHash,
    st.settingsSince,
    bool(st.settingsSinceRtcSet),
    st.geometrySource,
    cycle.cycleNumber,
    cycle.startTimestamp,
    cycle.baselineCount,
    cycle.burstCount,
    cycle.statusFlags,
    cycle.extFlags,
    cycle.isTestCycle ? 1 : 0,
    cycle.crcValid ? 1 : 0,
    cycle.rawData,
    now,
    cycle.batteryMv,
    mac,
    mac,
  ];
}

async function isCorruptOnCard(file: CycleFileIdentity, cycle: CycleRecord): Promise<boolean> {
  if (cycle.crcValid) return false;
  const rows = await sqlQuery(
    `SELECT 1 AS hit FROM cycles WHERE ${IN_FILE} AND crc_valid = 0 AND raw_data = ?`,
    [...fileKey(file, cycle.cycleNumber), cycle.rawData],
  );
  return rows.length > 0;
}

export async function insertCycle(
  mac: string,
  file: CycleFileIdentity,
  cycle: CycleRecord,
): Promise<CycleInsertOutcome> {
  // Never downgrade: keep a stored CRC-valid cycle over a CRC-invalid
  // re-download. A gapped transfer zero-fills samples that would pass the
  // trust filters and overwrite good data.
  const existing = await sqlQuery(
    `SELECT id, crc_valid FROM cycles WHERE ${IN_FILE}`,
    fileKey(file, cycle.cycleNumber),
  );
  if (existing.length > 0 && !!existing[0].crc_valid && !cycle.crcValid) {
    return {
      inserted: 0,
      skippedCrcDowngrade: 1,
      skippedCycleNumbers: [cycle.cycleNumber],
      corruptOnCardNumbers: [],
    };
  }
  if (existing.length > 0 && (await isCorruptOnCard(file, cycle))) {
    return {
      inserted: 0,
      skippedCrcDowngrade: 0,
      skippedCycleNumbers: [],
      corruptOnCardNumbers: [cycle.cycleNumber],
    };
  }

  await sqlExec('BEGIN');
  try {
    // Delete old samples first — INSERT OR REPLACE internally deletes
    // the old cycle row, which fails FK on samples without CASCADE.
    // Resolve cycle_id via subquery (like the batch path) so the DELETE
    // never depends on the pre-transaction SELECT's id.
    if (existing.length > 0) {
      await sqlExec(
        `DELETE FROM samples WHERE cycle_id = (SELECT id FROM cycles WHERE ${IN_FILE})`,
        fileKey(file, cycle.cycleNumber),
      );
    }

    await sqlExec(INSERT_CYCLE_SQL, insertCycleParams(mac, file, cycle, Math.floor(Date.now() / 1000)));

    const rows = await sqlQuery('SELECT last_insert_rowid() as id');
    const cycleId = rows[0]?.id ?? 0;

    for (const [phase, samples] of [
      ['baseline', cycle.baselineSamples],
      ['burst', cycle.burstSamples],
    ] as const) {
      for (let i = 0; i < samples.length; i++) {
        const s = samples[i];
        await sqlExec(
          `INSERT INTO samples
           (cycle_id, phase, sample_index, timestamp, co2_ppm, temp_c,
            humidity_pct, pressure_hpa, flags)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [cycleId, phase, i, s.timestamp, s.co2Ppm, s.tempC,
           s.humidityPct, s.pressureHpa, s.flags],
        );
      }
    }

    await sqlExec('COMMIT');
  } catch (e) {
    await sqlExec('ROLLBACK');
    throw e;
  }
  return {inserted: 1, skippedCrcDowngrade: 0, skippedCycleNumbers: [], corruptOnCardNumbers: []};
}

export async function insertCycleBatch(
  mac: string,
  file: CycleFileIdentity,
  cycles: CycleRecord[],
): Promise<CycleInsertOutcome> {
  const outcome: CycleInsertOutcome = {
    inserted: 0,
    skippedCrcDowngrade: 0,
    skippedCycleNumbers: [],
    corruptOnCardNumbers: [],
  };
  if (cycles.length === 0) return outcome;

  // Never downgrade: of the incoming CRC-invalid cycles, find the
  // ones that already have a CRC-valid copy stored and keep the stored copy.
  const invalidIncoming = cycles.filter(c => !c.crcValid);
  if (invalidIncoming.length > 0) {
    const placeholders = invalidIncoming.map(() => '?').join(',');
    const rows = await sqlQuery(
      `SELECT cycle_number FROM cycles
       WHERE file_writer = ? AND file_created = ? AND crc_valid = 1
         AND cycle_number IN (${placeholders})`,
      [file.writerAddr, file.createdTimestamp, ...invalidIncoming.map(c => c.cycleNumber)],
    );
    outcome.skippedCycleNumbers = rows.map(r => r.cycle_number);
    outcome.skippedCrcDowngrade = outcome.skippedCycleNumbers.length;
    const downgrade = new Set(outcome.skippedCycleNumbers);
    for (const c of invalidIncoming) {
      if (!downgrade.has(c.cycleNumber) && (await isCorruptOnCard(file, c))) {
        outcome.corruptOnCardNumbers.push(c.cycleNumber);
      }
    }
  }
  // Keep-set is keyed by cycle_number: a batch comes from one file and never
  // holds two copies of the same cycle.
  const keep = new Set([...outcome.skippedCycleNumbers, ...outcome.corruptOnCardNumbers]);
  const toInsert = cycles.filter(c => !keep.has(c.cycleNumber));
  outcome.inserted = toInsert.length;
  if (toInsert.length === 0) return outcome;

  // Build all commands into a single executeBatch call.
  // op-sqlite's executeBatch wraps in its own BEGIN/COMMIT internally,
  // so we must NOT add our own transaction wrapper.
  // Sample INSERTs use a subquery to resolve cycle_id, avoiding a
  // separate ID-fetch phase.
  const commands: [string, any[]][] = [];
  const now = Math.floor(Date.now() / 1000);

  for (const cycle of toInsert) {
    // Delete old samples (handles re-downloads)
    commands.push([
      `DELETE FROM samples WHERE cycle_id = (SELECT id FROM cycles WHERE ${IN_FILE})`,
      fileKey(file, cycle.cycleNumber),
    ]);

    commands.push([INSERT_CYCLE_SQL, insertCycleParams(mac, file, cycle, now)]);

    // Insert samples with subquery for cycle_id
    for (const [phase, samples] of [
      ['baseline', cycle.baselineSamples],
      ['burst', cycle.burstSamples],
    ] as const) {
      for (let i = 0; i < samples.length; i++) {
        const s = samples[i];
        commands.push([
          `INSERT INTO samples
           (cycle_id, phase, sample_index, timestamp, co2_ppm, temp_c,
            humidity_pct, pressure_hpa, flags)
           VALUES ((SELECT id FROM cycles WHERE ${IN_FILE}),
                   ?, ?, ?, ?, ?, ?, ?, ?)`,
          [...fileKey(file, cycle.cycleNumber),
           phase, i, s.timestamp, s.co2Ppm, s.tempC,
           s.humidityPct, s.pressureHpa, s.flags],
        ]);
      }
    }
  }

  await sqlBatch(commands);
  return outcome;
}

/**
 * A device row for the writer of another unit's data file, named by its
 * address, so its cycles can be stored under it. last_seen 0 marks a unit
 * never seen over Bluetooth, which the Scan screen's list leaves out; a later
 * connection fills the row in.
 */
export async function ensureWriterDevice(mac: string): Promise<void> {
  await sqlExec(
    `INSERT OR IGNORE INTO devices (mac, device_id, site_id, last_seen) VALUES (?, '', '', 0)`,
    [mac],
  );
}

/** How many of cycles 1..upTo of a data file are stored CRC-valid. */
export async function countValidCyclesInFile(file: FileKey, upTo: number): Promise<number> {
  const rows = await sqlQuery(
    `SELECT COUNT(*) AS n FROM cycles
     WHERE file_writer = ? AND file_created = ? AND crc_valid = 1
       AND cycle_number BETWEEN 1 AND ?`,
    [file.writerAddr, file.createdTimestamp, upTo],
  );
  return rows[0]?.n ?? 0;
}

/**
 * Progress in a data file other than the unit's current one: the highest n
 * for which cycles 1..n are all stored CRC-valid (0 when cycle 1 is not).
 */
export async function contiguousCyclesInFile(file: FileKey): Promise<number> {
  const rows = await sqlQuery(
    `SELECT cycle_number FROM cycles
     WHERE file_writer = ? AND file_created = ? AND crc_valid = 1
     ORDER BY cycle_number`,
    [file.writerAddr, file.createdTimestamp],
  );
  let n = 0;
  for (const r of rows) {
    if (r.cycle_number !== n + 1) break;
    n = r.cycle_number;
  }
  return n;
}

/** The stored cycle `cycleNumber` of one data file, or null. */
export async function getCycleInFile(
  file: CycleFileIdentity,
  cycleNumber: number,
): Promise<any | null> {
  const rows = await sqlQuery(`SELECT * FROM cycles WHERE ${IN_FILE}`, fileKey(file, cycleNumber));
  return rows[0] ?? null;
}

export async function getCyclesForDevice(mac: string): Promise<any[]> {
  return sqlQuery(
    'SELECT * FROM cycles WHERE device_mac = ? ORDER BY file_created, cycle_number',
    [mac],
  );
}

export async function updateLastCollected(
  mac: string,
  cycleNumber: number,
): Promise<void> {
  await sqlExec('UPDATE devices SET last_collected = ? WHERE mac = ?', [
    cycleNumber,
    mac,
  ]);
}

/** The unit started a new data file: both counters are 0 on the unit. */
export async function resetDeviceCounters(mac: string): Promise<void> {
  await sqlExec('UPDATE devices SET last_collected = 0, total_cycles = 0 WHERE mac = ?', [mac]);
}

export async function getDevice(mac: string): Promise<any | null> {
  const rows = await sqlQuery('SELECT * FROM devices WHERE mac = ?', [mac]);
  return rows[0] ?? null;
}

// The data-file identity each stored cycle carries (NULL = the unit marked
// the field absent).
const FILE_COLUMNS = `file_writer, file_created, file_created_rtc, file_device_id_hash,
            settings_hash, settings_since, settings_since_rtc, geometry_source`;

function nullableBool(v: any): boolean | null {
  return v === null || v === undefined ? null : !!v;
}

function fileFields(row: any): Pick<CycleSummary,
  'fileWriter' | 'fileCreated' | 'fileCreatedRtcSet' | 'fileDeviceIdHash' |
  'settingsHash' | 'settingsSince' | 'settingsSinceRtcSet' | 'geometrySource'> {
  return {
    fileWriter: row.file_writer ?? '',
    fileCreated: row.file_created ?? 0,
    fileCreatedRtcSet: !!row.file_created_rtc,
    fileDeviceIdHash: row.file_device_id_hash ?? null,
    settingsHash: row.settings_hash ?? null,
    settingsSince: row.settings_since ?? null,
    settingsSinceRtcSet: nullableBool(row.settings_since_rtc),
    geometrySource: row.geometry_source ?? null,
  };
}

export async function getCyclesFiltered(
  mac: string,
  filter: CycleFilter,
): Promise<CycleSummary[]> {
  let whereClause = 'device_mac = ?';
  const params: any[] = [mac];

  if (filter.type === 'preset' && filter.preset !== 'all') {
    const now = Math.floor(Date.now() / 1000);
    const days = filter.preset === '7d' ? 7 : 30;
    const cutoff = now - days * 86400;
    whereClause += ' AND start_timestamp >= ?';
    params.push(cutoff);
  } else if (filter.type === 'custom') {
    whereClause += ' AND start_timestamp >= ? AND start_timestamp <= ?';
    params.push(filter.from, filter.to);
  }

  const rows = await sqlQuery(
    `SELECT id, cycle_number, start_timestamp, baseline_count, burst_count,
            status_flags, ext_flags, is_test_cycle, crc_valid,
            flux_umol, slope_ppm_min, r_squared, downloaded_at,
            battery_mv, device_id, site_id,
            chamber_volume_ml, chamber_area_cm2, deployment_id,
            ${FILE_COLUMNS}
     FROM cycles WHERE ${whereClause}
     ORDER BY file_created DESC, cycle_number DESC`,
    params,
  );

  return rows.map(row => ({
    id: row.id,
    cycleNumber: row.cycle_number,
    startTimestamp: row.start_timestamp,
    baselineCount: row.baseline_count,
    burstCount: row.burst_count,
    statusFlags: row.status_flags,
    extFlags: row.ext_flags,
    isTestCycle: row.is_test_cycle === 1,
    crcValid: row.crc_valid === 1,
    fluxUmol: row.flux_umol,
    slopePpmMin: row.slope_ppm_min,
    rSquared: row.r_squared,
    downloadedAt: row.downloaded_at,
    batteryMv: row.battery_mv,
    deviceId: row.device_id ?? '',
    siteId: row.site_id ?? '',
    chamberVolumeMl: row.chamber_volume_ml ?? null,
    chamberAreaCm2: row.chamber_area_cm2 ?? null,
    deploymentId: row.deployment_id ?? null,
    ...fileFields(row),
  }));
}

/** Samples of one stored cycle, by its row id (cycle numbers repeat across data files). */
export async function getSamplesTyped(cycleId: number): Promise<Sample[]> {
  const rows = await sqlQuery(
    `SELECT s.phase, s.timestamp, s.co2_ppm, s.temp_c, s.humidity_pct, s.pressure_hpa, s.flags
     FROM samples s
     WHERE s.cycle_id = ?
     ORDER BY CASE s.phase WHEN 'baseline' THEN 0 ELSE 1 END, s.sample_index`,
    [cycleId],
  );
  return rows.map((row: any) => ({
    timestamp: row.timestamp,
    co2Ppm: row.co2_ppm,
    tempC: row.temp_c,
    humidityPct: row.humidity_pct,
    pressureHpa: row.pressure_hpa,
    flags: row.flags,
    isValid: row.flags === 0,
    isBleGap: (row.flags & 0x08) !== 0,
    phase: row.phase,
  }));
}

export async function getSamplesForCycles(
  cycleIds: number[],
): Promise<Map<number, Sample[]>> {
  const result = new Map<number, Sample[]>();
  if (cycleIds.length === 0) return result;

  const placeholders = cycleIds.map(() => '?').join(',');
  const rows = await sqlQuery(
    `SELECT s.cycle_id, s.phase, s.timestamp, s.co2_ppm, s.temp_c,
            s.humidity_pct, s.pressure_hpa, s.flags
     FROM samples s
     WHERE s.cycle_id IN (${placeholders})
     ORDER BY s.cycle_id,
              CASE s.phase WHEN 'baseline' THEN 0 ELSE 1 END,
              s.sample_index`,
    cycleIds,
  );

  for (const row of rows as any[]) {
    const sample: Sample = {
      timestamp: row.timestamp,
      co2Ppm: row.co2_ppm,
      tempC: row.temp_c,
      humidityPct: row.humidity_pct,
      pressureHpa: row.pressure_hpa,
      flags: row.flags,
      isValid: row.flags === 0,
      isBleGap: (row.flags & 0x08) !== 0,
      phase: row.phase,
    };
    const existing = result.get(row.cycle_id);
    if (existing) {
      existing.push(sample);
    } else {
      result.set(row.cycle_id, [sample]);
    }
  }
  return result;
}

export async function updateCycleFlux(
  cycleId: number,
  fluxUmol: number | null,
  slopePpmMin: number | null,
  rSquared: number | null,
): Promise<void> {
  await sqlExec(
    `UPDATE cycles SET flux_umol = ?, slope_ppm_min = ?, r_squared = ? WHERE id = ?`,
    [fluxUmol, slopePpmMin, rSquared, cycleId],
  );
}

export async function updateDeviceChamberGeometry(
  mac: string,
  volumeMl: number,
  areaCm2: number,
): Promise<void> {
  await sqlExec(
    'UPDATE devices SET chamber_volume_ml = ?, chamber_area_cm2 = ? WHERE mac = ?',
    [volumeMl, areaCm2, mac],
  );
}

export async function getDeviceChamberGeometry(
  mac: string,
): Promise<{volumeMl: number | null; areaCm2: number | null}> {
  const rows = await sqlQuery(
    'SELECT chamber_volume_ml, chamber_area_cm2 FROM devices WHERE mac = ?',
    [mac],
  );
  if (rows.length === 0) return {volumeMl: null, areaCm2: null};
  return {
    volumeMl: rows[0].chamber_volume_ml,
    areaCm2: rows[0].chamber_area_cm2,
  };
}

// --- CO2 calibrations (0x002B reads) ---

export interface StoredCalibration extends CalibrationRecord {
  deviceMac: string;
  deviceId: string | null;  // the device ID when the record was read
}

/**
 * Keep a calibration read from a device. A record already held (same device,
 * time, kind and result) is left as it is, so re-reading on every connect is
 * safe. Returns true when a new row was written.
 */
export async function insertCalibration(
  mac: string,
  deviceId: string | null,
  rec: CalibrationRecord,
): Promise<boolean> {
  const before = await sqlQuery(
    'SELECT id FROM calibrations WHERE device_mac = ? AND timestamp = ? AND kind = ? AND result = ?',
    [mac, rec.timestamp, rec.kind, rec.result],
  );
  if (before.length > 0) {
    return false;
  }
  await sqlExec(
    `INSERT OR IGNORE INTO calibrations
       (device_mac, device_id, timestamp, rtc_valid, kind, result, flags,
        co2_before_ppm, co2_after_ppm, pressure_hpa, temperature_c,
        firmware_version, read_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      mac,
      deviceId,
      rec.timestamp,
      rec.rtcValid ? 1 : 0,
      rec.kind,
      rec.result,
      rec.flags,
      rec.co2BeforePpm,
      rec.co2AfterPpm,
      rec.pressureHpa,
      rec.temperatureC,
      rec.firmwareVersion,
      Math.floor(Date.now() / 1000),
    ],
  );
  return true;
}

function rowToCalibration(row: any): StoredCalibration {
  return {
    deviceMac: row.device_mac,
    deviceId: row.device_id ?? null,
    kind: row.kind,
    result: row.result,
    flags: row.flags,
    timestamp: row.timestamp,
    rtcValid: row.rtc_valid === 1,
    co2BeforePpm: row.co2_before_ppm ?? null,
    co2AfterPpm: row.co2_after_ppm ?? null,
    pressureHpa: row.pressure_hpa ?? null,
    temperatureC: row.temperature_c ?? null,
    firmwareVersion: row.firmware_version,
  };
}

/** The most recently read calibration held for a device, or null. */
export async function getLatestCalibration(mac: string): Promise<StoredCalibration | null> {
  const rows = await sqlQuery(
    'SELECT * FROM calibrations WHERE device_mac = ? ORDER BY read_at DESC, id DESC LIMIT 1',
    [mac],
  );
  return rows.length > 0 ? rowToCalibration(rows[0]) : null;
}

/** Every calibration held for these devices, oldest first (in the order read). */
export async function getCalibrationsForDevices(macs: string[]): Promise<StoredCalibration[]> {
  if (macs.length === 0) return [];
  const placeholders = macs.map(() => '?').join(', ');
  const rows = await sqlQuery(
    `SELECT * FROM calibrations WHERE device_mac IN (${placeholders}) ORDER BY device_mac, read_at, id`,
    macs,
  );
  return rows.map(rowToCalibration);
}

export async function getDownloadedCycleCount(): Promise<number> {
  const rows = await sqlQuery('SELECT COUNT(*) as cnt FROM cycles');
  return rows[0]?.cnt ?? 0;
}

export async function getDistinctDevicesAndSites(): Promise<{
  devices: {deviceId: string; siteId: string}[];
  sites: string[];
}> {
  const rows = await sqlQuery(
    `SELECT DISTINCT device_id, site_id
     FROM cycles
     ORDER BY device_id, site_id`,
  );
  const devices = rows.map(row => ({
    deviceId: row.device_id,
    siteId: row.site_id,
  }));
  const sites = [
    ...new Set(
      devices
        .map(d => d.siteId)
        .filter(s => s),
    ),
  ].sort();
  return {devices, sites};
}

export interface CrossDeviceFilter {
  dateFilter: CycleFilter;
  deviceId?: string;
  siteId?: string;
}

export async function getAllCyclesFiltered(
  filter: CrossDeviceFilter,
): Promise<CrossDeviceCycleSummary[]> {
  const conditions: string[] = [];
  const params: any[] = [];

  if (filter.dateFilter.type === 'preset' && filter.dateFilter.preset !== 'all') {
    const now = Math.floor(Date.now() / 1000);
    const days = filter.dateFilter.preset === '7d' ? 7 : 30;
    conditions.push('c.start_timestamp >= ?');
    params.push(now - days * 86400);
  } else if (filter.dateFilter.type === 'custom') {
    conditions.push('c.start_timestamp >= ? AND c.start_timestamp <= ?');
    params.push(filter.dateFilter.from, filter.dateFilter.to);
  }

  if (filter.deviceId) {
    conditions.push('c.device_id = ?');
    params.push(filter.deviceId);
  }

  if (filter.siteId) {
    conditions.push('c.site_id = ?');
    params.push(filter.siteId);
  }

  const whereClause = conditions.length > 0 ? 'WHERE ' + conditions.join(' AND ') : '';

  const rows = await sqlQuery(
    `SELECT c.id, c.cycle_number, c.start_timestamp, c.baseline_count, c.burst_count,
            c.status_flags, c.ext_flags, c.is_test_cycle, c.crc_valid,
            c.flux_umol, c.slope_ppm_min, c.r_squared, c.downloaded_at,
            c.battery_mv,
            c.device_mac, c.device_id, c.site_id,
            c.chamber_volume_ml, c.chamber_area_cm2, c.deployment_id,
            ${FILE_COLUMNS}
     FROM cycles c
     ${whereClause}
     ORDER BY c.start_timestamp DESC`,
    params,
  );

  return rows.map(row => ({
    id: row.id,
    cycleNumber: row.cycle_number,
    startTimestamp: row.start_timestamp,
    baselineCount: row.baseline_count,
    burstCount: row.burst_count,
    statusFlags: row.status_flags,
    extFlags: row.ext_flags,
    isTestCycle: !!row.is_test_cycle,
    crcValid: !!row.crc_valid,
    fluxUmol: row.flux_umol,
    slopePpmMin: row.slope_ppm_min,
    rSquared: row.r_squared,
    downloadedAt: row.downloaded_at,
    batteryMv: row.battery_mv,
    deviceMac: row.device_mac,
    deviceId: row.device_id,
    siteId: row.site_id,
    chamberVolumeMl: row.chamber_volume_ml ?? null,
    chamberAreaCm2: row.chamber_area_cm2 ?? null,
    deploymentId: row.deployment_id ?? null,
    ...fileFields(row),
  }));
}
