import {setDriver} from '../database';
import {
  applyRangeChange,
  cyclesInRange,
  geometryForCycles,
  getDeploymentChanges,
  getDeployments,
  getOpenDeployment,
} from '../deployments';
import {recomputeFlux} from '../recomputeFlux';

jest.mock('../recomputeFlux', () => ({recomputeFlux: jest.fn().mockResolvedValue(undefined)}));

// A small stateful fake of the statements deployments.ts issues, so the
// split and range logic is tested against stored rows, not SQL strings.
let deps: any[];
let cycles: any[];
let changes: any[];
let nextDep: number;
const MAC = 'AA';

function install() {
  const exec = jest.fn(async (sql: string, p: any[] = []) => {
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql.trim())) return;
    if (sql.includes('INSERT INTO deployments') && sql.includes('COALESCE')) {
      deps.push({id: nextDep++, device_mac: p[0], device_id: 'UNIT-1', site_id: 'PLOT-A',
        chamber_volume_ml: null, chamber_area_cm2: null, start_ts: p[3], end_ts: null, note: 'first download', created_at: p[4]});
      return;
    }
    if (sql.includes('INSERT INTO deployments')) {
      deps.push({id: nextDep++, device_mac: p[0], device_id: p[1], site_id: p[2], chamber_volume_ml: p[3],
        chamber_area_cm2: p[4], start_ts: p[5], end_ts: p[6], note: 'split', created_at: p[7]});
      return;
    }
    if (sql.includes('UPDATE deployments SET start_ts')) {
      deps.find(d => d.id === p[1]).start_ts = p[0];
      return;
    }
    if (sql.includes('UPDATE deployments SET end_ts')) {
      deps.find(d => d.id === p[1]).end_ts = p[0];
      return;
    }
    if (sql.includes('UPDATE deployments SET chamber_volume_ml')) {
      for (const d of deps) if (p.slice(2).includes(d.id)) Object.assign(d, {chamber_volume_ml: p[0], chamber_area_cm2: p[1]});
      return;
    }
    if (sql.includes('UPDATE deployments SET device_id')) {
      for (const d of deps) if (p.slice(2).includes(d.id)) Object.assign(d, {device_id: p[0], site_id: p[1]});
      return;
    }
    if (sql.includes('UPDATE cycles SET deployment_id')) {
      for (const c of cycles) if (c.deployment_id === p[1] && c.start_timestamp >= p[2]) c.deployment_id = p[0];
      return;
    }
    const inRange = (c: any, from: number, to: number | null) =>
      c.device_mac === MAC && c.start_timestamp >= from && (to === null || c.start_timestamp < to);
    if (sql.includes('UPDATE cycles SET chamber_volume_ml')) {
      for (const c of cycles) if (inRange(c, p[3], p[4])) Object.assign(c, {chamber_volume_ml: p[0], chamber_area_cm2: p[1]});
      return;
    }
    if (sql.includes('UPDATE cycles SET device_id')) {
      for (const c of cycles) if (inRange(c, p[3], p[4])) Object.assign(c, {device_id: p[0], site_id: p[1]});
      return;
    }
    if (sql.includes('INSERT INTO deployment_changes')) {
      changes.push({id: changes.length + 1, changed_at: p[0], device_mac: p[1], range_start: p[2], range_end: p[3],
        field: p[4], old_value: p[5], new_value: p[6], cycle_count: p[7]});
      return;
    }
    throw new Error(`unhandled exec: ${sql}`);
  });
  const query = jest.fn(async (sql: string, p: any[] = []) => {
    const mine = deps.filter(d => d.device_mac === p[0]);
    const byStart = (a: any, b: any) => a.start_ts - b.start_ts || a.id - b.id;
    if (sql.includes('end_ts IS NULL ORDER BY')) return mine.filter(d => d.end_ts === null).sort(byStart).reverse().slice(0, 1);
    if (sql.includes('start_ts < ? AND (end_ts IS NULL OR end_ts > ?)')) {
      return mine.filter(d => d.start_ts < p[1] && (d.end_ts === null || d.end_ts > p[2]));
    }
    if (sql.includes('start_ts = ? ORDER BY id DESC')) {
      return mine.filter(d => d.start_ts === p[1]).sort((a, b) => b.id - a.id).slice(0, 1);
    }
    if (sql.includes('FROM deployments WHERE device_mac = ? ORDER BY start_ts')) return [...mine].sort(byStart);
    if (sql.includes('FROM cycles WHERE')) {
      return cycles
        .filter(c => c.device_mac === p[0] && c.start_timestamp >= p[1] && (p[2] === null || c.start_timestamp < p[3]))
        .sort((a, b) => a.start_timestamp - b.start_timestamp);
    }
    if (sql.includes('FROM deployment_changes')) return [...changes].reverse();
    throw new Error(`unhandled query: ${sql}`);
  });
  setDriver(exec, query);
}

// Ten cycles at t = 1000, 1100, ... 1900, in one open deployment (id 1)
// with geometry 5000 mL / 314 cm².
beforeEach(() => {
  nextDep = 2;
  deps = [{id: 1, device_mac: MAC, device_id: 'UNIT-1', site_id: 'PLOT-A', chamber_volume_ml: 5000,
    chamber_area_cm2: 314, start_ts: 1000, end_ts: null, note: null, created_at: 1}];
  cycles = Array.from({length: 10}, (_, i) => ({id: 100 + i, device_mac: MAC, cycle_number: i + 1,
    start_timestamp: 1000 + i * 100, deployment_id: 1, chamber_volume_ml: 5000, chamber_area_cm2: 314,
    device_id: 'UNIT-1', site_id: 'PLOT-A'}));
  changes = [];
  (recomputeFlux as jest.Mock).mockClear();
  install();
});

