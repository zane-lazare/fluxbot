import React from 'react';
import {act, fireEvent} from '@testing-library/react-native';
import {DataDownloadScreen} from '../DataDownloadScreen';
import {renderWithTheme} from '../../test-utils/renderWithTheme';

jest.mock('../../specs/NativeKeepAwake', () => ({
  activate: jest.fn(),
  deactivate: jest.fn(),
}));

const mockReadCycleCount = jest.fn().mockResolvedValue(100);
const mockReadLastCollected = jest.fn().mockResolvedValue(50);
const okIdentity = {
  kind: 'ok',
  identity: {
    fileVersion: 3, validFlags: 0x03, writerAddr: 'AA:BB:CC:DD:EE:FF',
    createdTimestamp: 1796000000, createdRtcSet: true, deviceIdHash: 1,
    settingsHash: null, settingsSince: null, settingsSinceRtcSet: null, geometrySource: null,
  },
};
const mockReadIdentity = jest.fn().mockResolvedValue(okIdentity);
const OTHER = 'E2:BC:00:00:00:01';
const ownEntry = {
  index: 0, kind: 0, number: 0, fileVersion: 3, validFlags: 0x0f,
  writerAddr: 'AA:BB:CC:DD:EE:FF', createdTimestamp: 1796000000, createdRtcSet: true,
  cycleCount: 100, fileSize: 0, downloadable: true,
};
const lostEntry = {
  ...ownEntry, index: 1, kind: 1, number: 2, createdTimestamp: 1795000000,
  validFlags: 0x0b, cycleCount: null,
};
const frgnEntry = {
  ...ownEntry, index: 2, kind: 2, number: 0, writerAddr: OTHER, createdTimestamp: 1794000000, cycleCount: 40,
};
const v2Entry = {
  ...ownEntry, index: 3, kind: 3, number: 1, fileVersion: 2, validFlags: 0,
  writerAddr: null, createdTimestamp: null, createdRtcSet: null, cycleCount: null, downloadable: false,
};
const listOf = (...entries: any[]) => ({kind: 'ok', list: {truncated: false, entries}});
const mockReadDataFiles = jest.fn().mockResolvedValue(listOf(ownEntry));
const mockReadAlarm = jest.fn().mockResolvedValue(null);
const mockAckAlarm = jest.fn().mockResolvedValue(null);
const mockContiguous = jest.fn().mockResolvedValue(0);
const mockCountValid = jest.fn().mockResolvedValue(0);
const mockOnReconnectState = jest.fn().mockReturnValue({remove: jest.fn()});

// The connected snapshot the countdown reads its clock and schedule from.
const mockGetCachedDevice = jest.fn().mockReturnValue(null);

const mockManagerStart = jest.fn().mockResolvedValue(undefined);
const mockManagerCancel = jest.fn();
const mockManagerResume = jest.fn().mockReturnValue(true);
const mockManagerSavePartial = jest.fn().mockResolvedValue(undefined);
const mockManagerSetReconnectPending = jest.fn();
let capturedTransferCallback: ((s: any) => void) | null = null;

jest.mock('../../ble/DataTransferManager', () => ({
  DataTransferManager: jest.fn().mockImplementation(
    (_ble: any, _db: any, _mac: string, onStateChange: (s: any) => void) => {
      capturedTransferCallback = onStateChange;
      return {
        start: mockManagerStart,
        cancel: mockManagerCancel,
        resume: mockManagerResume,
        savePartial: mockManagerSavePartial,
        setReconnectPending: mockManagerSetReconnectPending,
      };
    },
  ),
}));

// One object for every getBLE() call, like the app's singleton: a fresh
// object per call re-runs every effect keyed on `ble` on each render, so the
// post-download refresh read the unit again after each of its own updates
// and kept running after the test ended. Built on the first call, since the
// factory runs before the top-level mock consts are set.
jest.mock('../../ble/instance', () => {
  let ble: Record<string, unknown> | null = null;
  return {
    getBLE: () =>
      (ble ??= {
        readCycleCount: mockReadCycleCount,
        readLastCollected: mockReadLastCollected,
        readDataFileIdentity: mockReadIdentity,
        readDataFiles: mockReadDataFiles,
        readAlarm: mockReadAlarm,
        ackAlarm: mockAckAlarm,
        subscribeCycleData: jest.fn().mockResolvedValue({remove: jest.fn()}),
        requestCycleRange: jest.fn().mockResolvedValue(undefined),
        writeLastCollected: jest.fn().mockResolvedValue(undefined),
        onReconnectState: mockOnReconnectState,
        getCachedDevice: mockGetCachedDevice,
      }),
  };
});

