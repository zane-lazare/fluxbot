import React from 'react';
import {Alert} from 'react-native';
import {act, fireEvent, waitFor} from '@testing-library/react-native';
import {renderWithTheme} from '../../test-utils/renderWithTheme';
import {DeploymentScreen, cylinderDimensions, cylinderGeometry} from '../DeploymentScreen';

const mockCycle = (n: number, ts: number, flux: number | null = 1.5, created = 1785000000) => ({
  id: n, cycleNumber: n, startTimestamp: ts, baselineCount: 1, burstCount: 2, statusFlags: 0,
  extFlags: 0, isTestCycle: false, batteryMv: null, crcValid: true, fluxUmol: flux, slopePpmMin: 5,
  rSquared: 0.99, downloadedAt: 0, deviceId: 'UNIT-1', siteId: 'PLOT-A',
  chamberVolumeMl: 5000, chamberAreaCm2: 314, deploymentId: 1,
  fileWriter: 'AA', fileCreated: created, fileCreatedRtcSet: true,
});
const mockCycles = [mockCycle(3, 1786000300), mockCycle(1, 1786000100), mockCycle(2, 1786000200)];
let mockCycleSet: any[] = mockCycles;

const mockApply = jest.fn().mockResolvedValue(2);
const mockGetOpen = jest.fn();
const mockChanges = jest.fn().mockResolvedValue([]);
jest.mock('../../data/deployments', () => ({
  applyRangeChange: (...a: unknown[]) => mockApply(...a),
  getOpenDeployment: (...a: unknown[]) => mockGetOpen(...a),
  getDeploymentChanges: (...a: unknown[]) => mockChanges(...a),
}));
jest.mock('../../data/database', () => ({
  getCyclesFiltered: jest.fn(async () => mockCycleSet),
  getSamplesTyped: jest.fn(async () => [
    {phase: 'burst', timestamp: 1000, co2Ppm: 400, tempC: 20, humidityPct: 50, pressureHpa: 1013, flags: 0, isValid: true, isBleGap: false},
    {phase: 'burst', timestamp: 1060, co2Ppm: 460, tempC: 20, humidityPct: 50, pressureHpa: 1013, flags: 0, isValid: true, isBleGap: false},
  ]),
}));
jest.mock('../../data/settings', () => ({
  loadSettings: jest.fn(async () => ({chamberDiameterMm: 200, chamberHeightMm: 150})),
}));
const mockReadVol = jest.fn().mockResolvedValue(5000);
const mockReadArea = jest.fn().mockResolvedValue(314);
jest.mock('../../ble/instance', () => ({
  getBLE: () => ({readChamberVolume: mockReadVol, readChamberArea: mockReadArea}),
}));

const props = {
  route: {params: {mac: 'AA'}} as any,
  navigation: {goBack: jest.fn()} as any,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockCycleSet = mockCycles;
  mockGetOpen.mockResolvedValue({id: 1, deviceMac: 'AA', deviceId: 'UNIT-1', siteId: 'PLOT-A',
    volumeMl: null, areaCm2: null, startTs: 1786000100, endTs: null, note: null, createdAt: 0});
});

// Press the Apply button of the confirmation alert.
const confirm = () => {
  const buttons = (Alert.alert as jest.Mock).mock.calls[0][2];
  return buttons.find((b: any) => b.text === 'Apply').onPress();
};

describe('cylinder helpers', () => {
  it('compute area and volume the way Settings does, and invert them', () => {
    expect(cylinderGeometry(200, 150)).toEqual({areaCm2: 314.16, volumeMl: 4712.39});
    expect(cylinderDimensions(4712.39, 314.16)).toEqual({diameterMm: 200, heightMm: 150});
  });
});

