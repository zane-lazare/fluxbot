import React from 'react';
import {Alert} from 'react-native';
import {act, fireEvent, waitFor} from '@testing-library/react-native';
import {renderWithTheme as render} from '../../test-utils/renderWithTheme';
import {DeviceToolsScreen} from '../DeviceToolsScreen';

const mockBle = {
  readCycleCount: jest.fn(),
  readLastCollected: jest.fn(),
  readDeviceTime: jest.fn(),
  getCachedDevice: jest.fn(),
  powerOff: jest.fn(),
  connectedMac: 'AA:BB:CC:DD:EE:FF',
  readDataFileIdentity: jest.fn(),
  readDataFiles: jest.fn(),
  refreshFileState: jest.fn(),
  writeNewDataFile: jest.fn(),
};
jest.mock('../../ble/instance', () => ({getBLE: () => mockBle}));
jest.mock('../../data/database', () => ({
  countValidCyclesInFile: jest.fn().mockResolvedValue(5),
  resetDeviceCounters: jest.fn().mockResolvedValue(undefined),
}));

const mockNavigate = jest.fn();
const defaultProps = {
  route: {params: {mac: 'AA:BB:CC:DD:EE:FF'}} as any,
  navigation: {navigate: mockNavigate, goBack: jest.fn()} as any,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockBle.readCycleCount.mockResolvedValue(20);
  mockBle.readLastCollected.mockResolvedValue(8);
  mockBle.readDeviceTime.mockResolvedValue(null);
  mockBle.getCachedDevice.mockReturnValue(null);
  mockBle.powerOff.mockResolvedValue(undefined);
});

