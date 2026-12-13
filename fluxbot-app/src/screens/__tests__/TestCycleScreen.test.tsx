import React from 'react';
import {Alert} from 'react-native';
import {act, fireEvent, waitFor} from '@testing-library/react-native';
import {renderWithTheme as render} from '../../test-utils/renderWithTheme';
import {TestCycleScreen} from '../TestCycleScreen';
import * as database from '../../data/database';
import {isSessionHeld} from '../../ble/SessionLifecycle';

const mockSubscribeLiveSample = jest.fn().mockResolvedValue(undefined);
const mockUnsubscribeLiveSample = jest.fn().mockResolvedValue(undefined);
const mockTriggerTestCycle = jest.fn().mockResolvedValue(undefined);
const mockReadCycleCount = jest.fn();
// start() resolves at request-write without firing onStateChange; tests fire
// the captured onStateChange callback manually to simulate transfer completion.
const mockTransferStart = jest.fn().mockImplementation(async function (this: any) {
  return undefined;
});
const mockTransferCancel = jest.fn();

jest.mock('../../ble/instance', () => ({
  getBLE: () => ({
    subscribeLiveSample: mockSubscribeLiveSample,
    unsubscribeLiveSample: mockUnsubscribeLiveSample,
    triggerTestCycle: mockTriggerTestCycle,
    readCycleCount: mockReadCycleCount,
  }),
}));

let capturedStateCallback: ((s: any) => void) | null = null;

jest.mock('../../ble/DataTransferManager', () => ({
  DataTransferManager: jest.fn().mockImplementation(
    (_ble: any, _db: any, _mac: any, onStateChange: (s: any) => void) => {
      capturedStateCallback = onStateChange;
      return {
        start: mockTransferStart,
        cancel: mockTransferCancel,
        getFile: () => ({writerAddr: 'AA:BB:CC:DD:EE:FF', createdTimestamp: 1796000000}),
      };
    },
  ),
}));

jest.mock('../../data/database', () => ({
  getDevice: jest.fn().mockResolvedValue({device_id: 'TEST-DEV', site_id: 'S1'}),
  getDeviceChamberGeometry: jest.fn().mockResolvedValue({volumeMl: 5000, areaCm2: 314}),
  getCycleInFile: jest.fn().mockResolvedValue({status_flags: 0}),
}));

jest.mock('../../data/deployments', () => ({
  getOpenDeployment: jest.fn().mockResolvedValue({volumeMl: 5000, areaCm2: 314}),
  geometryForCycles: jest.fn().mockResolvedValue(new Map()),
}));

jest.mock('../../data/settings', () => ({
  loadSettings: jest.fn().mockResolvedValue({
    chamberVolumeMlDefault: 5000,
    chamberAreaCm2Default: 314,
  }),
}));

jest.mock('../../util/sleep', () => ({
  sleep: jest.fn().mockResolvedValue(undefined),
}));

// SampleChart pulls in victory-native + skia, which need a GPU surface.
// Stub it so the screen renders in jsdom.
jest.mock('../../components/SampleChart', () => {
  const LocalReact = require('react');
  const {View} = require('react-native');
  return {
    SampleChart: () => LocalReact.createElement(View, {testID: 'mock-sample-chart'}),
  };
});

