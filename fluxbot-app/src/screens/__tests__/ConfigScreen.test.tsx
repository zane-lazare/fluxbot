import React from 'react';
import {Alert} from 'react-native';
import {fireEvent, waitFor} from '@testing-library/react-native';
import {ConfigScreen, SCHEDULE_NOTE} from '../ConfigScreen';
import {renderWithTheme} from '../../test-utils/renderWithTheme';

const DEVICE_CONFIG = {
  deviceId: 'FLUX-042',
  siteId: 'WETLAND-A',
  wakeIntervalMin: 60,
  cycleOffsetMin: 0,
  baselineDurationMin: 50,
  baselineIntervalSec: 60,
  burstDurationMin: 5,
  burstIntervalSec: 6,
  startMode: 0,
};

const mockReadConfig = jest.fn().mockResolvedValue(DEVICE_CONFIG);
const mockWriteDeviceId = jest.fn().mockResolvedValue(undefined);
const mockWriteSiteId = jest.fn().mockResolvedValue(undefined);
const mockWriteWakeInterval = jest.fn().mockResolvedValue(undefined);
const mockWriteCycleOffset = jest.fn().mockResolvedValue(undefined);
const mockWriteBaselineDuration = jest.fn().mockResolvedValue(undefined);
const mockWriteBaselineInterval = jest.fn().mockResolvedValue(undefined);
const mockWriteBurstDuration = jest.fn().mockResolvedValue(undefined);
const mockWriteBurstInterval = jest.fn().mockResolvedValue(undefined);
const mockWriteStartMode = jest.fn().mockResolvedValue(undefined);
const mockWritePasskey = jest.fn().mockResolvedValue(undefined);
const mockReadIdleTimeout = jest.fn().mockResolvedValue(300);
const mockWriteIdleTimeout = jest.fn().mockResolvedValue(undefined);

jest.mock('../../ble/instance', () => ({
  getBLE: () => ({
    readConfig: mockReadConfig,
    writeDeviceId: mockWriteDeviceId,
    writeSiteId: mockWriteSiteId,
    writeWakeInterval: mockWriteWakeInterval,
    writeCycleOffset: mockWriteCycleOffset,
    writeBaselineDuration: mockWriteBaselineDuration,
    writeBaselineInterval: mockWriteBaselineInterval,
    writeBurstDuration: mockWriteBurstDuration,
    writeBurstInterval: mockWriteBurstInterval,
    writeStartMode: mockWriteStartMode,
    writePasskey: mockWritePasskey,
    readIdleTimeout: mockReadIdleTimeout,
    writeIdleTimeout: mockWriteIdleTimeout,
  }),
}));

const defaultProps = {
  route: {params: {mac: 'AA:BB:CC:DD:EE:FF'}} as any,
  navigation: {goBack: jest.fn()} as any,
};

beforeEach(() => jest.clearAllMocks());