jest.mock('../../data/database', () => ({
  insertCycle: jest.fn().mockResolvedValue(undefined),
  updateLastCollected: jest.fn().mockResolvedValue(undefined),
  getDevice: jest.fn().mockResolvedValue({
    baseline_duration_min: 5,
    baseline_interval_sec: 30,
    burst_duration_min: 5,
    burst_interval_sec: 5,
  }),
  getDeviceChamberGeometry: jest.fn().mockResolvedValue({volumeMl: 0, areaCm2: 0}),
  contiguousCyclesInFile: (...args: unknown[]) => mockContiguous(...args),
  countValidCyclesInFile: (...args: unknown[]) => mockCountValid(...args),
}));

jest.mock('../../data/deployments', () => ({
  getOpenDeployment: jest.fn().mockResolvedValue({volumeMl: 5000, areaCm2: 314}),
  geometryForCycles: jest.fn().mockResolvedValue(new Map()),
}));

jest.mock('../../data/settings', () => ({
  loadSettings: jest.fn().mockResolvedValue({
    chamberVolumeMlDefault: 1000,
    chamberAreaCm2Default: 100,
  }),
}));

const downloadingState = () => ({
  status: 'downloading' as const,
  startCycle: 51,
  endCycle: 100,
  currentCycle: 51,
  totalCycles: 50,
  completedCycles: 0,
  savedCycles: 0,
  receivedCycles: 0,
  bytesReceived: 0,
  cycleResults: [],
});

