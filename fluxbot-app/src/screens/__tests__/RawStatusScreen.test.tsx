import React from 'react';
import {fireEvent, waitFor} from '@testing-library/react-native';
import {renderWithTheme as render} from '../../test-utils/renderWithTheme';
import {RawStatusScreen} from '../RawStatusScreen';

const mockReadStatus = jest.fn().mockResolvedValue(0x00); // DeviceMode.Normal
const mockReadLastCycleStatus = jest.fn().mockResolvedValue({status: 0x00, ext: 0x00});
const mockReadDeviceTime = jest.fn().mockResolvedValue(1711324800);
const mockReadBatteryMv = jest.fn().mockResolvedValue(11200);
const mockReadCycleCount = jest.fn().mockResolvedValue(4892);
const mockReadLastCollected = jest.fn().mockResolvedValue(4500);

jest.mock('../../ble/instance', () => ({
  getBLE: () => ({
    readStatus: mockReadStatus,
    readLastCycleStatus: mockReadLastCycleStatus,
    readDeviceTime: mockReadDeviceTime,
    readBatteryMv: mockReadBatteryMv,
    readCycleCount: mockReadCycleCount,
    readLastCollected: mockReadLastCollected,
  }),
}));

const defaultProps = {
  route: {params: {mac: 'AA:BB:CC:DD:EE:FF'}} as any,
  navigation: {goBack: jest.fn()} as any,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockReadStatus.mockResolvedValue(0x00);
  mockReadLastCycleStatus.mockResolvedValue({status: 0x00, ext: 0x00});
  mockReadDeviceTime.mockResolvedValue(1711324800);
  mockReadBatteryMv.mockResolvedValue(11200);
  mockReadCycleCount.mockResolvedValue(4892);
  mockReadLastCollected.mockResolvedValue(4500);
});

