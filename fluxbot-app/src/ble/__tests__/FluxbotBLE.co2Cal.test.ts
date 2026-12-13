import BleManager from 'react-native-ble-manager';
import {
  FluxbotBLE,
  isProcedureInProgressError,
  isUnlikelyError,
} from '../FluxbotBLE';
import {UUIDS} from '../UUIDs';
import {CO2CalStatus} from '../../models/types';

describe('FluxbotBLE CO2 calibration', () => {
  let ble: FluxbotBLE;
  const MAC = 'AA:BB:CC:DD:EE:FF';

  beforeEach(async () => {
    ble = new FluxbotBLE();
    jest.clearAllMocks();
    await ble.ensureInitialized();
  });

  afterEach(() => {
    ble.destroy();
  });

  it('calibrateCO2 writes 0x01 to CO2_CALIBRATE', async () => {
    await ble.calibrateCO2(MAC);
    expect(BleManager.write).toHaveBeenCalledWith(
      MAC,
      UUIDS.SERVICE,
      UUIDS.CO2_CALIBRATE,
      [0x01],
    );
  });

  it('restoreCO2FactoryCalibration writes 0x02 to CO2_CALIBRATE', async () => {
    await ble.restoreCO2FactoryCalibration(MAC);
    expect(BleManager.write).toHaveBeenCalledWith(
      MAC,
      UUIDS.SERVICE,
      UUIDS.CO2_CALIBRATE,
      [0x02],
    );
  });

  it('readCO2CalStatus returns the status byte from CO2_CALIBRATE', async () => {
    (BleManager.read as jest.Mock).mockResolvedValueOnce([0x02]);
    await expect(ble.readCO2CalStatus(MAC)).resolves.toBe(
      CO2CalStatus.BackgroundOk,
    );
    expect(BleManager.read).toHaveBeenCalledWith(
      MAC,
      UUIDS.SERVICE,
      UUIDS.CO2_CALIBRATE,
    );
  });

  it('readCO2CalStatus returns null for a byte outside the enum range', async () => {
    (BleManager.read as jest.Mock).mockResolvedValueOnce([0x05]);
    await expect(ble.readCO2CalStatus(MAC)).resolves.toBeNull();

    (BleManager.read as jest.Mock).mockResolvedValueOnce([0xff]);
    await expect(ble.readCO2CalStatus(MAC)).resolves.toBeNull();
  });

  it('readCO2CalStatus returns null when the read fails', async () => {
    (BleManager.read as jest.Mock).mockRejectedValueOnce(
      new Error('Read not permitted'),
    );
    await expect(ble.readCO2CalStatus(MAC)).resolves.toBeNull();
  });

  describe('error classifiers', () => {
    it('isProcedureInProgressError matches ATT 0xFE (status=254)', () => {
      expect(
        isProcedureInProgressError(
          new Error('Error writing 464c5558-001c-1000-8000-00805f9b34fb status=254'),
        ),
      ).toBe(true);
      expect(isProcedureInProgressError(new Error('status=25'))).toBe(false);
      expect(isProcedureInProgressError(new Error('Device disconnected'))).toBe(false);
    });

    it('isUnlikelyError matches ATT 0x0E (status=14)', () => {
      expect(
        isUnlikelyError(
          new Error('Error writing 464c5558-001c-1000-8000-00805f9b34fb status=14'),
        ),
      ).toBe(true);
      expect(isUnlikelyError(new Error('status=140'))).toBe(false);
      expect(isUnlikelyError(new Error('status=19'))).toBe(false);
    });
  });
});
