import {recomputeFlux, ExecFn, QueryFn} from './recomputeFlux';

export interface Migration {
  version: number;
  name: string;
  up: string[] | ((sqlExec: ExecFn, sqlQuery: QueryFn) => Promise<void>);
}

/**
 * Recompute flux/slope/r² for every stored cycle through the current
 * computeFluxResult. Shared by migrations 7 (stable regression), 8 (pressure
 * correction) and 9 (water-vapour dilution).
 */
export async function recomputeStoredFlux(sqlExec: ExecFn, sqlQuery: QueryFn): Promise<void> {
  await recomputeFlux(sqlExec, sqlQuery);
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial_schema',
    up: [
      `CREATE TABLE IF NOT EXISTS schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS devices (
        mac TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        site_id TEXT NOT NULL DEFAULT 'UNKNOWN',
        firmware_version TEXT,
        last_seen INTEGER NOT NULL,
        last_synced INTEGER,
        last_collected INTEGER DEFAULT 0,
        total_cycles INTEGER DEFAULT 0,
        wake_interval_min INTEGER,
        cycle_offset_min INTEGER,
        baseline_duration_min INTEGER,
        baseline_interval_sec INTEGER,
        burst_duration_min INTEGER,
        burst_interval_sec INTEGER,
        chamber_volume_ml INTEGER,
        chamber_area_cm2 INTEGER
      )`,
      `CREATE TABLE IF NOT EXISTS cycles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_mac TEXT NOT NULL,
        cycle_number INTEGER NOT NULL,
        start_timestamp INTEGER NOT NULL,
        baseline_count INTEGER NOT NULL,
        burst_count INTEGER NOT NULL,
        status_flags INTEGER NOT NULL,
        ext_flags INTEGER NOT NULL DEFAULT 0,
        is_test_cycle INTEGER NOT NULL DEFAULT 0,
        crc_valid INTEGER NOT NULL,
        flux_umol REAL,
        slope_ppm_min REAL,
        r_squared REAL,
        raw_data BLOB NOT NULL,
        downloaded_at INTEGER NOT NULL,
        UNIQUE(device_mac, cycle_number),
        FOREIGN KEY (device_mac) REFERENCES devices(mac)
      )`,
      `CREATE TABLE IF NOT EXISTS samples (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        cycle_id INTEGER NOT NULL,
        phase TEXT NOT NULL,
        sample_index INTEGER NOT NULL,
        timestamp INTEGER NOT NULL,
        co2_ppm INTEGER NOT NULL,
        temp_c REAL NOT NULL,
        humidity_pct REAL NOT NULL,
        pressure_hpa REAL NOT NULL,
        flags INTEGER NOT NULL,
        FOREIGN KEY (cycle_id) REFERENCES cycles(id)
      )`,
      `CREATE TABLE IF NOT EXISTS readings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_mac TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        co2_ppm INTEGER,
        temp_c REAL,
        humidity_pct REAL,
        pressure_hpa REAL,
        battery_mv INTEGER,
        FOREIGN KEY (device_mac) REFERENCES devices(mac)
      )`,
      `CREATE TABLE IF NOT EXISTS connections (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_mac TEXT NOT NULL,
        connected_at INTEGER NOT NULL,
        disconnected_at INTEGER,
        rssi INTEGER,
        clock_drift_sec INTEGER,
        FOREIGN KEY (device_mac) REFERENCES devices(mac)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_cycles_device ON cycles(device_mac, cycle_number)`,
      `CREATE INDEX IF NOT EXISTS idx_samples_cycle ON samples(cycle_id, phase)`,
      `CREATE INDEX IF NOT EXISTS idx_readings_device ON readings(device_mac, timestamp)`,
    ],
  },
  {
    version: 2,
    name: 'add_settings_table',
    up: [
      `CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`,
    ],
  },
  {
    // Function form + PRAGMA introspection: op-sqlite's manual BEGIN/COMMIT
    // can leave half-applied DDL (see version 5's note); re-running must
    // skip columns that already exist. The backfill UPDATE is idempotent.
    version: 3,
    name: 'device_hidden_and_cycle_attribution',
    up: async (sqlExec, sqlQuery) => {
      const devCols = new Set(
        (await sqlQuery(`PRAGMA table_info(devices)`)).map((c: any) => c.name),
      );
      if (!devCols.has('hidden')) {
        await sqlExec(`ALTER TABLE devices ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0`);
      }
      const cycCols = new Set(
        (await sqlQuery(`PRAGMA table_info(cycles)`)).map((c: any) => c.name),
      );
      if (!cycCols.has('device_id')) {
        await sqlExec(`ALTER TABLE cycles ADD COLUMN device_id TEXT NOT NULL DEFAULT ''`);
      }
      if (!cycCols.has('site_id')) {
        await sqlExec(`ALTER TABLE cycles ADD COLUMN site_id TEXT NOT NULL DEFAULT ''`);
      }
      await sqlExec(
        `UPDATE cycles
           SET device_id = COALESCE((SELECT device_id FROM devices WHERE mac = cycles.device_mac), ''),
               site_id  = COALESCE((SELECT site_id  FROM devices WHERE mac = cycles.device_mac), '')`,
      );
    },
  },
  {
    // Function form + PRAGMA guard, same as version 3: a re-run after a
    // half-applied attempt must skip columns that already exist.
    version: 4,
    name: 'cycle_battery_fields',
    up: async (sqlExec, sqlQuery) => {
      const cols = await sqlQuery(`PRAGMA table_info(cycles)`);
      const names = new Set(cols.map((c: any) => c.name));
      if (!names.has('battery_mv')) {
        await sqlExec(`ALTER TABLE cycles ADD COLUMN battery_mv INTEGER`);
      }
      if (!names.has('battery_mv_burst_end')) {
        await sqlExec(`ALTER TABLE cycles ADD COLUMN battery_mv_burst_end INTEGER`);
      }
    },
  },
  {
    // Self-heals devices that recorded schema_version=4 but didn't actually
    // add the columns (op-sqlite + manual BEGIN/COMMIT half-state observed
    // on one phone during v0.9.0 install).
    version: 5,
    name: 'cycle_battery_fields_idempotent',
    up: async (sqlExec, sqlQuery) => {
      const cols = await sqlQuery(`PRAGMA table_info(cycles)`);
      const names = new Set(cols.map((c: any) => c.name));
      if (!names.has('battery_mv')) {
        await sqlExec(`ALTER TABLE cycles ADD COLUMN battery_mv INTEGER`);
      }
      if (!names.has('battery_mv_burst_end')) {
        await sqlExec(`ALTER TABLE cycles ADD COLUMN battery_mv_burst_end INTEGER`);
      }
    },
  },
  {
    version: 6,
    name: 'drop_battery_mv_burst_end',
    up: async (sqlExec, sqlQuery) => {
      const cols = await sqlQuery(`PRAGMA table_info(cycles)`);
      const names = new Set(cols.map((c: any) => c.name));
      if (names.has('battery_mv_burst_end')) {
        await sqlExec(`ALTER TABLE cycles DROP COLUMN battery_mv_burst_end`);
      }
    },
  },
  {
    // Earlier app versions fed raw epoch timestamps into numerically
    // unstable normal equations (~37% slope error) and let gap-backfilled
    // samples (flags 0x10/0x20) pass the trust filters. Recompute every
    // stored flux/slope/r² through the fixed path.
    version: 7,
    name: 'recompute_flux_stable_regression',
    up: recomputeStoredFlux,
  },
  {
    // calculateFlux now applies the 1.58 %/kPa Sunrise pressure correction
    // (design 2026-09-26-pressure-correction-design.md). Every stored flux
    // was computed without it; recompute in place from the raw samples.
    // Idempotent: overwrites from samples, no DDL.
    version: 8,
    name: 'recompute_flux_pressure_correction',
    up: recomputeStoredFlux,
  },
  {
    // computeFluxResult now corrects flux for water-vapour dilution: it
    // regresses dry CO2 (ppm / (1 − w), w from each sample's T, RH and P)
    // and uses moles of dry air in P/RT. Stored co2_ppm, slope and r² stay
    // raw. Idempotent: overwrites from samples, no DDL.
    version: 9,
    name: 'recompute_flux_dilution_correction',
    up: recomputeStoredFlux,
  },
  {
    // CO2 calibrations read from the device's Last Calibration
    // characteristic (0x002B): one row per distinct calibration, kept so the
    // app holds the history the device itself keeps only the latest of.
    // Readings the device marked invalid are NULL. timestamp is device epoch
    // seconds, trustworthy only when rtc_valid = 1. Idempotent (IF NOT EXISTS).
    version: 10,
    name: 'calibrations_table',
    up: [
      `CREATE TABLE IF NOT EXISTS calibrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_mac TEXT NOT NULL,
        device_id TEXT,
        timestamp INTEGER NOT NULL,
        rtc_valid INTEGER NOT NULL,
        kind INTEGER NOT NULL,
        result INTEGER NOT NULL,
        flags INTEGER NOT NULL,
        co2_before_ppm INTEGER,
        co2_after_ppm INTEGER,
        pressure_hpa REAL,
        temperature_c REAL,
        firmware_version TEXT NOT NULL,
        read_at INTEGER NOT NULL,
        UNIQUE(device_mac, timestamp, kind, result)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_calibrations_device ON calibrations(device_mac, timestamp)`,
    ],
  },
  {
    // A CRC-invalid cycle no longer carries flux: a missed chunk leaves
    // zero-filled samples which passed the trust filters and gave flux ≈ 0
    // with a high R². Values only, no DDL; idempotent.
    version: 11,
    name: 'null_flux_crc_invalid',
    up: [
      `UPDATE cycles SET flux_umol = NULL, slope_ppm_min = NULL, r_squared = NULL
       WHERE crc_valid = 0`,
    ],
  },
  {
    // Chamber geometry belongs to a deployment: one record per period of a
    // unit's life, keyed on its BLE address, with the IDs and geometry of that
    // period. Each cycle records its deployment and the geometry its flux was
    // computed with; deployment_changes logs every range correction. Existing
    // data gets one open deployment per device from its earliest cycle, with
    // the geometry migration 9 already used for its flux (device columns when
    // both set, else the Settings defaults; NULL when that is 0/0), so no
    // recompute is needed. Function-form, PRAGMA-guarded, idempotent: a device
    // which already has a deployment is skipped, and only cycles without one
    // are assigned.
    version: 12,
    name: 'deployments_and_cycle_geometry',
    up: async (sqlExec, sqlQuery) => {
      await sqlExec(`CREATE TABLE IF NOT EXISTS deployments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_mac TEXT NOT NULL,
        device_id TEXT NOT NULL DEFAULT '',
        site_id TEXT NOT NULL DEFAULT '',
        chamber_volume_ml REAL,
        chamber_area_cm2 REAL,
        start_ts INTEGER NOT NULL,
        end_ts INTEGER,
        note TEXT,
        created_at INTEGER NOT NULL
      )`);
      await sqlExec(
        `CREATE INDEX IF NOT EXISTS idx_deployments_device ON deployments(device_mac, start_ts)`,
      );
      await sqlExec(`CREATE TABLE IF NOT EXISTS deployment_changes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        changed_at INTEGER NOT NULL,
        device_mac TEXT NOT NULL,
        range_start INTEGER NOT NULL,
        range_end INTEGER,
        field TEXT NOT NULL,
        old_value TEXT,
        new_value TEXT NOT NULL,
        cycle_count INTEGER NOT NULL
      )`);
      const cols = await sqlQuery(`PRAGMA table_info(cycles)`);
      const names = new Set(cols.map((c: any) => c.name));
      if (!names.has('deployment_id')) {
        await sqlExec(`ALTER TABLE cycles ADD COLUMN deployment_id INTEGER`);
      }
      if (!names.has('chamber_volume_ml')) {
        await sqlExec(`ALTER TABLE cycles ADD COLUMN chamber_volume_ml REAL`);
      }
      if (!names.has('chamber_area_cm2')) {
        await sqlExec(`ALTER TABLE cycles ADD COLUMN chamber_area_cm2 REAL`);
      }

      let defVolume = 0;
      let defArea = 0;
      const settingRows = await sqlQuery(
        `SELECT key, value FROM settings
         WHERE key IN ('chamberVolumeMlDefault', 'chamberAreaCm2Default')`,
      );
      for (const row of settingRows) {
        try {
          const v = JSON.parse(row.value);
          if (row.key === 'chamberVolumeMlDefault' && typeof v === 'number') defVolume = v;
          if (row.key === 'chamberAreaCm2Default' && typeof v === 'number') defArea = v;
        } catch {}
      }

      const now = Math.floor(Date.now() / 1000);
      const devices = await sqlQuery(
        `SELECT d.mac, d.device_id, d.site_id, d.chamber_volume_ml, d.chamber_area_cm2,
                MIN(c.start_timestamp) AS first_ts
         FROM devices d JOIN cycles c ON c.device_mac = d.mac
         GROUP BY d.mac`,
      );
      for (const dev of devices) {
        const existing = await sqlQuery(
          `SELECT id FROM deployments WHERE device_mac = ? LIMIT 1`,
          [dev.mac],
        );
        if (existing.length > 0) continue;
        const useDevice = dev.chamber_volume_ml && dev.chamber_area_cm2;
        const volume = useDevice ? dev.chamber_volume_ml : defVolume;
        const area = useDevice ? dev.chamber_area_cm2 : defArea;
        const geometrySet = volume > 0 && area > 0;
        await sqlExec(
          `INSERT INTO deployments
           (device_mac, device_id, site_id, chamber_volume_ml, chamber_area_cm2, start_ts, end_ts, note, created_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, 'created by the app update', ?)`,
          [dev.mac, dev.device_id ?? '', dev.site_id ?? '',
           geometrySet ? volume : null, geometrySet ? area : null,
           dev.first_ts ?? 0, now],
        );
        const idRows = await sqlQuery(
          `SELECT id FROM deployments WHERE device_mac = ? ORDER BY id DESC LIMIT 1`,
          [dev.mac],
        );
        await sqlExec(
          `UPDATE cycles SET deployment_id = ?, chamber_volume_ml = ?, chamber_area_cm2 = ?
           WHERE device_mac = ? AND deployment_id IS NULL`,
          [idRows[0].id, geometrySet ? volume : null, geometrySet ? area : null, dev.mac],
        );
      }
    },
  },
  {
    // Stored cycles are keyed on the data file they came from: (writer
    // address, file created time, cycle number), read from the unit's 0x002A
    // before every download, so a new file's cycles are stored beside the old
    // ones instead of over them. No backward compatibility: the cycle and
    // sample tables are dropped and recreated empty, and the database is
    // rebuilt by re-downloading from the converted cards. Identity fields
    // the unit marked absent are NULL. Each device's local last_collected
    // goes back to 0 and the interim cycle-1 fingerprints are deleted;
    // deployments, their change log and calibrations are kept. Function form,
    // safe from any half-state: the drop runs only while cycles lacks
    // file_writer, and every create is IF NOT EXISTS.
    version: 13,
    name: 'cycles_keyed_on_data_file',
    up: async (sqlExec, sqlQuery) => {
      const cols = await sqlQuery(`PRAGMA table_info(cycles)`);
      const names = new Set(cols.map((c: any) => c.name));
      if (!names.has('file_writer')) {
        await sqlExec(`DROP TABLE IF EXISTS samples`);
        await sqlExec(`DROP TABLE IF EXISTS cycles`);
      }
      await sqlExec(`CREATE TABLE IF NOT EXISTS cycles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        device_mac TEXT NOT NULL,
        file_writer TEXT NOT NULL,
        file_created INTEGER NOT NULL,
        file_created_rtc INTEGER NOT NULL,
        file_device_id_hash INTEGER,
        settings_hash INTEGER,
        settings_since INTEGER,
        settings_since_rtc INTEGER,
        geometry_source INTEGER,
        cycle_number INTEGER NOT NULL,
        start_timestamp INTEGER NOT NULL,
        baseline_count INTEGER NOT NULL,
        burst_count INTEGER NOT NULL,
        status_flags INTEGER NOT NULL,
        ext_flags INTEGER NOT NULL DEFAULT 0,
        is_test_cycle INTEGER NOT NULL DEFAULT 0,
        crc_valid INTEGER NOT NULL,
        flux_umol REAL,
        slope_ppm_min REAL,
        r_squared REAL,
        raw_data BLOB NOT NULL,
        downloaded_at INTEGER NOT NULL,
        device_id TEXT NOT NULL DEFAULT '',
        site_id TEXT NOT NULL DEFAULT '',
        battery_mv INTEGER,
        deployment_id INTEGER,
        chamber_volume_ml REAL,
        chamber_area_cm2 REAL,
        UNIQUE(file_writer, file_created, cycle_number),
        FOREIGN KEY (device_mac) REFERENCES devices(mac)
      )`);
      await sqlExec(`CREATE TABLE IF NOT EXISTS samples (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        cycle_id INTEGER NOT NULL,
        phase TEXT NOT NULL,
        sample_index INTEGER NOT NULL,
        timestamp INTEGER NOT NULL,
        co2_ppm INTEGER NOT NULL,
        temp_c REAL NOT NULL,
        humidity_pct REAL NOT NULL,
        pressure_hpa REAL NOT NULL,
        flags INTEGER NOT NULL,
        FOREIGN KEY (cycle_id) REFERENCES cycles(id)
      )`);
      await sqlExec(
        `CREATE INDEX IF NOT EXISTS idx_cycles_device ON cycles(device_mac, start_timestamp)`,
      );
      await sqlExec(
        `CREATE INDEX IF NOT EXISTS idx_samples_cycle ON samples(cycle_id, phase)`,
      );
      await sqlExec(`UPDATE devices SET last_collected = 0`);
      await sqlExec(`DELETE FROM settings WHERE key LIKE 'fileFingerprint:%'`);
    },
  },
];

export async function runMigrations(
  sqlExec: ExecFn,
  sqlQuery: QueryFn,
): Promise<number> {
  await sqlExec(`PRAGMA foreign_keys = ON`);
  await sqlExec(
    `CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  );

  const rows = await sqlQuery(
    `SELECT value FROM schema_meta WHERE key = 'schema_version'`,
  );
  let currentVersion = rows.length > 0 ? parseInt(rows[0].value, 10) : 0;

  for (const migration of MIGRATIONS) {
    if (migration.version > currentVersion) {
      await sqlExec(`BEGIN`);
      try {
        if (typeof migration.up === 'function') {
          await migration.up(sqlExec, sqlQuery);
        } else {
          for (const sql of migration.up) {
            await sqlExec(sql);
          }
        }
        await sqlExec(
          `INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('schema_version', ?)`,
          [String(migration.version)],
        );
        await sqlExec(`COMMIT`);
        currentVersion = migration.version;
      } catch (e) {
        await sqlExec(`ROLLBACK`);
        throw e;
      }
    }
  }

  return currentVersion;
}
