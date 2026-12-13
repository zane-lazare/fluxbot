import {
  setDriver,
  init,
  getAllDevices,
  forgetDevice,
  unhideDevice,
  getHiddenDevices,
  insertCycle,
  insertCycleBatch,
  getCycleInFile,
  getSamplesTyped,
  updateCycleFlux,
  getCyclesForDevice,
  updateLastCollected,
  resetDeviceCounters,
  sqlBatch,
  getDistinctDevicesAndSites,
  getAllCyclesFiltered,
  getCyclesFiltered,
  getSamplesForCycles,
  insertCalibration,
  getLatestCalibration,
  getCalibrationsForDevices,
} from '../database';
import {CycleFileIdentity} from '../../ble/fileIdentity';
import type {ExecFn, QueryFn} from '../database';
import {CycleRecord, Sample} from '../../models/types';
import {MIGRATIONS} from '../migrations';

const LATEST_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

// The data file a download comes from (0x002A); a writer distinct from the
// test device address so address counts in params stay unambiguous.
const FILE: CycleFileIdentity = {
  writerAddr: 'E2:BC:00:11:22:33',
  createdTimestamp: 1796000000,
  createdRtcSet: true,
  deviceIdHash: 0x1234,
  settingsHash: null,
  settingsSince: null,
  settingsSinceRtcSet: null,
  geometrySource: null,
};
const OTHER_FILE: CycleFileIdentity = {...FILE, createdTimestamp: 1796100000};

function makeSample(overrides: Partial<Sample> = {}): Sample {
  return {
    timestamp: 1700000000,
    co2Ppm: 420,
    tempC: 23.5,
    humidityPct: 65.0,
    pressureHpa: 1013.0,
    flags: 0x00,
    isValid: true,
    isBleGap: false,
    ...overrides,
  };
}

function makeCycle(overrides: Partial<CycleRecord> = {}): CycleRecord {
  return {
    cycleNumber: 100,
    startTimestamp: 1700000000,
    baselineCount: 1,
    burstCount: 1,
    statusFlags: 0x00,
    extFlags: 0x00,
    isTestCycle: false,
    batteryMv: null,
    baselineSamples: [makeSample()],
    burstSamples: [makeSample({timestamp: 1700000060, co2Ppm: 450})],
    crcValid: true,
    rawData: new Uint8Array([0xaa, 0xbb]),
    ...overrides,
  };
}

