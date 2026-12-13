import React from 'react';
import {Alert} from 'react-native';
import {act, fireEvent, waitFor} from '@testing-library/react-native';
import {renderWithTheme as render} from '../../test-utils/renderWithTheme';
import {FirmwareUpdateScreen, SWAP_WAIT_MS, updateWarnings} from '../FirmwareUpdateScreen';

const MAC = 'AA:BB:CC:DD:EE:FF';

const mockReleaseLive = jest.fn();
const mockBle = {
  connectedMac: MAC as string | null,
  getCachedDevice: jest.fn((): any => ({firmwareVersion: '0.21.0'})),
  getLatestLiveReadings: jest.fn((): any => null),
  acquireLiveStream: jest.fn(() => mockReleaseLive),
  expectDfuReset: jest.fn(),
  connect: jest.fn(),
};

// A unit whose clock is 60 s into a slot of a 30 min schedule (5 + 5 min cycle).
function midCycleDevice(nowMs: number) {
  const nowSec = nowMs / 1000;
  const unitNow = Math.floor(nowSec / 1800) * 1800 + 60;
  return {
    firmwareVersion: '0.21.0', batteryMv: 12000, deviceTime: unitNow, clockDrift: nowSec - unitNow,
    wakeIntervalMin: 30, cycleOffsetMin: 0, baselineDurationMin: 5, burstDurationMin: 5,
  };
}
jest.mock('../../ble/instance', () => ({getBLE: () => mockBle}));

const mockPick = jest.fn();
const mockStart = jest.fn();
const mockCancel = jest.fn();
jest.mock('../../ble/firmwareUpdate', () => ({
  pickFirmwareFile: (...a: any[]) => mockPick(...a),
  startFirmwareUpgrade: (...a: any[]) => mockStart(...a),
  cancelFirmwareUpgrade: (...a: any[]) => mockCancel(...a),
}));

const okFile = (version: string, major = 0, minor = 22, revision = 0) => ({
  uri: 'content://x/fw.bin',
  name: 'fluxbot-0.22.0.signed.bin',
  size: 340_000,
  check: {ok: true, info: {version, major, minor, revision, build: 0, headerSize: 512, imageSize: 339_000, totalSize: 340_000}},
});

const props = {
  route: {params: {mac: MAC}} as any,
  navigation: {goBack: jest.fn()} as any,
};

let handlers: any;

beforeEach(() => {
  jest.clearAllMocks();
  mockBle.connectedMac = MAC;
  mockBle.getCachedDevice.mockImplementation(() => ({firmwareVersion: '0.21.0'}));
  mockBle.getLatestLiveReadings.mockImplementation(() => null);
  mockStart.mockImplementation(async (_m: string, _u: string, _s: number, h: any) => {
    handlers = h;
    return () => {};
  });
  jest.spyOn(Alert, 'alert').mockImplementation((_t, _m, buttons: any) => buttons?.[1]?.onPress?.());
});

async function pickAndStart(file: any, utils: ReturnType<typeof render>) {
  mockPick.mockResolvedValue(file);
  fireEvent.press(utils.getByTestId('fw-pick'));
  await waitFor(() => utils.getByTestId('fw-start'));
  fireEvent.press(utils.getByTestId('fw-start'));
  await waitFor(() => expect(mockStart).toHaveBeenCalled());
}

