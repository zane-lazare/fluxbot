import {
  NewFileState,
  RECHECK_WAIT_MS,
  checkNewDataFile,
  hasNewDataFile,
  newDataFileMessage,
  startNewDataFile,
} from '../newDataFile';
import {FileKind} from '../fileList';

const MAC = 'E2:BC:12:34:56:78';
const OLD = {writerAddr: MAC, createdTimestamp: 1000};

const identity = (createdTimestamp: number | null, over = {}) => ({
  kind: 'ok',
  identity: {fileVersion: 3, writerAddr: MAC, createdTimestamp, ...over},
});
const entry = (kind: number, number: number, createdTimestamp: number) => ({
  index: kind === FileKind.Current ? 0 : 1, kind, number, writerAddr: MAC, createdTimestamp,
});

let ble: any;
let db: any;

beforeEach(() => {
  ble = {
    connectedMac: MAC,
    readCycleCount: jest.fn().mockResolvedValue(20),
    readLastCollected: jest.fn().mockResolvedValue(8),
    readDataFileIdentity: jest.fn().mockResolvedValue(identity(1000)),
    readDataFiles: jest.fn().mockResolvedValue({
      kind: 'ok',
      list: {
        truncated: false,
        entries: [entry(FileKind.Current, 0, 2000), entry(FileKind.Archive, 3, 1000)],
      },
    }),
    refreshFileState: jest.fn().mockResolvedValue(undefined),
    writeNewDataFile: jest.fn().mockResolvedValue(undefined),
  };
  db = {
    countValidCyclesInFile: jest.fn().mockResolvedValue(5),
    resetDeviceCounters: jest.fn().mockResolvedValue(undefined),
  };
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('hasNewDataFile', () => {
  it.each([
    ['0.23.0', true], ['0.23.0+0', true], ['0.24.1', true], ['1.0.0', true],
    ['0.22.9', false], ['?', false], [undefined, false],
  ])('%s: %s', (version, want) => {
    expect(hasNewDataFile(version)).toBe(want);
  });
});

describe('checkNewDataFile', () => {
  it('reads the file, the pending cycles and what this phone holds', async () => {
    expect(await checkNewDataFile(ble, db, MAC)).toEqual({
      kind: 'ready',
      state: {key: OLD, cycleCount: 20, pendingCycles: 12, heldCycles: 5},
    });
    expect(db.countValidCyclesInFile).toHaveBeenCalledWith(OLD, 20);
  });

  it('keeps unread counters unknown', async () => {
    ble.readCycleCount.mockResolvedValue(null);
    expect(await checkNewDataFile(ble, db, MAC)).toMatchObject({
      kind: 'ready', state: {cycleCount: null, pendingCycles: null, heldCycles: null},
    });
  });

  it('an empty file with the pointer left above 0 may still be reset', async () => {
    ble.readCycleCount.mockResolvedValue(0);
    expect(await checkNewDataFile(ble, db, MAC)).toMatchObject({
      kind: 'ready', state: {cycleCount: 0, pendingCycles: 0},
    });
  });

  it.each([
    ['a card swap', {kind: 'card-swap'}, /SD card was changed/],
    ['a failed read', {kind: 'failed'}, /Could not read/],
    ['no data file', identity(null, {fileVersion: 0, writerAddr: null}), /no data file/],
    ['an unconverted file', identity(null, {fileVersion: 2, writerAddr: null}), /needs conversion/],
    ['another unit\'s file', identity(1000, {writerAddr: 'AA:00:00:00:00:01'}), /another unit/],
  ])('refuses on %s', async (_name, read, message) => {
    ble.readDataFileIdentity.mockResolvedValue(read);
    expect(await checkNewDataFile(ble, db, MAC)).toEqual({
      kind: 'refused', message: expect.stringMatching(message),
    });
  });

  it('says so when the file is already empty', async () => {
    ble.readCycleCount.mockResolvedValue(0);
    ble.readLastCollected.mockResolvedValue(0);
    expect(await checkNewDataFile(ble, db, MAC)).toEqual({
      kind: 'refused', message: expect.stringMatching(/already empty/),
    });
  });
});

describe('newDataFileMessage', () => {
  const state = (over: Partial<NewFileState>): NewFileState => ({
    key: OLD, cycleCount: 20, pendingCycles: 0, heldCycles: 20, ...over,
  });
  it.each([
    [state({pendingCycles: 1}), /1 cycle has not been downloaded/],
    [state({pendingCycles: 3}), /3 cycles have not been downloaded/],
    [state({pendingCycles: null}), /could not be read/],
    [state({heldCycles: 0}), /This phone holds 0 of the file's 20 cycles/],
  ])('%#', (s, want) => {
    expect(newDataFileMessage(s)).toMatch(want);
  });
  it('says what happens to a cycle in progress', () => {
    expect(newDataFileMessage(state({}))).toMatch(/in progress is saved as incomplete in the archived file/);
  });
  it('leaves out what is unknown or zero', () => {
    const text = newDataFileMessage(state({heldCycles: null}));
    expect(text).not.toMatch(/downloaded\.|This phone/);
  });
});

describe('startNewDataFile', () => {
  it('after a success re-reads the unit, resets the local counters and names the archive', async () => {
    expect(await startNewDataFile(ble, db, MAC, OLD)).toEqual({
      kind: 'started', archive: 'ARCH0003.DAT',
    });
    expect(ble.refreshFileState).toHaveBeenCalledWith(MAC);
    expect(db.resetDeviceCounters).toHaveBeenCalledWith(MAC);
  });

  it('a success on an empty file names no archive: the file is the same one', async () => {
    ble.readDataFiles.mockResolvedValue({
      kind: 'ok', list: {truncated: false, entries: [entry(FileKind.Current, 0, 1000)]},
    });
    expect(await startNewDataFile(ble, db, MAC, OLD)).toEqual({kind: 'started', archive: null});
  });

  it('stays a success when the reads after it fail', async () => {
    ble.readDataFiles.mockResolvedValue({kind: 'failed'});
    db.resetDeviceCounters.mockRejectedValue(new Error('db'));
    expect(await startNewDataFile(ble, db, MAC, OLD)).toEqual({kind: 'started', archive: null});
  });

  it.each([
    [254, /busy/],
    [129, /SD card was changed/],
    [17, /16 data files/],
    [3, /default settings/],
    [5, /refused the command/],
    [13, /refused the command/],
    [19, /refused the command/],
  ])('status %i: refused, nothing changed and nothing re-read', async (status, message) => {
    ble.writeNewDataFile.mockRejectedValue(
      new Error(`Error writing 464c5558-002e-1000-8000-00805f9b34fb status=${status}`),
    );
    expect(await startNewDataFile(ble, db, MAC, OLD)).toEqual({
      kind: 'refused', message: expect.stringMatching(message),
    });
    expect(ble.readDataFileIdentity).not.toHaveBeenCalled();
    expect(db.resetDeviceCounters).not.toHaveBeenCalled();
  });

  describe.each([
    ['0x0E', 'Error writing 464c5558-002e status=14'],
    ['a timeout', 'BLE write 464c5558-002e timeout after 15000ms'],
  ])('no clear answer (%s)', (_name, error) => {
    beforeEach(() => {
      jest.useFakeTimers({advanceTimers: false});
      ble.writeNewDataFile.mockRejectedValue(new Error(error));
    });

    it('a changed created time means the new file exists', async () => {
      ble.readDataFileIdentity.mockResolvedValue(identity(2000));
      expect(await startNewDataFile(ble, db, MAC, OLD)).toEqual({
        kind: 'started', archive: 'ARCH0003.DAT',
      });
    });

    it('looks once more after 10 s', async () => {
      ble.readDataFileIdentity
        .mockResolvedValueOnce(identity(null, {fileVersion: 0, writerAddr: null}))
        .mockResolvedValueOnce(identity(2000));
      const p = startNewDataFile(ble, db, MAC, OLD);
      await jest.advanceTimersByTimeAsync(RECHECK_WAIT_MS - 1);
      expect(ble.readDataFileIdentity).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(await p).toMatchObject({kind: 'started'});
    });

    it('is unconfirmed when the old file stays, and never writes again', async () => {
      const p = startNewDataFile(ble, db, MAC, OLD);
      await jest.advanceTimersByTimeAsync(RECHECK_WAIT_MS);
      expect(await p).toEqual({kind: 'unconfirmed'});
      expect(ble.readDataFileIdentity).toHaveBeenCalledTimes(2);
      expect(ble.writeNewDataFile).toHaveBeenCalledTimes(1);
      expect(ble.refreshFileState).toHaveBeenCalled();
      expect(db.resetDeviceCounters).not.toHaveBeenCalled();
    });
  });

  it('is unconfirmed when the link is lost', async () => {
    jest.useFakeTimers({advanceTimers: false});
    ble.writeNewDataFile.mockRejectedValue(new Error('Device disconnected'));
    ble.readDataFileIdentity.mockResolvedValue({kind: 'failed'});
    ble.connectedMac = null;
    const p = startNewDataFile(ble, db, MAC, OLD);
    await jest.advanceTimersByTimeAsync(RECHECK_WAIT_MS);
    expect(await p).toEqual({kind: 'unconfirmed'});
  });
});
