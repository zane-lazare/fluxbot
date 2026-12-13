import React from 'react';
import {fireEvent, waitFor, act} from '@testing-library/react-native';
import {renderWithTheme as render} from '../../test-utils/renderWithTheme';
import {SyncTimeScreen} from '../SyncTimeScreen';

const mockReadDeviceTime = jest.fn().mockResolvedValue(1711324800);
const mockSyncTime = jest.fn().mockResolvedValue({deviceTimeBefore: 1711324800, phoneTime: 1711324830});

jest.mock('../../ble/instance', () => ({
  getBLE: () => ({
    readDeviceTime: mockReadDeviceTime,
    syncTime: mockSyncTime,
  }),
}));

jest.mock('../../data/settings', () => ({
  loadSettings: jest.fn().mockResolvedValue({clockDriftThresholdSec: 30}),
}));

const defaultProps = {
  route: {params: {mac: 'AA:BB:CC:DD:EE:FF'}} as any,
  navigation: {goBack: jest.fn()} as any,
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers();
  // Default mock: device time 1711324800, phone time ~1711324830 (30s drift)
  mockReadDeviceTime.mockResolvedValue(1711324800);
  mockSyncTime.mockResolvedValue({deviceTimeBefore: 1711324800, phoneTime: 1711324830});
  // Pin Date.now() so phone time is deterministic
  jest.setSystemTime(1711324830 * 1000);
});

afterEach(() => {
  jest.useRealTimers();
});

describe('SyncTimeScreen', () => {
  it('reads device time on mount', async () => {
    render(<SyncTimeScreen {...defaultProps} />);
    await waitFor(() => {
      expect(mockReadDeviceTime).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF');
    });
  });

  it('displays device time', async () => {
    const {getByTestId} = render(<SyncTimeScreen {...defaultProps} />);
    await waitFor(() => {
      // Device time 1711324800 should appear as a formatted date/time string
      expect(getByTestId('device-time-display')).toBeTruthy();
    });
    const el = getByTestId('device-time-display');
    // The text should be a non-empty formatted time, not a raw number
    expect(el.props.children).toBeTruthy();
  });

  it('displays clock drift', async () => {
    const {getByTestId} = render(<SyncTimeScreen {...defaultProps} />);
    await waitFor(() => {
      // 30s drift between device (1711324800) and phone (1711324830)
      expect(getByTestId('drift-display')).toBeTruthy();
    });
    const el = getByTestId('drift-display');
    expect(el.props.children).toMatch(/30/);
  });

  it('drift label says "in sync" when device matches phone', async () => {
    mockReadDeviceTime.mockResolvedValue(1711324830);
    jest.setSystemTime(1711324830 * 1000);
    const {findByText} = render(<SyncTimeScreen {...defaultProps} />);
    expect(await findByText(/in sync/i)).toBeTruthy();
  });

  it('drift label says "behind" when device is behind phone', async () => {
    // 60s drift, device behind
    mockReadDeviceTime.mockResolvedValue(1711324770);
    jest.setSystemTime(1711324830 * 1000);
    const {findByText} = render(<SyncTimeScreen {...defaultProps} />);
    expect(await findByText(/behind/i)).toBeTruthy();
  });

  it('sync button calls syncTime', async () => {
    const {getByText} = render(<SyncTimeScreen {...defaultProps} />);
    await waitFor(
      () => expect(mockReadDeviceTime).toHaveBeenCalled(),
      {timeout: 20000},
    );
    await act(async () => {
      fireEvent.press(getByText('Sync Time'));
    });
    await waitFor(
      () => expect(mockSyncTime).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF'),
      {timeout: 20000},
    );
  }, 30000);

  it('shows confirmation after sync', async () => {
    const {getByText} = render(<SyncTimeScreen {...defaultProps} />);
    await waitFor(
      () => expect(mockReadDeviceTime).toHaveBeenCalled(),
      {timeout: 20000},
    );
    await act(async () => {
      fireEvent.press(getByText('Sync Time'));
    });
    await waitFor(
      () => expect(getByText(/Corrected 30s of drift/)).toBeTruthy(),
      {timeout: 20000},
    );
  }, 30000);

  it('shows an inline error when the sync write fails', async () => {
    mockSyncTime.mockRejectedValue(new Error('device disconnected'));
    const {getByText, queryByText, findByTestId} = render(
      <SyncTimeScreen {...defaultProps} />,
    );
    await waitFor(
      () => expect(mockReadDeviceTime).toHaveBeenCalled(),
      {timeout: 20000},
    );
    await act(async () => {
      fireEvent.press(getByText('Sync Time'));
    });
    expect(await findByTestId('sync-error')).toBeTruthy();
    expect(getByText(/Sync failed/)).toBeTruthy();
    // The spinner cleared and the button is back — no stranded "Writing…".
    expect(getByText('Sync Time')).toBeTruthy();
    expect(queryByText(/Writing time to device/)).toBeNull();
    // No fake "Synced" confirmation.
    expect(queryByText(/Corrected/)).toBeNull();

    // A later successful sync clears the error.
    mockSyncTime.mockResolvedValue({deviceTimeBefore: 1711324800, phoneTime: 1711324830});
    await act(async () => {
      fireEvent.press(getByText('Sync Time'));
    });
    await waitFor(
      () => expect(queryByText(/Sync failed/)).toBeNull(),
      {timeout: 20000},
    );
  }, 30000);

  it('handles missing device time (pre-M10.2)', async () => {
    mockReadDeviceTime.mockResolvedValue(0);
    const {getByText} = render(<SyncTimeScreen {...defaultProps} />);
    await waitFor(() => {
      expect(
        getByText(/Device time unavailable/),
      ).toBeTruthy();
    });
  });

  it('shows a failed state instead of an epoch-0 time when the read fails', async () => {
    mockReadDeviceTime.mockResolvedValue(null);
    const {findByTestId, getByTestId, queryByTestId, queryByText} = render(
      <SyncTimeScreen {...defaultProps} />,
    );

    expect(await findByTestId('device-time-read-failed')).toBeTruthy();
    // No device time rendered at all — in particular no 1970 date.
    expect(queryByTestId('device-time-display')).toBeNull();
    expect(queryByText(/1970/)).toBeNull();
    // No drift section from a fabricated time.
    expect(queryByTestId('drift-display')).toBeNull();

    // Retry re-runs the read; a successful read renders the device time.
    mockReadDeviceTime.mockResolvedValue(1711324800);
    fireEvent.press(getByTestId('device-time-read-failed-retry'));
    await waitFor(() => {
      expect(getByTestId('device-time-display')).toBeTruthy();
    });
  });
});
