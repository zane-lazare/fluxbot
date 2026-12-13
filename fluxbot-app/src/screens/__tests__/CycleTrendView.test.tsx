import React from 'react';
import {fireEvent, waitFor} from '@testing-library/react-native';
import {renderWithTheme} from '../../test-utils/renderWithTheme';
import {CycleTrendView} from '../CycleTrendView';
import {CrossDeviceCycleSummary, AppSettings, DEFAULT_SETTINGS} from '../../models/types';

jest.mock('../../data/database', () => ({
  getSamplesForCycles: jest.fn(),
}));
jest.mock('../../components/TrendChart', () => ({
  TrendChart: ({label, mode}: any) => {
    const LocalReact = require('react');
    const {Text} = require('react-native');
    return LocalReact.createElement(Text, {testID: `trend-chart-${label}`}, `${label}|${mode}`);
  },
}));

import {getSamplesForCycles} from '../../data/database';

function makeCycle(over: Partial<CrossDeviceCycleSummary> = {}): CrossDeviceCycleSummary {
  return {
    id: 1,
    cycleNumber: 1,
    startTimestamp: 1000,
    baselineCount: 1,
    burstCount: 1,
    statusFlags: 0,
    extFlags: 0,
    isTestCycle: false,
    chamberVolumeMl: null,
    chamberAreaCm2: null,
    deploymentId: null,
    crcValid: true,
    fluxUmol: null,
    slopePpmMin: null,
    rSquared: null,
    downloadedAt: 1000,
    batteryMv: null,
    deviceMac: 'AA',
    deviceId: 'D1',
    siteId: 'S1',
    fileWriter: 'E2:BC:00:11:22:33',
    fileCreated: 1796000000,
    fileCreatedRtcSet: true,
    fileDeviceIdHash: null,
    settingsHash: null,
    settingsSince: null,
    settingsSinceRtcSet: null,
    geometrySource: null,
    ...over,
  };
}

const settings: AppSettings = DEFAULT_SETTINGS;

describe('CycleTrendView', () => {
  beforeEach(() => {
    (getSamplesForCycles as jest.Mock).mockReset();
    (getSamplesForCycles as jest.Mock).mockResolvedValue(
      new Map([
        [1, [
          {timestamp: 1000, co2Ppm: 400, tempC: 20, humidityPct: 50, pressureHpa: 1013, flags: 0, isValid: true, isBleGap: false, phase: 'baseline'},
          {timestamp: 1100, co2Ppm: 450, tempC: 21, humidityPct: 51, pressureHpa: 1013, flags: 0, isValid: true, isBleGap: false, phase: 'burst'},
        ]],
      ]),
    );
  });

  it('renders three charts: CO₂ on top, two configurable slots', async () => {
    const {findByTestId} = renderWithTheme(
      <CycleTrendView cycles={[makeCycle()]} settings={settings} />,
    );
    await findByTestId(/trend-chart-CO₂/);
    await findByTestId(/trend-chart-Temperature/);
    await findByTestId(/trend-chart-Humidity/);
  });

  it('shows empty state when no cycles in filter', () => {
    const {getByText} = renderWithTheme(
      <CycleTrendView cycles={[]} settings={settings} />,
    );
    expect(getByText(/No cycles match your filter/i)).toBeTruthy();
  });

  it('shows loading spinner while batched samples fetch is in flight', async () => {
    let resolve!: (v: any) => void;
    (getSamplesForCycles as jest.Mock).mockImplementation(
      () => new Promise(r => { resolve = r; }),
    );
    const {getByTestId} = renderWithTheme(
      <CycleTrendView cycles={[makeCycle()]} settings={settings} />,
    );
    expect(getByTestId('trend-loading')).toBeTruthy();
    resolve(new Map());
    await waitFor(() => expect(() => getByTestId('trend-loading')).toThrow());
  });

  it('toggles mode between overlay and spanning', async () => {
    const {findByTestId, getByText} = renderWithTheme(
      <CycleTrendView cycles={[makeCycle()]} settings={settings} />,
    );
    const top = await findByTestId(/trend-chart-CO₂/);
    expect(top.props.children).toContain('overlay');
    fireEvent.press(getByText('Spanning'));
    expect(top.props.children).toContain('spanning');
  });

  it('"Show traces" checkbox is only visible in overlay mode', async () => {
    const {queryByTestId, getByText} = renderWithTheme(
      <CycleTrendView cycles={[makeCycle()]} settings={settings} />,
    );
    expect(queryByTestId('show-traces-toggle')).toBeTruthy();
    fireEvent.press(getByText('Spanning'));
    expect(queryByTestId('show-traces-toggle')).toBeNull();
  });

  it('slot 2 dropdown swaps the second chart label', async () => {
    const {findByTestId, getByTestId, getByText, queryByTestId} = renderWithTheme(
      <CycleTrendView cycles={[makeCycle()]} settings={settings} />,
    );
    await findByTestId(/trend-chart-Temperature/);
    fireEvent.press(getByTestId('slot2-dropdown'));
    fireEvent.press(getByText('Pressure'));
    await findByTestId(/trend-chart-Pressure/);
    expect(queryByTestId('trend-chart-Temperature (°C)')).toBeNull();
  });
});
