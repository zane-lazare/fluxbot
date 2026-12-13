import {DataTransferManager} from '../DataTransferManager';
import {TransferState} from '../../models/types';
import {crc32} from '../crc32';
import {sleep} from '../../util/sleep';
import {CARD_SWAP_MESSAGE} from '../../data/cycleRestart';
import {NEEDS_CONVERSION_MESSAGE, DataFileIdentity, NO_DATA_FILE_MESSAGE} from '../fileIdentity';
import {
  DataFileEntry,
  DataFileList,
  FILE_GONE_MESSAGE,
  FILE_LIST_FAILED_MESSAGE,
  FileKind,
  UPDATE_FIRMWARE_MESSAGE,
} from '../fileList';

const MAC = 'AA:BB:CC:DD:EE:FF';

// A v3 file this unit wrote, as 0x002A reports it.
function identity(over: Partial<DataFileIdentity> = {}): DataFileIdentity {
  return {
    fileVersion: 3,
    validFlags: 0x03,
    writerAddr: MAC,
    createdTimestamp: 1796000000,
    createdRtcSet: true,
    deviceIdHash: 0x1234,
    settingsHash: null,
    settingsSince: null,
    settingsSinceRtcSet: null,
    geometrySource: null,
    ...over,
  };
}

// A 0x002C entry; by default the unit's own current file, index 0.
function entry(over: Partial<DataFileEntry> = {}): DataFileEntry {
  return {
    index: 0,
    kind: FileKind.Current,
    number: 0,
    fileVersion: 3,
    validFlags: 0x0f,
    writerAddr: MAC,
    createdTimestamp: 1796000000,
    createdRtcSet: true,
    cycleCount: 1000,
    fileSize: 0,
    downloadable: true,
    ...over,
  };
}

function list(...entries: DataFileEntry[]): {kind: 'ok'; list: DataFileList} {
  return {kind: 'ok', list: {truncated: false, entries}};
}

function makeMockBle() {
  let onChunk: ((data: Uint8Array) => void) | null = null;
  return {
    subscribeCycleData: jest.fn(async (_mac: string, cb: (data: Uint8Array) => void) => {
      onChunk = cb;
      return {remove: jest.fn().mockResolvedValue(undefined)};
    }),
    requestCycleRange: jest.fn().mockResolvedValue(undefined),
    readLastCollected: jest.fn().mockResolvedValue(0),
    writeLastCollected: jest.fn().mockResolvedValue(undefined),
    readDataFileIdentity: jest.fn().mockResolvedValue({kind: 'ok', identity: identity()}),
    readDataFiles: jest.fn().mockResolvedValue(list(entry())) as jest.Mock,
    sendChunk: (data: Uint8Array) => onChunk?.(data),
  };
}

function makeMockDb() {
  return {
    insertCycle: jest.fn().mockResolvedValue(undefined),
    insertCycleBatch: jest.fn().mockResolvedValue(undefined),
    updateLastCollected: jest.fn().mockResolvedValue(undefined),
    updateCycleFlux: jest.fn().mockResolvedValue(undefined),
    getSamplesTyped: jest.fn().mockResolvedValue([]),
    // Row id = cycle number, so tests can read cycle numbers off ids.
    getCycleInFile: jest.fn(async (_file: any, n: number) => ({id: n})),
    ensureWriterDevice: jest.fn().mockResolvedValue(undefined),
    sqlBatch: jest.fn().mockResolvedValue(undefined),
  };
}

// Chunk header v2: u8 flags, u8 index, u32 cycle, u16 offset, u16 len.
function header(flags: number, index: number, cycleNum: number, offset: number, len: number): Uint8Array {
  const h = new Uint8Array(10);
  const v = new DataView(h.buffer);
  v.setUint8(0, flags);
  v.setUint8(1, index);
  v.setUint32(2, cycleNum, true);
  v.setUint16(6, offset, true);
  v.setUint16(8, len, true);
  return h;
}

function buildSingleChunkCycle(cycleNum: number, moreCycles: boolean, index = 0): Uint8Array {
  const cycleData = new Uint8Array(14);
  const view = new DataView(cycleData.buffer);
  view.setUint32(0, 1700000000, true);
  view.setUint16(4, 0, true);
  view.setUint16(6, 0, true);
  cycleData[8] = 0x00;
  cycleData[9] = 0x00;
  const crcVal = crc32(cycleData.slice(0, 10));
  view.setUint32(10, crcVal, true);

  let flags = 0x03;
  if (moreCycles) flags |= 0x04;

  const chunk = new Uint8Array(10 + cycleData.length);
  chunk.set(header(flags, index, cycleNum, 0, cycleData.length), 0);
  chunk.set(cycleData, 10);
  return chunk;
}

async function flush() {
  await sleep(0);
  jest.runAllTimers();
  await sleep(0);
}

// Drain microtasks and the scheduled flush WITHOUT firing the 30s chunk
// timer — for tests that must keep the transfer alive (e.g. resume, which
// is a no-op once a timeout has finalized the transfer).
async function drain() {
  await Promise.resolve();
  jest.advanceTimersByTime(1000);
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
}

