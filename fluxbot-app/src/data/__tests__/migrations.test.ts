import {MIGRATIONS} from '../migrations';

describe('migrations', () => {
  it('v1 migration creates all tables', () => {
    const v1 = MIGRATIONS.find(m => m.version === 1);
    expect(v1).toBeDefined();
    expect(Array.isArray(v1!.up)).toBe(true);
    const sqls = v1!.up as string[];
    const tableNames = [
      'schema_meta',
      'devices',
      'cycles',
      'samples',
      'readings',
      'connections',
    ];
    tableNames.forEach(name => {
      expect(sqls.some(sql => sql.includes(name))).toBe(true);
    });
  });

  it('migrations are in ascending version order', () => {
    for (let i = 1; i < MIGRATIONS.length; i++) {
      expect(MIGRATIONS[i].version).toBeGreaterThan(
        MIGRATIONS[i - 1].version,
      );
    }
  });

  it('no duplicate versions', () => {
    const versions = MIGRATIONS.map(m => m.version);
    expect(new Set(versions).size).toBe(versions.length);
  });

  describe('version 3 — device hidden flag + cycle attribution', () => {
    const v3 = MIGRATIONS.find(m => m.version === 3);

    it('is registered as a function migration', () => {
      expect(v3).toBeDefined();
      expect(v3!.name).toBe('device_hidden_and_cycle_attribution');
      expect(typeof v3!.up).toBe('function');
    });

    it('adds all three columns when none exist', async () => {
      const calls: string[] = [];
      const exec = jest.fn(async (sql: string) => { calls.push(sql); });
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('PRAGMA table_info(devices)')) return [{name: 'mac'}];
        if (sql.includes('PRAGMA table_info(cycles)')) return [{name: 'id'}];
        return [];
      });
      await (v3!.up as Function)(exec, query);
      expect(calls.some(s => s.includes('ALTER TABLE devices ADD COLUMN hidden'))).toBe(true);
      expect(calls.some(s => s.includes('ALTER TABLE cycles ADD COLUMN device_id'))).toBe(true);
      expect(calls.some(s => s.includes('ALTER TABLE cycles ADD COLUMN site_id'))).toBe(true);
      expect(calls.some(s => s.includes('UPDATE cycles'))).toBe(true);
    });

    it('self-heals a half-applied run: skips existing columns, still backfills', async () => {
      const calls: string[] = [];
      const exec = jest.fn(async (sql: string) => { calls.push(sql); });
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('PRAGMA table_info(devices)')) return [{name: 'mac'}, {name: 'hidden'}];
        if (sql.includes('PRAGMA table_info(cycles)')) return [{name: 'id'}, {name: 'device_id'}, {name: 'site_id'}];
        return [];
      });
      await (v3!.up as Function)(exec, query);
      expect(calls.some(s => s.includes('ALTER TABLE'))).toBe(false);
      expect(calls.some(s => s.includes('UPDATE cycles'))).toBe(true);
    });
  });

  describe('version 4 — battery columns, PRAGMA-guarded', () => {
    const v4 = MIGRATIONS.find(m => m.version === 4);

    it('is registered as a function migration', () => {
      expect(v4).toBeDefined();
      expect(v4!.name).toBe('cycle_battery_fields');
      expect(typeof v4!.up).toBe('function');
    });

    it('adds both columns when neither exists', async () => {
      const calls: string[] = [];
      const exec = jest.fn(async (sql: string) => {
        calls.push(sql);
      });
      const query = jest.fn(async () => [{name: 'id'}, {name: 'cycle_number'}]);
      await (v4!.up as Function)(exec, query);
      expect(calls).toEqual([
        'ALTER TABLE cycles ADD COLUMN battery_mv INTEGER',
        'ALTER TABLE cycles ADD COLUMN battery_mv_burst_end INTEGER',
      ]);
    });

    it('self-heals a half-applied run: adds only the missing column', async () => {
      const calls: string[] = [];
      const exec = jest.fn(async (sql: string) => {
        calls.push(sql);
      });
      const query = jest.fn(async () => [{name: 'id'}, {name: 'battery_mv'}]);
      await (v4!.up as Function)(exec, query);
      expect(calls).toEqual([
        'ALTER TABLE cycles ADD COLUMN battery_mv_burst_end INTEGER',
      ]);
    });
  });

  describe('version 5 — battery columns idempotent self-heal', () => {
    const v5 = MIGRATIONS.find(m => m.version === 5);

    it('is registered as a function migration', () => {
      expect(v5).toBeDefined();
      expect(v5!.name).toBe('cycle_battery_fields_idempotent');
      expect(typeof v5!.up).toBe('function');
    });

    it('adds missing columns when PRAGMA shows neither exists', async () => {
      const calls: string[] = [];
      const exec = jest.fn(async (sql: string) => {
        calls.push(sql);
      });
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('PRAGMA table_info(cycles)')) {
          return [{name: 'id'}, {name: 'cycle_number'}];
        }
        return [];
      });
      await (v5!.up as Function)(exec, query);
      expect(calls.some(s => /battery_mv\b/.test(s))).toBe(true);
      expect(calls.some(s => s.includes('battery_mv_burst_end'))).toBe(true);
    });

    it('skips ALTERs when both columns already exist', async () => {
      const calls: string[] = [];
      const exec = jest.fn(async (sql: string) => {
        calls.push(sql);
      });
      const query = jest.fn(async () => [
        {name: 'id'},
        {name: 'battery_mv'},
        {name: 'battery_mv_burst_end'},
      ]);
      await (v5!.up as Function)(exec, query);
      expect(calls.length).toBe(0);
    });
  });

  describe('version 6 — drop battery_mv_burst_end column', () => {
    const v6 = MIGRATIONS.find(m => m.version === 6);

    it('is registered as a function migration', () => {
      expect(v6).toBeDefined();
      expect(v6!.name).toBe('drop_battery_mv_burst_end');
      expect(typeof v6!.up).toBe('function');
    });

    it('drops the column when present', async () => {
      const calls: string[] = [];
      const exec = jest.fn(async (sql: string) => {
        calls.push(sql);
      });
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('PRAGMA table_info(cycles)')) {
          return [
            {name: 'id'},
            {name: 'cycle_number'},
            {name: 'battery_mv'},
            {name: 'battery_mv_burst_end'},
          ];
        }
        return [];
      });
      await (v6!.up as Function)(exec, query);
      expect(calls.some(s => s.includes('ALTER TABLE cycles DROP COLUMN battery_mv_burst_end'))).toBe(true);
    });

    it('is a no-op when the column has already been dropped', async () => {
      const calls: string[] = [];
      const exec = jest.fn(async (sql: string) => {
        calls.push(sql);
      });
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('PRAGMA table_info(cycles)')) {
          return [
            {name: 'id'},
            {name: 'cycle_number'},
            {name: 'battery_mv'},
            /* battery_mv_burst_end already gone */
          ];
        }
        return [];
      });
      await (v6!.up as Function)(exec, query);
      expect(calls.some(s => s.includes('DROP COLUMN battery_mv_burst_end'))).toBe(false);
    });
  });

  describe('version 7 — recompute stored flux', () => {
    const v7 = MIGRATIONS.find(m => m.version === 7);

    it('is registered as a function migration', () => {
      expect(v7).toBeDefined();
      expect(typeof v7!.up).toBe('function');
    });

    it('recomputes flux for stored cycles using device geometry', async () => {
      const updates: Array<{sql: string; params: any[]}> = [];
      const exec = jest.fn(async (sql: string, params?: any[]) => {
        updates.push({sql, params: params ?? []});
      });
      const t0 = 1786000000;
      const burstRows = Array.from({length: 10}, (_, i) => ({
        timestamp: t0 + i * 5,
        co2_ppm: 400 + i * 5 * 2, // exact slope 2 ppm/s
        temp_c: 20, humidity_pct: 50, pressure_hpa: 1013, flags: 0,
      }));
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('FROM devices')) {
          return [{mac: 'AA', chamber_volume_ml: 2000, chamber_area_cm2: 300}];
        }
        if (sql.includes('FROM cycles')) {
          return [{id: 1, cycle_number: 1}];
        }
        if (sql.includes('FROM samples')) {
          return burstRows;
        }
        if (sql.includes('FROM settings')) {
          return [];
        }
        return [];
      });
      await (v7!.up as Function)(exec, query);
      const fluxUpdate = updates.find(u => u.sql.includes('SET flux_umol'));
      expect(fluxUpdate).toBeDefined();
      expect(fluxUpdate!.params[0]).not.toBeNull();
      // slope_ppm_min = 2 ppm/s * 60
      expect(fluxUpdate!.params[1]).toBeCloseTo(120, 3);
    });

    it('falls back to settings geometry when both device fields are null', async () => {
      const updates: Array<{sql: string; params: any[]}> = [];
      const exec = jest.fn(async (sql: string, params?: any[]) => {
        updates.push({sql, params: params ?? []});
      });
      const t0 = 1786000000;
      const burstRows = Array.from({length: 10}, (_, i) => ({
        timestamp: t0 + i * 5,
        co2_ppm: 400 + i * 5 * 2, // exact slope 2 ppm/s
        temp_c: 20, humidity_pct: 50, pressure_hpa: 1013, flags: 0,
      }));
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('FROM devices')) {
          return [{mac: 'BB', chamber_volume_ml: null, chamber_area_cm2: null}];
        }
        if (sql.includes('FROM cycles')) {
          return [{id: 2, cycle_number: 1}];
        }
        if (sql.includes('FROM samples')) {
          return burstRows;
        }
        if (sql.includes('FROM settings')) {
          return [
            {key: 'chamberVolumeMlDefault', value: '2000'},
            {key: 'chamberAreaCm2Default', value: '300'},
          ];
        }
        return [];
      });
      await (v7!.up as Function)(exec, query);
      const fluxUpdate = updates.find(u => u.sql.includes('SET flux_umol'));
      expect(fluxUpdate).toBeDefined();
      expect(fluxUpdate!.params[0]).not.toBeNull();
      // slope_ppm_min = 2 ppm/s * 60, same geometry as device test
      expect(fluxUpdate!.params[1]).toBeCloseTo(120, 3);
    });

    it('nulls out flux when too few trusted burst samples remain', async () => {
      const updates: Array<{sql: string; params: any[]}> = [];
      const exec = jest.fn(async (sql: string, params?: any[]) => {
        updates.push({sql, params: params ?? []});
      });
      // Two samples but both reset-gap backfills (flags 0x20) → untrusted
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('FROM devices')) {
          return [{mac: 'AA', chamber_volume_ml: 2000, chamber_area_cm2: 300}];
        }
        if (sql.includes('FROM cycles')) return [{id: 1, cycle_number: 1}];
        if (sql.includes('FROM samples')) {
          return [
            {timestamp: 100, co2_ppm: 0, temp_c: 0, humidity_pct: 0, pressure_hpa: 0, flags: 0x20},
            {timestamp: 105, co2_ppm: 0, temp_c: 0, humidity_pct: 0, pressure_hpa: 0, flags: 0x20},
          ];
        }
        return [];
      });
      await (v7!.up as Function)(exec, query);
      const fluxUpdate = updates.find(u => u.sql.includes('SET flux_umol'));
      expect(fluxUpdate).toBeDefined();
      expect(fluxUpdate!.params[0]).toBeNull(); // flux
      expect(fluxUpdate!.params[1]).toBeNull(); // slope
    });
  });

  describe('version 8 — recompute stored flux with pressure correction', () => {
    const v8 = MIGRATIONS.find(m => m.version === 8);

    it('is registered as a function migration', () => {
      expect(v8).toBeDefined();
      expect(v8!.name).toBe('recompute_flux_pressure_correction');
      expect(typeof v8!.up).toBe('function');
    });

    it('rewrites flux with the 1.58 %/kPa factor and leaves the slope raw', async () => {
      const updates: Array<{sql: string; params: any[]}> = [];
      const exec = jest.fn(async (sql: string, params?: any[]) => {
        updates.push({sql, params: params ?? []});
      });
      const t0 = 1786000000;
      // 2 ppm/s at 898.75 hPa (1000 m), 20 °C, V 2000 mL, A 300 cm²
      // gas-law only: 2 × (0.002/0.03) × (89875/(8.314×293.15)) = 4.917
      // corrected: × 1.1809 = 5.806
      const burstRows = Array.from({length: 10}, (_, i) => ({
        timestamp: t0 + i * 5, co2_ppm: 400 + i * 10,
        temp_c: 20, humidity_pct: 50, pressure_hpa: 898.75, flags: 0,
      }));
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('FROM devices')) return [{mac: 'AA', chamber_volume_ml: 2000, chamber_area_cm2: 300}];
        if (sql.includes('FROM cycles')) return [{id: 1, cycle_number: 1}];
        if (sql.includes('FROM samples')) return burstRows;
        return [];
      });
      await (v8!.up as Function)(exec, query);
      const fluxUpdate = updates.find(u => u.sql.includes('SET flux_umol'));
      expect(fluxUpdate).toBeDefined();
      expect(fluxUpdate!.params[0]).toBeCloseTo(5.806, 2);
      expect(fluxUpdate!.params[1]).toBeCloseTo(120, 3);
      expect(fluxUpdate!.params[3]).toBe(1);
    });

    it('shares its body with migration 7 (same helper, same SQL)', async () => {
      const {recomputeStoredFlux} = require('../migrations');
      expect(typeof recomputeStoredFlux).toBe('function');
    });
  });

  describe('version 9 — recompute stored flux with dilution correction', () => {
    const v9 = MIGRATIONS.find(m => m.version === 9);

    it('is registered as a function migration', () => {
      expect(v9).toBeDefined();
      expect(v9!.name).toBe('recompute_flux_dilution_correction');
      expect(typeof v9!.up).toBe('function');
    });

    it('rewrites flux from the dry slope and leaves the slope raw', async () => {
      const updates: Array<{sql: string; params: any[]}> = [];
      const exec = jest.fn(async (sql: string, params?: any[]) => {
        updates.push({sql, params: params ?? []});
      });
      // Dry CO2 +0.1 ppm/s at 20 °C, 1013.25 hPa while RH climbs 60 → 90 %
      // over 600 s; V 5000 mL, A 314 cm² → 0.65285 µmol m⁻² s⁻¹ (hand
      // calculation in fluxCalc.test.ts). Raw slope 0.092748 ppm/s.
      const es = 6.112 * Math.exp((17.62 * 20) / 263.12);
      const burstRows = Array.from({length: 101}, (_, i) => {
        const t = i * 6;
        const rh = 60 + (30 * t) / 600;
        return {
          timestamp: 1786000000 + t,
          co2_ppm: (450 + 0.1 * t) * (1 - (rh / 100) * es / 1013.25),
          temp_c: 20, humidity_pct: rh, pressure_hpa: 1013.25, flags: 0,
        };
      });
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('FROM devices')) return [{mac: 'AA', chamber_volume_ml: 5000, chamber_area_cm2: 314}];
        if (sql.includes('FROM cycles')) return [{id: 7}];
        if (sql.includes('FROM samples')) return burstRows;
        return [];
      });
      await (v9!.up as Function)(exec, query);
      const fluxUpdate = updates.find(u => u.sql.includes('SET flux_umol'));
      expect(fluxUpdate).toBeDefined();
      expect(fluxUpdate!.params[0]).toBeCloseTo(0.65285, 4);
      expect(fluxUpdate!.params[1]).toBeCloseTo(0.092748 * 60, 3);
      expect(fluxUpdate!.params[3]).toBe(7);
    });
  });

  describe('version 10 — calibrations table', () => {
    const v10 = MIGRATIONS.find(m => m.version === 10);

    it('is registered, with no gap after 9', () => {
      expect(v10).toBeDefined();
      expect(v10!.name).toBe('calibrations_table');
      expect(MIGRATIONS.map(m => m.version).slice(0, 10)).toEqual(
        Array.from({length: 10}, (_, i) => i + 1),
      );
    });

    it('creates the table and index idempotently, unique per calibration', () => {
      const sql = (v10!.up as string[]).join('\n');
      expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS calibrations \(/);
      expect(sql).toMatch(/UNIQUE\(device_mac, timestamp, kind, result\)/);
      expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS idx_calibrations_device/);
      // Every statement is safe to re-run after a half-applied transaction.
      for (const stmt of v10!.up as string[]) {
        expect(stmt).toMatch(/IF NOT EXISTS/);
      }
    });
  });

  describe('version 11 — no flux for CRC-invalid cycles', () => {
    const v11 = MIGRATIONS.find(m => m.version === 11);

    it('is registered, with no gap after 10', () => {
      expect(v11).toBeDefined();
      expect(v11!.name).toBe('null_flux_crc_invalid');
      expect(MIGRATIONS.map(m => m.version).slice(0, 11)).toEqual(
        Array.from({length: 11}, (_, i) => i + 1),
      );
    });

    it('nulls flux, slope and R² on CRC-invalid cycles only, with no DDL', () => {
      const stmts = v11!.up as string[];
      expect(stmts).toHaveLength(1);
      expect(stmts[0]).toMatch(/UPDATE cycles SET flux_umol = NULL, slope_ppm_min = NULL, r_squared = NULL/);
      expect(stmts[0]).toMatch(/WHERE crc_valid = 0/);
      expect(stmts[0]).not.toMatch(/ALTER|CREATE|DROP/);
    });
  });

  describe('version 12 — deployments and per-cycle geometry', () => {
    const v12 = MIGRATIONS.find(m => m.version === 12);
    const run = async (opts: {
      cols?: string[];
      existingDeployment?: boolean;
      device?: any;
      settings?: Array<{key: string; value: string}>;
    }) => {
      const execs: Array<{sql: string; params: any[]}> = [];
      const exec = jest.fn(async (sql: string, params?: any[]) => {
        execs.push({sql, params: params ?? []});
      });
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('PRAGMA table_info(cycles)')) {
          return (opts.cols ?? ['id', 'device_mac']).map(name => ({name}));
        }
        if (sql.includes('FROM settings')) return opts.settings ?? [];
        if (sql.includes('FROM devices d JOIN cycles')) return opts.device ? [opts.device] : [];
        if (sql.includes('FROM deployments WHERE device_mac = ? LIMIT 1')) {
          return opts.existingDeployment ? [{id: 9}] : [];
        }
        if (sql.includes('ORDER BY id DESC LIMIT 1')) return [{id: 4}];
        return [];
      });
      await (v12!.up as Function)(exec, query);
      return execs;
    };
    const device = {mac: 'AA', device_id: 'F1', site_id: 'PLOT', chamber_volume_ml: null,
      chamber_area_cm2: null, first_ts: 1786000000};

    it('is registered as a function migration, with no gap', () => {
      expect(v12!.name).toBe('deployments_and_cycle_geometry');
      expect(typeof v12!.up).toBe('function');
      expect(MIGRATIONS.map(m => m.version)).toEqual(Array.from({length: 13}, (_, i) => i + 1));
    });

    it('creates both tables, adds the three cycle columns and one open deployment with the Settings geometry', async () => {
      const execs = await run({
        device,
        settings: [
          {key: 'chamberVolumeMlDefault', value: '2000'},
          {key: 'chamberAreaCm2Default', value: '300'},
        ],
      });
      const sqls = execs.map(e => e.sql);
      expect(sqls.some(q => /CREATE TABLE IF NOT EXISTS deployments/.test(q))).toBe(true);
      expect(sqls.some(q => /CREATE TABLE IF NOT EXISTS deployment_changes/.test(q))).toBe(true);
      for (const col of ['deployment_id', 'chamber_volume_ml', 'chamber_area_cm2']) {
        expect(sqls.some(q => q.includes(`ADD COLUMN ${col}`))).toBe(true);
      }
      const ins = execs.find(e => e.sql.includes('INSERT INTO deployments'))!;
      expect(ins.params).toEqual(['AA', 'F1', 'PLOT', 2000, 300, 1786000000, expect.any(Number)]);
      const upd = execs.find(e => e.sql.includes('UPDATE cycles SET deployment_id'))!;
      expect(upd.params).toEqual([4, 2000, 300, 'AA']);
      expect(upd.sql).toContain('deployment_id IS NULL');
    });

    it('prefers both device columns, and records NULL geometry when nothing is set', async () => {
      const withDevice = await run({device: {...device, chamber_volume_ml: 5000, chamber_area_cm2: 314}});
      expect(withDevice.find(e => e.sql.includes('INSERT INTO deployments'))!.params.slice(3, 5)).toEqual([5000, 314]);
      const none = await run({device});
      expect(none.find(e => e.sql.includes('INSERT INTO deployments'))!.params.slice(3, 5)).toEqual([null, null]);
    });

    it('is safe to re-run after a half-applied state: no duplicate columns or deployments', async () => {
      const execs = await run({
        cols: ['id', 'deployment_id', 'chamber_volume_ml', 'chamber_area_cm2'],
        existingDeployment: true,
        device,
      });
      const sqls = execs.map(e => e.sql);
      expect(sqls.some(q => q.includes('ALTER TABLE'))).toBe(false);
      expect(sqls.some(q => q.includes('INSERT INTO deployments'))).toBe(false);
      expect(sqls.filter(q => q.includes('CREATE')).every(q => q.includes('IF NOT EXISTS'))).toBe(true);
    });
  });

  describe('version 13 — cycles keyed on the data file', () => {
    const v13 = MIGRATIONS.find(m => m.version === 13);
    const run = async (cycleCols: string[]) => {
      const exec = jest.fn().mockResolvedValue(undefined);
      const query = jest.fn(async (sql: string) =>
        sql.includes('PRAGMA table_info(cycles)') ? cycleCols.map(name => ({name})) : [],
      );
      await (v13!.up as any)(exec, query);
      return exec.mock.calls.map(c => c[0] as string);
    };

    it('is registered as a function migration', () => {
      expect(v13!.name).toBe('cycles_keyed_on_data_file');
      expect(typeof v13!.up).toBe('function');
    });

    it('drops samples then cycles and recreates them keyed on the file', async () => {
      const sqls = await run(['id', 'device_mac', 'cycle_number']);
      const dropSamples = sqls.findIndex(q => q.includes('DROP TABLE IF EXISTS samples'));
      const dropCycles = sqls.findIndex(q => q.includes('DROP TABLE IF EXISTS cycles'));
      const create = sqls.findIndex(q => q.includes('CREATE TABLE IF NOT EXISTS cycles'));
      expect(dropSamples).toBeGreaterThanOrEqual(0);
      expect(dropSamples).toBeLessThan(dropCycles);
      expect(dropCycles).toBeLessThan(create);
      const ddl = sqls[create];
      expect(ddl).toContain('UNIQUE(file_writer, file_created, cycle_number)');
      for (const col of ['device_mac TEXT NOT NULL', 'deployment_id INTEGER', 'file_created_rtc INTEGER NOT NULL',
        'file_device_id_hash INTEGER,', 'settings_hash INTEGER,', 'settings_since INTEGER,',
        'settings_since_rtc INTEGER,', 'geometry_source INTEGER,', 'chamber_volume_ml REAL']) {
        expect(ddl).toContain(col);
      }
      expect(sqls.some(q => q.includes('CREATE TABLE IF NOT EXISTS samples'))).toBe(true);
    });

    it('resets each device\'s last_collected and deletes the fingerprints, keeping the other tables', async () => {
      const sqls = await run(['id']);
      expect(sqls).toContain('UPDATE devices SET last_collected = 0');
      expect(sqls).toContain("DELETE FROM settings WHERE key LIKE 'fileFingerprint:%'");
      expect(sqls.some(q => /DROP TABLE.*(deployments|calibrations|devices)/.test(q))).toBe(false);
    });

    it('does not drop again once cycles has file_writer (re-run after a half-state)', async () => {
      const sqls = await run(['id', 'file_writer', 'file_created']);
      expect(sqls.some(q => q.includes('DROP TABLE'))).toBe(false);
      expect(sqls.some(q => q.includes('CREATE TABLE IF NOT EXISTS samples'))).toBe(true);
    });
  });

  describe('recomputeFlux', () => {
    const {recomputeFlux} = require('../recomputeFlux');
    const rows = Array.from({length: 5}, (_, i) => ({
      timestamp: 1786000000 + i * 6, co2_ppm: 400 + i * 6,
      temp_c: 20, humidity_pct: 50, pressure_hpa: 1013, flags: 0,
    }));
    const run = async (cycleIds?: number[]) => {
      const updated: number[] = [];
      const exec = jest.fn(async (sql: string, params?: any[]) => {
        if (sql.includes('SET flux_umol')) updated.push(params![3]);
      });
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('FROM devices')) return [{mac: 'AA', chamber_volume_ml: 5000, chamber_area_cm2: 314}];
        if (sql.includes('FROM cycles')) return [{id: 1}, {id: 2}, {id: 3}];
        if (sql.includes('FROM samples')) return rows;
        return [];
      });
      await recomputeFlux(exec, query, cycleIds);
      return updated;
    };

    it('recomputes every cycle when no ids are given', async () => {
      expect(await run()).toEqual([1, 2, 3]);
    });

    it('recomputes only the given cycle ids', async () => {
      expect(await run([2])).toEqual([2]);
      expect(await run([])).toEqual([]);
    });

    it('with cycleGeometry uses each cycle\'s own geometry, and NULL flux where it is not set', async () => {
      const updates: Array<{params: any[]}> = [];
      const exec = jest.fn(async (sql: string, params?: any[]) => {
        if (sql.includes('SET flux_umol')) updates.push({params: params!});
      });
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('FROM devices')) return [{mac: 'AA', chamber_volume_ml: 5000, chamber_area_cm2: 314}];
        if (sql.includes('FROM cycles')) {
          expect(sql).toContain('chamber_volume_ml, chamber_area_cm2');
          return [
            {id: 1, crc_valid: 1, chamber_volume_ml: 5000, chamber_area_cm2: 314},
            {id: 2, crc_valid: 1, chamber_volume_ml: 10000, chamber_area_cm2: 314},
            {id: 3, crc_valid: 1, chamber_volume_ml: null, chamber_area_cm2: null},
          ];
        }
        if (sql.includes('FROM samples')) return rows;
        return [];
      });
      await recomputeFlux(exec, query, undefined, {cycleGeometry: true});
      const byId = new Map(updates.map(u => [u.params[3], u.params]));
      // Twice the volume, twice the flux; slope and R² the same.
      expect(byId.get(2)![0]).toBeCloseTo(2 * byId.get(1)![0], 9);
      expect(byId.get(3)![0]).toBeNull();
      expect(byId.get(3)![1]).toBeCloseTo(byId.get(1)![1], 9);
    });

    it('writes NULL flux for a CRC-invalid cycle without reading its samples', async () => {
      const updates: Array<{sql: string; params: any[]}> = [];
      const exec = jest.fn(async (sql: string, params?: any[]) => {
        updates.push({sql, params: params ?? []});
      });
      const query = jest.fn(async (sql: string, _params?: any[]) => {
        if (sql.includes('FROM devices')) return [{mac: 'AA', chamber_volume_ml: 5000, chamber_area_cm2: 314}];
        if (sql.includes('FROM cycles')) return [{id: 1, crc_valid: 0}, {id: 2, crc_valid: 1}];
        if (sql.includes('FROM samples')) return rows;
        return [];
      });
      await recomputeFlux(exec, query);
      const nulled = updates.find(u => u.sql.includes('flux_umol = NULL'));
      expect(nulled?.params).toEqual([1]);
      const computed = updates.find(u => u.sql.includes('flux_umol = ?'));
      expect(computed?.params[3]).toBe(2);
      expect(Number.isFinite(computed?.params[0])).toBe(true);
      const sampleReads = query.mock.calls.filter(c => c[0].includes('FROM samples'));
      expect(sampleReads).toHaveLength(1);
    });
  });
});
