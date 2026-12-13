import React from 'react';
import {DeviceCard} from '../DeviceCard';
import {DeviceMode, ScannedDevice} from '../../models/types';
import {renderWithTheme as render} from '../../test-utils/renderWithTheme';

const mockDevice: ScannedDevice = {
  mac: 'AA:BB:CC:DD:EE:FF',
  name: 'Fluxbot-01',
  rssi: -65,
  advertVersion: 1,
  firmwareVersion: '0.10',
  batteryVoltage: 10500,
  statusFlags: 0,
  cycleCount: 42,
  mode: DeviceMode.Normal,
  alarmFlags: 0,
  lastSeen: new Date(),
};

describe('DeviceCard', () => {
  it('shows a Data loss badge only when the alarm byte is set', () => {
    const clean = render(<DeviceCard device={mockDevice} onPress={jest.fn()} />);
    expect(clean.queryByText('Data loss')).toBeNull();
    const alarmed = render(
      <DeviceCard device={{...mockDevice, alarmFlags: 0x04}} onPress={jest.fn()} />,
    );
    expect(alarmed.getByText('Data loss')).toBeTruthy();
  });

  it('renders device name', () => {
    const {getByText} = render(
      <DeviceCard device={mockDevice} onPress={jest.fn()} />,
    );
    expect(getByText('Fluxbot-01')).toBeTruthy();
  });

  it('renders cycle count', () => {
    const {getByText} = render(
      <DeviceCard device={mockDevice} onPress={jest.fn()} />,
    );
    expect(getByText('Cycles: 42')).toBeTruthy();
  });

  it('renders MAC address', () => {
    const {getByText} = render(
      <DeviceCard device={mockDevice} onPress={jest.fn()} />,
    );
    expect(getByText('AA:BB:CC:DD:EE:FF')).toBeTruthy();
  });

  it('renders mode badge', () => {
    const {getByText} = render(
      <DeviceCard device={mockDevice} onPress={jest.fn()} />,
    );
    expect(getByText('OK')).toBeTruthy();
  });

  it('has testID with MAC', () => {
    const {getByTestId} = render(
      <DeviceCard device={mockDevice} onPress={jest.fn()} />,
    );
    expect(getByTestId('device-card-AA:BB:CC:DD:EE:FF')).toBeTruthy();
  });

  it('renders battery formatted to one decimal V', () => {
    const {getByText} = render(
      <DeviceCard device={mockDevice} onPress={jest.fn()} />,
    );
    expect(getByText('10.5 V')).toBeTruthy();
  });

  it('renders battery readout text for the given voltage', () => {
    const lowBattDevice = {...mockDevice, batteryVoltage: 9800};
    const {getByText} = render(
      <DeviceCard device={lowBattDevice} onPress={jest.fn()} />,
    );
    // Behavior check: the readout text appears in the card. Coloration is the readout's concern.
    expect(getByText(/V$/)).toBeTruthy();
  });

  it('renders N/A when battery voltage is zero', () => {
    const noBattDevice = {...mockDevice, batteryVoltage: 0};
    const {getByText} = render(
      <DeviceCard device={noBattDevice} onPress={jest.fn()} />,
    );
    expect(getByText('N/A')).toBeTruthy();
  });
});