describe('ConfigScreen', () => {
  it('readConfig called on mount', async () => {
    renderWithTheme(<ConfigScreen {...defaultProps} />);
    await waitFor(() => {
      expect(mockReadConfig).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF');
    });
  });

  it('replaces the form with a failed state when readConfig resolves null', async () => {
    mockReadConfig.mockResolvedValueOnce(null);
    const {findByTestId, getByTestId, getByDisplayValue, queryByDisplayValue, queryByTestId} =
      renderWithTheme(<ConfigScreen {...defaultProps} />);

    expect(await findByTestId('config-read-failed')).toBeTruthy();
    // The form body must not render — no zero-filled fields anywhere.
    expect(queryByTestId('config-field-device-id')).toBeNull();
    expect(queryByDisplayValue('0')).toBeNull();

    // Retry re-runs the read; the default mock then resolves the real config.
    fireEvent.press(getByTestId('config-read-failed-retry'));
    await waitFor(() => {
      expect(mockReadConfig).toHaveBeenCalledTimes(2);
      expect(getByDisplayValue('FLUX-042')).toBeTruthy();
    });
  });

  it('displays config values after load', async () => {
    const {getByDisplayValue, getByTestId} = renderWithTheme(
      <ConfigScreen {...defaultProps} />,
    );
    await waitFor(() => {
      expect(getByDisplayValue('FLUX-042')).toBeTruthy();
      expect(getByDisplayValue('WETLAND-A')).toBeTruthy();
      expect(getByTestId('config-field-wake-interval')).toBeTruthy();
    });
  });

  it('validates device ID — rejects whitespace', async () => {
    const {getByDisplayValue, findByText} = renderWithTheme(
      <ConfigScreen {...defaultProps} />,
    );
    await waitFor(() => expect(getByDisplayValue('FLUX-042')).toBeTruthy());

    fireEvent.changeText(getByDisplayValue('FLUX-042'), 'FLUX 042');

    expect(await findByText('No whitespace allowed')).toBeTruthy();
  });

  it('validates wake interval — rejects non-divisor of 1440', async () => {
    const {getByTestId, findByText} = renderWithTheme(
      <ConfigScreen {...defaultProps} />,
    );
    await waitFor(() => expect(getByTestId('config-field-wake-interval')).toBeTruthy());

    fireEvent.changeText(getByTestId('config-field-wake-interval'), '7');

    expect(
      await findByText('Must evenly divide 1440 (minutes in a day)'),
    ).toBeTruthy();
  });

  it('cross-field chain: wake change invalidates cycle offset', async () => {
    const {getByTestId, findByText, queryByText} = renderWithTheme(
      <ConfigScreen {...defaultProps} />,
    );
    await waitFor(
      () => expect(getByTestId('config-field-wake-interval')).toBeTruthy(),
    );

    fireEvent.changeText(getByTestId('config-field-cycle-offset'), '30');
    expect(queryByText(/Must be less than wake interval/)).toBeNull();

    fireEvent.changeText(getByTestId('config-field-wake-interval'), '20');

    expect(
      await findByText('Must be less than wake interval (20)'),
    ).toBeTruthy();
  });

  it('cross-field chain: duration sum exceeds wake', async () => {
    const {getByDisplayValue, getByTestId, findByText} = renderWithTheme(
      <ConfigScreen {...defaultProps} />,
    );
    await waitFor(
      () => expect(getByDisplayValue('FLUX-042')).toBeTruthy(),
      {timeout: 20000},
    );

    fireEvent.changeText(getByTestId('config-field-baseline-duration'), '40');
    fireEvent.changeText(getByTestId('config-field-burst-duration'), '30');

    expect(
      await findByText(
        'Baseline (40) + Burst (30) = 70 min exceeds wake interval (60)',
      ),
    ).toBeTruthy();
  }, 30000);

  it('shows derived sample counts', async () => {
    const {findByText} = renderWithTheme(<ConfigScreen {...defaultProps} />);
    expect(await findByText(/50 baseline \/ 50 burst samples/)).toBeTruthy();
  });

  it('save button writes only changed fields', async () => {
    const {getByDisplayValue, getByTestId} = renderWithTheme(
      <ConfigScreen {...defaultProps} />,
    );
    await waitFor(() => expect(getByDisplayValue('FLUX-042')).toBeTruthy());

    fireEvent.changeText(getByDisplayValue('FLUX-042'), 'FLUX-099');

    fireEvent.press(getByTestId('save-button'));

    await waitFor(() => {
      expect(mockWriteDeviceId).toHaveBeenCalledWith(
        'AA:BB:CC:DD:EE:FF',
        'FLUX-099',
      );
    });

    expect(mockWriteSiteId).not.toHaveBeenCalled();
    expect(mockWriteWakeInterval).not.toHaveBeenCalled();
    expect(mockWriteCycleOffset).not.toHaveBeenCalled();
    expect(mockWriteBaselineDuration).not.toHaveBeenCalled();
    expect(mockWriteBaselineInterval).not.toHaveBeenCalled();
    expect(mockWriteBurstDuration).not.toHaveBeenCalled();
    expect(mockWriteBurstInterval).not.toHaveBeenCalled();
    expect(mockWriteStartMode).not.toHaveBeenCalled();
  });

  it('keeps the site ID as typed and writes it upper-cased', async () => {
    const {getByDisplayValue, getByTestId} = renderWithTheme(
      <ConfigScreen {...defaultProps} />,
    );
    await waitFor(() => expect(getByDisplayValue('FLUX-042')).toBeTruthy());
    const site = getByTestId('config-field-site-id');
    // The keyboard makes the capitals; the field never rewrites a keystroke.
    expect(site.props).toMatchObject({autoCapitalize: 'characters', autoCorrect: false, spellCheck: false});
    expect(getByTestId('config-field-device-id').props).toMatchObject({autoCorrect: false, spellCheck: false});

    fireEvent.changeText(site, 'desk');
    expect(getByTestId('config-field-site-id').props.value).toBe('desk');

    fireEvent.press(getByTestId('save-button'));
    await waitFor(() => {
      expect(mockWriteSiteId).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', 'DESK');
    });
  });

  it('save disabled when validation fails', async () => {
    const {getByDisplayValue, getByTestId} = renderWithTheme(
      <ConfigScreen {...defaultProps} />,
    );
    await waitFor(() => expect(getByDisplayValue('FLUX-042')).toBeTruthy());

    fireEvent.changeText(getByDisplayValue('FLUX-042'), 'FLUX 042');

    fireEvent.press(getByTestId('save-button'));

    expect(mockWriteDeviceId).not.toHaveBeenCalled();
  });

  it('writes durations before wake interval when wake is shrinking', async () => {
    // Firmware validates baseline+burst <= wake on EVERY write against the
    // partially-updated config: a shrinking schedule must land durations first.
    mockReadConfig.mockResolvedValueOnce({
      ...DEVICE_CONFIG,
      wakeIntervalMin: 60,
      baselineDurationMin: 20,
      burstDurationMin: 20,
    });
    const {getByDisplayValue, getByTestId} = renderWithTheme(
      <ConfigScreen {...defaultProps} />,
    );
    await waitFor(() => expect(getByDisplayValue('FLUX-042')).toBeTruthy());

    fireEvent.changeText(getByTestId('config-field-wake-interval'), '30');
    fireEvent.changeText(getByTestId('config-field-baseline-duration'), '10');
    fireEvent.changeText(getByTestId('config-field-burst-duration'), '10');

    fireEvent.press(getByTestId('save-button'));

    await waitFor(() => expect(mockWriteWakeInterval).toHaveBeenCalled());

    const wakeOrder = mockWriteWakeInterval.mock.invocationCallOrder[0];
    expect(mockWriteBaselineDuration.mock.invocationCallOrder[0]).toBeLessThan(
      wakeOrder,
    );
    expect(mockWriteBurstDuration.mock.invocationCallOrder[0]).toBeLessThan(
      wakeOrder,
    );
  });

  it('writes wake interval before durations when wake is growing', async () => {
    mockReadConfig.mockResolvedValueOnce({
      ...DEVICE_CONFIG,
      wakeIntervalMin: 30,
      baselineDurationMin: 10,
      burstDurationMin: 10,
    });
    const {getByDisplayValue, getByTestId} = renderWithTheme(
      <ConfigScreen {...defaultProps} />,
    );
    await waitFor(() => expect(getByDisplayValue('FLUX-042')).toBeTruthy());

    fireEvent.changeText(getByTestId('config-field-wake-interval'), '60');
    fireEvent.changeText(getByTestId('config-field-baseline-duration'), '20');
    fireEvent.changeText(getByTestId('config-field-burst-duration'), '20');

    fireEvent.press(getByTestId('save-button'));

    await waitFor(() => expect(mockWriteBurstDuration).toHaveBeenCalled());

    const wakeOrder = mockWriteWakeInterval.mock.invocationCallOrder[0];
    expect(wakeOrder).toBeLessThan(
      mockWriteBaselineDuration.mock.invocationCallOrder[0],
    );
    expect(wakeOrder).toBeLessThan(
      mockWriteBurstDuration.mock.invocationCallOrder[0],
    );
  });

  it('constant wake, budget swap: shrinking burst is written before growing baseline', async () => {
    // wake unchanged at 60, baseline 20->45, burst 20->10. Any order that
    // writes the growing baseline first hits 45+20=65 > 60 -> 0x13, and a
    // retry recomputes the same losing order forever. Shrink-first always
    // works: burst 10 (20+10<=60), then baseline 45 (45+10<=60).
    mockReadConfig.mockResolvedValueOnce({
      ...DEVICE_CONFIG,
      wakeIntervalMin: 60,
      baselineDurationMin: 20,
      burstDurationMin: 20,
    });
    const {getByDisplayValue, getByTestId} = renderWithTheme(
      <ConfigScreen {...defaultProps} />,
    );
    await waitFor(() => expect(getByDisplayValue('FLUX-042')).toBeTruthy());

    fireEvent.changeText(getByTestId('config-field-baseline-duration'), '45');
    fireEvent.changeText(getByTestId('config-field-burst-duration'), '10');

    fireEvent.press(getByTestId('save-button'));

    await waitFor(() => expect(mockWriteBaselineDuration).toHaveBeenCalled());

    expect(mockWriteBurstDuration.mock.invocationCallOrder[0]).toBeLessThan(
      mockWriteBaselineDuration.mock.invocationCallOrder[0],
    );
    expect(mockWriteWakeInterval).not.toHaveBeenCalled();
  });

  it('non-0x13 write failure keeps the form AND original untouched (no resync)', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert');
    const {getByDisplayValue, getByTestId} = renderWithTheme(
      <ConfigScreen {...defaultProps} />,
    );
    await waitFor(() => expect(getByDisplayValue('FLUX-042')).toBeTruthy());

    fireEvent.changeText(getByTestId('config-field-baseline-duration'), '10');

    // status=133 (generic GATT failure, not 0x13/19) must not trigger a resync.
    mockWriteBaselineDuration.mockRejectedValueOnce(
      new Error('Write failed status=133'),
    );

    fireEvent.press(getByTestId('save-button'));

    await waitFor(() =>
      expect(alertSpy).toHaveBeenCalledWith(
        'Save Failed',
        'Write failed status=133',
      ),
    );

    // No resync read and no verify read — only the initial load.
    expect(mockReadConfig).toHaveBeenCalledTimes(1);
    // Form keeps the edit.
    expect(getByTestId('config-field-baseline-duration').props.value).toBe('10');
    // original is untouched too: the same diff is still pending, so a retry
    // writes the field again.
    fireEvent.press(getByTestId('save-button'));
    await waitFor(() =>
      expect(mockWriteBaselineDuration).toHaveBeenCalledTimes(2),
    );
  });

  it('status=3 (device on defaults) alerts the defaults message, no resync, form kept', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert');
    const {getByDisplayValue, getByTestId} = renderWithTheme(
      <ConfigScreen {...defaultProps} />,
    );
    await waitFor(() => expect(getByDisplayValue('FLUX-042')).toBeTruthy());
    fireEvent.changeText(getByTestId('config-field-baseline-duration'), '10');
    mockWriteBaselineDuration.mockRejectedValueOnce(
      new Error('Error writing 464c5558-0014-1000-8000-00805f9b34fb status=3'),
    );
    fireEvent.press(getByTestId('save-button'));
    await waitFor(() =>
      expect(alertSpy).toHaveBeenCalledWith(
        'Save Failed',
        expect.stringContaining('running on default settings'),
      ),
    );
    expect(mockReadConfig).toHaveBeenCalledTimes(1);
    expect(getByTestId('config-field-baseline-duration').props.value).toBe('10');
  });

  it('0x13 resync keeps the edited form values and updates original', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert');
    const {getByDisplayValue, getByTestId} = renderWithTheme(
      <ConfigScreen {...defaultProps} />,
    );
    await waitFor(() => expect(getByDisplayValue('FLUX-042')).toBeTruthy());

    // Shrink wake and baseline, grow burst: write order is baseline (shrink
    // group), wake, burst (grow group).
    fireEvent.changeText(getByTestId('config-field-wake-interval'), '30');
    fireEvent.changeText(getByTestId('config-field-baseline-duration'), '10');
    fireEvent.changeText(getByTestId('config-field-burst-duration'), '10');

    // Baseline and wake writes land; the burst write is rejected with 0x13.
    mockWriteBurstDuration.mockRejectedValueOnce(
      new Error('Write failed status=19'),
    );
    // The resync re-read returns what actually applied on the device.
    const actualOnDevice = {
      ...DEVICE_CONFIG,
      wakeIntervalMin: 30,
      baselineDurationMin: 10,
    };
    mockReadConfig.mockResolvedValueOnce(actualOnDevice);

    fireEvent.press(getByTestId('save-button'));

    await waitFor(() => expect(alertSpy).toHaveBeenCalled());

    // The alert names the rejected field.
    expect(alertSpy).toHaveBeenCalledWith(
      'Save Failed',
      expect.stringContaining('Burst duration'),
    );

    // The form still shows the user's edits — not the device's actual config.
    expect(getByTestId('config-field-wake-interval').props.value).toBe('30');
    expect(getByTestId('config-field-baseline-duration').props.value).toBe('10');
    expect(getByTestId('config-field-burst-duration').props.value).toBe('10');

    // original was resynced to the device's actual config: setting the form
    // back to those exact values means "no change", so save writes nothing.
    fireEvent.changeText(getByTestId('config-field-burst-duration'), '5');
    fireEvent.press(getByTestId('save-button'));

    // Only the initial load + the resync read — no verify read from a new save.
    await waitFor(() => expect(mockReadConfig).toHaveBeenCalledTimes(2));
    expect(mockWriteWakeInterval).toHaveBeenCalledTimes(1);
    expect(mockWriteBaselineDuration).toHaveBeenCalledTimes(1);
    expect(mockWriteBurstDuration).toHaveBeenCalledTimes(1);
  });

  it('a card save failure (ATT 0x0E) gets its own message and resyncs like 0x13', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert');
    const {getByDisplayValue, getByTestId} = renderWithTheme(
      <ConfigScreen {...defaultProps} />,
    );
    await waitFor(() => expect(getByDisplayValue('FLUX-042')).toBeTruthy());

    fireEvent.changeText(getByDisplayValue('FLUX-042'), 'FLUX-099');
    mockWriteDeviceId.mockRejectedValueOnce(new Error('Write failed status=14'));

    fireEvent.press(getByTestId('save-button'));
    await waitFor(() => expect(alertSpy).toHaveBeenCalled());

    const message = alertSpy.mock.calls[0][1] as string;
    expect(message).toMatch(/^Save failed on the card/);
    expect(message).toContain('Device ID');
    expect(message).not.toMatch(/rejected/);
    // Resynced from the device, form edits kept.
    expect(mockReadConfig).toHaveBeenCalledTimes(2);
    expect(getByTestId('config-field-device-id').props.value).toBe('FLUX-099');
    alertSpy.mockRestore();
  });

  it('a save refused with ATT 0x81 (card swapped) shows the card-swap message', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert');
    const {getByDisplayValue, getByTestId} = renderWithTheme(<ConfigScreen {...defaultProps} />);
    await waitFor(() => expect(getByDisplayValue('FLUX-042')).toBeTruthy());
    fireEvent.changeText(getByDisplayValue('FLUX-042'), 'FLUX-099');
    mockWriteDeviceId.mockRejectedValueOnce(new Error('Write failed status=129'));
    fireEvent.press(getByTestId('save-button'));
    await waitFor(() => expect(alertSpy).toHaveBeenCalled());
    expect(alertSpy.mock.calls[0][1]).toMatch(/^The SD card was changed/);
    alertSpy.mockRestore();
  });

  it('shows passkey change button', async () => {
    const {findByText} = renderWithTheme(<ConfigScreen {...defaultProps} />);
    expect(await findByText('Change...')).toBeTruthy();
  });

  it('cancel button calls navigation.goBack', async () => {
    const goBack = jest.fn();
    const props = {
      ...defaultProps,
      navigation: {goBack} as any,
    };
    const {getByTestId, getByDisplayValue} = renderWithTheme(
      <ConfigScreen {...props} />,
    );
    await waitFor(() => expect(getByDisplayValue('FLUX-042')).toBeTruthy());

    fireEvent.press(getByTestId('cancel-button'));

    expect(goBack).toHaveBeenCalled();
  });
});