describe('database', () => {
  const tables: Record<string, any[]> = {};
  let schemaVersion = 0;
  let autoId = 0;

  const mockExec: jest.MockedFunction<ExecFn> = jest.fn(async (sql: string, params?: any[]) => {
    const match = sql.match(/CREATE TABLE IF NOT EXISTS (\w+)/);
    if (match) {
      tables[match[1]] = [];
    }
    if (sql.includes('INSERT OR REPLACE INTO schema_meta') && params?.length) {
      schemaVersion = parseInt(params[0], 10);
    }
  });

  const mockQuery: jest.MockedFunction<QueryFn> = jest.fn(async (sql: string, _params?: any[]) => {
    if (sql.includes('schema_version')) {
      return schemaVersion > 0 ? [{value: String(schemaVersion)}] : [];
    }
    if (sql.includes('last_insert_rowid')) {
      return [{id: ++autoId}];
    }
    return [];
  });

  beforeEach(() => {
    jest.clearAllMocks();
    // Reset implementations that may have been overridden in previous tests
    mockExec.mockImplementation(async (sql: string, params?: any[]) => {
      const match = sql.match(/CREATE TABLE IF NOT EXISTS (\w+)/);
      if (match) {
        tables[match[1]] = [];
      }
      if (sql.includes('INSERT OR REPLACE INTO schema_meta') && params?.length) {
        schemaVersion = parseInt(params[0], 10);
      }
    });
    mockQuery.mockImplementation(async (sql: string, _params?: any[]) => {
      if (sql.includes('schema_version')) {
        return schemaVersion > 0 ? [{value: String(schemaVersion)}] : [];
      }
      if (sql.includes('last_insert_rowid')) {
        return [{id: ++autoId}];
      }
      return [];
    });
    Object.keys(tables).forEach(k => delete tables[k]);
    schemaVersion = 0;
    autoId = 0;
    setDriver(mockExec, mockQuery);
  });

  it('init runs migrations', async () => {
    const version = await init();
    expect(version).toBe(LATEST_VERSION);
    expect(mockExec).toHaveBeenCalled();
  });

  it('migration v4 adds battery columns to cycles on top of v3 schema', async () => {
    // Pre-seed schema_meta as if database were already at v3
    schemaVersion = 3;
    const version = await init();
    expect(version).toBe(LATEST_VERSION);
    const sqls = mockExec.mock.calls.map(c => c[0] as string);
    // v3 ALTERs should NOT have run again
    expect(sqls.some(s => s.includes('ADD COLUMN hidden'))).toBe(false);
    // v4 ALTERs SHOULD have run
    expect(sqls.some(s => /ALTER TABLE cycles ADD COLUMN battery_mv\b/.test(s))).toBe(true);
    expect(sqls.some(s => s.includes('ADD COLUMN battery_mv_burst_end'))).toBe(true);
  });

  it('init is idempotent', async () => {
    await init();
    const callCount = mockExec.mock.calls.length;
    await init();
    expect(mockExec.mock.calls.length).toBeLessThan(callCount * 2);
  });

  describe('cycle storage', () => {
    it('insertCycle wraps in transaction', async () => {
      await insertCycle('AA:BB', FILE, makeCycle());
      const sqls = mockExec.mock.calls.map(c => c[0] as string);
      expect(sqls.some(s => s.includes('BEGIN'))).toBe(true);
      expect(sqls.some(s => s.includes('INSERT OR REPLACE INTO cycles'))).toBe(true);
      expect(sqls.some(s => s.includes('INSERT INTO samples'))).toBe(true);
      expect(sqls.some(s => s.includes('COMMIT'))).toBe(true);
    });

    it('insertCycle deletes orphan samples on update', async () => {
      // First call: no existing cycle, no DELETE
      await insertCycle('AA:BB', FILE, makeCycle());
      jest.clearAllMocks();
      // Second call: simulate existing cycle
      mockQuery.mockImplementationOnce(async (sql: string) => {
        if (sql.includes('SELECT id, crc_valid')) return [{id: 1, crc_valid: 1, start_timestamp: 1700000000}];
        return [];
      }).mockImplementation(async (sql: string) => {
        if (sql.includes('last_insert_rowid')) return [{id: 1}];
        return [];
      });
      await insertCycle('AA:BB', FILE, makeCycle());
      const sqls = mockExec.mock.calls.map(c => c[0] as string);
      expect(sqls.some(s => s.includes('DELETE FROM samples'))).toBe(true);
    });

    it('insertCycle keys the samples DELETE by data file + cycle_number, not the pre-transaction id', async () => {
      // The DELETE must resolve cycle_id inside the transaction via subquery
      // (like the batch path) so it can't act on a stale pre-SELECT id.
      mockQuery.mockImplementationOnce(async (sql: string) => {
        if (sql.includes('SELECT id, crc_valid')) return [{id: 7, crc_valid: 1, start_timestamp: 1700000000}];
        return [];
      }).mockImplementation(async (sql: string) => {
        if (sql.includes('last_insert_rowid')) return [{id: 7}];
        return [];
      });
      const cycle = makeCycle({cycleNumber: 42});
      await insertCycle('AA:BB', FILE, cycle);
      const deleteCall = mockExec.mock.calls.find(
        c => (c[0] as string).includes('DELETE FROM samples'),
      );
      expect(deleteCall).toBeDefined();
      expect(deleteCall![0]).toContain(
        'cycle_id = (SELECT id FROM cycles WHERE file_writer = ? AND file_created = ? AND cycle_number = ?)',
      );
      expect(deleteCall![1]).toEqual(['E2:BC:00:11:22:33', 1796000000, 42]);
    });

    it('insertCycle passes correct cycle values', async () => {
      const cycle = makeCycle({
        cycleNumber: 42,
        startTimestamp: 1700000000,
        statusFlags: 0x41,
        crcValid: false,
        isTestCycle: true,
        extFlags: 0x01,
      });
      await insertCycle('AA:BB', FILE, cycle);
      const insertCall = mockExec.mock.calls.find(
        c => (c[0] as string).includes('INSERT OR REPLACE INTO cycles'),
      );
      expect(insertCall).toBeDefined();
      const params = insertCall![1] as any[];
      expect(params[0]).toBe('AA:BB');
      // The data file: writer, created, RTC-set flag, device ID hash, and the
      // settings fields (absent here, so NULL, never 0).
      expect(params.slice(1, 9)).toEqual(['E2:BC:00:11:22:33', 1796000000, 1, 0x1234, null, null, null, null]);
      expect(params[9]).toBe(42);
      expect(params[10]).toBe(1700000000);
      expect(params[13]).toBe(0x41);
      expect(params[15]).toBe(1);   // isTestCycle -> 1
      expect(params[16]).toBe(0);   // crcValid false -> 0
    });

    it('insertCycle persists battery_mv column', async () => {
      const cycle = makeCycle({batteryMv: 12100});
      await insertCycle('AA:BB', FILE, cycle);
      const insertCall = mockExec.mock.calls.find(
        c => (c[0] as string).includes('INSERT OR REPLACE INTO cycles'),
      );
      expect(insertCall).toBeDefined();
      expect(insertCall![0]).toMatch(/battery_mv/);
      const params = insertCall![1] as any[];
      // mac, 8 file fields, cycleNumber, startTimestamp, baselineCount,
      // burstCount, statusFlags, extFlags, isTestCycle, crcValid, rawData,
      // downloadedAt, batteryMv, mac (subquery), mac (subquery)
      expect(params[19]).toBe(12100);
    });

    it('insertCycle persists null battery_mv for v2 cycles', async () => {
      const cycle = makeCycle({batteryMv: null});
      await insertCycle('AA:BB', FILE, cycle);
      const insertCall = mockExec.mock.calls.find(
        c => (c[0] as string).includes('INSERT OR REPLACE INTO cycles'),
      );
      const params = insertCall![1] as any[];
      expect(params[19]).toBeNull();
    });

    it('insertCycle inserts correct sample count', async () => {
      const cycle = makeCycle({
        baselineSamples: [makeSample(), makeSample()],
        burstSamples: [makeSample()],
      });
      await insertCycle('AA:BB', FILE, cycle);
      const sampleInserts = mockExec.mock.calls.filter(
        c => (c[0] as string).includes('INSERT INTO samples'),
      );
      expect(sampleInserts).toHaveLength(3);
    });

    it('insertCycle passes correct phase labels', async () => {
      await insertCycle('AA:BB', FILE, makeCycle());
      const sampleInserts = mockExec.mock.calls.filter(
        c => (c[0] as string).includes('INSERT INTO samples'),
      );
      expect(sampleInserts).toHaveLength(2);
      expect(sampleInserts[0]?.[1]?.[1]).toBe('baseline');
      expect(sampleInserts[1]?.[1]?.[1]).toBe('burst');
    });

    it('getCycleInFile queries by data file and cycle number', async () => {
      await getCycleInFile(FILE, 100);
      expect(mockQuery).toHaveBeenCalledWith(
        expect.stringContaining('file_writer = ? AND file_created = ? AND cycle_number = ?'),
        ['E2:BC:00:11:22:33', 1796000000, 100],
      );
    });

    it('getSamplesTyped queries by cycle row id', async () => {
      await getSamplesTyped(7);
      expect(mockQuery).toHaveBeenCalledWith(expect.stringContaining('WHERE s.cycle_id = ?'), [7]);
    });

    it('updateCycleFlux updates one cycle by row id', async () => {
      await updateCycleFlux(7, 1.5, 2.5, 0.99);
      expect(mockExec).toHaveBeenCalledWith(expect.stringContaining('WHERE id = ?'), [1.5, 2.5, 0.99, 7]);
    });

    it('getCyclesForDevice orders by data file, then cycle_number', async () => {
      await getCyclesForDevice('AA:BB');
      expect(mockQuery).toHaveBeenCalledWith(
        expect.stringContaining('ORDER BY file_created, cycle_number'),
        ['AA:BB'],
      );
    });

    it('resetDeviceCounters clears both counters of one unit', async () => {
      await resetDeviceCounters('AA:BB');
      expect(mockExec).toHaveBeenCalledWith(
        'UPDATE devices SET last_collected = 0, total_cycles = 0 WHERE mac = ?',
        ['AA:BB'],
      );
    });

    it('updateLastCollected updates device', async () => {
      await updateLastCollected('AA:BB', 500);
      expect(mockExec).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE devices SET last_collected'),
        [500, 'AA:BB'],
      );
    });

    it('insertCycle rolls back on error', async () => {
      const origImpl = mockExec.getMockImplementation()!;
      mockExec.mockImplementation(async (sql: string, params?: any[]) => {
        if (sql.includes('INSERT OR REPLACE INTO cycles')) {
          throw new Error('disk full');
        }
        return origImpl(sql, params);
      });
      await expect(insertCycle('AA:BB', FILE, makeCycle())).rejects.toThrow('disk full');
      const sqls = mockExec.mock.calls.map(c => c[0] as string);
      expect(sqls.some(s => s.includes('ROLLBACK'))).toBe(true);
    });

    describe('insertCycleBatch', () => {
      it('sends all commands in a single sqlBatch call', async () => {
        const mockBatch = jest.fn().mockResolvedValue(undefined);
        setDriver(mockExec, mockQuery, mockBatch);
        const cycles = [
          makeCycle({cycleNumber: 1}),
          makeCycle({cycleNumber: 2}),
        ];
        await insertCycleBatch('AA:BB', FILE, cycles);
        // One sqlBatch call, no manual BEGIN/COMMIT
        expect(mockBatch).toHaveBeenCalledTimes(1);
        expect(mockExec).not.toHaveBeenCalled();
      });

      it('includes DELETE + INSERT OR REPLACE + sample INSERTs for each cycle', async () => {
        const mockBatch = jest.fn().mockResolvedValue(undefined);
        setDriver(mockExec, mockQuery, mockBatch);
        const cycles = [
          makeCycle({cycleNumber: 1}),
          makeCycle({cycleNumber: 2}),
        ];
        await insertCycleBatch('AA:BB', FILE, cycles);
        const commands = mockBatch.mock.calls[0][0] as [string, any[]][];
        // Each cycle: 1 DELETE + 1 INSERT OR REPLACE + sample INSERTs
        const deletes = commands.filter(([sql]) => sql.includes('DELETE FROM samples'));
        const cycleInserts = commands.filter(([sql]) => sql.includes('INSERT OR REPLACE INTO cycles'));
        const sampleInserts = commands.filter(([sql]) => sql.includes('INSERT INTO samples'));
        expect(deletes).toHaveLength(2);
        expect(cycleInserts).toHaveLength(2);
        // makeCycle has 1 baseline + 1 burst sample per cycle = 4 total
        expect(sampleInserts).toHaveLength(4);
      });

      it('sample INSERTs use subquery for cycle_id', async () => {
        const mockBatch = jest.fn().mockResolvedValue(undefined);
        setDriver(mockExec, mockQuery, mockBatch);
        await insertCycleBatch('AA:BB', FILE, [
          makeCycle({cycleNumber: 42, baselineSamples: [makeSample()], burstSamples: []}),
        ]);
        const commands = mockBatch.mock.calls[0][0] as [string, any[]][];
        const sampleInsert = commands.find(([sql]) => sql.includes('INSERT INTO samples'));
        expect(sampleInsert).toBeDefined();
        // SQL should contain subquery
        expect(sampleInsert![0]).toContain('SELECT id FROM cycles WHERE file_writer = ? AND file_created = ? AND cycle_number = ?');
        // First three params are the data file and cycleNumber for the subquery
        expect(sampleInsert![1].slice(0, 3)).toEqual(['E2:BC:00:11:22:33', 1796000000, 42]);
      });

      it('propagates sqlBatch errors', async () => {
        const mockBatch = jest.fn().mockRejectedValueOnce(new Error('batch failed'));
        setDriver(mockExec, mockQuery, mockBatch);
        await expect(
          insertCycleBatch('AA:BB', FILE, [makeCycle({cycleNumber: 1})]),
        ).rejects.toThrow('batch failed');
      });

      it('handles empty batch without error', async () => {
        const mockBatch = jest.fn().mockResolvedValue(undefined);
        setDriver(mockExec, mockQuery, mockBatch);
        await insertCycleBatch('AA:BB', FILE, []);
        expect(mockBatch).not.toHaveBeenCalled();
      });
    });
  });

  describe('crc_valid downgrade guard', () => {
    const mac = 'AA:BB';
    // Stateful mini-DB: tracks cycles + samples so tests assert what was
    // actually stored, not just which SQL strings were issued.
    let cycleRows: any[];
    let sampleRows: any[];
    let nextId: number;
    let lastId: number;

    beforeEach(() => {
      cycleRows = [];
      sampleRows = [];
      nextId = 1;
      lastId = 0;

      mockExec.mockImplementation(async (sql: string, params?: any[]) => {
        const p = params ?? [];
        if (/^\s*(BEGIN|COMMIT|ROLLBACK)/.test(sql)) return;
        if (sql.includes('DELETE FROM samples')) {
          if (sql.includes('SELECT id FROM cycles')) {
            const row = cycleRows.find(
              r => r.file_writer === p[0] && r.file_created === p[1] && r.cycle_number === p[2],
            );
            if (row) sampleRows = sampleRows.filter(s => s.cycle_id !== row.id);
          } else {
            sampleRows = sampleRows.filter(s => s.cycle_id !== p[0]);
          }
          return;
        }
        if (sql.includes('INSERT OR REPLACE INTO cycles')) {
          cycleRows = cycleRows.filter(
            r => !(r.file_writer === p[1] && r.file_created === p[2] && r.cycle_number === p[9]),
          );
          lastId = nextId++;
          cycleRows.push({
            id: lastId,
            device_mac: p[0],
            file_writer: p[1],
            file_created: p[2],
            cycle_number: p[9],
            start_timestamp: p[10],
            baseline_count: p[11],
            burst_count: p[12],
            status_flags: p[13],
            ext_flags: p[14],
            is_test_cycle: p[15],
            crc_valid: p[16],
            raw_data: p[17],
            battery_mv: p[19],
          });
          return;
        }
        if (sql.includes('INSERT INTO samples')) {
          let cycleId: number;
          let rest: any[];
          if (sql.includes('SELECT id FROM cycles')) {
            const row = cycleRows.find(
              r => r.file_writer === p[0] && r.file_created === p[1] && r.cycle_number === p[2],
            );
            cycleId = row?.id ?? 0;
            rest = p.slice(3);
          } else {
            cycleId = p[0];
            rest = p.slice(1);
          }
          sampleRows.push({
            cycle_id: cycleId,
            phase: rest[0],
            sample_index: rest[1],
            timestamp: rest[2],
            co2_ppm: rest[3],
            temp_c: rest[4],
            humidity_pct: rest[5],
            pressure_hpa: rest[6],
            flags: rest[7],
          });
          return;
        }
      });

      mockQuery.mockImplementation(async (sql: string, params?: any[]) => {
        const p = params ?? [];
        if (sql.includes('last_insert_rowid')) return [{id: lastId}];
        if (sql.includes('FROM samples')) {
          return sampleRows.filter(s => s.cycle_id === p[0]);
        }
        if (sql.includes('FROM cycles')) {
          if (sql.includes('raw_data = ?')) {
            // isCorruptOnCard: a stored CRC-invalid copy, byte-identical.
            const same = (a: Uint8Array, b: Uint8Array) =>
              a.length === b.length && a.every((v, i) => v === b[i]);
            return cycleRows.filter(
              r =>
                r.file_writer === p[0] &&
                r.file_created === p[1] &&
                r.cycle_number === p[2] &&
                r.crc_valid === 0 &&
                same(r.raw_data, p[3]),
            );
          }
          if (sql.includes('IN (')) {
            const [writer, created, ...nums] = p;
            return cycleRows.filter(
              r =>
                r.file_writer === writer &&
                r.file_created === created &&
                nums.includes(r.cycle_number) &&
                (!sql.includes('crc_valid = 1') || r.crc_valid === 1),
            );
          }
          return cycleRows.filter(
            r => r.file_writer === p[0] && r.file_created === p[1] && r.cycle_number === p[2],
          );
        }
        return [];
      });

      setDriver(mockExec, mockQuery);
    });

    it('does not replace a crc_valid=1 cycle with a crc_valid=0 copy', async () => {
      await insertCycle(mac, FILE, makeCycle({
        cycleNumber: 7,
        crcValid: true,
        burstSamples: [makeSample({co2Ppm: 450})],
      }));
      const outcome: any = await insertCycle(mac, FILE, makeCycle({
        cycleNumber: 7,
        crcValid: false,
        burstSamples: [makeSample({co2Ppm: 0})],
      }));
      expect(outcome).toMatchObject({
        inserted: 0,
        skippedCrcDowngrade: 1,
        skippedCycleNumbers: [7],
      });
      const row = await getCycleInFile(FILE, 7);
      expect(row.crc_valid).toBe(1);
      // and its samples are the original ones
      const burst = (await getSamplesTyped((await getCycleInFile(FILE, 7)).id)).filter(s => s.phase === 'burst');
      expect(burst).toHaveLength(1);
      expect(burst[0].co2Ppm).toBe(450);
    });

    it('replaces a crc_valid=0 row with a crc_valid=1 re-download', async () => {
      await insertCycle(mac, FILE, makeCycle({
        cycleNumber: 7,
        crcValid: false,
        burstSamples: [makeSample({co2Ppm: 0})],
      }));
      const outcome: any = await insertCycle(mac, FILE, makeCycle({
        cycleNumber: 7,
        crcValid: true,
        burstSamples: [makeSample({co2Ppm: 450})],
      }));
      expect(outcome).toMatchObject({inserted: 1, skippedCrcDowngrade: 0});
      const row = await getCycleInFile(FILE, 7);
      expect(row.crc_valid).toBe(1);
      const burst = (await getSamplesTyped((await getCycleInFile(FILE, 7)).id)).filter(s => s.phase === 'burst');
      expect(burst[0].co2Ppm).toBe(450);
    });

    it('still stores a new corrupt cycle when no copy exists yet', async () => {
      const outcome: any = await insertCycle(mac, FILE, makeCycle({cycleNumber: 9, crcValid: false}),
      );
      expect(outcome).toMatchObject({inserted: 1, skippedCrcDowngrade: 0});
      const row = await getCycleInFile(FILE, 9);
      expect(row).not.toBeNull();
      expect(row.crc_valid).toBe(0);
    });

    it('a CRC-invalid re-download identical to the stored CRC-invalid copy is corrupt on the card', async () => {
      const bytes = new Uint8Array([1, 2, 3, 4]);
      await insertCycle(mac, FILE, makeCycle({cycleNumber: 5, crcValid: false, rawData: bytes}));
      const outcome: any = await insertCycle(mac, FILE, makeCycle({cycleNumber: 5, crcValid: false, rawData: new Uint8Array([1, 2, 3, 4])}),
      );
      expect(outcome).toMatchObject({inserted: 0, corruptOnCardNumbers: [5]});
      expect((await getCycleInFile(FILE, 5)).crc_valid).toBe(0);
    });

    it('a CRC-invalid re-download with different bytes is a transit error and replaces the copy', async () => {
      await insertCycle(mac, FILE, makeCycle({cycleNumber: 5, crcValid: false, rawData: new Uint8Array([1, 2, 3, 4])}));
      const outcome: any = await insertCycle(mac, FILE, makeCycle({cycleNumber: 5, crcValid: false, rawData: new Uint8Array([1, 2, 0, 4])}),
      );
      expect(outcome).toMatchObject({inserted: 1, corruptOnCardNumbers: []});
    });

    it('insertCycleBatch reports corrupt-on-card cycles and does not rewrite them', async () => {
      await insertCycle(mac, FILE, makeCycle({cycleNumber: 4, crcValid: false, rawData: new Uint8Array([9, 9])}));
      const outcome: any = await insertCycleBatch(mac, FILE, [
        makeCycle({cycleNumber: 4, crcValid: false, rawData: new Uint8Array([9, 9])}),
        makeCycle({cycleNumber: 6, crcValid: false, rawData: new Uint8Array([9, 9])}),
      ]);
      expect(outcome).toMatchObject({
        inserted: 1,
        skippedCrcDowngrade: 0,
        corruptOnCardNumbers: [4],
      });
      expect((await getCycleInFile(FILE, 6)).crc_valid).toBe(0);
    });

    it('insertCycleBatch keeps valid copies and stores the rest', async () => {
      await insertCycle(mac, FILE, makeCycle({
        cycleNumber: 1,
        crcValid: true,
        burstSamples: [makeSample({co2Ppm: 450})],
      }));
      const outcome: any = await insertCycleBatch(mac, FILE, [
        makeCycle({
          cycleNumber: 1,
          crcValid: false,
          burstSamples: [makeSample({co2Ppm: 0})],
        }),
        makeCycle({cycleNumber: 2, crcValid: true}),
        makeCycle({cycleNumber: 3, crcValid: false}),
      ]);
      expect(outcome).toMatchObject({
        inserted: 2,
        skippedCrcDowngrade: 1,
        skippedCycleNumbers: [1],
      });
      // Cycle 1: original valid row and samples kept
      expect((await getCycleInFile(FILE, 1)).crc_valid).toBe(1);
      const burst1 = (await getSamplesTyped((await getCycleInFile(FILE, 1)).id)).filter(s => s.phase === 'burst');
      expect(burst1[0].co2Ppm).toBe(450);
      // Cycle 2 stored; cycle 3 (new, corrupt) still stored
      expect((await getCycleInFile(FILE, 2)).crc_valid).toBe(1);
      expect((await getCycleInFile(FILE, 3)).crc_valid).toBe(0);
    });
  });

  describe('getAllDevices', () => {
    it('filters WHERE hidden = 0', async () => {
      await getAllDevices();
      const calls = mockQuery.mock.calls.map(c => c[0]);
      const match = calls.find(sql => sql.includes('FROM devices'));
      expect(match).toBeDefined();
      expect(match).toMatch(/WHERE\s+hidden\s*=\s*0/);
    });

    it('maps hidden column to CachedDevice.hidden (0 → false, 1 → true)', async () => {
      mockQuery.mockImplementationOnce(async () => [
        {mac: 'AA:BB', device_id: 'FLUX-001', site_id: 'Desk',
         last_seen: 1700000000, last_synced: null, last_collected: 0,
         total_cycles: 0, hidden: 1},
        {mac: 'CC:DD', device_id: 'FLUX-002', site_id: 'Field',
         last_seen: 1700000001, last_synced: null, last_collected: 0,
         total_cycles: 0, hidden: 0},
      ]);
      const result = await getAllDevices();
      expect(result[0].hidden).toBe(true);
      expect(result[1].hidden).toBe(false);
    });
  });

  describe('forgetDevice / unhideDevice / getHiddenDevices', () => {
    it('forgetDevice sets hidden = 1 for the given mac', async () => {
      await forgetDevice('AA:BB:CC');
      const call = mockExec.mock.calls.find(c =>
        c[0].includes('UPDATE devices') && c[0].includes('hidden'),
      );
      expect(call).toBeDefined();
      expect(call![0]).toMatch(/SET\s+hidden\s*=\s*1/);
      expect(call![1]).toEqual(['AA:BB:CC']);
    });

    it('unhideDevice sets hidden = 0 for the given mac', async () => {
      await unhideDevice('AA:BB:CC');
      const call = mockExec.mock.calls.find(c =>
        c[0].includes('UPDATE devices') && c[0].includes('hidden'),
      );
      expect(call).toBeDefined();
      expect(call![0]).toMatch(/SET\s+hidden\s*=\s*0/);
      expect(call![1]).toEqual(['AA:BB:CC']);
    });

    it('getHiddenDevices queries WHERE hidden = 1 and maps results', async () => {
      mockQuery.mockImplementationOnce(async () => [
        {mac: 'BRICKED', device_id: 'FLUX-000', site_id: 'UNKNOWN',
         last_seen: 1700000000, last_synced: null, last_collected: 0,
         total_cycles: 500, hidden: 1},
      ]);
      const rows = await getHiddenDevices();
      const call = mockQuery.mock.calls.find(c => c[0].includes('FROM devices'));
      expect(call![0]).toMatch(/WHERE\s+hidden\s*=\s*1/);
      expect(rows).toEqual([
        {
          mac: 'BRICKED',
          deviceId: 'FLUX-000',
          siteId: 'UNKNOWN',
          lastSeen: new Date(1700000000 * 1000),
          lastSynced: null,
          lastCollected: 0,
          totalCycles: 500,
          hidden: true,
        },
      ]);
    });
  });

  describe('getCyclesFiltered per-cycle labels', () => {
    it('selects and maps the device_id and site_id stored with each cycle', async () => {
      mockQuery.mockImplementationOnce(async (sql: string) => {
        expect(sql).toMatch(/device_id,\s*site_id/);
        return [{
          id: 1, cycle_number: 5, start_timestamp: 1700000000, baseline_count: 1, burst_count: 1,
          status_flags: 0, ext_flags: 0, is_test_cycle: 0, crc_valid: 1, flux_umol: null,
          slope_ppm_min: null, r_squared: null, downloaded_at: 1700000100, battery_mv: null,
          device_id: 'PLOT-A', site_id: 'North',
        }];
      });
      const rows = await getCyclesFiltered('AA:BB', {type: 'preset', preset: 'all'});
      expect(rows[0].deviceId).toBe('PLOT-A');
      expect(rows[0].siteId).toBe('North');
    });
  });

  describe('insertCycle label population', () => {
    it('INSERT statement includes device_id and site_id columns with device subquery', async () => {
      await insertCycle('AA:BB', FILE, makeCycle());
      const insertCall = mockExec.mock.calls.find(c =>
        c[0].includes('INSERT OR REPLACE INTO cycles'),
      );
      expect(insertCall).toBeDefined();
      expect(insertCall![0]).toMatch(/device_id,\s*site_id/);
      expect(insertCall![0]).toMatch(/COALESCE\(\(SELECT device_id FROM devices WHERE mac = \?\), ''\)/);
      expect(insertCall![0]).toMatch(/COALESCE\(\(SELECT site_id\s+FROM devices WHERE mac = \?\), ''\)/);
      const macOccurrences = insertCall![1]!.filter(p => p === 'AA:BB').length;
      expect(macOccurrences).toBe(3);
    });
  });

  describe('insertCycleBatch label population', () => {
    it('each cycle INSERT command includes device_id and site_id subqueries', async () => {
      await insertCycleBatch('AA:BB', FILE, [makeCycle({cycleNumber: 1})]);
      // Whichever path the mock uses (sqlBatch fallback or direct exec),
      // the INSERT command's SQL string should include the label columns + subqueries.
      const allInsertCalls = [
        ...mockExec.mock.calls,
      ].filter(c => c[0].includes('INSERT OR REPLACE INTO cycles'));
      expect(allInsertCalls.length).toBeGreaterThanOrEqual(1);
      const sql = allInsertCalls[0][0];
      expect(sql).toMatch(/device_id,\s*site_id/);
      expect(sql).toMatch(/COALESCE\(\(SELECT device_id FROM devices WHERE mac = \?\), ''\)/);
    });
  });

  describe('batch driver', () => {
    it('sqlBatch calls batch driver when set', async () => {
      const mockBatch = jest.fn().mockResolvedValue(undefined);
      setDriver(mockExec, mockQuery, mockBatch);

      await sqlBatch([
        ['INSERT INTO foo VALUES (?)', [1]],
        ['INSERT INTO foo VALUES (?)', [2]],
      ]);
      expect(mockBatch).toHaveBeenCalledWith([
        ['INSERT INTO foo VALUES (?)', [1]],
        ['INSERT INTO foo VALUES (?)', [2]],
      ]);
    });

    it('sqlBatch falls back to sequential sqlExec when no batch driver', async () => {
      setDriver(mockExec, mockQuery);

      await sqlBatch([
        ['INSERT INTO foo VALUES (?)', [1]],
        ['INSERT INTO foo VALUES (?)', [2]],
      ]);
      expect(mockExec).toHaveBeenCalledWith('INSERT INTO foo VALUES (?)', [1]);
      expect(mockExec).toHaveBeenCalledWith('INSERT INTO foo VALUES (?)', [2]);
    });
  });

  describe('getDistinctDevicesAndSites', () => {
    it('selects distinct device_id/site_id from cycles (no JOIN)', async () => {
      await getDistinctDevicesAndSites();
      const call = mockQuery.mock.calls.find(c =>
        /SELECT DISTINCT\s+device_id\s*,\s*site_id\s+FROM\s+cycles/i.test(c[0]),
      );
      expect(call).toBeDefined();
      expect(call![0]).not.toMatch(/JOIN/i);
    });

    it('returns logical-device entries keyed on (deviceId, siteId) with mac absent', async () => {
      mockQuery.mockImplementationOnce(async () => [
        {device_id: 'FLUX-001', site_id: 'Desk'},
        {device_id: 'FLUX-002', site_id: 'Field'},
      ]);
      const {devices, sites} = await getDistinctDevicesAndSites();
      expect(devices).toEqual([
        {deviceId: 'FLUX-001', siteId: 'Desk'},
        {deviceId: 'FLUX-002', siteId: 'Field'},
      ]);
      expect(sites).toEqual(['Desk', 'Field']);
    });
  });

  describe('getAllCyclesFiltered (label-based)', () => {
    it('filters by c.device_id and c.site_id; no JOIN to devices', async () => {
      await getAllCyclesFiltered({
        dateFilter: {type: 'preset', preset: 'all'},
        deviceId: 'FLUX-001',
        siteId: 'Desk',
      });
      const call = mockQuery.mock.calls.find(c =>
        c[0].includes('FROM cycles'),
      );
      expect(call).toBeDefined();
      expect(call![0]).not.toMatch(/JOIN\s+devices/i);
      expect(call![0]).toMatch(/c\.device_id\s*=\s*\?/);
      expect(call![0]).toMatch(/c\.site_id\s*=\s*\?/);
      expect(call![1]).toEqual(expect.arrayContaining(['FLUX-001', 'Desk']));
    });

    it('omits device_id/site_id predicates when filters not provided', async () => {
      await getAllCyclesFiltered({
        dateFilter: {type: 'preset', preset: 'all'},
      });
      const call = mockQuery.mock.calls.find(c => c[0].includes('FROM cycles'));
      expect(call![0]).not.toMatch(/c\.device_id\s*=\s*\?/);
      expect(call![0]).not.toMatch(/c\.site_id\s*=\s*\?/);
    });

    it('result rows expose deviceMac, deviceId, siteId from cycle columns', async () => {
      mockQuery.mockImplementationOnce(async () => [
        {
          id: 1, cycle_number: 100, start_timestamp: 1700000000,
          baseline_count: 1, burst_count: 1, status_flags: 0, ext_flags: 0,
          is_test_cycle: 0, crc_valid: 1, flux_umol: null, slope_ppm_min: null,
          r_squared: null, downloaded_at: 1700000001,
          device_mac: 'AA:BB', device_id: 'FLUX-001', site_id: 'Desk',
        },
      ]);
      const rows = await getAllCyclesFiltered({dateFilter: {type: 'preset', preset: 'all'}});
      expect(rows[0]).toMatchObject({
        deviceMac: 'AA:BB',
        deviceId: 'FLUX-001',
        siteId: 'Desk',
      });
    });
  });

  describe('getSamplesForCycles', () => {
    it('returns empty map when no ids passed', async () => {
      await init();
      const result = await getSamplesForCycles([]);
      expect(result.size).toBe(0);
    });

    it('issues a single IN-clause query and groups rows by cycle_id', async () => {
      await init();
      // After init, mockQuery returns []. Override to simulate two cycles' samples.
      mockQuery.mockImplementation(async (sql: string, params?: any[]) => {
        if (sql.includes('schema_version')) {
          return schemaVersion > 0 ? [{value: String(schemaVersion)}] : [];
        }
        if (sql.includes('FROM samples') && sql.includes('cycle_id IN')) {
          // Verify all ids are bound as params
          expect(params).toEqual([1, 2]);
          return [
            {cycle_id: 1, phase: 'baseline', timestamp: 1000, co2_ppm: 400, temp_c: 20, humidity_pct: 50, pressure_hpa: 1013, flags: 0, sample_index: 0},
            {cycle_id: 1, phase: 'burst',    timestamp: 1060, co2_ppm: 450, temp_c: 21, humidity_pct: 51, pressure_hpa: 1013, flags: 0, sample_index: 0},
            {cycle_id: 2, phase: 'baseline', timestamp: 2000, co2_ppm: 410, temp_c: 22, humidity_pct: 60, pressure_hpa: 1010, flags: 0, sample_index: 0},
          ];
        }
        return [];
      });

      const result = await getSamplesForCycles([1, 2]);
      expect(result.size).toBe(2);
      expect(result.get(1)!.length).toBe(2);
      expect(result.get(2)!.length).toBe(1);
      expect(result.get(1)![0].co2Ppm).toBe(400);
      expect(result.get(1)![1].phase).toBe('burst');
    });

    it('orders samples within each cycle: baseline before burst, then by sample_index', async () => {
      await init();
      mockQuery.mockImplementation(async (sql: string) => {
        if (sql.includes('schema_version')) {
          return schemaVersion > 0 ? [{value: String(schemaVersion)}] : [];
        }
        if (sql.includes('FROM samples') && sql.includes('cycle_id IN')) {
          // Driver returns rows already ordered by SQL ORDER BY
          return [
            {cycle_id: 1, phase: 'baseline', timestamp: 1000, co2_ppm: 400, temp_c: 20, humidity_pct: 50, pressure_hpa: 1013, flags: 0, sample_index: 0},
            {cycle_id: 1, phase: 'baseline', timestamp: 1010, co2_ppm: 401, temp_c: 20, humidity_pct: 50, pressure_hpa: 1013, flags: 0, sample_index: 1},
            {cycle_id: 1, phase: 'burst',    timestamp: 1100, co2_ppm: 500, temp_c: 21, humidity_pct: 51, pressure_hpa: 1013, flags: 0, sample_index: 0},
          ];
        }
        return [];
      });
      const result = await getSamplesForCycles([1]);
      const samples = result.get(1)!;
      expect(samples.map(s => s.phase)).toEqual(['baseline', 'baseline', 'burst']);
    });
  });

  describe('calibrations', () => {
    const rec = {
      kind: 1, result: 2, flags: 0x0f,
      timestamp: 1796220300, rtcValid: true,
      co2BeforePpm: 412, co2AfterPpm: 401, pressureHpa: 1012.3, temperatureC: 21.4,
      firmwareVersion: '0.19.0',
    };
    const row = {
      device_mac: 'AA', device_id: 'FLUX-1', timestamp: 1796220300, rtc_valid: 1,
      kind: 1, result: 2, flags: 0x0f, co2_before_ppm: 412, co2_after_ppm: 401,
      pressure_hpa: 1012.3, temperature_c: 21.4, firmware_version: '0.19.0', read_at: 1796220400,
    };

    it('inserts a new calibration with every field', async () => {
      await init();
      mockExec.mockClear();
      expect(await insertCalibration('AA', 'FLUX-1', rec)).toBe(true);
      const call = mockExec.mock.calls.find(c => c[0].includes('INSERT OR IGNORE INTO calibrations'));
      expect(call).toBeDefined();
      expect(call![1]!.slice(0, 12)).toEqual([
        'AA', 'FLUX-1', 1796220300, 1, 1, 2, 0x0f, 412, 401, 1012.3, 21.4, '0.19.0',
      ]);
    });

    it('leaves a calibration it already holds alone', async () => {
      await init();
      mockQuery.mockImplementation(async (sql: string) => {
        if (sql.includes('FROM calibrations')) return [{id: 1}];
        return [];
      });
      mockExec.mockClear();
      expect(await insertCalibration('AA', 'FLUX-1', rec)).toBe(false);
      expect(mockExec.mock.calls.some(c => c[0].includes('INTO calibrations'))).toBe(false);
    });

    it('maps stored rows back to records, NULL readings to null', async () => {
      await init();
      mockQuery.mockImplementation(async (sql: string) => {
        if (sql.includes('FROM calibrations')) {
          return [{...row, co2_after_ppm: null, rtc_valid: 0}];
        }
        return [];
      });
      const latest = await getLatestCalibration('AA');
      expect(latest).toEqual({
        ...rec, co2AfterPpm: null, rtcValid: false, deviceMac: 'AA', deviceId: 'FLUX-1',
      });
      const all = await getCalibrationsForDevices(['AA', 'BB']);
      expect(all).toHaveLength(1);
      const q = mockQuery.mock.calls.find(c => c[0].includes('device_mac IN'));
      expect(q![0]).toContain('IN (?, ?)');
      expect(q![1]).toEqual(['AA', 'BB']);
    });

    it('returns nothing for no devices without querying', async () => {
      await init();
      mockQuery.mockClear();
      expect(await getCalibrationsForDevices([])).toEqual([]);
      expect(mockQuery).not.toHaveBeenCalled();
    });
  });

  describe('data file keying', () => {
    it('a new file\'s cycle 1 is stored beside the old file\'s, not over it', async () => {
      const rows: any[] = [];
      mockExec.mockImplementation(async (sql: string, p?: any[]) => {
        if (sql.includes('INSERT OR REPLACE INTO cycles')) {
          const q = p ?? [];
          const i = rows.findIndex(r => r.w === q[1] && r.c === q[2] && r.n === q[9]);
          if (i >= 0) rows.splice(i, 1);
          rows.push({w: q[1], c: q[2], n: q[9], start: q[10]});
        }
      });
      mockQuery.mockImplementation(async (sql: string) => (sql.includes('last_insert_rowid') ? [{id: 1}] : []));
      await insertCycle('AA:BB', FILE, makeCycle({cycleNumber: 1, startTimestamp: 1700000000}));
      await insertCycle('AA:BB', OTHER_FILE, makeCycle({cycleNumber: 1, startTimestamp: 1700090000}));
      expect(rows.map(r => [r.c, r.n, r.start])).toEqual([
        [1796000000, 1, 1700000000],
        [1796100000, 1, 1700090000],
      ]);
    });
  });
});
