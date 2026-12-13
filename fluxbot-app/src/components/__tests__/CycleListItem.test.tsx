import React from 'react';
import {fireEvent} from '@testing-library/react-native';
import {renderWithTheme} from '../../test-utils/renderWithTheme';
import {CycleListItem} from '../CycleListItem';
import {CycleSummary} from '../../models/types';

const mockCycle: CycleSummary = {
  id: 1,
  cycleNumber: 4501,
  startTimestamp: 1704067200,
  baselineCount: 55,
  burstCount: 50,
  statusFlags: 0,
  extFlags: 0,
  isTestCycle: false,
  batteryMv: null,
  crcValid: true,
  fluxUmol: 3.28,
  slopePpmMin: 10.0,
  rSquared: 0.98,
  downloadedAt: 1704070000,
  deviceId: 'FLUX-001',
  siteId: '',
  chamberVolumeMl: 5000,
  chamberAreaCm2: 314,
  deploymentId: 1,
  fileWriter: 'E2:BC:00:11:22:33',
  fileCreated: 1796000000,
  fileCreatedRtcSet: true,
  fileDeviceIdHash: null,
  settingsHash: null,
  settingsSince: null,
  settingsSinceRtcSet: null,
  geometrySource: null,
};

function makeCycleRecord(overrides: Partial<CycleSummary> = {}): CycleSummary {
  const batteryMv = overrides.batteryMv ?? null;
  return {...mockCycle, ...overrides, batteryMv};
}

describe('CycleListItem', () => {
  it('renders cycle number and date', () => {
    const {getByText} = renderWithTheme(
      <CycleListItem cycle={mockCycle} onPress={jest.fn()} selected={false} />,
    );
    expect(getByText('#4501')).toBeTruthy();
  });

  it('renders sample counts', () => {
    const {getByText} = renderWithTheme(
      <CycleListItem cycle={mockCycle} onPress={jest.fn()} selected={false} />,
    );
    expect(getByText(/55 base/)).toBeTruthy();
    expect(getByText(/50 burst/)).toBeTruthy();
  });

  it('renders flux value with the full unit label', () => {
    const {getByText} = renderWithTheme(
      <CycleListItem cycle={mockCycle} onPress={jest.fn()} selected={false} />,
    );
    // Same unit string as every other flux surface (CycleChart, TestCycle,
    // CycleMetricChart) — not a bare "µmol".
    expect(getByText('3.28 µmol·m⁻²·s⁻¹')).toBeTruthy();
  });

  it('shows TEST badge for test cycles', () => {
    const testCycle = {...mockCycle, isTestCycle: true};
    const {getByText} = renderWithTheme(
      <CycleListItem cycle={testCycle} onPress={jest.fn()} selected={false} />,
    );
    expect(getByText('TEST')).toBeTruthy();
  });

  it('shows CRC warning for invalid CRC', () => {
    const badCrc = {...mockCycle, crcValid: false};
    const {getByText} = renderWithTheme(
      <CycleListItem cycle={badCrc} onPress={jest.fn()} selected={false} />,
    );
    expect(getByText(/CRC/)).toBeTruthy();
  });

  it('calls onPress when tapped', () => {
    const onPress = jest.fn();
    const {getByText} = renderWithTheme(
      <CycleListItem cycle={mockCycle} onPress={onPress} selected={false} />,
    );
    fireEvent.press(getByText('#4501'));
    expect(onPress).toHaveBeenCalledWith(mockCycle);
  });

  describe('battery rendering', () => {
    it('renders battery for v3 cycles', () => {
      const cycle = makeCycleRecord({batteryMv: 12100});
      const {getByTestId, getByText} = renderWithTheme(
        <CycleListItem cycle={cycle} onPress={jest.fn()} selected={false} />,
      );
      expect(getByTestId('cycle-battery')).toBeTruthy();
      expect(getByText(/12\.1\s*V/)).toBeTruthy();
    });

    it('renders dash for v2 cycles', () => {
      const cycle = makeCycleRecord({batteryMv: null});
      const {getByTestId, getAllByText} = renderWithTheme(
        <CycleListItem cycle={cycle} onPress={jest.fn()} selected={false} />,
      );
      expect(getByTestId('cycle-battery')).toBeTruthy();
      expect(getAllByText('—').length).toBeGreaterThan(0);
    });
  });
});