describe('FirmwareUpdateScreen', () => {
  it('shows the running version and refuses to pick without a connection', () => {
    mockBle.connectedMac = null;
    const {getByTestId} = render(<FirmwareUpdateScreen {...props} />);
    expect(getByTestId('fw-current').props.children).toBe('0.21.0');
    expect(getByTestId('fw-not-connected')).toBeTruthy();
    fireEvent.press(getByTestId('fw-pick'));
    expect(mockPick).not.toHaveBeenCalled();
  });

  it('shows why a file was refused and offers no update', async () => {
    mockPick.mockResolvedValue({
      uri: 'content://x/zephyr.bin', name: 'zephyr.bin', size: 340_000,
      check: {ok: false, reason: 'This file is not a signed firmware update image.'},
    });
    const utils = render(<FirmwareUpdateScreen {...props} />);
    fireEvent.press(utils.getByTestId('fw-pick'));
    await waitFor(() => utils.getByTestId('fw-file-invalid'));
    fireEvent.press(utils.getByTestId('fw-start'));
    expect(mockStart).not.toHaveBeenCalled();
  });

  it('refuses an image older than the app can connect to', async () => {
    mockPick.mockResolvedValue(okFile('0.20.0', 0, 20, 0));
    const utils = render(<FirmwareUpdateScreen {...props} />);
    fireEvent.press(utils.getByTestId('fw-pick'));
    await waitFor(() => utils.getByTestId('fw-too-old'));
    fireEvent.press(utils.getByTestId('fw-start'));
    expect(mockStart).not.toHaveBeenCalled();
  });

  it('offers no update for the version the unit already runs', async () => {
    mockPick.mockResolvedValue(okFile('0.21.0', 0, 21, 0));
    const utils = render(<FirmwareUpdateScreen {...props} />);
    fireEvent.press(utils.getByTestId('fw-pick'));
    await waitFor(() => utils.getByTestId('fw-same'));
    fireEvent.press(utils.getByTestId('fw-start'));
    expect(mockStart).not.toHaveBeenCalled();
  });

  it('runs the update over the held link and reports the new version', async () => {
    mockBle.connect.mockResolvedValue({firmwareVersion: '0.22.0'});
    const utils = render(<FirmwareUpdateScreen {...props} />);
    await pickAndStart(okFile('0.22.0'), utils);

    expect(mockBle.expectDfuReset).toHaveBeenCalledWith(true);
    expect(mockStart).toHaveBeenCalledWith(MAC, 'content://x/fw.bin', SWAP_WAIT_MS, expect.any(Object));

    act(() => {
      handlers.onState('UPLOAD');
      handlers.onProgress(170_000, 340_000);
    });
    expect(utils.getByTestId('fw-progress').props.children).toMatch(/^50 %/);

    act(() => handlers.onState('RESET'));
    expect(utils.getByTestId('fw-state').props.children).toMatch(/restarting/);

    act(() => handlers.onDone('completed', 'NONE', ''));
    await waitFor(() => expect(utils.getByTestId('fw-outcome-title').props.children).toBe('Updated to 0.22.0'));
    expect(mockBle.connect).toHaveBeenCalledWith(MAC, expect.any(Function));
  });

  it('says the update was not kept when the unit comes back on the old version', async () => {
    mockBle.connect.mockResolvedValue({firmwareVersion: '0.21.0'});
    const utils = render(<FirmwareUpdateScreen {...props} />);
    await pickAndStart(okFile('0.22.0'), utils);
    act(() => handlers.onDone('completed', 'NONE', ''));
    await waitFor(() => expect(utils.getByTestId('fw-outcome-title').props.children).toBe('Update not kept'));
  });

  it('clears the expected reset and shows the error when the upload fails', async () => {
    const utils = render(<FirmwareUpdateScreen {...props} />);
    await pickAndStart(okFile('0.22.0'), utils);
    act(() => handlers.onDone('failed', 'UPLOAD', 'Device has disconnected'));
    await waitFor(() => utils.getByTestId('fw-outcome-title'));
    expect(utils.getByTestId('fw-outcome-title').props.children).toBe('Update failed');
    expect(utils.getByTestId('fw-outcome-body').props.children).toMatch(/Device has disconnected/);
    expect(mockBle.expectDfuReset).toHaveBeenLastCalledWith(false);
    expect(mockBle.connect).not.toHaveBeenCalled();
  });

  it('cancels the upload on Cancel', async () => {
    const utils = render(<FirmwareUpdateScreen {...props} />);
    await pickAndStart(okFile('0.22.0'), utils);
    fireEvent.press(utils.getByTestId('fw-cancel'));
    expect(mockCancel).toHaveBeenCalled();
    act(() => handlers.onDone('cancelled', 'UPLOAD', ''));
    await waitFor(() => expect(utils.getByTestId('fw-outcome-title').props.children).toBe('Update cancelled'));
  });

  it('hides Cancel from the test step on and says a failure then installs at the next restart', async () => {
    const utils = render(<FirmwareUpdateScreen {...props} />);
    await pickAndStart(okFile('0.22.0'), utils);
    act(() => handlers.onState('UPLOAD'));
    expect(utils.getByTestId('fw-cancel')).toBeTruthy();
    act(() => handlers.onState('TEST'));
    expect(utils.queryByTestId('fw-cancel')).toBeNull();
    act(() => handlers.onDone('failed', 'TEST', 'Device has disconnected'));
    await waitFor(() => utils.getByTestId('fw-outcome-body'));
    expect(utils.getByTestId('fw-outcome-body').props.children).toMatch(/installs at its next restart/);
    expect(utils.getByTestId('fw-outcome-body').props.children).not.toMatch(/keeps the firmware/);
  });

  it('says the unit may have kept its old firmware when it is not seen after the restart', async () => {
    jest.useFakeTimers();
    try {
      mockBle.connect.mockRejectedValue(new Error('not found'));
      const utils = render(<FirmwareUpdateScreen {...props} />);
      await pickAndStart(okFile('0.22.0'), utils);
      act(() => handlers.onDone('completed', 'NONE', ''));
      for (let i = 0; i < 60 && !utils.queryByTestId('fw-outcome-title'); i++) {
        await act(async () => { jest.advanceTimersByTime(2000); });
      }
      expect(utils.getByTestId('fw-outcome-title').props.children).toBe('Update sent, unit not seen');
      const body = utils.getByTestId('fw-outcome-body').props.children;
      expect(body).toMatch(/kept its old firmware \(0\.21\.0\) or still be restarting/);
      expect(body).toMatch(/reed switch/);
    } finally {
      jest.useRealTimers();
    }
  });

  it('holds the live stream through the upload and lets it go at the restart', async () => {
    const utils = render(<FirmwareUpdateScreen {...props} />);
    await pickAndStart(okFile('0.22.0'), utils);
    expect(mockBle.acquireLiveStream).toHaveBeenCalledTimes(1);
    act(() => handlers.onState('UPLOAD'));
    expect(mockReleaseLive).not.toHaveBeenCalled();
    act(() => handlers.onState('RESET'));
    expect(mockReleaseLive).toHaveBeenCalledTimes(1);
  });

  it('warns about a cycle under way and a low battery but still offers the update', async () => {
    mockBle.getCachedDevice.mockImplementation(() => midCycleDevice(Date.now()));
    mockBle.getLatestLiveReadings.mockImplementation(() => ({batteryMv: 9800}));
    const utils = render(<FirmwareUpdateScreen {...props} />);
    mockPick.mockResolvedValue(okFile('0.22.0'));
    fireEvent.press(utils.getByTestId('fw-pick'));
    await waitFor(() => utils.getByTestId('fw-start'));
    const warnings = utils.getAllByTestId('fw-warning').map(w => w.props.children);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/cycle is under way/);
    expect(warnings[1]).toMatch(/battery is low \(9\.80 V/);
    fireEvent.press(utils.getByTestId('fw-start'));
    await waitFor(() => expect(mockStart).toHaveBeenCalled());
    expect((Alert.alert as jest.Mock).mock.calls[0][1]).toMatch(/cycle is under way/);
  });
});

describe('updateWarnings', () => {
  const now = Date.UTC(2026, 11, 6, 10, 0, 0);
  it('is empty for a unit between cycles with a good battery', () => {
    const dev: any = {...midCycleDevice(now), deviceTime: midCycleDevice(now).deviceTime + 900};
    dev.clockDrift -= 900;
    expect(updateWarnings(dev, 12000, now)).toEqual([]);
  });
  it('is empty when nothing is known', () => {
    expect(updateWarnings(null, null, now)).toEqual([]);
  });
  it('falls back to the connect read when no live battery reading is held', () => {
    const dev: any = {firmwareVersion: '0.21.0', batteryMv: 10000};
    expect(updateWarnings(dev, null, now)).toEqual([expect.stringMatching(/battery is low \(10\.00 V/)]);
  });
  it('ignores an unknown battery reading', () => {
    const dev: any = {firmwareVersion: '0.21.0', batteryMv: 0};
    expect(updateWarnings(dev, 0, now)).toEqual([]);
  });
});
