import React from 'react';
import {fireEvent, waitFor} from '@testing-library/react-native';
import {renderWithTheme} from '../../test-utils/renderWithTheme';
import {ServoCalibrationScreen} from '../ServoCalibrationScreen';

const mockReadServoPosition = jest.fn().mockResolvedValue(1500);
const mockReadServoHold = jest.fn().mockResolvedValue(false);
const mockReadServoOpenUs = jest.fn().mockResolvedValue(2000);
const mockReadServoClosedUs = jest.fn().mockResolvedValue(800);
const mockReadServoRestUs = jest.fn().mockResolvedValue(1500);
const mockWriteServoPosition = jest.fn().mockResolvedValue(undefined);
const mockWriteServoHold = jest.fn().mockResolvedValue(undefined);
const mockSaveServoOpen = jest.fn().mockResolvedValue(undefined);
const mockSaveServoClosed = jest.fn().mockResolvedValue(undefined);
const mockSaveServoRest = jest.fn().mockResolvedValue(undefined);
const mockReadServoRestEnabled = jest.fn().mockResolvedValue(true);
const mockWriteServoRestEnabled = jest.fn().mockResolvedValue(undefined);
const mockReadServoMoveDuration = jest.fn().mockResolvedValue(500);
const mockWriteServoMoveDuration = jest.fn().mockResolvedValue(undefined);
const mockReadLidState = jest.fn().mockResolvedValue(null);
const mockSubscribeLidState = jest.fn().mockResolvedValue(undefined);
const mockUnsubscribeLidState = jest.fn().mockResolvedValue(undefined);

jest.mock('../../ble/instance', () => ({
  getBLE: () => ({
    readServoPosition: mockReadServoPosition,
    readServoHold: mockReadServoHold,
    readServoOpenUs: mockReadServoOpenUs,
    readServoClosedUs: mockReadServoClosedUs,
    readServoRestUs: mockReadServoRestUs,
    writeServoPosition: mockWriteServoPosition,
    writeServoHold: mockWriteServoHold,
    saveServoOpen: mockSaveServoOpen,
    saveServoClosed: mockSaveServoClosed,
    saveServoRest: mockSaveServoRest,
    readServoRestEnabled: mockReadServoRestEnabled,
    writeServoRestEnabled: mockWriteServoRestEnabled,
    readServoMoveDuration: mockReadServoMoveDuration,
    writeServoMoveDuration: mockWriteServoMoveDuration,
    readLidState: mockReadLidState,
    subscribeLidState: mockSubscribeLidState,
    unsubscribeLidState: mockUnsubscribeLidState,
  }),
}));

const defaultProps = {
  route: {params: {mac: 'AA:BB:CC:DD:EE:FF'}} as any,
  navigation: {goBack: jest.fn()} as any,
};

beforeEach(() => {
  jest.clearAllMocks();
  // Re-prime implementations so a test that swaps a mock to reject
  // (persistent mockRejectedValue) can't leak into later tests.
  mockReadServoPosition.mockResolvedValue(1500);
  mockReadServoHold.mockResolvedValue(false);
  mockReadServoOpenUs.mockResolvedValue(2000);
  mockReadServoClosedUs.mockResolvedValue(800);
  mockReadServoRestUs.mockResolvedValue(1500);
  mockWriteServoPosition.mockResolvedValue(undefined);
  mockWriteServoHold.mockResolvedValue(undefined);
  mockSaveServoOpen.mockResolvedValue(undefined);
  mockSaveServoClosed.mockResolvedValue(undefined);
  mockSaveServoRest.mockResolvedValue(undefined);
  mockReadServoRestEnabled.mockResolvedValue(true);
  mockWriteServoRestEnabled.mockResolvedValue(undefined);
  mockReadServoMoveDuration.mockResolvedValue(500);
  mockWriteServoMoveDuration.mockResolvedValue(undefined);
  mockReadLidState.mockResolvedValue(null);
  mockSubscribeLidState.mockResolvedValue(undefined);
  mockUnsubscribeLidState.mockResolvedValue(undefined);
});