describe('DataDownloadScreen', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    capturedTransferCallback = null;
    mockReadDataFiles.mockResolvedValue(listOf(ownEntry));
    mockReadAlarm.mockResolvedValue(null);
    mockContiguous.mockResolvedValue(0);
    mockCountValid.mockResolvedValue(0);
    mockGetCachedDevice.mockReturnValue(null);
  });

  const props = {
    route: {params: {mac: 'AA:BB:CC:DD:EE:FF'}} as any,
    navigation: {navigate: jest.fn(), goBack: jest.fn()} as any,
  };

  // The mocked reads resolve in microtasks. Awaiting real macrotasks inside
  // act() lets them all resolve while act() holds React's work queue, so the
  // renders and effects they cause (the load, then the range prefill) are
  // flushed by act() itself. Left to React's scheduler, they land after an
  // unpredictable number of waitFor rounds: under the hooks' WSL Jest the
  // prefill had not landed after findByText's 20 rounds, and a press on the
  // still-disabled Download button was dropped.
  const realTick = () => new Promise<void>(r => jest.requireActual('timers').setImmediate(r));
  const settle = () =>
    act(async () => {
      await realTick();
      await realTick();
    });

  const renderSettled = async () => {
    const utils = renderWithTheme(<DataDownloadScreen {...props} />);
    await settle();
    return utils;
  };

  // Loaded and prefilled: the label renders only with a valid range.
  const renderReady = async (label = 'Download 50 cycles') => {
    const utils = await renderSettled();
    expect(utils.getByText(label)).toBeTruthy();
    expect(utils.getByTestId('download-button').props.accessibilityState?.disabled).toBe(false);
    return utils;
  };

  // The range prefill for a file other than the unit's current one awaits a
  // database read.
  const chooseFile = async (utils: {getByTestId: (id: string) => any}, index: number) => {
    fireEvent.press(utils.getByTestId(`download-file-${index}`));
    await settle();
  };

  // handleDownload builds the manager before its first await, so a press
  // which reached it has started the transfer by the time act() returns.
  const pressDownload = async (utils: {getByTestId: (id: string) => any}) => {
    await act(async () => {
      fireEvent.press(utils.getByTestId('download-button'));
    });
    expect(mockManagerStart).toHaveBeenCalledTimes(1);
    expect(capturedTransferCallback).not.toBeNull();
  };

  // A complete state makes the screen re-read the unit (and settle the
  // data-loss alarm after a set-aside file).
  const complete = async (state: any) => {
    act(() => {
      capturedTransferCallback!({...downloadingState(), ...state, status: 'complete'});
    });
    await settle();
    expect(mockReadDataFiles).toHaveBeenCalledTimes(2);
  };

  it('reads device state on mount', async () => {
    await renderReady();
    expect(mockReadCycleCount).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF');
  });

  it('shows Download button after loading', async () => {
    const {getByTestId} = await renderSettled();
    expect(getByTestId('download-button')).toBeTruthy();
  });

  it('renders pending count (summary card may dual-render the value)', async () => {
    // Pending = 100 - 50 = 50. The summary card renders 50 (Collected + Pending);
    // the form pre-fills end="100", start="51". Use getAllByText so incidental
    // dual-rendering doesn't ambiguate the assertion (cyclechart/devicedetail lesson).
    const {getAllByText} = await renderSettled();
    expect(getAllByText('50').length).toBeGreaterThan(0);
  });

  it('shows a failed state with disabled form when the device reads return null', async () => {
    // Both initial reads fail once; the retry falls through to the defaults.
    mockReadCycleCount.mockResolvedValueOnce(null);
    mockReadLastCollected.mockResolvedValueOnce(null);

    const {getByTestId, getAllByText, queryByTestId, queryByText, queryByPlaceholderText} =
      await renderSettled();

    expect(getByTestId('download-read-failed')).toBeTruthy();
    // Range inputs and Download CTA are not offered while the counts are unknown.
    expect(queryByPlaceholderText('Start')).toBeNull();
    expect(queryByPlaceholderText('End')).toBeNull();
    expect(queryByTestId('download-button')).toBeNull();
    // Summary stats render explicit unknowns, never zeros.
    expect(getAllByText('—').length).toBe(3);
    expect(queryByText('0')).toBeNull();

    // Retry re-reads; the defaults (100/50) then populate the form.
    fireEvent.press(getByTestId('download-read-failed-retry'));
    await settle();
    expect(getByTestId('download-button')).toBeTruthy();
  });

  it('wires the reconnect-state observer on mount', async () => {
    let reconnectCallback: ((s: any) => void) | null = null;
    mockOnReconnectState.mockImplementation((cb: any) => {
      reconnectCallback = cb;
      return {remove: jest.fn()};
    });

    await renderReady();
    expect(typeof reconnectCallback).toBe('function');
  });

  it('a reconnect success arriving after cancel does not restart the download', async () => {
    let reconnectCallback: ((s: any) => void) | null = null;
    mockOnReconnectState.mockImplementation((cb: any) => {
      reconnectCallback = cb;
      return {remove: jest.fn()};
    });

    const utils = await renderReady();
    const {getByTestId} = utils;
    await pressDownload(utils);

    // Enter the downloading UI so the Cancel button renders.
    act(() => {
      capturedTransferCallback!(downloadingState());
    });

    fireEvent.press(getByTestId('cancel-button'));
    expect(mockManagerCancel).toHaveBeenCalled();

    // A late reconnect success must not resume the cancelled transfer.
    act(() => {
      reconnectCallback?.({status: 'connected'});
    });
    expect(mockManagerResume).not.toHaveBeenCalled();
  });

  it('holds the chunk timer while a reconnect runs and saves partially when it fails', async () => {
    let reconnectCallback: ((s: any) => void) | null = null;
    mockOnReconnectState.mockImplementation((cb: any) => {
      reconnectCallback = cb;
      return {remove: jest.fn()};
    });

    await pressDownload(await renderReady());
    act(() => {
      capturedTransferCallback!(downloadingState());
    });

    act(() => {
      reconnectCallback?.({status: 'reconnecting', attempt: 1, maxAttempts: 3});
    });
    expect(mockManagerSetReconnectPending).toHaveBeenLastCalledWith(true);

    act(() => {
      reconnectCallback?.({status: 'failed', reason: 'Max attempts reached'});
    });
    expect(mockManagerSavePartial).toHaveBeenCalled();

    // An abandoned loop releases the hold, so the chunk timer runs again.
    act(() => {
      reconnectCallback?.({status: 'idle'});
    });
    expect(mockManagerSetReconnectPending).toHaveBeenLastCalledWith(false);
  });

  describe('data files (0x002C)', () => {
    it('lists the files, chooses the current one, and says why the others cannot be downloaded', async () => {
      mockReadDataFiles.mockResolvedValue(listOf(ownEntry, lostEntry, frgnEntry, v2Entry));
      const utils = await renderReady();
      const {getByText} = utils;
      expect(getByText('fluxbot.dat')).toBeTruthy();
      expect(getByText('LOST0002.DAT')).toBeTruthy();
      expect(getByText(/written by E2:BC:00:00:00:01/)).toBeTruthy();
      expect(getByText(/count not known/)).toBeTruthy();
      expect(getByText(/before conversion/)).toBeTruthy();
      expect(getByText(/Cycle range · fluxbot\.dat/i)).toBeTruthy();
      await pressDownload(utils);
      expect(mockManagerStart).toHaveBeenCalledWith(51, 100, {kind: 'current'});
    });

    it('a file is chosen before its range: another unit\'s file starts after the cycles already held', async () => {
      mockReadDataFiles.mockResolvedValue(listOf(ownEntry, frgnEntry));
      mockContiguous.mockResolvedValue(10);
      const utils = await renderSettled();
      const {getByTestId, getByText, getByDisplayValue} = utils;
      await chooseFile(utils, 2);
      expect(getByDisplayValue('11')).toBeTruthy();
      expect(getByDisplayValue('40')).toBeTruthy();
      expect(getByText(/Cycles 1–10 already held/)).toBeTruthy();
      await act(async () => {
        fireEvent.press(getByTestId('download-button'));
      });
      expect(mockManagerStart).toHaveBeenCalledWith(11, 40, {
        kind: 'file',
        key: {writerAddr: OTHER, createdTimestamp: 1794000000},
      });
    });

    it('downloads a file with an unknown count to the end when End is blank', async () => {
      mockReadDataFiles.mockResolvedValue(listOf(ownEntry, lostEntry));
      mockContiguous.mockResolvedValue(0);
      const utils = await renderSettled();
      const {getByTestId, getByText} = utils;
      await chooseFile(utils, 1);
      expect(getByText('Download from cycle 1 to the end')).toBeTruthy();
      await act(async () => {
        fireEvent.press(getByTestId('download-button'));
      });
      expect(mockManagerStart).toHaveBeenCalledWith(1, 0xffffffff, {
        kind: 'file',
        key: {writerAddr: 'AA:BB:CC:DD:EE:FF', createdTimestamp: 1795000000},
      });
    });

    it('offers no download when the current file needs conversion', async () => {
      mockReadDataFiles.mockResolvedValue(listOf({...v2Entry, index: 0, kind: 0}));
      const {getByText, queryByTestId, getByTestId} = await renderSettled();
      expect(getByText(/needs conversion before it can be downloaded/)).toBeTruthy();
      expect(getByTestId('download-identity-notice')).toBeTruthy();
      expect(queryByTestId('download-button')).toBeNull();
    });

    it('shows why the list could not be read', async () => {
      mockReadDataFiles.mockResolvedValue({kind: 'missing'});
      const {getByText, queryByTestId} = await renderSettled();
      expect(getByText(/Update the unit's firmware/)).toBeTruthy();
      expect(queryByTestId('download-button')).toBeNull();
    });

    it('acknowledges the data-loss alarm after a set-aside file is held whole', async () => {
      const counted = {...lostEntry, validFlags: 0x0f, cycleCount: 30};
      mockReadDataFiles.mockResolvedValue(listOf(ownEntry, counted));
      mockReadAlarm.mockResolvedValue({flags: 0x02, lostCycles: 0, firstTs: 0});
      mockCountValid.mockResolvedValue(30);
      const utils = await renderSettled();
      await chooseFile(utils, 1);
      expect(utils.getByText('Download 30 cycles')).toBeTruthy();
      await pressDownload(utils);
      await complete({cycleResults: []});
      expect(utils.getByTestId('download-alarm-note')).toBeTruthy();
      expect(mockAckAlarm).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF');
    });

    it('keeps the alarm while a set-aside file is not held whole', async () => {
      const counted = {...lostEntry, validFlags: 0x0f, cycleCount: 30};
      mockReadDataFiles.mockResolvedValue(listOf(ownEntry, counted));
      mockReadAlarm.mockResolvedValue({flags: 0x02, lostCycles: 0, firstTs: 0});
      mockCountValid.mockResolvedValue(29);
      const utils = await renderSettled();
      await chooseFile(utils, 1);
      expect(utils.getByText('Download 30 cycles')).toBeTruthy();
      await pressDownload(utils);
      await complete({cycleResults: []});
      expect(utils.getByText(/alarm stays.*LOST0002\.DAT/)).toBeTruthy();
      expect(mockAckAlarm).not.toHaveBeenCalled();
    });
  });

  describe('cycle countdown', () => {
    // An hourly schedule whose next slot opens in `min` minutes on the unit's
    // clock (negative: opened that long ago), with 5 + 5 min cycles.
    const slotIn = (min: number) => {
      const phone = Math.floor(Date.now() / 1000);
      const device = Date.UTC(2026, 11, 2, 14, 0) / 1000 - min * 60;
      mockGetCachedDevice.mockReturnValue({
        deviceTime: device, clockDrift: phone - device,
        wakeIntervalMin: 60, cycleOffsetMin: 0, baselineDurationMin: 5, burstDurationMin: 5,
      });
    };
    const startDownload = async () => {
      const screen = await renderReady();
      await pressDownload(screen);
      act(() => capturedTransferCallback!(downloadingState()));
      return screen;
    };

    // Half-minute offsets keep the minute shown clear of a rounding edge.
    it('shows the line under the range', async () => {
      slotIn(11.5);
      const {getByTestId} = await renderSettled();
      expect(getByTestId('cycle-countdown').props.children).toBe('Next cycle in 12 min');
    });

    // The slot's lid closes at 14:05 on the unit's clock, shown in local time.
    const lidClose = new Date(Date.UTC(2026, 11, 2, 14, 5));
    const lidHhmm = [lidClose.getHours(), lidClose.getMinutes()]
      .map(n => String(n).padStart(2, '0'))
      .join(':');
    const note = `The lid closes at ${lidHhmm}; if the download is still running then, that cycle's flux is lost.`;

    it('starts as usual and keeps a note when lid close is under 7 min away', async () => {
      slotIn(1.5);
      const {getByTestId} = await startDownload();
      expect(getByTestId('download-cycle-note').props.children).toBe(note);
      // The note belongs to the start of the download, not to the clock.
      slotIn(40);
      act(() => capturedTransferCallback!({...downloadingState(), completedCycles: 5}));
      expect(getByTestId('download-cycle-note').props.children).toBe(note);
    });

    it('starts as usual with a note inside the baseline', async () => {
      slotIn(-3);
      const {getByTestId} = await startDownload();
      expect(getByTestId('download-cycle-note').props.children).toBe(note);
    });

    it('shows no note with lid close 8.5 min away', async () => {
      slotIn(3.5);
      const {queryByTestId} = await startDownload();
      expect(queryByTestId('download-cycle-note')).toBeNull();
    });

    it('shows no note in the burst, when this cycle is already missed', async () => {
      slotIn(-7);
      const {queryByTestId} = await startDownload();
      expect(queryByTestId('download-cycle-note')).toBeNull();
    });

    it('shows neither line nor note when the unit clock was not read', async () => {
      slotIn(3.5);
      mockGetCachedDevice.mockReturnValue({
        ...mockGetCachedDevice(), deviceTime: null, clockDrift: null,
      });
      const {queryByTestId} = await renderSettled();
      expect(queryByTestId('download-button')).toBeTruthy();
      expect(queryByTestId('cycle-countdown')).toBeNull();
      const {queryByTestId: q} = await startDownload();
      expect(q('download-cycle-note')).toBeNull();
    });
  });

  describe('completion summary', () => {
    const finish = async (state: any) => {
      const utils = await renderReady();
      await pressDownload(utils);
      await complete(state);
      return utils;
    };

    it('counts saved cycles only and lists what went wrong', async () => {
      const {getByText, getAllByTestId} = await finish({
        completedCycles: 3,
        savedCycles: 2,
        receivedCycles: 3,
        pointerNotUpdated: true,
        cycleResults: [
          {cycleNumber: 51, crcValid: true, sampleCount: 20, stored: true},
          {cycleNumber: 52, crcValid: false, sampleCount: 20, stored: true, corruptOnCard: true},
          {cycleNumber: 53, crcValid: true, sampleCount: 20, stored: false},
        ],
      });
      expect(getByText('2 cycles saved')).toBeTruthy();
      expect(getAllByTestId('download-warning').map(n => n.props.children)).toEqual([
        '1 cycle not saved',
        'Cycle 52 is corrupt on the card; kept as CRC invalid and skipped',
        'Device pointer not updated; the next sync will offer these cycles again',
      ]);
    });

    it('shows no warnings for a clean download', async () => {
      const {getByText, queryAllByTestId} = await finish({
        completedCycles: 1,
        savedCycles: 1,
        receivedCycles: 1,
        cycleResults: [{cycleNumber: 51, crcValid: true, sampleCount: 20, stored: true}],
      });
      expect(getByText('1 cycle saved')).toBeTruthy();
      expect(getByText(/all CRCs valid/)).toBeTruthy();
      expect(queryAllByTestId('download-warning')).toHaveLength(0);
    });
  });

  it('unmount cancels an in-flight transfer and detaches the reconnect handler', async () => {
    const removeFns: jest.Mock[] = [];
    mockOnReconnectState.mockImplementation((_cb: any) => {
      const remove = jest.fn();
      removeFns.push(remove);
      return {remove};
    });

    const utils = await renderReady();
    await pressDownload(utils);

    utils.unmount();

    // Back-out = cancel: the transfer stops; next sync resumes from last_collected.
    expect(mockManagerCancel).toHaveBeenCalled();
    // Every attached reconnect handler is detached.
    for (const remove of removeFns) {
      expect(remove).toHaveBeenCalled();
    }
  });
});