describe('DeploymentScreen', () => {
  beforeEach(() => jest.spyOn(Alert, 'alert').mockImplementation(() => {}));

  it('shows a not-set deployment, defaults the range to its first cycle and onwards', async () => {
    const {findByText, getByTestId} = renderWithTheme(<DeploymentScreen {...props} />);
    expect(await findByText('Not set')).toBeTruthy();
    expect(getByTestId('deployment-from').props.value).toBe('1');
    expect(getByTestId('deployment-range').props.children).toMatch(/^3 stored cycles, from .* onwards/);
  });

  it('sets geometry for cycle 2 onwards after confirmation', async () => {
    const {getByTestId, findByTestId} = renderWithTheme(<DeploymentScreen {...props} />);
    await waitFor(() => expect(getByTestId('deployment-from').props.value).toBe('1'));
    fireEvent.changeText(getByTestId('deployment-from'), '2');
    fireEvent.changeText(getByTestId('deployment-diameter'), '200');
    fireEvent.changeText(getByTestId('deployment-height'), '150');
    expect(await findByTestId('deployment-computed')).toBeTruthy();
    fireEvent.press(getByTestId('deployment-apply'));
    expect((Alert.alert as jest.Mock).mock.calls[0][1]).toMatch(/for 2 stored cycles \(cycle 2 onwards\)/);
    await act(async () => {
      await confirm();
    });
    expect(mockApply).toHaveBeenCalledWith('AA', 1786000200, null,
      {kind: 'geometry', volumeMl: 4712.39, areaCm2: 314.16});
  });

  it('relabels a closed range: the end is just after the last cycle', async () => {
    const {getByTestId, getByText} = renderWithTheme(<DeploymentScreen {...props} />);
    await waitFor(() => expect(getByTestId('deployment-from').props.value).toBe('1'));
    fireEvent.press(getByText('Device and site'));
    fireEvent.changeText(getByTestId('deployment-to'), '2');
    fireEvent.changeText(getByTestId('deployment-site-id'), 'plot-b');
    // Kept as typed in the field; upper-cased when applied.
    expect(getByTestId('deployment-site-id').props.value).toBe('plot-b');
    expect(getByTestId('deployment-site-id').props).toMatchObject({autoCapitalize: 'characters', autoCorrect: false});
    fireEvent.press(getByTestId('deployment-apply'));
    expect((Alert.alert as jest.Mock).mock.calls[0][1]).toMatch(/site PLOT-B/);
    await act(async () => {
      await confirm();
    });
    expect(mockApply).toHaveBeenCalledWith('AA', 1786000100, 1786000201,
      {kind: 'labels', deviceId: 'UNIT-1', siteId: 'PLOT-B'});
  });

  it('with two data files, the range is numbered in the chosen file and names it', async () => {
    // The first file's cycles 1-2, then a new file whose numbers restart at 1.
    mockCycleSet = [
      mockCycle(1, 1786000100), mockCycle(2, 1786000200),
      {...mockCycle(1, 1786000400, 1.5, 1786000350), id: 11},
      {...mockCycle(2, 1786000500, 1.5, 1786000350), id: 12},
    ];
    const {getByTestId, getByText, findByTestId} = renderWithTheme(<DeploymentScreen {...props} />);
    expect((await findByTestId('deployment-file')).props.children).toMatch(/^Cycle numbers restart in each data file\. File 1: created /);
    fireEvent.press(getByText('File 2'));
    fireEvent.changeText(getByTestId('deployment-from'), '1');
    expect(getByTestId('deployment-range').props.children).toMatch(/^2 stored cycles, from /);
    fireEvent.press(getByText('Device and site'));
    fireEvent.changeText(getByTestId('deployment-site-id'), 'plot-b');
    fireEvent.press(getByTestId('deployment-apply'));
    expect((Alert.alert as jest.Mock).mock.calls[0][1]).toMatch(/\(cycle 1 \(file 2\) onwards\)/);
    await act(async () => {
      await confirm();
    });
    expect(mockApply).toHaveBeenCalledWith('AA', 1786000400, null,
      {kind: 'labels', deviceId: 'UNIT-1', siteId: 'PLOT-B'});
  });

  it('an end cycle before the start is an error and nothing is applied', async () => {
    const {getByTestId, findByText} = renderWithTheme(<DeploymentScreen {...props} />);
    await waitFor(() => expect(getByTestId('deployment-from').props.value).toBe('1'));
    fireEvent.changeText(getByTestId('deployment-from'), '3');
    fireEvent.changeText(getByTestId('deployment-to'), '1');
    expect(await findByText('The end cycle is before the start')).toBeTruthy();
    fireEvent.press(getByTestId('deployment-apply'));
    expect(Alert.alert).not.toHaveBeenCalled();
  });

  it('offers the card geometry only when it is not the firmware default, and the app default', async () => {
    const first = renderWithTheme(<DeploymentScreen {...props} />);
    expect(await first.findByText(/^Use: App default \(200 × 150 mm\)/)).toBeTruthy();
    expect(first.queryByText(/From the card/)).toBeNull();
    first.unmount();

    mockReadVol.mockResolvedValueOnce(4712);
    mockReadArea.mockResolvedValueOnce(314);
    const second = renderWithTheme(<DeploymentScreen {...props} />);
    expect(await second.findByText(/^Use: From the card, unverified \(4712 mL, 314 cm²\)/)).toBeTruthy();
  });

  it('lists the change log', async () => {
    mockChanges.mockResolvedValueOnce([{id: 1, changedAt: 1786000500, deviceMac: 'AA', rangeStart: 1786000200,
      rangeEnd: null, field: 'geometry', oldValue: 'not set', newValue: '4712.39 mL / 314.16 cm²', cycleCount: 2}]);
    const {findByText} = renderWithTheme(<DeploymentScreen {...props} />);
    expect(await findByText(/^not set → 4712.39 mL \/ 314.16 cm²; from .* onwards$/)).toBeTruthy();
  });
});