describe('ServoCalibrationScreen', () => {
  it('reads initial state on mount', async () => {
    const {getByText} = renderWithTheme(<ServoCalibrationScreen {...defaultProps} />);
    await waitFor(() => {
      expect(mockReadServoPosition).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF');
      expect(mockReadServoHold).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF');
      expect(mockReadServoOpenUs).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF');
      expect(getByText('1500 µs')).toBeTruthy();
    });
  });

  it('hold toggle writes to BLE', async () => {
    const {getByTestId} = renderWithTheme(<ServoCalibrationScreen {...defaultProps} />);
    await waitFor(() => expect(mockReadServoHold).toHaveBeenCalled());
    fireEvent(getByTestId('hold-switch'), 'valueChange', true);
    await waitFor(() => {
      expect(mockWriteServoHold).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', true);
    });
  });

  it('shows warning banner when hold is on', async () => {
    const {getByTestId, getByText} = renderWithTheme(<ServoCalibrationScreen {...defaultProps} />);
    await waitFor(() => expect(mockReadServoHold).toHaveBeenCalled());
    fireEvent(getByTestId('hold-switch'), 'valueChange', true);
    await waitFor(() => {
      expect(getByText(/Drawing power/)).toBeTruthy();
    });
  });

  it('slider updates position display', async () => {
    const {getByTestId, getByText} = renderWithTheme(<ServoCalibrationScreen {...defaultProps} />);
    await waitFor(() => expect(getByText('1500 µs')).toBeTruthy());
    fireEvent(getByTestId('servo-slider'), 'valueChange', 1800);
    expect(getByText('1800 µs')).toBeTruthy();
  });

  it('tap Open button goes to position and auto-enables hold', async () => {
    const {getByTestId, getByText} = renderWithTheme(<ServoCalibrationScreen {...defaultProps} />);
    await waitFor(() => expect(getByText('2000 µs')).toBeTruthy());
    fireEvent.press(getByTestId('btn-open'));
    await waitFor(() => {
      expect(mockWriteServoHold).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', true);
      expect(mockWriteServoPosition).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', 2000);
    });
  });

  it('long-press Open button saves current position', async () => {
    const {getByTestId, getByText} = renderWithTheme(<ServoCalibrationScreen {...defaultProps} />);
    await waitFor(() => expect(getByText('2000 µs')).toBeTruthy());
    fireEvent(getByTestId('btn-open'), 'longPress');
    await waitFor(() => {
      expect(mockSaveServoOpen).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF');
    });
  });

  it('long-press Closed button saves current position', async () => {
    const {getByTestId, getByText} = renderWithTheme(<ServoCalibrationScreen {...defaultProps} />);
    await waitFor(() => expect(getByText('800 µs')).toBeTruthy());
    fireEvent(getByTestId('btn-closed'), 'longPress');
    await waitFor(() => {
      expect(mockSaveServoClosed).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF');
    });
  });

  it('long-press Rest button saves current position', async () => {
    const {getByTestId, getAllByText} = renderWithTheme(<ServoCalibrationScreen {...defaultProps} />);
    await waitFor(() => expect(getAllByText('1500 µs').length).toBeGreaterThan(1));
    fireEvent(getByTestId('btn-rest'), 'longPress');
    await waitFor(() => {
      expect(mockSaveServoRest).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF');
    });
  });

  it('unmount during slider drag releases hold flag', async () => {
    // Risk row from 2026-05-07-ui-stage2-midweight-batch-review.md:
    // Unmount mid-drag must release writeServoHold(mac, false) regardless
    // of in-flight Promise state from handleSliderComplete.
    mockReadServoHold.mockResolvedValueOnce(false);
    const {getByTestId, unmount} = renderWithTheme(
      <ServoCalibrationScreen {...defaultProps} />,
    );

    // Wait for initial reads to settle.
    await waitFor(() => expect(mockReadServoHold).toHaveBeenCalled());

    // Toggle hold on (simulating the user enabling hold to start dragging).
    fireEvent(getByTestId('hold-switch'), 'valueChange', true);
    await waitFor(() =>
      expect(mockWriteServoHold).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', true),
    );

    // Simulate a mid-drag state change without firing onSlidingComplete.
    fireEvent(getByTestId('servo-slider'), 'valueChange', 1800);

    // Unmount while the (simulated) drag is in flight. The cleanup must
    // release the hold flag — writeServoHold(mac, false) — regardless of
    // whether onSlidingComplete ever resolved.
    mockWriteServoHold.mockClear();
    unmount();

    await waitFor(() => {
      expect(mockWriteServoHold).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', false);
    });
  });

  it('unmount with hold off does not write hold release', async () => {
    // Counterpart to the unmount-during-drag test: if hold was never
    // enabled, the cleanup must NOT issue a release write.
    const {unmount} = renderWithTheme(<ServoCalibrationScreen {...defaultProps} />);
    await waitFor(() => expect(mockReadServoHold).toHaveBeenCalled());
    mockWriteServoHold.mockClear();
    unmount();
    // Wait a tick to confirm no late write fires.
    await new Promise(r => setTimeout(r, 20));
    expect(mockWriteServoHold).not.toHaveBeenCalled();
  });

  it('shows a failed state with retry when the initial reads reject', async () => {
    mockReadServoPosition.mockRejectedValueOnce(new Error('GATT read failed'));
    const {findByTestId, getByTestId, getAllByText, queryByTestId} = renderWithTheme(
      <ServoCalibrationScreen {...defaultProps} />,
    );

    expect(await findByTestId('servo-read-failed')).toBeTruthy();
    // Controls do not render over unknown device state.
    expect(queryByTestId('servo-slider')).toBeNull();
    expect(queryByTestId('hold-switch')).toBeNull();

    // Retry re-runs the reads; recovered reads render the controls.
    fireEvent.press(getByTestId('servo-read-failed-retry'));
    await waitFor(() => {
      expect(getAllByText('1500 µs').length).toBeGreaterThan(0);
      expect(getByTestId('servo-slider')).toBeTruthy();
    });
  });

  it('reverts the hold switch and toasts when the hold write fails', async () => {
    mockWriteServoHold.mockRejectedValueOnce(new Error('GATT write failed'));
    const {getByTestId, getByText} = renderWithTheme(
      <ServoCalibrationScreen {...defaultProps} />,
    );
    await waitFor(() => expect(mockReadServoHold).toHaveBeenCalled());

    fireEvent(getByTestId('hold-switch'), 'valueChange', true);
    await waitFor(() => {
      expect(getByText(/hold — write failed/)).toBeTruthy();
    });
    expect(getByTestId('hold-switch').props.value).toBe(false);
  });

  it('reverts the slider position and toasts when the position write fails', async () => {
    const {getByTestId, getByText, getAllByText, queryByText} = renderWithTheme(
      <ServoCalibrationScreen {...defaultProps} />,
    );
    await waitFor(() => expect(getAllByText('1500 µs').length).toBeGreaterThan(0));

    // Enable hold (succeeds), then fail the position write.
    fireEvent(getByTestId('hold-switch'), 'valueChange', true);
    await waitFor(() =>
      expect(mockWriteServoHold).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', true),
    );
    mockWriteServoPosition.mockRejectedValueOnce(new Error('GATT write failed'));
    fireEvent(getByTestId('servo-slider'), 'slidingComplete', 1800);

    await waitFor(() => {
      expect(getByText(/move servo — position write failed/)).toBeTruthy();
    });
    // Optimistic 1800 µs reverted to the last committed position.
    expect(queryByText('1800 µs')).toBeNull();
    expect(getAllByText('1500 µs').length).toBeGreaterThan(0);
  });

  it('keeps hold engaged and releases it on unmount when hold write succeeds but position write fails', async () => {
    // R1: goToPosition wrote hold=true successfully, then the position write
    // failed. The device is holding — the UI must NOT revert hold to false,
    // or the unmount cleanup would skip the release and leave the servo
    // energized.
    mockWriteServoPosition.mockRejectedValueOnce(new Error('GATT write failed'));
    const {getByTestId, getByText, findByText, unmount} = renderWithTheme(
      <ServoCalibrationScreen {...defaultProps} />,
    );
    await waitFor(() => expect(getByText('2000 µs')).toBeTruthy());

    fireEvent.press(getByTestId('btn-open'));
    expect(await findByText(/move servo — write failed/)).toBeTruthy();
    // Hold stays shown as engaged — that is the device's actual state.
    expect(getByTestId('hold-switch').props.value).toBe(true);

    mockWriteServoHold.mockClear();
    unmount();
    await waitFor(() => {
      expect(mockWriteServoHold).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', false);
    });
  });

  it('keeps the UI position instead of reverting to a never-acknowledged default when the initial position read was null', async () => {
    // R2: the safe-read resolved null, so 1500 was never acknowledged by the
    // device. A failed write must not "revert" to it.
    mockReadServoPosition.mockResolvedValueOnce(null);
    const {getByTestId, getByText, findByText} = renderWithTheme(
      <ServoCalibrationScreen {...defaultProps} />,
    );
    await waitFor(() => expect(getByText('2000 µs')).toBeTruthy());

    fireEvent(getByTestId('hold-switch'), 'valueChange', true);
    await waitFor(() =>
      expect(mockWriteServoHold).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', true),
    );

    mockWriteServoPosition.mockRejectedValueOnce(new Error('GATT write failed'));
    fireEvent(getByTestId('servo-slider'), 'slidingComplete', 1800);

    expect(
      await findByText(/position write failed \(device position unknown\)/),
    ).toBeTruthy();
    // UI keeps the value the user set — no fabricated 1500 revert.
    expect(getByText('1800 µs')).toBeTruthy();
  });

  it('toasts and keeps the old saved value when a save write fails', async () => {
    mockSaveServoOpen.mockRejectedValueOnce(new Error('GATT write failed'));
    const {getByTestId, getByText} = renderWithTheme(
      <ServoCalibrationScreen {...defaultProps} />,
    );
    await waitFor(() => expect(getByText('2000 µs')).toBeTruthy());

    fireEvent(getByTestId('btn-open'), 'longPress');
    await waitFor(() => {
      expect(getByText(/save Open position — write failed/)).toBeTruthy();
    });
    // savedOpen unchanged — the button still shows the device's stored value.
    expect(getByText('2000 µs')).toBeTruthy();
  });

  describe('save shows the value the device saved', () => {
    it('toasts the read-back value when it matches the confirmed position', async () => {
      mockReadServoOpenUs.mockResolvedValueOnce(2000).mockResolvedValueOnce(1500);
      const {getByTestId, getByText, findByText} = renderWithTheme(
        <ServoCalibrationScreen {...defaultProps} />,
      );
      await waitFor(() => expect(getByText('2000 µs')).toBeTruthy());

      fireEvent(getByTestId('btn-open'), 'longPress');
      expect(await findByText('Saved 1500 µs as Open')).toBeTruthy();
    });

    it('shows the device value and says so when it differs from the screen', async () => {
      mockReadServoClosedUs.mockResolvedValueOnce(800).mockResolvedValueOnce(1200);
      const {getByTestId, getByText, findByText} = renderWithTheme(
        <ServoCalibrationScreen {...defaultProps} />,
      );
      await waitFor(() => expect(getByText('800 µs')).toBeTruthy());

      fireEvent(getByTestId('btn-closed'), 'longPress');
      expect(await findByText('Saved 1200 µs as Closed (the screen showed 1500 µs)')).toBeTruthy();
      expect(getByText('1200 µs')).toBeTruthy();
    });

    it('refuses to save before the device has confirmed any position', async () => {
      mockReadServoPosition.mockResolvedValueOnce(null);
      const {getByTestId, getByText, findByText} = renderWithTheme(
        <ServoCalibrationScreen {...defaultProps} />,
      );
      await waitFor(() => expect(getByText('2000 µs')).toBeTruthy());

      fireEvent(getByTestId('btn-open'), 'longPress');
      expect(await findByText(/has not confirmed a position yet/)).toBeTruthy();
      expect(mockSaveServoOpen).not.toHaveBeenCalled();
    });

    it('refuses to save while a position write is in flight', async () => {
      let finishMove!: () => void;
      mockWriteServoPosition.mockImplementationOnce(
        () => new Promise<void>(res => {
          finishMove = res;
        }),
      );
      const {getByTestId, getByText, findByText} = renderWithTheme(
        <ServoCalibrationScreen {...defaultProps} />,
      );
      await waitFor(() => expect(getByText('2000 µs')).toBeTruthy());

      // Tap Closed: goes to 800 µs; its position write stays pending.
      fireEvent.press(getByTestId('btn-closed'));
      await waitFor(() => expect(mockWriteServoPosition).toHaveBeenCalled());
      fireEvent(getByTestId('btn-open'), 'longPress');
      expect(await findByText(/wait for the servo to finish moving/)).toBeTruthy();
      expect(mockSaveServoOpen).not.toHaveBeenCalled();
      finishMove();
    });
  });

  it('handles every write rejecting without unhandled rejections', async () => {
    const err = new Error('GATT write failed');
    mockWriteServoHold.mockRejectedValue(err);
    mockWriteServoPosition.mockRejectedValue(err);
    mockWriteServoRestEnabled.mockRejectedValue(err);
    mockWriteServoMoveDuration.mockRejectedValue(err);
    mockSaveServoOpen.mockRejectedValue(err);
    mockSaveServoClosed.mockRejectedValue(err);
    mockSaveServoRest.mockRejectedValue(err);

    const {getByTestId, getByText, queryAllByText, findByText} = renderWithTheme(
      <ServoCalibrationScreen {...defaultProps} />,
    );
    // Wait for the loaded values ('2000 µs' on the Open button, '500 ms'
    // movement speed) — the default position renders '1500 µs' immediately,
    // before the buttons are enabled.
    await waitFor(() => {
      expect(getByText('2000 µs')).toBeTruthy();
      expect(getByText('500 ms')).toBeTruthy();
    });

    // goToPosition: hold write fails — hold and position both revert.
    fireEvent.press(getByTestId('btn-open'));
    expect(await findByText(/move servo — write failed/)).toBeTruthy();
    expect(getByTestId('hold-switch').props.value).toBe(false);
    // Only the Open button shows 2000 µs — the position display reverted.
    expect(queryAllByText('2000 µs').length).toBe(1);

    // Rest-enabled toggle reverts to the device's value (true).
    fireEvent(getByTestId('rest-enabled-switch'), 'valueChange', false);
    expect(await findByText(/rest setting — write failed/)).toBeTruthy();
    expect(getByTestId('rest-enabled-switch').props.value).toBe(true);

    // Movement speed reverts to the last committed duration (500 ms).
    fireEvent(getByTestId('move-duration-slider'), 'slidingComplete', 2000);
    expect(await findByText(/movement speed — write failed/)).toBeTruthy();
    expect(getByText('500 ms')).toBeTruthy();
  });

  it('snaps a move duration below the firmware minimum to 2000 ms', async () => {
    const {getByTestId, getByText} = renderWithTheme(
      <ServoCalibrationScreen {...defaultProps} />,
    );
    await waitFor(() => expect(getByText('500 ms')).toBeTruthy());
    fireEvent(getByTestId('move-duration-slider'), 'slidingComplete', 1500);
    await waitFor(() =>
      expect(mockWriteServoMoveDuration).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', 2000),
    );
  });

  it('unmount unsubscribes lid state', async () => {
    const {unmount} = renderWithTheme(<ServoCalibrationScreen {...defaultProps} />);
    await waitFor(() => expect(mockSubscribeLidState).toHaveBeenCalled());
    unmount();
    await waitFor(() =>
      expect(mockUnsubscribeLidState).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF'),
    );
  });
});
