import {sqlExec, sqlQuery} from './database';
import {recomputeFlux} from './recomputeFlux';

// A deployment is one period of a unit's life (keyed on its BLE address):
// the device and site IDs and the chamber geometry of that period. A unit's
// deployments do not overlap, the open one (end_ts NULL) is the last, and
// every cycle belongs to the one whose [start_ts, end_ts) holds its start.
// Geometry NULL means "not set": flux stays blank until it is set.

export interface Deployment {
  id: number;
  deviceMac: string;
  deviceId: string;
  siteId: string;
  volumeMl: number | null;
  areaCm2: number | null;
  startTs: number;
  endTs: number | null;
  note: string | null;
  createdAt: number;
}

export interface CycleGeometry {
  deploymentId: number | null;
  volumeMl: number | null;
  areaCm2: number | null;
}

export type RangeChange =
  | {kind: 'geometry'; volumeMl: number; areaCm2: number}
  | {kind: 'labels'; deviceId: string; siteId: string};

export interface DeploymentChange {
  id: number;
  changedAt: number;
  deviceMac: string;
  rangeStart: number;
  rangeEnd: number | null;
  field: 'geometry' | 'labels';
  oldValue: string | null;
  newValue: string;
  cycleCount: number;
}

const now = () => Math.floor(Date.now() / 1000);

function toDeployment(r: any): Deployment {
  return {
    id: r.id,
    deviceMac: r.device_mac,
    deviceId: r.device_id ?? '',
    siteId: r.site_id ?? '',
    volumeMl: r.chamber_volume_ml ?? null,
    areaCm2: r.chamber_area_cm2 ?? null,
    startTs: r.start_ts,
    endTs: r.end_ts ?? null,
    note: r.note ?? null,
    createdAt: r.created_at,
  };
}

export async function getDeployments(mac: string): Promise<Deployment[]> {
  const rows = await sqlQuery(
    `SELECT * FROM deployments WHERE device_mac = ? ORDER BY start_ts, id`,
    [mac],
  );
  return rows.map(toDeployment);
}

export async function getOpenDeployment(mac: string): Promise<Deployment | null> {
  const rows = await sqlQuery(
    `SELECT * FROM deployments WHERE device_mac = ? AND end_ts IS NULL ORDER BY start_ts DESC LIMIT 1`,
    [mac],
  );
  return rows.length > 0 ? toDeployment(rows[0]) : null;
}

/** The unit's first deployment, open, with the unit's current IDs and geometry not set. */
async function createFirstDeployment(mac: string, startTs: number): Promise<Deployment> {
  await sqlExec(
    `INSERT INTO deployments
     (device_mac, device_id, site_id, chamber_volume_ml, chamber_area_cm2, start_ts, end_ts, note, created_at)
     VALUES (?, COALESCE((SELECT device_id FROM devices WHERE mac = ?), ''),
             COALESCE((SELECT site_id FROM devices WHERE mac = ?), ''),
             NULL, NULL, ?, NULL, 'first download', ?)`,
    [mac, mac, mac, startTs, now()],
  );
  const [d] = await getDeployments(mac);
  return d;
}

function covering(deps: Deployment[], ts: number): Deployment {
  for (let i = deps.length - 1; i >= 0; i--) {
    if (deps[i].startTs <= ts) return deps[i];
  }
  return deps[0];
}

/**
 * The deployment and geometry for each downloaded cycle, by its start time.
 * Creates the unit's first deployment (geometry not set) on its first
 * download; a cycle older than the first deployment's start extends it back.
 */
export async function geometryForCycles(
  mac: string,
  cycles: ReadonlyArray<{cycleNumber: number; startTimestamp: number}>,
): Promise<Map<number, CycleGeometry>> {
  const result = new Map<number, CycleGeometry>();
  if (cycles.length === 0) return result;
  let deps = await getDeployments(mac);
  const earliest = Math.min(...cycles.map(c => c.startTimestamp));
  if (deps.length === 0) {
    deps = [await createFirstDeployment(mac, earliest)];
  } else if (earliest < deps[0].startTs) {
    await sqlExec(`UPDATE deployments SET start_ts = ? WHERE id = ?`, [earliest, deps[0].id]);
    deps[0] = {...deps[0], startTs: earliest};
  }
  for (const c of cycles) {
    const d = covering(deps, c.startTimestamp);
    result.set(c.cycleNumber, {deploymentId: d.id, volumeMl: d.volumeMl, areaCm2: d.areaCm2});
  }
  return result;
}

// Split the deployment which holds `ts` strictly inside it, so that a new
// deployment (same values) starts exactly at `ts`, and move its cycles.
async function splitAt(mac: string, ts: number): Promise<void> {
  const rows = await sqlQuery(
    `SELECT * FROM deployments
     WHERE device_mac = ? AND start_ts < ? AND (end_ts IS NULL OR end_ts > ?)`,
    [mac, ts, ts],
  );
  if (rows.length === 0) return;
  const d = toDeployment(rows[0]);
  await sqlExec(
    `INSERT INTO deployments
     (device_mac, device_id, site_id, chamber_volume_ml, chamber_area_cm2, start_ts, end_ts, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'split by a range change', ?)`,
    [mac, d.deviceId, d.siteId, d.volumeMl, d.areaCm2, ts, d.endTs, now()],
  );
  const idRows = await sqlQuery(
    `SELECT id FROM deployments WHERE device_mac = ? AND start_ts = ? ORDER BY id DESC LIMIT 1`,
    [mac, ts],
  );
  await sqlExec(`UPDATE deployments SET end_ts = ? WHERE id = ?`, [ts, d.id]);
  await sqlExec(
    `UPDATE cycles SET deployment_id = ? WHERE deployment_id = ? AND start_timestamp >= ?`,
    [idRows[0].id, d.id, ts],
  );
}

