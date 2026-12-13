import React from 'react';
import {Alert} from 'react-native';
import {act, fireEvent, waitFor} from '@testing-library/react-native';
import {renderWithTheme} from '../../test-utils/renderWithTheme';
import {CO2CalibrationScreen, CAL_POLL_MAX, RECORD_POLL_MAX} from '../CO2CalibrationScreen';
import {CO2CalStatus} from '../../models/types';
import {isSessionHeld} from '../../ble/SessionLifecycle';
import {
  CAL_KIND,
  CAL_RESULT,
  CalibrationRecord,
  calibrationDate,
} from '../../ble/calRecord';

const mockCalibrateCO2 = jest.fn();
const mockRestoreFactory = jest.fn();
const mockReadCalStatus = jest.fn();
const mockReadLastCal = jest.fn();
const mockGetCached = jest.fn();
const mockGetLatestCal = jest.fn();
const mockInsertCal = jest.fn();

jest.mock('../../ble/instance', () => ({
  getBLE: () => ({
    calibrateCO2: mockCalibrateCO2,
    restoreCO2FactoryCalibration: mockRestoreFactory,
    readCO2CalStatus: mockReadCalStatus,
    readLastCalibration: mockReadLastCal,
    getCachedDevice: mockGetCached,
  }),
}));

// The screen sleeps 2 s between status reads; resolve at once so the poll
// loop runs in microtasks.
jest.mock('../../util/sleep', () => ({
  sleep: () => Promise.resolve(),
}));

jest.mock('../../data/database', () => ({
  getDevice: jest.fn().mockResolvedValue({device_id: 'TEST-DEV', site_id: 'S1'}),
  getLatestCalibration: (...a: any[]) => mockGetLatestCal(...a),
  insertCalibration: (...a: any[]) => mockInsertCal(...a),
}));

// A background calibration record as parseCalRecord returns it. Expected
// date text goes through calibrationDate, so the test is time-zone free.
function calRecord(overrides: Partial<CalibrationRecord> = {}): CalibrationRecord {
  return {
    kind: CAL_KIND.BACKGROUND,
    result: CAL_RESULT.BACKGROUND_OK,
    flags: 0x0f,
    timestamp: Date.UTC(2026, 10, 29, 14, 5) / 1000,
    rtcValid: true,
    co2BeforePpm: 412,
    co2AfterPpm: 401,
    pressureHpa: 1012.3,
    temperatureC: 21.4,
    firmwareVersion: '0.19.0',
    ...overrides,
  };
}

const MAC = 'AA:BB:CC:DD:EE:FF';
const defaultProps = {
  route: {params: {mac: MAC}} as any,
  navigation: {goBack: jest.fn()} as any,
};