describe('DeviceToolsScreen', () => {
  it('renders all 8 tool cards', () => {
    const {getByText} = render(<DeviceToolsScreen {...defaultProps} />);
    expect(getByText('Configuration')).toBeTruthy();
    expect(getByText('Servo Calibration')).toBeTruthy();
    expect(getByText('Test Cycle')).toBeTruthy();
    expect(getByText('CO₂ Calibration')).toBeTruthy();
    expect(getByText('Sync Time')).toBeTruthy();
    expect(getByText('Raw Status')).toBeTruthy();
    expect(getByText('Firmware Update')).toBeTruthy();
    expect(getByText('Switch off')).toBeTruthy();
  });

  it('navigates to Config on Configuration press', () => {
    const {getByTestId} = render(<DeviceToolsScreen {...defaultProps} />);
    fireEvent.press(getByTestId('tool-card-Configuration'));
    expect(mockNavigate).toHaveBeenCalledWith('Config', {mac: 'AA:BB:CC:DD:EE:FF'});
  });

  it('navigates to ServoCalibration on press', () => {
    const {getByTestId} = render(<DeviceToolsScreen {...defaultProps} />);
    fireEvent.press(getByTestId('tool-card-Servo Calibration'));
    expect(mockNavigate).toHaveBeenCalledWith('ServoCalibration', {mac: 'AA:BB:CC:DD:EE:FF'});
  });

  it('navigates to SyncTime on press', () => {
    const {getByTestId} = render(<DeviceToolsScreen {...defaultProps} />);
    fireEvent.press(getByTestId('tool-card-Sync Time'));
    expect(mockNavigate).toHaveBeenCalledWith('SyncTime', {mac: 'AA:BB:CC:DD:EE:FF'});
  });

  it('navigates to RawStatus on press', () => {
    const {getByTestId} = render(<DeviceToolsScreen {...defaultProps} />);
    fireEvent.press(getByTestId('tool-card-Raw Status'));
    expect(mockNavigate).toHaveBeenCalledWith('RawStatus', {mac: 'AA:BB:CC:DD:EE:FF'});
  });

  it('navigates to CO2Calibration on press', () => {
    const {getByTestId} = render(<DeviceToolsScreen {...defaultProps} />);
    fireEvent.press(getByTestId('tool-card-CO₂ Calibration'));
    expect(mockNavigate).toHaveBeenCalledWith('CO2Calibration', {mac: 'AA:BB:CC:DD:EE:FF'});
  });

  it('navigates to TestCycle on Test Cycle press', () => {
    const {getByTestId} = render(<DeviceToolsScreen {...defaultProps} />);
    fireEvent.press(getByTestId('tool-card-Test Cycle'));
    expect(mockNavigate).toHaveBeenCalledWith('TestCycle', {mac: 'AA:BB:CC:DD:EE:FF'});
  });

  it('navigates to FirmwareUpdate on press', () => {
    const {getByTestId} = render(<DeviceToolsScreen {...defaultProps} />);
    fireEvent.press(getByTestId('tool-card-Firmware Update'));
    expect(mockNavigate).toHaveBeenCalledWith('FirmwareUpdate', {mac: 'AA:BB:CC:DD:EE:FF'});
  });

  describe('Switch off', () => {
    type Button = {text: string; onPress?: () => void};
    const openDialog = async () => {
      const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
      const screen = render(<DeviceToolsScreen {...defaultProps} />);
      fireEvent.press(screen.getByTestId('tool-card-Switch off'));
      await waitFor(() => expect(alert).toHaveBeenCalled());
      const [title, message, buttons] = alert.mock.calls[0] as [string, string, Button[]];
      return {alert, title, message, buttons: buttons ?? []};
    };
    const button = (buttons: Button[], text: string) => buttons.find(b => b.text === text);

    afterEach(() => jest.restoreAllMocks());

    it('asks first, naming the cycles not yet downloaded', async () => {
      const {title, message, buttons} = await openDialog();
      expect(title).toBe('Switch off the unit?');
      expect(message).toMatch(/12 cycles have not been downloaded/);
      expect(buttons.map(b => b.text)).toEqual(['Cancel', 'Download first', 'Switch off']);
      expect(mockBle.powerOff).not.toHaveBeenCalled();
    });

    it('Download first opens the download screen without switching off', async () => {
      const {buttons} = await openDialog();
      button(buttons, 'Download first')!.onPress!();
      expect(mockNavigate).toHaveBeenCalledWith('DataDownload', {mac: 'AA:BB:CC:DD:EE:FF'});
      expect(mockBle.powerOff).not.toHaveBeenCalled();
    });

    it('leaves out Download first when nothing is waiting', async () => {
      mockBle.readLastCollected.mockResolvedValue(20);
      const {buttons} = await openDialog();
      expect(buttons.map(b => b.text)).toEqual(['Cancel', 'Switch off']);
    });

    it('warns when a baseline is in progress', async () => {
      const now = Date.UTC(2026, 11, 10, 12, 5, 0);
      jest.spyOn(Date, 'now').mockReturnValue(now);
      mockBle.getCachedDevice.mockReturnValue({
        deviceTime: now / 1000,
        clockDrift: 0,
        wakeIntervalMin: 60,
        cycleOffsetMin: 0,
        baselineDurationMin: 10,
        burstDurationMin: 5,
      });
      const {message} = await openDialog();
      expect(message).toMatch(/baseline is in progress; that cycle is lost/);
    });

    it('sends the power-off command on confirm', async () => {
      const {buttons} = await openDialog();
      button(buttons, 'Switch off')!.onPress!();
      await waitFor(() => expect(mockBle.powerOff).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF'));
    });

    it('says the unit is busy when it answers 0xFE', async () => {
      mockBle.powerOff.mockRejectedValue(new Error('Error writing 464c5558-002d status=254'));
      const {alert, buttons} = await openDialog();
      button(buttons, 'Switch off')!.onPress!();
      await waitFor(() => expect(alert).toHaveBeenCalledTimes(2));
      expect(alert.mock.calls[1][0]).toBe('Unit busy');
    });

    it('gives a plain message on firmware without the command', async () => {
      mockBle.powerOff.mockRejectedValue(new Error('Could not find characteristic 464c5558-002d'));
      const {alert, buttons} = await openDialog();
      button(buttons, 'Switch off')!.onPress!();
      await waitFor(() => expect(alert).toHaveBeenCalledTimes(2));
      expect(alert.mock.calls[1][0]).toBe('Switch off not available');
      expect(alert.mock.calls[1][1]).toMatch(/0\.22\.0/);
    });
  });

  describe('Start a new data file', () => {
    type Button = {text: string; onPress?: () => void};
    const MAC = 'AA:BB:CC:DD:EE:FF';
    const CARD = 'tool-card-Start a new data file';
    const identity = (createdTimestamp: number, fileVersion = 3) => ({
      kind: 'ok', identity: {fileVersion, writerAddr: MAC, createdTimestamp},
    });

    beforeEach(() => {
      mockBle.getCachedDevice.mockReturnValue({firmwareVersion: '0.23.0+0'});
      mockBle.readDataFileIdentity.mockResolvedValue(identity(1000));
      mockBle.readDataFiles.mockResolvedValue({kind: 'failed'});
      mockBle.refreshFileState.mockResolvedValue(undefined);
      mockBle.writeNewDataFile.mockResolvedValue(undefined);
    });
    afterEach(() => jest.restoreAllMocks());

    const openDialog = async () => {
      const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
      const screen = render(<DeviceToolsScreen {...defaultProps} />);
      fireEvent.press(screen.getByTestId(CARD));
      await waitFor(() => expect(alert).toHaveBeenCalled());
      const [title, message, buttons] = alert.mock.calls[0] as [string, string, Button[]];
      return {screen, alert, title, message, buttons: buttons ?? []};
    };

    it.each(['0.22.0+0', undefined])('is hidden on firmware %s', firmwareVersion => {
      mockBle.getCachedDevice.mockReturnValue(firmwareVersion ? {firmwareVersion} : null);
      const {queryByTestId} = render(<DeviceToolsScreen {...defaultProps} />);
      expect(queryByTestId(CARD)).toBeNull();
    });

    it('asks first, with the pending and held cycles', async () => {
      const {title, message, buttons} = await openDialog();
      expect(title).toBe('Start a new data file?');
      expect(message).toMatch(/12 cycles have not been downloaded/);
      expect(message).toMatch(/This phone holds 5 of the file's 20 cycles/);
      expect(buttons.map(b => b.text)).toEqual(['Cancel', 'Download first', 'Start new file']);
      expect(mockBle.writeNewDataFile).not.toHaveBeenCalled();
    });

    it('Download first opens the download screen and sends nothing', async () => {
      const {buttons} = await openDialog();
      buttons.find(b => b.text === 'Download first')!.onPress!();
      expect(mockNavigate).toHaveBeenCalledWith('DataDownload', {mac: MAC});
      expect(mockBle.writeNewDataFile).not.toHaveBeenCalled();
    });

    it('leaves out Download first when nothing is waiting', async () => {
      mockBle.readLastCollected.mockResolvedValue(20);
      const {buttons} = await openDialog();
      expect(buttons.map(b => b.text)).toEqual(['Cancel', 'Start new file']);
    });

    it('explains an unconverted file instead of asking', async () => {
      mockBle.readDataFileIdentity.mockResolvedValue(identity(1000, 2));
      const {title, message, buttons} = await openDialog();
      expect(title).toBe('No new data file');
      expect(message).toMatch(/needs conversion/);
      expect(buttons).toEqual([]);
    });

    it('is busy until the unit answers, then reports the new file', async () => {
      let answer = () => {};
      mockBle.writeNewDataFile.mockReturnValue(new Promise<void>(r => { answer = r; }));
      const {screen, alert, buttons} = await openDialog();
      await act(async () => {
        buttons.find(b => b.text === 'Start new file')!.onPress!();
      });
      expect(screen.getByText(/Waiting for the unit/)).toBeTruthy();
      fireEvent.press(screen.getByTestId(CARD));
      expect(mockBle.writeNewDataFile).toHaveBeenCalledTimes(1);
      await act(async () => answer());
      await waitFor(() => expect(alert).toHaveBeenCalledTimes(2));
      expect(alert.mock.calls[1][0]).toBe('New data file started');
      expect(screen.queryByText(/Waiting for the unit/)).toBeNull();
    });

    it('gives the reason for a refusal', async () => {
      mockBle.writeNewDataFile.mockRejectedValue(new Error('Error writing 464c5558-002e status=254'));
      const {alert, buttons} = await openDialog();
      await act(async () => {
        buttons.find(b => b.text === 'Start new file')!.onPress!();
      });
      await waitFor(() => expect(alert).toHaveBeenCalledTimes(2));
      expect(alert.mock.calls[1]).toEqual(['No new data file', expect.stringMatching(/unit is busy/)]);
    });
  });
});