const rangeWhere = `device_mac = ? AND start_timestamp >= ? AND (? IS NULL OR start_timestamp < ?)`;

/** Stored cycles whose start lies in [fromTs, toTs); toTs null = no end. */
export async function cyclesInRange(
  mac: string,
  fromTs: number,
  toTs: number | null,
): Promise<Array<{id: number; cycleNumber: number; startTimestamp: number}>> {
  const rows = await sqlQuery(
    `SELECT id, cycle_number, start_timestamp FROM cycles WHERE ${rangeWhere} ORDER BY start_timestamp`,
    [mac, fromTs, toTs, toTs],
  );
  return rows.map((r: any) => ({id: r.id, cycleNumber: r.cycle_number, startTimestamp: r.start_timestamp}));
}

function describe(d: Deployment, kind: RangeChange['kind']): string {
  return kind === 'geometry'
    ? d.volumeMl !== null && d.areaCm2 !== null
      ? `${d.volumeMl} mL / ${d.areaCm2} cm²`
      : 'not set'
    : `${d.deviceId} / ${d.siteId}`;
}

/**
 * Apply a geometry or label correction to one unit's cycles in
 * [fromTs, toTs) (toTs null = from fromTs on, including later downloads).
 * Deployments are split at the range ends so the range becomes its own
 * deployment(s), which take the new values; the cycles in range get the new
 * geometry and recomputed flux, or the new IDs; the change is logged. One
 * transaction. Returns the number of cycles changed.
 */
export async function applyRangeChange(
  mac: string,
  fromTs: number,
  toTs: number | null,
  change: RangeChange,
): Promise<number> {
  await sqlExec('BEGIN');
  try {
    let deps = await getDeployments(mac);
    if (deps.length === 0) {
      deps = [await createFirstDeployment(mac, fromTs)];
    } else if (fromTs < deps[0].startTs) {
      await sqlExec(`UPDATE deployments SET start_ts = ? WHERE id = ?`, [fromTs, deps[0].id]);
    }
    await splitAt(mac, fromTs);
    if (toTs !== null) await splitAt(mac, toTs);

    const affected = (await getDeployments(mac)).filter(
      d => d.startTs >= fromTs && (toTs === null || d.startTs < toTs),
    );
    const oldValue = [...new Set(affected.map(d => describe(d, change.kind)))].join('; ') || null;
    const ids = affected.map(d => d.id);
    const idList = ids.map(() => '?').join(',');
    const inRange = await cyclesInRange(mac, fromTs, toTs);

    let newValue: string;
    if (change.kind === 'geometry') {
      newValue = `${change.volumeMl} mL / ${change.areaCm2} cm²`;
      if (ids.length > 0) {
        await sqlExec(
          `UPDATE deployments SET chamber_volume_ml = ?, chamber_area_cm2 = ? WHERE id IN (${idList})`,
          [change.volumeMl, change.areaCm2, ...ids],
        );
      }
      await sqlExec(
        `UPDATE cycles SET chamber_volume_ml = ?, chamber_area_cm2 = ? WHERE ${rangeWhere}`,
        [change.volumeMl, change.areaCm2, mac, fromTs, toTs, toTs],
      );
      await recomputeFlux(sqlExec, sqlQuery, inRange.map(c => c.id), {cycleGeometry: true});
    } else {
      newValue = `${change.deviceId} / ${change.siteId}`;
      if (ids.length > 0) {
        await sqlExec(
          `UPDATE deployments SET device_id = ?, site_id = ? WHERE id IN (${idList})`,
          [change.deviceId, change.siteId, ...ids],
        );
      }
      await sqlExec(
        `UPDATE cycles SET device_id = ?, site_id = ? WHERE ${rangeWhere}`,
        [change.deviceId, change.siteId, mac, fromTs, toTs, toTs],
      );
    }

    await sqlExec(
      `INSERT INTO deployment_changes
       (changed_at, device_mac, range_start, range_end, field, old_value, new_value, cycle_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [now(), mac, fromTs, toTs, change.kind, oldValue, newValue, inRange.length],
    );
    await sqlExec('COMMIT');
    return inRange.length;
  } catch (e) {
    await sqlExec('ROLLBACK');
    throw e;
  }
}

export async function getDeploymentChanges(mac: string): Promise<DeploymentChange[]> {
  const rows = await sqlQuery(
    `SELECT * FROM deployment_changes WHERE device_mac = ? ORDER BY changed_at DESC, id DESC`,
    [mac],
  );
  return rows.map((r: any) => ({
    id: r.id,
    changedAt: r.changed_at,
    deviceMac: r.device_mac,
    rangeStart: r.range_start,
    rangeEnd: r.range_end ?? null,
    field: r.field,
    oldValue: r.old_value ?? null,
    newValue: r.new_value,
    cycleCount: r.cycle_count,
  }));
}
