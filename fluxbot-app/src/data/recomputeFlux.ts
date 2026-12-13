import {computeFluxResult} from './fluxCalc';
import {Sample, DEFAULT_SETTINGS} from '../models/types';

export type ExecFn = (sql: string, params?: any[]) => Promise<void>;
export type QueryFn = (sql: string, params?: any[]) => Promise<any[]>;

/**
 * Recompute flux/slope/r² for stored cycles from their raw burst samples
 * through the current computeFluxResult, and write them back. All cycles when
 * `cycleIds` is omitted, otherwise only those cycle row ids. A CRC-invalid
 * cycle gets NULL: its zero-filled holes would fit a misleading line.
 *
 * Geometry: with `cycleGeometry` (migration 12 on), each cycle's own stored
 * chamber_volume_ml / chamber_area_cm2, and NULL flux when they are NULL
 * (slope and R² are still written). Without it (migrations 7–9, which run
 * before those columns exist), the device's geometry when both fields are
 * set, else the settings defaults (resolveChamberGeometry's rule). Takes raw exec/query functions so the
 * migrations can call it before the settings driver is initialized; the
 * defaults are therefore read straight from the settings table.
 */
export async function recomputeFlux(
  sqlExec: ExecFn,
  sqlQuery: QueryFn,
  cycleIds?: number[],
  options?: {cycleGeometry?: boolean},
): Promise<void> {
  const perCycle = options?.cycleGeometry ?? false;
  const only = cycleIds ? new Set(cycleIds) : null;
  if (only && only.size === 0) return;

  let defVolume = DEFAULT_SETTINGS.chamberVolumeMlDefault;
  let defArea = DEFAULT_SETTINGS.chamberAreaCm2Default;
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

  const devices = await sqlQuery(
    `SELECT mac, chamber_volume_ml, chamber_area_cm2 FROM devices`,
  );
  for (const dev of devices) {
    const useDevice = dev.chamber_volume_ml && dev.chamber_area_cm2;
    const volumeMl = useDevice ? dev.chamber_volume_ml : defVolume;
    const areaCm2 = useDevice ? dev.chamber_area_cm2 : defArea;
    const cycles = await sqlQuery(
      perCycle
        ? `SELECT id, crc_valid, chamber_volume_ml, chamber_area_cm2 FROM cycles WHERE device_mac = ?`
        : `SELECT id, crc_valid FROM cycles WHERE device_mac = ?`,
      [dev.mac],
    );
    for (const c of cycles) {
      if (only && !only.has(c.id)) continue;
      if (c.crc_valid === 0) {
        await sqlExec(
          `UPDATE cycles SET flux_umol = NULL, slope_ppm_min = NULL, r_squared = NULL
           WHERE id = ?`,
          [c.id],
        );
        continue;
      }
      const rows = await sqlQuery(
        `SELECT timestamp, co2_ppm, temp_c, humidity_pct, pressure_hpa, flags
         FROM samples WHERE cycle_id = ? AND phase = 'burst'
         ORDER BY sample_index`,
        [c.id],
      );
      if (rows.length < 2) continue;
      const burst: Sample[] = rows.map((row: any) => ({
        timestamp: row.timestamp,
        co2Ppm: row.co2_ppm,
        tempC: row.temp_c,
        humidityPct: row.humidity_pct,
        pressureHpa: row.pressure_hpa,
        flags: row.flags,
        isValid: row.flags === 0,
        isBleGap: (row.flags & 0x08) !== 0,
        phase: 'burst',
      }));
      const fr = perCycle
        ? computeFluxResult(burst, c.chamber_volume_ml ?? 0, c.chamber_area_cm2 ?? 0)
        : computeFluxResult(burst, volumeMl, areaCm2);
      const num = (v: number | null | undefined) =>
        v !== null && v !== undefined && Number.isFinite(v) ? v : null;
      await sqlExec(
        `UPDATE cycles SET flux_umol = ?, slope_ppm_min = ?, r_squared = ?
         WHERE id = ?`,
        [num(fr.flux), num(fr.slope), num(fr.r2), c.id],
      );
    }
  }
}