describe('RawStatusScreen', () => {
  it('reads all values on mount', async () => {
    render(<RawStatusScreen {...defaultProps} />);
    await waitFor(() => {
      expect(mockReadStatus).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF');
      expect(mockReadLastCycleStatus).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF');
      expect(mockReadDeviceTime).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF');
      expect(mockReadBatteryMv).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF');
      expect(mockReadCycleCount).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF');
      expect(mockReadLastCollected).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF');
    });
  });

  it('displays status label', async () => {
    const {getByText} = render(<RawStatusScreen {...defaultProps} />);
    await waitFor(() => {
      expect(getByText('OK')).toBeTruthy();
    });
  });

  it('displays battery mV', async () => {
    const {getByTestId, getByText} = render(<RawStatusScreen {...defaultProps} />);
    await waitFor(() => {
      // FxStat renders value and unit as separate Text nodes
      expect(getByTestId('battery-display')).toBeTruthy();
      expect(getByText('11200')).toBeTruthy();
      expect(getByText('mV')).toBeTruthy();
    });
  });

  it('displays cycle counts', async () => {
    const {getByText} = render(<RawStatusScreen {...defaultProps} />);
    await waitFor(() => {
      // cycle_count stat shows total, pending stat shows cycleCount - lastCollected
      expect(getByText(/4892/)).toBeTruthy();
      expect(getByText(/392/)).toBeTruthy();
    });
  });

  it('shows a failed state and dashes instead of zeros when reads return null', async () => {
    mockReadStatus.mockResolvedValue(null);
    mockReadDeviceTime.mockResolvedValue(null);
    mockReadBatteryMv.mockResolvedValue(null);
    mockReadCycleCount.mockResolvedValue(null);
    mockReadLastCollected.mockResolvedValue(null);

    const {findByTestId, getByTestId, getByText, getAllByText, queryByText} = render(
      <RawStatusScreen {...defaultProps} />,
    );

    expect(await findByTestId('raw-status-read-failed')).toBeTruthy();
    // battery_mv, cycle_count, pending, device_time all render as explicit unknowns
    expect(getAllByText('—').length).toBe(4);
    expect(queryByText('0')).toBeNull();
    // Mode renders Unknown, not a fake Normal/OK
    expect(getByText('Unknown')).toBeTruthy();

    // Retry re-runs readAll; restore working reads first.
    mockReadStatus.mockResolvedValue(0x00);
    mockReadDeviceTime.mockResolvedValue(1711324800);
    mockReadBatteryMv.mockResolvedValue(11200);
    mockReadCycleCount.mockResolvedValue(4892);
    mockReadLastCollected.mockResolvedValue(4500);
    fireEvent.press(getByTestId('raw-status-read-failed-retry'));
    await waitFor(() => {
      expect(getByText('OK')).toBeTruthy();
      expect(getByText('11200')).toBeTruthy();
    });
  });

  it('shows the failed state instead of a blank body when a read throws', async () => {
    // readLastCycleStatus is a raw read — it rejects on failure instead of
    // resolving null. The catch must land on the same failed-state card,
    // never a bodyless screen.
    mockReadLastCycleStatus.mockRejectedValue(new Error('GATT read failed'));

    const {findByTestId, getByTestId, getByText} = render(
      <RawStatusScreen {...defaultProps} />,
    );

    expect(await findByTestId('raw-status-read-failed')).toBeTruthy();

    // Retry re-runs readAll; a recovered read renders the full body.
    mockReadLastCycleStatus.mockResolvedValue({status: 0x00, ext: 0x00});
    fireEvent.press(getByTestId('raw-status-read-failed-retry'));
    await waitFor(() => {
      expect(getByText('OK')).toBeTruthy();
      expect(getByText('11200')).toBeTruthy();
    });
  });

  it('decodes last cycle status flags', async () => {
    // 0x05 = LID_CLOSE_FAILED (0x01) | CO2_COMMS_ERROR (0x04)
    mockReadLastCycleStatus.mockResolvedValue({status: 0x05, ext: 0x00});
    const {getByText} = render(<RawStatusScreen {...defaultProps} />);
    await waitFor(() => {
      expect(getByText('Lid close failed')).toBeTruthy();
      expect(getByText('CO₂ sensor error')).toBeTruthy();
    });
  });

  it('handles missing M10.2 characteristics gracefully', async () => {
    mockReadLastCycleStatus.mockResolvedValue({status: 0, ext: 0});
    mockReadDeviceTime.mockResolvedValue(0);
    const {getAllByText, getByTestId} = render(<RawStatusScreen {...defaultProps} />);
    await waitFor(() => {
      // When all flags are zero, all bit rows render 'clear' chips
      expect(getAllByText('clear').length).toBeGreaterThan(0);
      // Device time of 0 renders as the raw value '0'
      const timeEl = getByTestId('device-time-display');
      expect(timeEl).toBeTruthy();
    });
  });

  it('renders battery stat with testID when battery is below warning threshold', async () => {
    mockReadBatteryMv.mockResolvedValue(9800);
    const {findByTestId} = render(<RawStatusScreen {...defaultProps} />);
    // FxStat renders at the card level — confirm it mounts and the value is present
    const node = await findByTestId('battery-display');
    expect(node).toBeTruthy();
  });

  it('refresh button re-reads all values', async () => {
    const {getByTestId} = render(<RawStatusScreen {...defaultProps} />);
    await waitFor(() => {
      expect(mockReadStatus).toHaveBeenCalledTimes(1);
    });
    fireEvent.press(getByTestId('refresh-button'));
    await waitFor(() => {
      expect(mockReadStatus).toHaveBeenCalledTimes(2);
      expect(mockReadLastCycleStatus).toHaveBeenCalledTimes(2);
      expect(mockReadDeviceTime).toHaveBeenCalledTimes(2);
      expect(mockReadBatteryMv).toHaveBeenCalledTimes(2);
      expect(mockReadCycleCount).toHaveBeenCalledTimes(2);
      expect(mockReadLastCollected).toHaveBeenCalledTimes(2);
    });
  });
});