describe('geometryForCycles', () => {
  it("creates a unit's first deployment, geometry not set, on its first download", async () => {
    deps = [];
    const g = await geometryForCycles(MAC, [{cycleNumber: 1, startTimestamp: 500}]);
    expect(g.get(1)).toEqual({deploymentId: 2, volumeMl: null, areaCm2: null});
    expect((await getOpenDeployment(MAC))?.startTs).toBe(500);
  });

  it('gives each cycle the deployment covering its start, and extends the first one back', async () => {
    await applyRangeChange(MAC, 1500, null, {kind: 'geometry', volumeMl: 8000, areaCm2: 314});
    const g = await geometryForCycles(MAC, [
      {cycleNumber: 0, startTimestamp: 900},
      {cycleNumber: 3, startTimestamp: 1200},
      {cycleNumber: 8, startTimestamp: 1700},
    ]);
    expect(g.get(0)?.volumeMl).toBe(5000);
    expect(g.get(3)?.volumeMl).toBe(5000);
    expect(g.get(8)?.volumeMl).toBe(8000);
    expect((await getDeployments(MAC))[0].startTs).toBe(900);
  });
});

describe('applyRangeChange', () => {
  it('"since a date" splits the open deployment there and changes only the cycles from then on', async () => {
    const n = await applyRangeChange(MAC, 1500, null, {kind: 'geometry', volumeMl: 8000, areaCm2: 300});
    expect(n).toBe(5);
    const ds = await getDeployments(MAC);
    expect(ds.map(d => [d.startTs, d.endTs, d.volumeMl])).toEqual([[1000, 1500, 5000], [1500, null, 8000]]);
    expect(cycles.filter(c => c.chamber_volume_ml === 8000).map(c => c.cycle_number)).toEqual([6, 7, 8, 9, 10]);
    expect(cycles.filter(c => c.deployment_id === ds[1].id).map(c => c.cycle_number)).toEqual([6, 7, 8, 9, 10]);
    expect(recomputeFlux).toHaveBeenCalledWith(expect.any(Function), expect.any(Function),
      [105, 106, 107, 108, 109], {cycleGeometry: true});
  });

  it('a closed range inside one deployment becomes its own deployment between two copies', async () => {
    await applyRangeChange(MAC, 1300, 1600, {kind: 'geometry', volumeMl: 7000, areaCm2: 314});
    expect((await getDeployments(MAC)).map(d => [d.startTs, d.endTs, d.volumeMl])).toEqual([
      [1000, 1300, 5000], [1300, 1600, 7000], [1600, null, 5000],
    ]);
    expect(cycles.filter(c => c.chamber_volume_ml === 7000).map(c => c.cycle_number)).toEqual([4, 5, 6]);
  });

  it('a range at an existing boundary does not split again, and one spanning several updates them all', async () => {
    await applyRangeChange(MAC, 1300, 1600, {kind: 'geometry', volumeMl: 7000, areaCm2: 314});
    await applyRangeChange(MAC, 1300, null, {kind: 'geometry', volumeMl: 9000, areaCm2: 314});
    const ds = await getDeployments(MAC);
    expect(ds.map(d => [d.startTs, d.endTs, d.volumeMl])).toEqual([
      [1000, 1300, 5000], [1300, 1600, 9000], [1600, null, 9000],
    ]);
    const log = await getDeploymentChanges(MAC);
    expect(log[0]).toMatchObject({field: 'geometry', oldValue: '7000 mL / 314 cm²; 5000 mL / 314 cm²',
      newValue: '9000 mL / 314 cm²', cycleCount: 7, rangeStart: 1300, rangeEnd: null});
  });

  it('a range starting before the first deployment extends it back first', async () => {
    await applyRangeChange(MAC, 800, 1200, {kind: 'labels', deviceId: 'UNIT-1', siteId: 'PLOT-Z'});
    expect((await getDeployments(MAC)).map(d => [d.startTs, d.endTs, d.siteId])).toEqual([
      [800, 1200, 'PLOT-Z'], [1200, null, 'PLOT-A'],
    ]);
  });

  it('relabels the cycles in range and logs it, without recomputing flux', async () => {
    const n = await applyRangeChange(MAC, 1000, 1500, {kind: 'labels', deviceId: 'UNIT-1', siteId: 'PLOT-B'});
    expect(n).toBe(5);
    expect(cycles.filter(c => c.site_id === 'PLOT-B').map(c => c.cycle_number)).toEqual([1, 2, 3, 4, 5]);
    expect(recomputeFlux).not.toHaveBeenCalled();
    expect((await getDeploymentChanges(MAC))[0]).toMatchObject({
      field: 'labels', oldValue: 'UNIT-1 / PLOT-A', newValue: 'UNIT-1 / PLOT-B', cycleCount: 5,
    });
  });

  it('cyclesInRange is inclusive at the start and exclusive at the end', async () => {
    expect((await cyclesInRange(MAC, 1200, 1500)).map(c => c.cycleNumber)).toEqual([3, 4, 5]);
  });
});