// Make the next Alert.alert press the button with this label.
function answerAlert(label: string) {
  return jest.spyOn(Alert, 'alert').mockImplementation((_t, _m, btns: any) => {
    btns?.find((b: any) => b.text === label)?.onPress?.();
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockCalibrateCO2.mockReset();
  mockRestoreFactory.mockReset();
  mockReadCalStatus.mockReset();
  mockReadLastCal.mockReset().mockResolvedValue(null);
  mockGetCached.mockReset().mockReturnValue(null);
  mockGetLatestCal.mockReset().mockResolvedValue(null);
  mockInsertCal.mockReset().mockResolvedValue(true);
});

describe('CO2CalibrationScreen', () => {
  it('renders the Calibrate and Restore buttons', () => {
    const {getByTestId} = renderWithTheme(
      <CO2CalibrationScreen {...defaultProps} />,
    );
    expect(getByTestId('calibrate-button')).toBeTruthy();
    expect(getByTestId('restore-factory-button')).toBeTruthy();
  });

  it('shows the confirmation alert before calibrating', () => {
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const {getByTestId} = renderWithTheme(
      <CO2CalibrationScreen {...defaultProps} />,
    );
    fireEvent.press(getByTestId('calibrate-button'));
    expect(alertSpy).toHaveBeenCalledWith(
      'Confirm Calibration',
      'Is the sensor exposed to fresh outdoor air? The CO₂ level should be ~400 ppm.',
      expect.any(Array),
    );
    expect(mockCalibrateCO2).not.toHaveBeenCalled();
    alertSpy.mockRestore();
  });

  it('writes, polls, and shows the confirmed result', async () => {
    mockCalibrateCO2.mockResolvedValue(undefined);
    mockReadCalStatus
      .mockResolvedValueOnce(CO2CalStatus.InProgress)
      .mockResolvedValueOnce(CO2CalStatus.InProgress)
      .mockResolvedValueOnce(CO2CalStatus.BackgroundOk);
    const alertSpy = answerAlert('Calibrate');
    const {getByTestId} = renderWithTheme(
      <CO2CalibrationScreen {...defaultProps} />,
    );
    await act(async () => {
      fireEvent.press(getByTestId('calibrate-button'));
    });
    await waitFor(() => {
      expect(getByTestId('calibration-result-bg-ok')).toBeTruthy();
    });
    expect(mockCalibrateCO2).toHaveBeenCalledWith(MAC);
    expect(mockReadCalStatus).toHaveBeenCalledTimes(3);
    alertSpy.mockRestore();
  });

  it('shows the failure message when the device reports failed', async () => {
    mockCalibrateCO2.mockResolvedValue(undefined);
    mockReadCalStatus
      .mockResolvedValueOnce(CO2CalStatus.InProgress)
      .mockResolvedValueOnce(CO2CalStatus.Failed);
    const alertSpy = answerAlert('Calibrate');
    const {getByTestId} = renderWithTheme(
      <CO2CalibrationScreen {...defaultProps} />,
    );
    await act(async () => {
      fireEvent.press(getByTestId('calibrate-button'));
    });
    await waitFor(() => {
      expect(getByTestId('calibration-result-failed')).toBeTruthy();
    });
    expect(getByTestId('calibration-result-failed').props.children).toContain(
      'restore factory calibration',
    );
    alertSpy.mockRestore();
  });

  it('times out after CAL_POLL_MAX polls with no result', async () => {
    mockCalibrateCO2.mockResolvedValue(undefined);
    mockReadCalStatus.mockResolvedValue(CO2CalStatus.InProgress);
    const alertSpy = answerAlert('Calibrate');
    const {getByTestId} = renderWithTheme(
      <CO2CalibrationScreen {...defaultProps} />,
    );
    await act(async () => {
      fireEvent.press(getByTestId('calibrate-button'));
    });
    await waitFor(() => {
      expect(getByTestId('calibration-result-timeout')).toBeTruthy();
    });
    expect(mockReadCalStatus).toHaveBeenCalledTimes(CAL_POLL_MAX);
    alertSpy.mockRestore();
  });

  it('a busy device (ATT 0xFE) says so and never polls', async () => {
    mockCalibrateCO2.mockRejectedValue(
      new Error('Error writing 464c5558-001c-1000-8000-00805f9b34fb status=254'),
    );
    const alertSpy = answerAlert('Calibrate');
    const {getByTestId} = renderWithTheme(
      <CO2CalibrationScreen {...defaultProps} />,
    );
    await act(async () => {
      fireEvent.press(getByTestId('calibrate-button'));
    });
    await waitFor(() => {
      expect(getByTestId('calibration-result-busy')).toBeTruthy();
    });
    expect(mockReadCalStatus).not.toHaveBeenCalled();
    alertSpy.mockRestore();
  });

  it('a calibration refused with the lid closed (ATT 0x13) says to open the lid, and never polls', async () => {
    mockCalibrateCO2.mockRejectedValue(
      new Error('Error writing 464c5558-001c-1000-8000-00805f9b34fb status=19'),
    );
    const alertSpy = answerAlert('Calibrate');
    const {getByTestId, getByText} = renderWithTheme(
      <CO2CalibrationScreen {...defaultProps} />,
    );
    await act(async () => {
      fireEvent.press(getByTestId('calibrate-button'));
    });
    await waitFor(() => {
      expect(getByTestId('calibration-result-lid-closed')).toBeTruthy();
    });
    expect(getByText(/lid reads closed/)).toBeTruthy();
    expect(mockReadCalStatus).not.toHaveBeenCalled();
    alertSpy.mockRestore();
  });

  it('restore asks for confirmation and runs on Restore', async () => {
    mockRestoreFactory.mockResolvedValue(undefined);
    mockReadCalStatus.mockResolvedValueOnce(CO2CalStatus.FactoryRestored);
    const alertSpy = answerAlert('Restore');
    const {getByTestId} = renderWithTheme(
      <CO2CalibrationScreen {...defaultProps} />,
    );
    await act(async () => {
      fireEvent.press(getByTestId('restore-factory-button'));
    });
    expect(alertSpy).toHaveBeenCalledWith(
      'Restore Factory Calibration',
      expect.any(String),
      expect.any(Array),
    );
    await waitFor(() => {
      expect(getByTestId('calibration-result-restored')).toBeTruthy();
    });
    expect(mockRestoreFactory).toHaveBeenCalledWith(MAC);
    expect(mockCalibrateCO2).not.toHaveBeenCalled();
    alertSpy.mockRestore();
  });

  it('cancelling the restore sends nothing', async () => {
    const alertSpy = answerAlert('Cancel');
    const {getByTestId, queryByTestId} = renderWithTheme(
      <CO2CalibrationScreen {...defaultProps} />,
    );
    await act(async () => {
      fireEvent.press(getByTestId('restore-factory-button'));
    });
    expect(mockRestoreFactory).not.toHaveBeenCalled();
    expect(mockReadCalStatus).not.toHaveBeenCalled();
    expect(queryByTestId('calibration-running')).toBeNull();
    alertSpy.mockRestore();
  });

  it('holds the BLE session while polling and releases it on the result', async () => {
    mockCalibrateCO2.mockResolvedValue(undefined);
    let resolveRead!: (v: CO2CalStatus) => void;
    mockReadCalStatus.mockImplementationOnce(
      () => new Promise(r => { resolveRead = r; }),
    );
    const alertSpy = answerAlert('Calibrate');
    const {getByTestId} = renderWithTheme(
      <CO2CalibrationScreen {...defaultProps} />,
    );
    expect(isSessionHeld()).toBe(false);
    await act(async () => {
      fireEvent.press(getByTestId('calibrate-button'));
    });
    await waitFor(() => expect(mockReadCalStatus).toHaveBeenCalledTimes(1));
    expect(isSessionHeld()).toBe(true);
    await act(async () => {
      resolveRead(CO2CalStatus.BackgroundOk);
    });
    await waitFor(() => {
      expect(getByTestId('calibration-result-bg-ok')).toBeTruthy();
    });
    expect(isSessionHeld()).toBe(false);
    alertSpy.mockRestore();
  });

  it('unmounting mid-poll releases the session hold', async () => {
    mockCalibrateCO2.mockResolvedValue(undefined);
    let resolveRead!: (v: CO2CalStatus) => void;
    mockReadCalStatus.mockImplementationOnce(
      () => new Promise(r => { resolveRead = r; }),
    );
    const alertSpy = answerAlert('Calibrate');
    const {getByTestId, unmount} = renderWithTheme(
      <CO2CalibrationScreen {...defaultProps} />,
    );
    await act(async () => {
      fireEvent.press(getByTestId('calibrate-button'));
    });
    await waitFor(() => expect(mockReadCalStatus).toHaveBeenCalledTimes(1));
    expect(isSessionHeld()).toBe(true);
    unmount();
    expect(isSessionHeld()).toBe(false);
    await act(async () => {
      resolveRead(CO2CalStatus.InProgress);
    });
    expect(mockReadCalStatus).toHaveBeenCalledTimes(1);
    expect(isSessionHeld()).toBe(false);
    alertSpy.mockRestore();
  });

  describe('Last calibrated line', () => {
    it('shows the record read at connect', async () => {
      const rec = calRecord();
      mockGetCached.mockReturnValue({lastCalibration: rec});
      const {getByTestId} = renderWithTheme(
        <CO2CalibrationScreen {...defaultProps} />,
      );
      await waitFor(() => expect(mockGetLatestCal).toHaveBeenCalledWith(MAC));
      expect(getByTestId('last-calibrated-value').props.children).toBe(
        `${calibrationDate(rec)}, fresh-air calibration`,
      );
    });

    it('says Never when the device has recorded no calibration', async () => {
      mockGetCached.mockReturnValue({lastCalibration: 'none'});
      const {getByTestId} = renderWithTheme(
        <CO2CalibrationScreen {...defaultProps} />,
      );
      await waitFor(() => expect(mockGetLatestCal).toHaveBeenCalled());
      expect(getByTestId('last-calibrated-value').props.children).toBe('Never');
    });

    it('falls back to the newest stored record when there is no BLE answer', async () => {
      const rec = calRecord({result: CAL_RESULT.FACTORY_RESTORED, kind: CAL_KIND.FACTORY});
      mockGetLatestCal.mockResolvedValue({...rec, deviceMac: MAC, deviceId: 'TEST-DEV'});
      const {getByTestId} = renderWithTheme(
        <CO2CalibrationScreen {...defaultProps} />,
      );
      await waitFor(() => {
        expect(getByTestId('last-calibrated-value').props.children).toBe(
          `${calibrationDate(rec)}, factory calibration restored`,
        );
      });
    });

    it('says Unknown on old firmware with nothing stored', async () => {
      const {getByTestId} = renderWithTheme(
        <CO2CalibrationScreen {...defaultProps} />,
      );
      await waitFor(() => expect(mockGetLatestCal).toHaveBeenCalled());
      expect(getByTestId('last-calibrated-value').props.children).toBe('Unknown');
    });

    it('after a result, re-reads until the new record appears, stores and shows it', async () => {
      const old = calRecord({timestamp: Date.UTC(2026, 9, 1, 9, 0) / 1000});
      const fresh = calRecord();
      mockGetCached.mockReturnValue({lastCalibration: old});
      mockCalibrateCO2.mockResolvedValue(undefined);
      mockReadCalStatus.mockResolvedValueOnce(CO2CalStatus.BackgroundOk);
      // The device reports the result before it stores the record.
      mockReadLastCal
        .mockResolvedValueOnce(old)
        .mockResolvedValueOnce(old)
        .mockResolvedValueOnce(fresh);
      const alertSpy = answerAlert('Calibrate');
      const {getByTestId} = renderWithTheme(
        <CO2CalibrationScreen {...defaultProps} />,
      );
      await act(async () => {
        fireEvent.press(getByTestId('calibrate-button'));
      });
      await waitFor(() => {
        expect(getByTestId('last-calibrated-value').props.children).toBe(
          `${calibrationDate(fresh)}, fresh-air calibration`,
        );
      });
      expect(mockReadLastCal).toHaveBeenCalledTimes(3);
      expect(mockInsertCal).toHaveBeenCalledWith(MAC, 'TEST-DEV', fresh);
      expect(isSessionHeld()).toBe(false);
      alertSpy.mockRestore();
    });

    it('records a failed calibration too', async () => {
      const failed = calRecord({result: CAL_RESULT.FAILED, co2AfterPpm: null, flags: 0x0d});
      mockGetCached.mockReturnValue({lastCalibration: 'none'});
      mockCalibrateCO2.mockResolvedValue(undefined);
      mockReadCalStatus.mockResolvedValueOnce(CO2CalStatus.Failed);
      mockReadLastCal.mockResolvedValueOnce(failed);
      const alertSpy = answerAlert('Calibrate');
      const {getByTestId} = renderWithTheme(
        <CO2CalibrationScreen {...defaultProps} />,
      );
      await act(async () => {
        fireEvent.press(getByTestId('calibrate-button'));
      });
      await waitFor(() => expect(mockInsertCal).toHaveBeenCalledWith(MAC, 'TEST-DEV', failed));
      expect(getByTestId('last-calibrated-value').props.children).toBe(
        `${calibrationDate(failed)}, fresh-air calibration failed`,
      );
      alertSpy.mockRestore();
    });

    it('gives up after RECORD_POLL_MAX reads when no new record appears', async () => {
      const old = calRecord();
      mockGetCached.mockReturnValue({lastCalibration: old});
      mockCalibrateCO2.mockResolvedValue(undefined);
      mockReadCalStatus.mockResolvedValueOnce(CO2CalStatus.BackgroundOk);
      mockReadLastCal.mockResolvedValue(old);
      const alertSpy = answerAlert('Calibrate');
      const {getByTestId} = renderWithTheme(
        <CO2CalibrationScreen {...defaultProps} />,
      );
      await act(async () => {
        fireEvent.press(getByTestId('calibrate-button'));
      });
      await waitFor(() => expect(mockReadLastCal).toHaveBeenCalledTimes(RECORD_POLL_MAX));
      await waitFor(() => expect(isSessionHeld()).toBe(false));
      expect(mockInsertCal).not.toHaveBeenCalled();
      alertSpy.mockRestore();
    });

    it('stops at once on firmware without the characteristic', async () => {
      mockCalibrateCO2.mockResolvedValue(undefined);
      mockReadCalStatus.mockResolvedValueOnce(CO2CalStatus.BackgroundOk);
      const alertSpy = answerAlert('Calibrate');
      const {getByTestId} = renderWithTheme(
        <CO2CalibrationScreen {...defaultProps} />,
      );
      await act(async () => {
        fireEvent.press(getByTestId('calibrate-button'));
      });
      await waitFor(() => {
        expect(getByTestId('calibration-result-bg-ok')).toBeTruthy();
      });
      // One read for the "before" record (none at connect), one after the result.
      expect(mockReadLastCal).toHaveBeenCalledTimes(2);
      expect(mockInsertCal).not.toHaveBeenCalled();
      alertSpy.mockRestore();
    });
  });
});