describe('schedule note', () => {
  it('shows after a save that changed a schedule field', async () => {
    const {getByDisplayValue, getByTestId, queryByTestId} = renderWithTheme(
      <ConfigScreen {...defaultProps} />,
    );
    await waitFor(() => expect(getByDisplayValue('FLUX-042')).toBeTruthy());
    expect(queryByTestId('config-schedule-note')).toBeNull();

    fireEvent.changeText(getByTestId('config-field-burst-interval'), '12');
    mockReadConfig.mockResolvedValueOnce({...DEVICE_CONFIG, burstIntervalSec: 12});
    fireEvent.press(getByTestId('save-button'));

    await waitFor(() => expect(getByTestId('config-schedule-note')).toBeTruthy());
    expect(getByTestId('config-schedule-note').props.children).toBe(SCHEDULE_NOTE);
    expect(mockWriteBurstInterval).toHaveBeenCalledWith(expect.any(String), 12);
  });

  it('does not show after a save that changed only Device ID', async () => {
    const {getByDisplayValue, getByTestId, queryByTestId} = renderWithTheme(
      <ConfigScreen {...defaultProps} />,
    );
    await waitFor(() => expect(getByDisplayValue('FLUX-042')).toBeTruthy());
    fireEvent.changeText(getByTestId('config-field-device-id'), 'FLUX-043');
    mockReadConfig.mockResolvedValueOnce({...DEVICE_CONFIG, deviceId: 'FLUX-043'});
    fireEvent.press(getByTestId('save-button'));
    await waitFor(() => expect(mockWriteDeviceId).toHaveBeenCalled());
    await waitFor(() => expect(getByDisplayValue('FLUX-043')).toBeTruthy());
    expect(queryByTestId('config-schedule-note')).toBeNull();
  });

  it('hides again once the user edits a field', async () => {
    const {getByDisplayValue, getByTestId, queryByTestId} = renderWithTheme(
      <ConfigScreen {...defaultProps} />,
    );
    await waitFor(() => expect(getByDisplayValue('FLUX-042')).toBeTruthy());
    fireEvent.changeText(getByTestId('config-field-burst-interval'), '12');
    mockReadConfig.mockResolvedValueOnce({...DEVICE_CONFIG, burstIntervalSec: 12});
    fireEvent.press(getByTestId('save-button'));
    await waitFor(() => expect(getByTestId('config-schedule-note')).toBeTruthy());

    fireEvent.changeText(getByTestId('config-field-site-id'), 'PLOT-9');
    expect(queryByTestId('config-schedule-note')).toBeNull();
  });

  describe('duration validation', () => {
    const cases: Array<[string, string]> = [
      ['', 'Required'],
      ['0', 'Minimum 1 minute'],
      ['721', 'Maximum 720 minutes'],
      ['12abc', 'Whole minutes only'],
    ];
    it.each(cases)('burst duration %p shows %p and blocks Save', async (value, error) => {
      const {getByTestId, findByText} = renderWithTheme(<ConfigScreen {...defaultProps} />);
      await waitFor(() => expect(getByTestId('config-field-burst-duration')).toBeTruthy());

      fireEvent.changeText(getByTestId('config-field-burst-duration'), value);
      expect(await findByText(error)).toBeTruthy();

      fireEvent.press(getByTestId('save-button'));
      expect(mockWriteBurstDuration).not.toHaveBeenCalled();
    });

    it('a blank baseline duration blocks Save too', async () => {
      const {getByTestId, findByText} = renderWithTheme(<ConfigScreen {...defaultProps} />);
      await waitFor(() => expect(getByTestId('config-field-baseline-duration')).toBeTruthy());

      fireEvent.changeText(getByTestId('config-field-baseline-duration'), '');
      expect(await findByText('Required')).toBeTruthy();
      fireEvent.press(getByTestId('save-button'));
      expect(mockWriteBaselineDuration).not.toHaveBeenCalled();
    });
  });

  describe('idle timeout', () => {
    it('shows the device value and writes a changed one', async () => {
      const {getByTestId, getByDisplayValue} = renderWithTheme(<ConfigScreen {...defaultProps} />);
      await waitFor(() => expect(getByDisplayValue('300')).toBeTruthy());

      mockReadIdleTimeout.mockResolvedValue(120);
      fireEvent.changeText(getByTestId('config-field-idle-timeout'), '120');
      fireEvent.press(getByTestId('save-button'));

      await waitFor(() => {
        expect(mockWriteIdleTimeout).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', 120);
      });
      expect(mockWriteDeviceId).not.toHaveBeenCalled();
      mockReadIdleTimeout.mockResolvedValue(300);
    });

    it('accepts 0 (never)', async () => {
      const {getByTestId, getByDisplayValue} = renderWithTheme(<ConfigScreen {...defaultProps} />);
      await waitFor(() => expect(getByDisplayValue('300')).toBeTruthy());

      fireEvent.changeText(getByTestId('config-field-idle-timeout'), '0');
      fireEvent.press(getByTestId('save-button'));
      await waitFor(() => {
        expect(mockWriteIdleTimeout).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', 0);
      });
    });

    it.each(['30', '3601', ''])('rejects %p and blocks Save', async value => {
      const {getByTestId, getByDisplayValue, findByText} = renderWithTheme(
        <ConfigScreen {...defaultProps} />,
      );
      await waitFor(() => expect(getByDisplayValue('300')).toBeTruthy());

      fireEvent.changeText(getByTestId('config-field-idle-timeout'), value);
      expect(await findByText(value === '' ? 'Required' : '0 (never) or 60–3600 seconds')).toBeTruthy();
      fireEvent.press(getByTestId('save-button'));
      expect(mockWriteIdleTimeout).not.toHaveBeenCalled();
    });

    it('a failed idle read hides only that field; the rest of the form saves', async () => {
      mockReadIdleTimeout.mockResolvedValueOnce(null);
      const {getByTestId, getByDisplayValue, queryByTestId} = renderWithTheme(
        <ConfigScreen {...defaultProps} />,
      );
      await waitFor(() => expect(getByDisplayValue('FLUX-042')).toBeTruthy());
      expect(queryByTestId('config-field-idle-timeout')).toBeNull();
      expect(getByTestId('config-idle-timeout-unavailable')).toBeTruthy();

      fireEvent.changeText(getByDisplayValue('FLUX-042'), 'FLUX-099');
      fireEvent.press(getByTestId('save-button'));
      await waitFor(() => expect(mockWriteDeviceId).toHaveBeenCalled());
      expect(mockWriteIdleTimeout).not.toHaveBeenCalled();
    });
  });
});