describe('DataTransferManager', () => {
  let ble: ReturnType<typeof makeMockBle>;
  let db: ReturnType<typeof makeMockDb>;
  let states: TransferState[];
  let manager: DataTransferManager;

  beforeEach(() => {
    jest.useFakeTimers();
    ble = makeMockBle();
    db = makeMockDb();
    states = [];
    manager = new DataTransferManager(
      ble as any,
      db as any,
      'AA:BB:CC:DD:EE:FF',
      (state: TransferState) => states.push({...state}),
    );
  });

  afterEach(() => {
    jest.useRealTimers();
    // Several tests above (resume, resume subscription lifecycle) leave a
    // transfer mid-flight on purpose and never finalize it. Without this,
    // DataTransferManager.activeCount would leak across `it` blocks in this
    // file and the isAnyActive tests below would see a stale nonzero count.
    (DataTransferManager as any).activeCount = 0;
  });

  it('subscribes and requests range on start', async () => {
    await manager.start(10, 12);
    expect(ble.subscribeCycleData).toHaveBeenCalledWith(
      'AA:BB:CC:DD:EE:FF',
      expect.any(Function),
    );
    expect(ble.requestCycleRange).toHaveBeenCalledWith(
      'AA:BB:CC:DD:EE:FF',
      0,
      10,
      12,
    );
  });

  it('sets status to downloading on start', async () => {
    await manager.start(10, 12);
    expect(states[0].status).toBe('downloading');
    expect(states[0].totalCycles).toBe(3);
  });

  it('ends in error (does not reject) when the range request fails', async () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    ble.requestCycleRange.mockRejectedValueOnce(new Error('BLE write timeout'));
    await expect(manager.start(10, 12)).resolves.toBeUndefined();
    const lastState = states[states.length - 1];
    expect(lastState.status).toBe('error');
    expect(lastState.errorMessage).toMatch(/BLE write timeout/);
    spy.mockRestore();
  });

  it('processes a single-cycle transfer', async () => {
    await manager.start(100, 100);
    ble.sendChunk(buildSingleChunkCycle(100, false));
    await flush();

    expect(db.insertCycleBatch).toHaveBeenCalledTimes(1);
    expect(db.insertCycleBatch.mock.calls[0][0]).toBe('AA:BB:CC:DD:EE:FF');
    expect(db.insertCycleBatch.mock.calls[0][1]).toMatchObject({writerAddr: MAC, createdTimestamp: 1796000000});
    expect(db.insertCycleBatch.mock.calls[0][2]).toHaveLength(1);
    const lastState = states[states.length - 1];
    expect(lastState.status).toBe('complete');
    expect(lastState.completedCycles).toBe(1);
  });

  it('processes multi-cycle transfer in a single batch', async () => {
    await manager.start(10, 11);

    ble.sendChunk(buildSingleChunkCycle(10, true));
    ble.sendChunk(buildSingleChunkCycle(11, false));
    await flush();

    expect(db.insertCycleBatch).toHaveBeenCalledTimes(1);
    expect(db.insertCycleBatch.mock.calls[0][2]).toHaveLength(2);
    expect(ble.writeLastCollected).toHaveBeenCalledWith(
      'AA:BB:CC:DD:EE:FF',
      11,
    );
  });

  it('updates lastCollected to highest stored cycle', async () => {
    await manager.start(10, 10);
    ble.sendChunk(buildSingleChunkCycle(10, false));
    await flush();

    expect(ble.writeLastCollected).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', 10);
    expect(db.updateLastCollected).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', 10);
  });

  it('cancel stops transfer', async () => {
    await manager.start(10, 12);
    manager.cancel();
    const lastState = states[states.length - 1];
    expect(lastState.status).toBe('cancelled');
  });

  describe('cancel is final', () => {
    it('resume() is a no-op after cancel()', async () => {
      await manager.start(10, 12);
      manager.cancel();

      const subCalls = ble.subscribeCycleData.mock.calls.length;
      const reqCalls = ble.requestCycleRange.mock.calls.length;

      expect(manager.resume()).toBe(false);
      await flush();

      // No re-subscribe, no new range request.
      expect(ble.subscribeCycleData).toHaveBeenCalledTimes(subCalls);
      expect(ble.requestCycleRange).toHaveBeenCalledTimes(reqCalls);
      expect(states[states.length - 1].status).toBe('cancelled');
    });

    it('resume() is a no-op after the transfer finalized with an error', async () => {
      await manager.start(10, 12);
      jest.advanceTimersByTime(30000);
      await flush();
      expect(states[states.length - 1].status).toBe('error');

      const subCalls = ble.subscribeCycleData.mock.calls.length;
      expect(manager.resume()).toBe(false);
      await flush();
      expect(ble.subscribeCycleData).toHaveBeenCalledTimes(subCalls);
    });

    it('drops cycles buffered but not yet flushed at cancel time', async () => {
      await manager.start(10, 12);
      // Cycle completes on the wire; its flush is scheduled but hasn't run.
      ble.sendChunk(buildSingleChunkCycle(10, true));
      manager.cancel();
      await flush();

      // The buffer is genuinely dropped: nothing is stored after cancel.
      expect(db.insertCycleBatch).not.toHaveBeenCalled();
      expect(db.insertCycle).not.toHaveBeenCalled();
      expect(states[states.length - 1].status).toBe('cancelled');
    });

    it('ignores stray chunks arriving after a failed resume', async () => {
      await manager.start(10, 12);
      ble.subscribeCycleData.mockRejectedValueOnce(new Error('link dropped'));
      expect(manager.resume()).toBe(true);
      await flush();
      expect(states[states.length - 1].status).toBe('error');

      const insertCalls = db.insertCycleBatch.mock.calls.length;
      const stateCount = states.length;

      // A stray notification from the BLE stack after the failure must not
      // be buffered, stored, or produce state updates.
      ble.sendChunk(buildSingleChunkCycle(10, true));
      await flush();

      expect(db.insertCycleBatch).toHaveBeenCalledTimes(insertCalls);
      expect(states.length).toBe(stateCount);
    });

    it('cancel() unsubscribes cycle data and stops the chunk timer', async () => {
      const removes: jest.Mock[] = [];
      ble.subscribeCycleData.mockImplementation(async (_mac: string, _cb: any) => {
        const remove = jest.fn().mockResolvedValue(undefined);
        removes.push(remove);
        return {remove};
      });

      await manager.start(10, 12);
      expect(jest.getTimerCount()).toBeGreaterThan(0);

      manager.cancel();

      expect(removes[0]).toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);

      // Idempotent teardown: a second cancel doesn't throw or re-finalize.
      const stateCount = states.length;
      manager.cancel();
      expect(states.length).toBe(stateCount);
    });
  });

  it('chunk timeout triggers error after 30s', async () => {
    await manager.start(10, 12);
    jest.advanceTimersByTime(30000);
    await flush();
    const lastState = states[states.length - 1];
    expect(lastState.status).toBe('error');
    expect(lastState.errorMessage).toContain('timeout');
  });

  it('increments receivedCycles when a cycle arrives on the wire', async () => {
    db.insertCycleBatch.mockImplementation(() => new Promise(() => {}));
    await manager.start(10, 12);

    ble.sendChunk(buildSingleChunkCycle(10, true));
    ble.sendChunk(buildSingleChunkCycle(11, true));
    await flush();

    const lastState = states[states.length - 1];
    expect(lastState.receivedCycles).toBe(2);
    expect(lastState.completedCycles).toBe(0);
  });

  it('does not time out when full transfer arrived on wire but drain is slow', async () => {
    db.insertCycleBatch.mockImplementation(() => sleep(20000));

    await manager.start(10, 11);

    ble.sendChunk(buildSingleChunkCycle(10, true));
    ble.sendChunk(buildSingleChunkCycle(11, false));

    // Let microtask schedule + runFlush start
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Advance past the 30s chunk-timeout window
    jest.advanceTimersByTime(25000);
    await Promise.resolve();
    jest.advanceTimersByTime(10000);
    await Promise.resolve();
    await Promise.resolve();
    jest.advanceTimersByTime(10000);
    await flush();

    expect(states.some(s => s.status === 'error')).toBe(false);
    const lastState = states[states.length - 1];
    expect(lastState.status).toBe('complete');
    expect(lastState.completedCycles).toBe(2);
  });

  it('handles DB insert failure gracefully', async () => {
    db.insertCycleBatch.mockRejectedValueOnce(new Error('disk full'));
    db.insertCycle.mockRejectedValueOnce(new Error('also disk full'));
    await manager.start(100, 100);
    ble.sendChunk(buildSingleChunkCycle(100, false));
    await flush();

    const lastState = states[states.length - 1];
    expect(lastState.status).toBe('complete');
    expect(lastState.cycleResults[0].stored).toBe(false);
  });

  it('falls back to single-cycle insert on batch failure', async () => {
    db.insertCycleBatch.mockRejectedValueOnce(new Error('batch failed'));
    await manager.start(10, 10);
    ble.sendChunk(buildSingleChunkCycle(10, false));
    await flush();

    expect(db.insertCycleBatch).toHaveBeenCalledTimes(1);
    expect(db.insertCycle).toHaveBeenCalledTimes(1);
    const lastState = states[states.length - 1];
    expect(lastState.status).toBe('complete');
    expect(lastState.completedCycles).toBe(1);
    expect(lastState.cycleResults[0].stored).toBe(true);
  });

  it('marks cycle as not stored when both batch and single insert fail', async () => {
    db.insertCycleBatch.mockRejectedValueOnce(new Error('batch failed'));
    db.insertCycle.mockRejectedValueOnce(new Error('also failed'));
    await manager.start(10, 10);
    ble.sendChunk(buildSingleChunkCycle(10, false));
    await flush();

    const lastState = states[states.length - 1];
    expect(lastState.status).toBe('complete');
    expect(lastState.cycleResults[0].stored).toBe(false);
  });

  describe('resume', () => {
    it('requests correct range from lastCompleteCycle + 1', async () => {
      await manager.start(10, 12);

      // Complete cycle 10 (drain without firing the 30s timeout — a
      // timed-out transfer is finalized and can no longer resume)
      ble.sendChunk(buildSingleChunkCycle(10, true));
      await drain();

      // Simulate disconnect cleanup then resume
      const resumed = manager.resume();
      expect(resumed).toBe(true);
      await drain();

      // Should request cycles 11-12 (skipping already-completed 10)
      expect(ble.requestCycleRange).toHaveBeenLastCalledWith(
        'AA:BB:CC:DD:EE:FF',
        0,
        11,
        12,
      );
    });

    it('does not re-emit already-complete cycles', async () => {
      await manager.start(10, 12);

      ble.sendChunk(buildSingleChunkCycle(10, true));
      await drain();

      manager.resume();

      // completedCycles should not reset
      const lastState = states[states.length - 1];
      expect(lastState.completedCycles).toBe(1);
      expect(lastState.status).toBe('downloading');
    });

    it('returns false when all cycles already done', async () => {
      await manager.start(10, 10);
      ble.sendChunk(buildSingleChunkCycle(10, false));
      await flush();

      const result = manager.resume();
      expect(result).toBe(false);
    });
  });

  describe('resume subscription lifecycle', () => {
    it('removes the previous subscription before re-subscribing', async () => {
      const removes: jest.Mock[] = [];
      ble.subscribeCycleData.mockImplementation(async (_mac: string, _cb: any) => {
        const remove = jest.fn().mockResolvedValue(undefined);
        removes.push(remove);
        return {remove};
      });

      await manager.start(1, 5);
      expect(ble.subscribeCycleData).toHaveBeenCalledTimes(1);

      manager.resume();
      await flush();

      expect(ble.subscribeCycleData).toHaveBeenCalledTimes(2);
      expect(removes[0]).toHaveBeenCalled(); // old listener torn down
    });
  });

  describe('savePartial', () => {
    it('writes lastCollected for completed cycles', async () => {
      await manager.start(10, 12);

      ble.sendChunk(buildSingleChunkCycle(10, true));
      await flush();

      await manager.savePartial();

      expect(ble.writeLastCollected).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', 10);
      expect(db.updateLastCollected).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', 10);
    });

    it('does not write if no cycles completed', async () => {
      await manager.start(10, 12);
      await manager.savePartial();

      expect(ble.writeLastCollected).not.toHaveBeenCalled();
    });
  });

  // The link dropped mid-download and a reconnect is running: the chunk
  // timer must not end the transfer first, or the reconnect's resume or
  // partial save never runs.
  describe('pending reconnect', () => {
    it('holds the chunk timer, so a failed reconnect ends as a partial save', async () => {
      await manager.start(10, 12);
      ble.sendChunk(buildSingleChunkCycle(10, true));
      await drain();

      manager.setReconnectPending(true);
      // Three reconnect attempts at up to 20 s each, plus backoff.
      jest.advanceTimersByTime(70000);
      await drain();
      expect(states[states.length - 1].status).toBe('downloading');

      await manager.savePartial();
      const last = states[states.length - 1];
      expect(last.status).toBe('cancelled');
      expect(last.errorMessage).toMatch(/^Partial save — 1 of \d+ cycles$/);
      expect(states.some(s => s.errorMessage === 'Chunk timeout (30s)')).toBe(false);
      expect(ble.writeLastCollected).toHaveBeenCalledWith(MAC, 10);
    });

    it('re-arms the chunk timer on resume', async () => {
      await manager.start(10, 12);
      ble.sendChunk(buildSingleChunkCycle(10, true));
      await drain();

      manager.setReconnectPending(true);
      expect(manager.resume()).toBe(true);
      await drain();
      jest.advanceTimersByTime(30000);
      await flush();

      const last = states[states.length - 1];
      expect(last.status).toBe('error');
      expect(last.errorMessage).toBe('Chunk timeout (30s)');
    });

    it('re-arms the chunk timer when the reconnect loop is abandoned', async () => {
      await manager.start(10, 12);
      manager.setReconnectPending(true);
      jest.advanceTimersByTime(60000);
      await drain();
      expect(states[states.length - 1].status).toBe('downloading');

      manager.setReconnectPending(false);
      jest.advanceTimersByTime(30000);
      await flush();
      expect(states[states.length - 1].errorMessage).toBe('Chunk timeout (30s)');
    });

    it('arms no timer when no reconnect was pending', async () => {
      manager.setReconnectPending(false);
      jest.advanceTimersByTime(60000);
      await drain();
      expect(states).toHaveLength(0);
    });
  });

  it('finalizes exactly once on clean transfer', async () => {
    await manager.start(10, 11);
    ble.sendChunk(buildSingleChunkCycle(10, true));
    ble.sendChunk(buildSingleChunkCycle(11, false));
    await flush();

    const terminalStates = states.filter(
      s => s.status === 'complete' || s.status === 'error' || s.status === 'cancelled',
    );
    expect(terminalStates).toHaveLength(1);
    expect(terminalStates[0].status).toBe('complete');
    expect(ble.writeLastCollected).toHaveBeenCalledTimes(1);
  });

  it('on genuine timeout, flushes buffer before committing lastCollected', async () => {
    await manager.start(10, 15);

    ble.sendChunk(buildSingleChunkCycle(10, true));
    ble.sendChunk(buildSingleChunkCycle(11, true));
    ble.sendChunk(buildSingleChunkCycle(12, true));
    await Promise.resolve();

    // Fire the chunk timeout (30s of BLE silence for cycles 13-15)
    jest.advanceTimersByTime(30000);
    // handleTimeout calls runFlush directly — let it resolve
    await flush();

    const lastState = states[states.length - 1];
    expect(lastState.status).toBe('error');
    expect(lastState.errorMessage).toContain('timeout');

    expect(ble.writeLastCollected).toHaveBeenCalledTimes(1);
    expect(ble.writeLastCollected).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', 12);
  });

  it('ignores stray chunks arriving after a genuine timeout', async () => {
    await manager.start(10, 15);

    // Send 3 cycles, then stall.
    ble.sendChunk(buildSingleChunkCycle(10, true));
    ble.sendChunk(buildSingleChunkCycle(11, true));
    ble.sendChunk(buildSingleChunkCycle(12, true));
    await Promise.resolve();

    // Fire the chunk timeout.
    jest.advanceTimersByTime(30000);
    await flush();

    // Capture the terminal state count BEFORE the stray chunk.
    const stateCountAfterTimeout = states.length;
    const insertBatchCallsAfterTimeout = db.insertCycleBatch.mock.calls.length;
    const writeLastCollectedCallsAfterTimeout = ble.writeLastCollected.mock.calls.length;

    // Now simulate a stray chunk arriving from the BLE stack after cleanup
    ble.sendChunk(buildSingleChunkCycle(13, true));
    await flush();

    // Stray chunks must be ignored: no new state updates, no new DB writes,
    // no additional writeLastCollected calls.
    expect(states.length).toBe(stateCountAfterTimeout);
    expect(db.insertCycleBatch).toHaveBeenCalledTimes(insertBatchCallsAfterTimeout);
    expect(ble.writeLastCollected).toHaveBeenCalledTimes(writeLastCollectedCallsAfterTimeout);

    const lastState = states[states.length - 1];
    expect(lastState.status).toBe('error');
    expect(lastState.completedCycles).toBe(3);
  });

  describe('flux on partial saves', () => {
    const geometry = async (_mac: string, cycles: ReadonlyArray<{cycleNumber: number}>) =>
      new Map(cycles.map(c => [c.cycleNumber, {deploymentId: 1, volumeMl: 1000, areaCm2: 100}]));

    function makeBurstSamples() {
      return [
        {phase: 'burst', timestamp: 1000, co2Ppm: 400, tempC: 20, humidityPct: 50, pressureHpa: 1013, flags: 0, isValid: true, isBleGap: false},
        {phase: 'burst', timestamp: 1060, co2Ppm: 460, tempC: 20, humidityPct: 50, pressureHpa: 1013, flags: 0, isValid: true, isBleGap: false},
        {phase: 'burst', timestamp: 1120, co2Ppm: 520, tempC: 20, humidityPct: 50, pressureHpa: 1013, flags: 0, isValid: true, isBleGap: false},
      ];
    }

    // Collect [flux, slope, r2, mac, cycleNum] param rows from every
    // flux UPDATE issued through db.sqlBatch.
    function fluxUpdates(): any[][] {
      const updates: any[][] = [];
      for (const call of db.sqlBatch.mock.calls) {
        for (const [sql, params] of call[0] as [string, any[]][]) {
          if (sql.includes('SET flux_umol')) updates.push(params);
        }
      }
      return updates;
    }

    it('computes flux for stored cycles when the transfer times out', async () => {
      db.getSamplesTyped.mockResolvedValue(makeBurstSamples());
      const mgr = new DataTransferManager(
        ble as any,
        db as any,
        'AA:BB:CC:DD:EE:FF',
        (state: TransferState) => states.push({...state}),
        geometry,
      );
      await mgr.start(10, 15);
      ble.sendChunk(buildSingleChunkCycle(10, true));
      ble.sendChunk(buildSingleChunkCycle(11, true));
      await Promise.resolve();

      jest.advanceTimersByTime(30000);
      await flush();

      expect(states[states.length - 1].status).toBe('error');
      const updates = fluxUpdates();
      expect(updates.map(p => p[3]).sort()).toEqual([10, 11]);
      for (const p of updates) {
        expect(p[0]).not.toBeNull();
        expect(Number.isFinite(p[0])).toBe(true);
      }
    });

    it('computes flux for stored cycles on savePartial', async () => {
      db.getSamplesTyped.mockResolvedValue(makeBurstSamples());
      const mgr = new DataTransferManager(
        ble as any,
        db as any,
        'AA:BB:CC:DD:EE:FF',
        (state: TransferState) => states.push({...state}),
        geometry,
      );
      await mgr.start(10, 12);
      ble.sendChunk(buildSingleChunkCycle(10, true));
      // Drain the insert flush without running the 30s chunk timer —
      // savePartial itself must be what triggers the flux pass.
      await Promise.resolve();
      jest.advanceTimersByTime(1000);
      await Promise.resolve();
      await Promise.resolve();

      await mgr.savePartial();

      const updates = fluxUpdates();
      expect(updates.map(p => p[3])).toEqual([10]);
      expect(updates[0][0]).not.toBeNull();
      expect(Number.isFinite(updates[0][0])).toBe(true);
    });

    it('computes flux for cycles stored by earlier flushes when cancelled, without a pointer write', async () => {
      db.getSamplesTyped.mockResolvedValue(makeBurstSamples());
      const mgr = new DataTransferManager(
        ble as any,
        db as any,
        'AA:BB:CC:DD:EE:FF',
        (state: TransferState) => states.push({...state}),
        geometry,
      );
      await mgr.start(10, 12);
      ble.sendChunk(buildSingleChunkCycle(10, true));
      // Drain the insert flush without firing the 30s chunk timer.
      await Promise.resolve();
      jest.advanceTimersByTime(1000);
      await Promise.resolve();
      await Promise.resolve();

      mgr.cancel();
      await flush();

      const updates = fluxUpdates();
      expect(updates.map(p => p[3])).toEqual([10]);
      // Pointer semantics on cancel stay as today: no advance.
      expect(ble.writeLastCollected).not.toHaveBeenCalled();
    });

    it('flux pass on cancel waits for a mid-drain flush, so its cycles get flux', async () => {
      db.getSamplesTyped.mockResolvedValue(makeBurstSamples());
      let resolveInsert!: (v: unknown) => void;
      db.insertCycleBatch.mockImplementation(
        () => new Promise(res => {
          resolveInsert = res;
        }),
      );
      const mgr = new DataTransferManager(
        ble as any,
        db as any,
        'AA:BB:CC:DD:EE:FF',
        (state: TransferState) => states.push({...state}),
        geometry,
      );
      await mgr.start(10, 12);
      ble.sendChunk(buildSingleChunkCycle(10, true));
      // Let the flush start and park on the pending insert.
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      mgr.cancel();
      resolveInsert(undefined);
      await flush();

      // The mid-drain batch landed after cancel — its cycle must still get flux.
      const updates = fluxUpdates();
      expect(updates.map(p => p[3])).toEqual([10]);
      expect(ble.writeLastCollected).not.toHaveBeenCalled();
    });

    it('computes flux for stored cycles when a resume fails', async () => {
      db.getSamplesTyped.mockResolvedValue(makeBurstSamples());
      const mgr = new DataTransferManager(
        ble as any,
        db as any,
        'AA:BB:CC:DD:EE:FF',
        (state: TransferState) => states.push({...state}),
        geometry,
      );
      await mgr.start(10, 12);
      ble.sendChunk(buildSingleChunkCycle(10, true));
      await Promise.resolve();
      jest.advanceTimersByTime(1000);
      await Promise.resolve();
      await Promise.resolve();

      ble.subscribeCycleData.mockRejectedValueOnce(new Error('link dropped'));
      expect(mgr.resume()).toBe(true);
      await flush();

      expect(states[states.length - 1].status).toBe('error');
      const updates = fluxUpdates();
      expect(updates.map(p => p[3])).toEqual([10]);
      expect(ble.writeLastCollected).not.toHaveBeenCalled();
    });

    it('does not recompute flux for cycles the DB kept on a crc downgrade', async () => {
      db.insertCycleBatch.mockResolvedValue({
        inserted: 1,
        skippedCrcDowngrade: 1,
        skippedCycleNumbers: [10],
      });
      db.getSamplesTyped.mockResolvedValue(makeBurstSamples());
      const mgr = new DataTransferManager(
        ble as any,
        db as any,
        'AA:BB:CC:DD:EE:FF',
        (state: TransferState) => states.push({...state}),
        geometry,
      );
      await mgr.start(10, 11);
      ble.sendChunk(buildSingleChunkCycle(10, true));
      ble.sendChunk(buildSingleChunkCycle(11, false));
      await flush();

      // Only the freshly stored cycle gets a flux recompute — the kept
      // (previously valid) row already has its good flux.
      const requested = db.getSamplesTyped.mock.calls.map(c => c[0]);
      expect(requested).toEqual([11]);
    });
  });

  describe('writeLastCollected rules', () => {
    it('stops the pointer before a CRC-invalid cycle', async () => {
      await manager.start(1, 3);
      ble.sendChunk(buildSingleChunkCycle(1, true));
      const bad = buildSingleChunkCycle(2, true);
      bad[10] ^= 0xff; // corrupt payload → CRC mismatch
      ble.sendChunk(bad);
      ble.sendChunk(buildSingleChunkCycle(3, false));
      await flush();

      expect(ble.writeLastCollected).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', 1);
      expect(db.updateLastCollected).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', 1);
    });

    it('never rewinds below the device pointer', async () => {
      ble.readLastCollected = jest.fn().mockResolvedValue(50);
      await manager.start(1, 2);
      ble.sendChunk(buildSingleChunkCycle(1, true));
      ble.sendChunk(buildSingleChunkCycle(2, false));
      await flush();

      expect(ble.writeLastCollected).not.toHaveBeenCalled();
    });

    it('skips the write when the guard read fails', async () => {
      // A failed guard read must do nothing — on the device AND in the
      // local DB. Writing anyway is how a rewind happens.
      ble.readLastCollected = jest.fn().mockResolvedValue(null);
      await manager.start(1, 2);
      ble.sendChunk(buildSingleChunkCycle(1, true));
      ble.sendChunk(buildSingleChunkCycle(2, false));
      await flush();

      expect(ble.writeLastCollected).not.toHaveBeenCalled();
      expect(db.updateLastCollected).not.toHaveBeenCalled();
      // The transfer itself still completes — only the pointer advance is skipped.
      expect(states[states.length - 1].status).toBe('complete');
    });

    it('advances normally when all cycles are stored and CRC-valid', async () => {
      await manager.start(1, 2);
      ble.sendChunk(buildSingleChunkCycle(1, true));
      ble.sendChunk(buildSingleChunkCycle(2, false));
      await flush();

      expect(ble.writeLastCollected).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', 2);
    });

    it('a kept cycle (stored copy CRC-valid) does not block the pointer advance', async () => {
      // The DB refused the CRC-invalid re-download of cycle 1 because it
      // holds a CRC-valid copy — locally the cycle is verified, so the
      // pointer may advance past it and the summary must not claim corruption.
      db.insertCycleBatch.mockResolvedValue({
        inserted: 1,
        skippedCrcDowngrade: 1,
        skippedCycleNumbers: [1],
      });
      await manager.start(1, 2);
      const bad = buildSingleChunkCycle(1, true);
      bad[10] ^= 0xff; // corrupt payload → incoming CRC invalid
      ble.sendChunk(bad);
      ble.sendChunk(buildSingleChunkCycle(2, false));
      await flush();

      expect(ble.writeLastCollected).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', 2);
      const last = states[states.length - 1];
      expect(last.cycleResults.find(r => r.cycleNumber === 1)?.crcValid).toBe(true);
    });

    it('a kept cycle reports crcValid via the single-insert fallback too', async () => {
      db.insertCycleBatch.mockRejectedValueOnce(new Error('batch failed'));
      db.insertCycle.mockResolvedValue({
        inserted: 0,
        skippedCrcDowngrade: 1,
        skippedCycleNumbers: [1],
      });
      await manager.start(1, 1);
      const bad = buildSingleChunkCycle(1, false);
      bad[10] ^= 0xff;
      ble.sendChunk(bad);
      await flush();

      expect(ble.writeLastCollected).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', 1);
      const last = states[states.length - 1];
      expect(last.cycleResults.find(r => r.cycleNumber === 1)?.crcValid).toBe(true);
    });
  });

  describe('CRC-invalid cycles', () => {
    const geometry = async (_mac: string, cycles: ReadonlyArray<{cycleNumber: number}>) =>
      new Map(cycles.map(c => [c.cycleNumber, {deploymentId: 1, volumeMl: 1000, areaCm2: 100}]));
    const burst = [
      {phase: 'burst', timestamp: 1000, co2Ppm: 400, tempC: 20, humidityPct: 50, pressureHpa: 1013, flags: 0, isValid: true, isBleGap: false},
      {phase: 'burst', timestamp: 1060, co2Ppm: 460, tempC: 20, humidityPct: 50, pressureHpa: 1013, flags: 0, isValid: true, isBleGap: false},
    ];

    it('gets no flux pass: only the CRC-valid cycle is recomputed', async () => {
      db.getSamplesTyped.mockResolvedValue(burst);
      const mgr = new DataTransferManager(
        ble as any,
        db as any,
        'AA:BB:CC:DD:EE:FF',
        (state: TransferState) => states.push({...state}),
        geometry,
      );
      await mgr.start(1, 2);
      const bad = buildSingleChunkCycle(1, true);
      bad[10] ^= 0xff;
      ble.sendChunk(bad);
      ble.sendChunk(buildSingleChunkCycle(2, false));
      await flush();

      expect(db.getSamplesTyped.mock.calls.map(c => c[0])).toEqual([2]);
    });

    it('a cycle corrupt on the card (same bad bytes stored) lets the pointer move past it', async () => {
      db.insertCycleBatch.mockResolvedValue({
        inserted: 1,
        skippedCrcDowngrade: 0,
        skippedCycleNumbers: [],
        corruptOnCardNumbers: [2],
      });
      await manager.start(1, 3);
      ble.sendChunk(buildSingleChunkCycle(1, true));
      const bad = buildSingleChunkCycle(2, true);
      bad[10] ^= 0xff;
      ble.sendChunk(bad);
      ble.sendChunk(buildSingleChunkCycle(3, false));
      await flush();

      expect(ble.writeLastCollected).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', 3);
      const r2 = states[states.length - 1].cycleResults.find(r => r.cycleNumber === 2);
      expect(r2).toEqual(expect.objectContaining({crcValid: false, stored: true, corruptOnCard: true}));
    });

    it('a first CRC-invalid copy (nothing stored to compare) still holds the pointer', async () => {
      db.insertCycleBatch.mockResolvedValue({
        inserted: 2,
        skippedCrcDowngrade: 0,
        skippedCycleNumbers: [],
        corruptOnCardNumbers: [],
      });
      await manager.start(1, 2);
      ble.sendChunk(buildSingleChunkCycle(1, true));
      const bad = buildSingleChunkCycle(2, false);
      bad[10] ^= 0xff;
      ble.sendChunk(bad);
      await flush();

      expect(ble.writeLastCollected).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', 1);
    });

    it('corrupt on the card is reported through the single-insert fallback too', async () => {
      db.insertCycleBatch.mockRejectedValueOnce(new Error('batch failed'));
      db.insertCycle.mockResolvedValue({
        inserted: 0,
        skippedCrcDowngrade: 0,
        skippedCycleNumbers: [],
        corruptOnCardNumbers: [1],
      });
      await manager.start(1, 1);
      const bad = buildSingleChunkCycle(1, false);
      bad[10] ^= 0xff;
      ble.sendChunk(bad);
      await flush();

      expect(ble.writeLastCollected).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', 1);
      const r1 = states[states.length - 1].cycleResults[0];
      expect(r1.corruptOnCard).toBe(true);
    });
  });

  describe('saved count', () => {
    it('counts only cycles the database stored', async () => {
      db.insertCycleBatch.mockRejectedValueOnce(new Error('FOREIGN KEY constraint failed'));
      db.insertCycle
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('FOREIGN KEY constraint failed'));
      await manager.start(1, 2);
      ble.sendChunk(buildSingleChunkCycle(1, true));
      ble.sendChunk(buildSingleChunkCycle(2, false));
      await flush();

      const last = states[states.length - 1];
      expect(last.status).toBe('complete');
      expect(last.completedCycles).toBe(2);
      expect(last.savedCycles).toBe(1);
      expect(last.cycleResults.filter(r => !r.stored).map(r => r.cycleNumber)).toEqual([2]);
    });
  });

  describe('pointer write failures', () => {
    it('a failed device write leaves the local pointer alone and flags the summary', async () => {
      ble.writeLastCollected = jest.fn().mockRejectedValue(new Error('GATT timeout'));
      await manager.start(1, 2);
      ble.sendChunk(buildSingleChunkCycle(1, true));
      ble.sendChunk(buildSingleChunkCycle(2, false));
      await flush();

      expect(db.updateLastCollected).not.toHaveBeenCalled();
      const last = states[states.length - 1];
      expect(last.status).toBe('complete');
      expect(last.pointerNotUpdated).toBe(true);
    });

    it('a failed guard read flags the summary too', async () => {
      ble.readLastCollected = jest.fn().mockResolvedValue(null);
      await manager.start(1, 1);
      ble.sendChunk(buildSingleChunkCycle(1, false));
      await flush();

      expect(states[states.length - 1].pointerNotUpdated).toBe(true);
    });

    it('a successful write updates the local pointer and raises no flag', async () => {
      await manager.start(1, 1);
      ble.sendChunk(buildSingleChunkCycle(1, false));
      await flush();

      expect(db.updateLastCollected).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', 1);
      expect(states[states.length - 1].pointerNotUpdated).toBeFalsy();
    });
  });

  describe('deployment geometry', () => {
    const burst = [
      {phase: 'burst', timestamp: 1000, co2Ppm: 400, tempC: 20, humidityPct: 50, pressureHpa: 1013, flags: 0, isValid: true, isBleGap: false},
      {phase: 'burst', timestamp: 1060, co2Ppm: 460, tempC: 20, humidityPct: 50, pressureHpa: 1013, flags: 0, isValid: true, isBleGap: false},
    ];
    const sqlParams = (match: string) =>
      db.sqlBatch.mock.calls.flatMap(c => (c[0] as [string, any[]][]).filter(([q]) => q.includes(match)).map(([, p]) => p));

    it('stores each cycle\'s deployment and geometry, CRC-invalid ones too, and computes flux with it', async () => {
      db.getSamplesTyped.mockResolvedValue(burst);
      const lookup = jest.fn(async (_mac: string, cs: ReadonlyArray<{cycleNumber: number}>) =>
        new Map(cs.map(c => [c.cycleNumber, {deploymentId: 7, volumeMl: 1000, areaCm2: 100}])));
      const mgr = new DataTransferManager(ble as any, db as any, 'AA:BB:CC:DD:EE:FF',
        (state: TransferState) => states.push({...state}), lookup);
      await mgr.start(1, 2);
      const bad = buildSingleChunkCycle(1, true);
      bad[10] ^= 0xff;
      ble.sendChunk(bad);
      ble.sendChunk(buildSingleChunkCycle(2, false));
      await flush();

      expect(lookup.mock.calls[0][1].map(c => c.cycleNumber)).toEqual([1, 2]);
      expect(sqlParams('SET deployment_id').map(p => [p[0], p[1], p[2], p[5]])).toEqual([
        [7, 1000, 100, 1], [7, 1000, 100, 2],
      ]);
      const flux = sqlParams('SET flux_umol');
      expect(flux.map(p => p[3])).toEqual([2]);
      expect(Number.isFinite(flux[0][0])).toBe(true);
      expect(states[states.length - 1].geometryNotSet).toBeFalsy();
    });

    it('leaves flux blank and flags the summary when the deployment has no geometry', async () => {
      db.getSamplesTyped.mockResolvedValue(burst);
      const lookup = async (_mac: string, cs: ReadonlyArray<{cycleNumber: number}>) =>
        new Map(cs.map(c => [c.cycleNumber, {deploymentId: 3, volumeMl: null, areaCm2: null}]));
      const mgr = new DataTransferManager(ble as any, db as any, 'AA:BB:CC:DD:EE:FF',
        (state: TransferState) => states.push({...state}), lookup);
      await mgr.start(1, 1);
      ble.sendChunk(buildSingleChunkCycle(1, false));
      await flush();

      const flux = sqlParams('SET flux_umol');
      expect(flux[0][0]).toBeNull();
      expect(states[states.length - 1].geometryNotSet).toBe(true);
    });
  });

  describe('data file identity (0x002A)', () => {
    const refusedBeforeRequest = () => {
      const last = states[states.length - 1];
      expect(last.status).toBe('error');
      expect(ble.subscribeCycleData).not.toHaveBeenCalled();
      expect(ble.requestCycleRange).not.toHaveBeenCalled();
      expect(db.insertCycleBatch).not.toHaveBeenCalled();
      expect(ble.writeLastCollected).not.toHaveBeenCalled();
      return last;
    };

    it('refuses a current file which needs conversion before requesting anything', async () => {
      ble.readDataFiles.mockResolvedValue(list(entry({
        fileVersion: 2, validFlags: 0, writerAddr: null, createdTimestamp: null,
        createdRtcSet: null, cycleCount: null, downloadable: false,
      })));
      await manager.start(1, 5);
      await flush();
      expect(refusedBeforeRequest().errorMessage).toBe(NEEDS_CONVERSION_MESSAGE);
    });

    it('refuses when the card holds no current file', async () => {
      ble.readDataFiles.mockResolvedValue(list());
      await manager.start(1, 5);
      await flush();
      expect(refusedBeforeRequest().errorMessage).toBe(NO_DATA_FILE_MESSAGE);
    });

    it('shows the card-swap message when the list or identity read answers ATT 0x81', async () => {
      ble.readDataFiles.mockResolvedValueOnce({kind: 'card-swap'});
      await manager.start(1, 5);
      await flush();
      expect(refusedBeforeRequest().errorMessage).toBe(CARD_SWAP_MESSAGE);

      ble.readDataFileIdentity.mockResolvedValueOnce({kind: 'card-swap'});
      const m2 = new DataTransferManager(ble as any, db as any, MAC, s2 => states.push({...s2}));
      await m2.start(1, 5);
      await flush();
      expect(states[states.length - 1].errorMessage).toBe(CARD_SWAP_MESSAGE);
    });

    it('refuses on a failed list read, and on a failed identity read for an own file', async () => {
      ble.readDataFiles.mockResolvedValueOnce({kind: 'failed'});
      await manager.start(1, 5);
      await flush();
      expect(refusedBeforeRequest().errorMessage).toBe(FILE_LIST_FAILED_MESSAGE);

      ble.readDataFileIdentity.mockResolvedValueOnce({kind: 'failed'});
      const m2 = new DataTransferManager(ble as any, db as any, MAC, s2 => states.push({...s2}));
      await m2.start(1, 5);
      await flush();
      expect(states[states.length - 1].errorMessage).toMatch(/^Could not read the unit's identity/);
    });

    it('asks for a firmware update when 0x002C is missing or the 9-byte request is refused with ATT 0x0D', async () => {
      ble.readDataFiles.mockResolvedValueOnce({kind: 'missing'});
      await manager.start(1, 5);
      await flush();
      expect(refusedBeforeRequest().errorMessage).toBe(UPDATE_FIRMWARE_MESSAGE);

      ble.requestCycleRange.mockRejectedValueOnce(new Error('Error writing 464c5558-0008 status=13'));
      const m2 = new DataTransferManager(ble as any, db as any, MAC, s2 => states.push({...s2}));
      await m2.start(1, 5);
      await flush();
      expect(states[states.length - 1].errorMessage).toBe(UPDATE_FIRMWARE_MESSAGE);
    });

    it('stops when the current file in 0x002A is not the one in the list', async () => {
      ble.readDataFileIdentity.mockResolvedValue({kind: 'ok', identity: identity({createdTimestamp: 1796009999})});
      await manager.start(1, 5);
      await flush();
      expect(refusedBeforeRequest().errorMessage).toMatch(/data file changed/);
    });

    it('exposes the file it downloads from', async () => {
      await manager.start(1, 1);
      expect(manager.getFile()).toMatchObject({writerAddr: MAC, createdTimestamp: 1796000000, createdRtcSet: true});
    });

    it('a cycle the DB kept over a corrupt re-download lets the pointer advance', async () => {
      db.insertCycleBatch.mockResolvedValue({
        inserted: 0, skippedCrcDowngrade: 1, skippedCycleNumbers: [5], corruptOnCardNumbers: [],
      });
      await manager.start(5, 5);
      const bad = buildSingleChunkCycle(5, false);
      bad[10] ^= 0xff;
      ble.sendChunk(bad);
      await flush();

      expect(ble.writeLastCollected).toHaveBeenCalledWith(MAC, 5);
    });

    it('stops a resume when the unit now serves another file', async () => {
      await manager.start(10, 12);
      ble.sendChunk(buildSingleChunkCycle(10, true));
      await drain();

      ble.readDataFiles.mockResolvedValue(list(entry({createdTimestamp: 1796009999})));
      expect(manager.resume()).toBe(true);
      await drain();

      const last = states[states.length - 1];
      expect(last.status).toBe('error');
      expect(last.errorMessage).toMatch(/data file changed during the download/);
      expect(ble.requestCycleRange).toHaveBeenCalledTimes(1);
    });

    it('still falls back to single inserts on any other batch error', async () => {
      db.insertCycleBatch.mockRejectedValueOnce(new Error('disk I/O error'));
      await manager.start(1, 1);
      ble.sendChunk(buildSingleChunkCycle(1, false));
      await flush();

      expect(db.insertCycle).toHaveBeenCalledTimes(1);
      expect(db.insertCycle.mock.calls[0][1]).toMatchObject({writerAddr: MAC});
    });

    it('a cycle request refused with ATT 0x81 shows the card-swap message', async () => {
      ble.requestCycleRange.mockRejectedValueOnce(new Error('Error writing 464c5558-0008 status=129'));
      await manager.start(1, 1);
      await flush();

      const last = states[states.length - 1];
      expect(last.status).toBe('error');
      expect(last.errorMessage).toBe(CARD_SWAP_MESSAGE);
    });
  });

  describe('multi-file download (0x002C, header v2)', () => {
    const OTHER = 'E2:BC:00:00:00:01';
    const lostOwn = entry({index: 2, kind: FileKind.Lost, number: 3, createdTimestamp: 1795000000, cycleCount: null, validFlags: 0x0b});
    const frgn = entry({index: 3, kind: FileKind.Foreign, number: 0, writerAddr: OTHER, createdTimestamp: 1794000000, cycleCount: 40});
    const geometry = jest.fn(async () => new Map([[1, {deploymentId: 7, volumeMl: 5000, areaCm2: 314}]]));
    const make = () => new DataTransferManager(ble as any, db as any, MAC, st => states.push({...st}), geometry);

    beforeEach(() => {
      geometry.mockClear();
      ble.readDataFiles.mockResolvedValue(list(entry(), lostOwn, frgn));
    });

    it('requests a file by its identity, using its list index, to the end when its count is unknown', async () => {
      const m = make();
      await m.start(1, 0xffffffff, {kind: 'file', key: {writerAddr: MAC, createdTimestamp: 1795000000}});
      expect(ble.requestCycleRange).toHaveBeenCalledWith(MAC, 2, 1, 0xffffffff);
      expect(states[states.length - 1].totalCycles).toBe(0);
      ble.sendChunk(buildSingleChunkCycle(1, false, 2));
      await flush();
      expect(db.insertCycleBatch.mock.calls[0][0]).toBe(MAC);
      expect(db.insertCycleBatch.mock.calls[0][1]).toMatchObject({writerAddr: MAC, createdTimestamp: 1795000000});
      // An own file other than the current one: deployment yes, pointer no.
      expect(geometry).toHaveBeenCalled();
      expect(ble.writeLastCollected).not.toHaveBeenCalled();
      expect(states[states.length - 1].status).toBe('complete');
    });

    it('stores another unit\'s cycles under the writer, with no deployment and no pointer write', async () => {
      const m = make();
      await m.start(1, 40, {kind: 'file', key: {writerAddr: OTHER, createdTimestamp: 1794000000}});
      expect(ble.readDataFileIdentity).not.toHaveBeenCalled();
      ble.sendChunk(buildSingleChunkCycle(1, false, 3));
      await flush();
      expect(db.ensureWriterDevice).toHaveBeenCalledWith(OTHER);
      expect(db.insertCycleBatch.mock.calls[0][0]).toBe(OTHER);
      expect(db.insertCycleBatch.mock.calls[0][1]).toMatchObject({writerAddr: OTHER, settingsHash: null, deviceIdHash: null});
      expect(geometry).not.toHaveBeenCalled();
      expect(ble.writeLastCollected).not.toHaveBeenCalled();
      const last = states[states.length - 1];
      expect(last.foreignWriter).toBe(OTHER);
      expect(last.geometryNotSet).toBeUndefined();
    });

    it('clamps the range to a known count', async () => {
      const m = make();
      await m.start(10, 0xffffffff, {kind: 'file', key: {writerAddr: OTHER, createdTimestamp: 1794000000}});
      const last = states[states.length - 1];
      expect(last.endCycle).toBe(40);
      expect(last.totalCycles).toBe(31);
    });

    it('refuses a file which is no longer listed, or not downloadable', async () => {
      const m = make();
      await m.start(1, 5, {kind: 'file', key: {writerAddr: OTHER, createdTimestamp: 1}});
      await flush();
      expect(states[states.length - 1].errorMessage).toBe(FILE_GONE_MESSAGE);

      ble.readDataFiles.mockResolvedValue(list(entry({...frgn, fileVersion: 2, validFlags: 0x01, downloadable: false})));
      const m2 = make();
      await m2.start(1, 5, {kind: 'file', key: {writerAddr: OTHER, createdTimestamp: 1794000000}});
      await flush();
      expect(states[states.length - 1].errorMessage).toMatch(/needs conversion before it can be downloaded\. Nothing was downloaded\.$/);
      expect(ble.requestCycleRange).not.toHaveBeenCalled();
    });

    it('serves a foreign current file left by a failed rename under its writer', async () => {
      ble.readDataFiles.mockResolvedValue(list(entry({writerAddr: OTHER, cycleCount: null, validFlags: 0x0b})));
      const m = make();
      await m.start(1, 0xffffffff);
      expect(ble.requestCycleRange).toHaveBeenCalledWith(MAC, 0, 1, 0xffffffff);
      ble.sendChunk(buildSingleChunkCycle(1, false));
      await flush();
      expect(db.insertCycleBatch.mock.calls[0][0]).toBe(OTHER);
      expect(ble.writeLastCollected).not.toHaveBeenCalled();
    });

    it('ends on the end marker without waiting for the chunk timeout', async () => {
      const m = make();
      await m.start(5, 0xffffffff, {kind: 'file', key: {writerAddr: OTHER, createdTimestamp: 1794000000}});
      ble.sendChunk(header(0x00, 3, 0, 0, 0));
      await drain();
      const last = states[states.length - 1];
      expect(last.status).toBe('complete');
      expect(last.savedCycles).toBe(0);
    });

    it('takes a keep-alive as activity, filing nothing', async () => {
      const m = make();
      await m.start(1, 0xffffffff, {kind: 'file', key: {writerAddr: OTHER, createdTimestamp: 1794000000}});
      jest.advanceTimersByTime(25000);
      ble.sendChunk(header(0x04, 3, 0, 0, 0));
      jest.advanceTimersByTime(25000);
      await Promise.resolve();
      expect(states[states.length - 1].status).toBe('downloading');
      expect(db.insertCycleBatch).not.toHaveBeenCalled();
      ble.sendChunk(buildSingleChunkCycle(1, false, 3));
      await flush();
      expect(states[states.length - 1].status).toBe('complete');
    });

    it('drops and counts a chunk for another file', async () => {
      const m = make();
      await m.start(1, 1);
      ble.sendChunk(buildSingleChunkCycle(1, false, 5));
      await drain();
      expect(states[states.length - 1].wrongIndexChunks).toBe(1);
      expect(db.insertCycleBatch).not.toHaveBeenCalled();
    });

    it('a resume finds the file by identity and uses its current index', async () => {
      const m = make();
      await m.start(1, 40, {kind: 'file', key: {writerAddr: OTHER, createdTimestamp: 1794000000}});
      ble.sendChunk(buildSingleChunkCycle(1, true, 3));
      await drain();
      ble.readDataFiles.mockResolvedValue(list(entry(), {...frgn, index: 1}));
      expect(m.resume()).toBe(true);
      await drain();
      expect(ble.requestCycleRange).toHaveBeenLastCalledWith(MAC, 1, 2, 40);
      ble.sendChunk(buildSingleChunkCycle(2, false, 1));
      await flush();
      expect(states[states.length - 1].status).toBe('complete');
    });
  });

  describe('savePartial with an in-flight flush', () => {
    it('waits for the in-flight flush before the flux pass and pointer write', async () => {
      let resolveInsert!: () => void;
      db.insertCycleBatch.mockImplementation(
        () => new Promise<void>(res => {
          resolveInsert = res;
        }),
      );
      await manager.start(10, 12);
      ble.sendChunk(buildSingleChunkCycle(10, true));
      // Let the scheduled flush start and block on the pending insert.
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      const partialDone = manager.savePartial();
      await Promise.resolve();
      await Promise.resolve();
      // The insert is still pending — the pointer must not have advanced yet.
      expect(ble.writeLastCollected).not.toHaveBeenCalled();

      resolveInsert();
      await partialDone;

      // The cycle stored by the in-flight flush counts toward the pointer.
      expect(ble.writeLastCollected).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', 10);
      expect(states[states.length - 1].status).toBe('cancelled');
    });

    it('does not run the finalize tail twice when the awaited flush already completed the transfer', async () => {
      let resolveInsert!: () => void;
      db.insertCycleBatch.mockImplementation(
        () => new Promise<void>(res => {
          resolveInsert = res;
        }),
      );
      await manager.start(10, 10);
      // Final chunk of the range — the in-flight flush will finalize 'complete'.
      ble.sendChunk(buildSingleChunkCycle(10, false));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      const partialDone = manager.savePartial();
      resolveInsert();
      await partialDone;
      await flush();

      const terminalStates = states.filter(
        s => s.status === 'complete' || s.status === 'error' || s.status === 'cancelled',
      );
      expect(terminalStates).toHaveLength(1);
      expect(terminalStates[0].status).toBe('complete');
      expect(ble.writeLastCollected).toHaveBeenCalledTimes(1);
    });
  });

  describe('isAnyActive', () => {
    // Same construction as the top-level beforeEach (makeMockBle/makeMockDb
    // are the file's existing helpers; fake timers are already on).
    const make = () =>
      new DataTransferManager(
        makeMockBle() as any,
        makeMockDb() as any,
        'AA:BB:CC:DD:EE:FF',
        () => {},
      );

    it('is true between start() and cancel()', async () => {
      const m = make();
      expect(DataTransferManager.isAnyActive()).toBe(false);
      await m.start(1, 1);
      expect(DataTransferManager.isAnyActive()).toBe(true);
      m.cancel();
      expect(DataTransferManager.isAnyActive()).toBe(false);
    });

    it('drops to false on savePartial and on chunk timeout', async () => {
      const a = make();
      await a.start(1, 1);
      await a.savePartial();
      expect(DataTransferManager.isAnyActive()).toBe(false);
      const b = make();
      await b.start(1, 1);
      jest.advanceTimersByTime(30000 + 1);
      // handleTimeout awaits runFlush() then finalizeTransfer() before
      // finalize() runs — a single microtask tick isn't enough to observe
      // the drop; use the file's own flush() helper (used by the existing
      // "chunk timeout triggers error after 30s" test above) instead of a
      // bare `await Promise.resolve()`.
      await flush();
      expect(DataTransferManager.isAnyActive()).toBe(false);
    });
  });
});