describe('TestCycleScreen', () => {
  const props = {
    route: {params: {mac: 'AA:BB:CC:DD:EE:FF'}} as any,
    navigation: {navigate: jest.fn(), goBack: jest.fn()} as any,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockReadCycleCount.mockReset();
    mockReadCycleCount.mockResolvedValue(41);
    capturedStateCallback = null;
    // Restore the default sleep behavior — a test that parks sleeps to
    // control the poll loop must not leak that into later tests.
    const {sleep} = jest.requireMock('../../util/sleep');
    (sleep as jest.Mock).mockImplementation(() => Promise.resolve());
  });

  it('renders the idle pane with a Start button', async () => {
    const {getByTestId, getByText} = render(<TestCycleScreen {...props} />);
    await waitFor(() => {
      expect(getByTestId('start-test-cycle-button')).toBeTruthy();
    });
    expect(getByText('Run a compressed cycle')).toBeTruthy();
  });

  it('subscribes to live samples and triggers the cycle after the alert is confirmed', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation((_t, _m, btns: any) => {
      const startBtn = btns?.find((b: any) => b.text === 'Start');
      startBtn?.onPress?.();
    });

    const {getByTestId} = render(<TestCycleScreen {...props} />);
    await waitFor(() => expect(getByTestId('start-test-cycle-button')).toBeTruthy());

    await act(async () => {
      fireEvent.press(getByTestId('start-test-cycle-button'));
    });

    await waitFor(() => {
      expect(mockSubscribeLiveSample).toHaveBeenCalledWith(
        'AA:BB:CC:DD:EE:FF',
        expect.any(Function),
      );
      expect(mockTriggerTestCycle).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF');
    });

    alertSpy.mockRestore();
  });

  it('does not download (shows an error) when the cycle count never increments', async () => {
    // readCycleCount always returns the same value — simulates firmware never finishing the save.
    // The loop polls, then gives up instead of downloading the previous real cycle.
    mockReadCycleCount.mockResolvedValue(42);

    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation((_t, _m, btns: any) => {
      const startBtn = btns?.find((b: any) => b.text === 'Start');
      startBtn?.onPress?.();
    });

    let capturedCallback: ((s: any) => void) | null = null;
    mockSubscribeLiveSample.mockImplementation(async (_mac: string, cb: any) => {
      capturedCallback = cb;
    });

    const {getByTestId, getByText} = render(<TestCycleScreen {...props} />);
    await waitFor(() => expect(getByTestId('start-test-cycle-button')).toBeTruthy());

    await act(async () => {
      fireEvent.press(getByTestId('start-test-cycle-button'));
    });

    await waitFor(() => expect(mockSubscribeLiveSample).toHaveBeenCalled());
    expect(capturedCallback).not.toBeNull();

    // Inject the final burst sample to trigger the poll loop.
    await act(async () => {
      capturedCallback!({
        timestamp: 1700000000,
        co2Ppm: 500,
        tempC: 18,
        humidityPct: 50,
        pressureHpa: 1013,
        flags: 0,
        phase: 'burst',
        sampleIndex: 23,
        sampleTotal: 24,
      });
    });

    // Poll loop: 10 attempts × readCycleCount with sleep mocked to resolve immediately.
    await waitFor(
      () => {
        // 1 pre-trigger + 1 immediate + 10 retries
        expect(mockReadCycleCount).toHaveBeenCalledTimes(12);
      },
      {timeout: 5000},
    );

    await waitFor(() => {
      expect(getByText(/did not save the test cycle/)).toBeTruthy();
    });
    expect(mockTransferStart).not.toHaveBeenCalled();

    alertSpy.mockRestore();
  });

  it('downloads the new cycle once the count rises above the pre-trigger value', async () => {
    // Pre-trigger 41; first poll still 41; then 42.
    mockReadCycleCount
      .mockResolvedValueOnce(41)
      .mockResolvedValueOnce(41)
      .mockResolvedValue(42);

    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation((_t, _m, btns: any) => {
      const startBtn = btns?.find((b: any) => b.text === 'Start');
      startBtn?.onPress?.();
    });
    let capturedCallback: ((s: any) => void) | null = null;
    mockSubscribeLiveSample.mockImplementation(async (_mac: string, cb: any) => {
      capturedCallback = cb;
    });

    const {getByTestId} = render(<TestCycleScreen {...props} />);
    await waitFor(() => expect(getByTestId('start-test-cycle-button')).toBeTruthy());
    await act(async () => {
      fireEvent.press(getByTestId('start-test-cycle-button'));
    });
    await waitFor(() => expect(mockSubscribeLiveSample).toHaveBeenCalled());
    await act(async () => {
      capturedCallback!({
        timestamp: 1700000000,
        co2Ppm: 500,
        tempC: 18,
        humidityPct: 50,
        pressureHpa: 1013,
        flags: 0,
        phase: 'burst',
        sampleIndex: 23,
        sampleTotal: 24,
      });
    });

    await waitFor(() => expect(mockTransferStart).toHaveBeenCalledWith(42, 42));
    alertSpy.mockRestore();
  });

  it('shows an error instead of an unhandled rejection when the trigger write fails', async () => {
    mockReadCycleCount.mockResolvedValue(41);
    mockTriggerTestCycle.mockRejectedValueOnce(new Error('BLE write timeout'));
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation((_t, _m, btns: any) => {
      const startBtn = btns?.find((b: any) => b.text === 'Start');
      startBtn?.onPress?.();
    });

    const {getByTestId, getByText} = render(<TestCycleScreen {...props} />);
    await waitFor(() => expect(getByTestId('start-test-cycle-button')).toBeTruthy());
    await act(async () => {
      fireEvent.press(getByTestId('start-test-cycle-button'));
    });

    await waitFor(() => expect(getByText('BLE write timeout')).toBeTruthy());
    alertSpy.mockRestore();
    errSpy.mockRestore();
  });

  it('displays "all valid" in success summary when cycle has no status flags', async () => {
    mockReadCycleCount.mockResolvedValueOnce(41).mockResolvedValue(42);
    (database.getCycleInFile as jest.Mock).mockResolvedValue({status_flags: 0});

    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation((_t, _m, btns: any) => {
      const startBtn = btns?.find((b: any) => b.text === 'Start');
      startBtn?.onPress?.();
    });

    let capturedCallback: ((s: any) => void) | null = null;
    mockSubscribeLiveSample.mockImplementation(async (_mac: string, cb: any) => {
      capturedCallback = cb;
    });

    const {getByTestId, getByText} = render(<TestCycleScreen {...props} />);
    await waitFor(() => expect(getByTestId('start-test-cycle-button')).toBeTruthy());

    await act(async () => {
      fireEvent.press(getByTestId('start-test-cycle-button'));
    });

    await waitFor(() => expect(mockSubscribeLiveSample).toHaveBeenCalled());

    // Inject burst samples to simulate a complete cycle.
    await act(async () => {
      capturedCallback!({
        timestamp: 1700000000,
        co2Ppm: 400,
        tempC: 18,
        humidityPct: 50,
        pressureHpa: 1013,
        flags: 0,
        phase: 'burst',
        sampleIndex: 0,
        sampleTotal: 24,
      });
      capturedCallback!({
        timestamp: 1700000001,
        co2Ppm: 450,
        tempC: 18,
        humidityPct: 50,
        pressureHpa: 1013,
        flags: 0,
        phase: 'burst',
        sampleIndex: 23,
        sampleTotal: 24,
      });
    });

    // Wait for DataTransferManager.start to be called (poll loop + request write),
    // then fire the transfer-complete callback so getCycleInFile is invoked.
    await waitFor(() => expect(mockTransferStart).toHaveBeenCalled());
    await act(async () => {
      capturedStateCallback!({status: 'complete'});
    });

    await waitFor(() => {
      expect(getByText('2 samples · all valid')).toBeTruthy();
    });

    alertSpy.mockRestore();
  });

  it('unmount unsubscribes live samples and cancels a spawned transfer', async () => {
    mockReadCycleCount.mockResolvedValueOnce(41).mockResolvedValue(42);

    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation((_t, _m, btns: any) => {
      const startBtn = btns?.find((b: any) => b.text === 'Start');
      startBtn?.onPress?.();
    });

    let capturedCallback: ((s: any) => void) | null = null;
    mockSubscribeLiveSample.mockImplementation(async (_mac: string, cb: any) => {
      capturedCallback = cb;
    });

    const {getByTestId, unmount} = render(<TestCycleScreen {...props} />);
    await waitFor(() => expect(getByTestId('start-test-cycle-button')).toBeTruthy());

    await act(async () => {
      fireEvent.press(getByTestId('start-test-cycle-button'));
    });
    await waitFor(() => expect(mockSubscribeLiveSample).toHaveBeenCalled());

    // Complete the cycle so the hidden background download spawns.
    await act(async () => {
      capturedCallback!({
        timestamp: 1700000000,
        co2Ppm: 500,
        tempC: 18,
        humidityPct: 50,
        pressureHpa: 1013,
        flags: 0,
        phase: 'burst',
        sampleIndex: 23,
        sampleTotal: 24,
      });
    });
    await waitFor(() => expect(mockTransferStart).toHaveBeenCalled());

    const unsubCalls = mockUnsubscribeLiveSample.mock.calls.length;
    unmount();

    expect(mockUnsubscribeLiveSample.mock.calls.length).toBeGreaterThan(unsubCalls);
    expect(mockTransferCancel).toHaveBeenCalled();

    alertSpy.mockRestore();
  });

  it('unmount during the post-cycle poll loop aborts it and spawns no transfer', async () => {
    mockReadCycleCount.mockResolvedValue(42);
    const {sleep} = jest.requireMock('../../util/sleep');
    const pendingSleeps: Array<() => void> = [];
    (sleep as jest.Mock).mockImplementation(
      () => new Promise<void>(res => pendingSleeps.push(res)),
    );

    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation((_t, _m, btns: any) => {
      const startBtn = btns?.find((b: any) => b.text === 'Start');
      startBtn?.onPress?.();
    });

    let capturedCallback: ((s: any) => void) | null = null;
    mockSubscribeLiveSample.mockImplementation(async (_mac: string, cb: any) => {
      capturedCallback = cb;
    });

    const {getByTestId, unmount} = render(<TestCycleScreen {...props} />);
    await waitFor(() => expect(getByTestId('start-test-cycle-button')).toBeTruthy());

    await act(async () => {
      fireEvent.press(getByTestId('start-test-cycle-button'));
    });
    await waitFor(() => expect(mockSubscribeLiveSample).toHaveBeenCalled());

    // Final sample starts the poll loop, which parks on the first sleep.
    await act(async () => {
      capturedCallback!({
        timestamp: 1700000000,
        co2Ppm: 500,
        tempC: 18,
        humidityPct: 50,
        pressureHpa: 1013,
        flags: 0,
        phase: 'burst',
        sampleIndex: 23,
        sampleTotal: 24,
      });
    });
    expect(pendingSleeps.length).toBeGreaterThan(0);

    unmount();

    // Release the poll loop — it must notice the abort and stop:
    // no further cycle-count polls, no transfer spawned.
    const pollCalls = mockReadCycleCount.mock.calls.length;
    await act(async () => {
      pendingSleeps.splice(0).forEach(res => res());
    });
    expect(mockReadCycleCount.mock.calls.length).toBe(pollCalls);
    expect(mockTransferStart).not.toHaveBeenCalled();

    alertSpy.mockRestore();
  });

  it('flips to an error state when the completion notification never arrives', async () => {
    jest.useFakeTimers();
    try {
      const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation((_t, _m, btns: any) => {
        const startBtn = btns?.find((b: any) => b.text === 'Start');
        startBtn?.onPress?.();
      });

      const {getByTestId, getByText} = render(<TestCycleScreen {...props} />);
      await waitFor(() => expect(getByTestId('start-test-cycle-button')).toBeTruthy());

      await act(async () => {
        fireEvent.press(getByTestId('start-test-cycle-button'));
      });
      await waitFor(() => expect(mockSubscribeLiveSample).toHaveBeenCalled());

      // Expected test duration + 30 s margin elapses with no completion.
      await act(async () => {
        jest.advanceTimersByTime(200_000);
      });

      expect(getByText("Test cycle didn't complete")).toBeTruthy();
      expect(mockUnsubscribeLiveSample).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF');

      alertSpy.mockRestore();
    } finally {
      jest.useRealTimers();
    }
  });

  it('displays status flags in success summary when cycle has errors', async () => {
    mockReadCycleCount.mockResolvedValueOnce(41).mockResolvedValue(42);
    // 0x01 = LID_CLOSE_FAILED
    (database.getCycleInFile as jest.Mock).mockResolvedValue({status_flags: 0x01});

    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation((_t, _m, btns: any) => {
      const startBtn = btns?.find((b: any) => b.text === 'Start');
      startBtn?.onPress?.();
    });

    let capturedCallback: ((s: any) => void) | null = null;
    mockSubscribeLiveSample.mockImplementation(async (_mac: string, cb: any) => {
      capturedCallback = cb;
    });

    const {getByTestId, getByText} = render(<TestCycleScreen {...props} />);
    await waitFor(() => expect(getByTestId('start-test-cycle-button')).toBeTruthy());

    await act(async () => {
      fireEvent.press(getByTestId('start-test-cycle-button'));
    });

    await waitFor(() => expect(mockSubscribeLiveSample).toHaveBeenCalled());

    // Inject burst samples to simulate a complete cycle.
    await act(async () => {
      capturedCallback!({
        timestamp: 1700000000,
        co2Ppm: 400,
        tempC: 18,
        humidityPct: 50,
        pressureHpa: 1013,
        flags: 0,
        phase: 'burst',
        sampleIndex: 0,
        sampleTotal: 24,
      });
      capturedCallback!({
        timestamp: 1700000001,
        co2Ppm: 450,
        tempC: 18,
        humidityPct: 50,
        pressureHpa: 1013,
        flags: 0,
        phase: 'burst',
        sampleIndex: 23,
        sampleTotal: 24,
      });
    });

    // Wait for DataTransferManager.start to be called (poll loop + request write),
    // then fire the transfer-complete callback so getCycleInFile is invoked.
    await waitFor(() => expect(mockTransferStart).toHaveBeenCalled());
    await act(async () => {
      capturedStateCallback!({status: 'complete'});
    });

    await waitFor(() => {
      expect(getByText('2 samples · Lid close failed')).toBeTruthy();
    });

    alertSpy.mockRestore();
  });

  describe('session hold', () => {
    const finalBurst = {
      timestamp: 1700000000,
      co2Ppm: 500,
      tempC: 18,
      humidityPct: 50,
      pressureHpa: 1013,
      flags: 0,
      phase: 'burst',
      sampleIndex: 23,
      sampleTotal: 24,
    };

    function pressStartOnAlert() {
      return jest.spyOn(Alert, 'alert').mockImplementation((_t, _m, btns: any) => {
        btns?.find((b: any) => b.text === 'Start')?.onPress?.();
      });
    }

    it('holds from Start through the download and releases on complete', async () => {
      mockReadCycleCount.mockResolvedValueOnce(41).mockResolvedValue(42);
      const alertSpy = pressStartOnAlert();
      let capturedCallback: ((s: any) => void) | null = null;
      mockSubscribeLiveSample.mockImplementation(async (_mac: string, cb: any) => {
        capturedCallback = cb;
      });
      const {getByTestId} = render(<TestCycleScreen {...props} />);
      await waitFor(() => expect(getByTestId('start-test-cycle-button')).toBeTruthy());
      expect(isSessionHeld()).toBe(false);
      await act(async () => {
        fireEvent.press(getByTestId('start-test-cycle-button'));
      });
      await waitFor(() => expect(mockTriggerTestCycle).toHaveBeenCalled());
      expect(isSessionHeld()).toBe(true);

      await act(async () => {
        capturedCallback!(finalBurst);
      });
      await waitFor(() => expect(mockTransferStart).toHaveBeenCalled());
      // Cycle finished but the download is still running: still held.
      expect(isSessionHeld()).toBe(true);

      await act(async () => {
        capturedStateCallback!({status: 'complete'});
      });
      expect(isSessionHeld()).toBe(false);
      alertSpy.mockRestore();
    });

    it('releases when the start fails', async () => {
      mockTriggerTestCycle.mockRejectedValueOnce(new Error('write failed'));
      const alertSpy = pressStartOnAlert();
      const {getByTestId} = render(<TestCycleScreen {...props} />);
      await waitFor(() => expect(getByTestId('start-test-cycle-button')).toBeTruthy());
      await act(async () => {
        fireEvent.press(getByTestId('start-test-cycle-button'));
      });
      await waitFor(() => expect(mockTriggerTestCycle).toHaveBeenCalled());
      expect(isSessionHeld()).toBe(false);
      alertSpy.mockRestore();
    });

    it('releases when the download fails', async () => {
      mockReadCycleCount.mockResolvedValueOnce(41).mockResolvedValue(42);
      const alertSpy = pressStartOnAlert();
      let capturedCallback: ((s: any) => void) | null = null;
      mockSubscribeLiveSample.mockImplementation(async (_mac: string, cb: any) => {
        capturedCallback = cb;
      });
      const {getByTestId} = render(<TestCycleScreen {...props} />);
      await waitFor(() => expect(getByTestId('start-test-cycle-button')).toBeTruthy());
      await act(async () => {
        fireEvent.press(getByTestId('start-test-cycle-button'));
      });
      await waitFor(() => expect(mockSubscribeLiveSample).toHaveBeenCalled());
      await act(async () => {
        capturedCallback!(finalBurst);
      });
      await waitFor(() => expect(mockTransferStart).toHaveBeenCalled());
      expect(isSessionHeld()).toBe(true);
      await act(async () => {
        capturedStateCallback!({status: 'error', errorMessage: 'CRC mismatch'});
      });
      expect(isSessionHeld()).toBe(false);
      alertSpy.mockRestore();
    });

    it('releases on unmount mid-cycle', async () => {
      const alertSpy = pressStartOnAlert();
      const {getByTestId, unmount} = render(<TestCycleScreen {...props} />);
      await waitFor(() => expect(getByTestId('start-test-cycle-button')).toBeTruthy());
      await act(async () => {
        fireEvent.press(getByTestId('start-test-cycle-button'));
      });
      await waitFor(() => expect(mockTriggerTestCycle).toHaveBeenCalled());
      expect(isSessionHeld()).toBe(true);
      unmount();
      expect(isSessionHeld()).toBe(false);
      alertSpy.mockRestore();
    });
  });
});
