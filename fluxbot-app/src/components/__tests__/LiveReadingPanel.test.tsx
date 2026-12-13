import React from 'react';
import {LiveReadingPanel} from '../LiveReadingPanel';
import {LiveReading} from '../../models/types';
import {renderWithTheme} from '../../test-utils/renderWithTheme';

const mockReading: LiveReading = {
  co2Ppm: 450,
  tempC: 22.5,
  humidityPct: 65.3,
  pressureHpa: 1013,
  timestamp: Math.floor(Date.now() / 1000) - 5,
  batteryMv: 10200,
  age: 5,
  lidClosed: false,
  flags: 0,
};

describe('LiveReadingPanel', () => {
  it('renders waiting state when no reading', () => {
    const {getByText} = renderWithTheme(
      <LiveReadingPanel reading={null} lastUpdated={null} />,
    );
    expect(getByText('Waiting for reading...')).toBeTruthy();
  });

  it('renders CO2 value', () => {
    const {getByText} = renderWithTheme(
      <LiveReadingPanel reading={mockReading} lastUpdated={Date.now()} />,
    );
    expect(getByText('450')).toBeTruthy();
    expect(getByText('ppm')).toBeTruthy();
  });

  it('renders temperature', () => {
    const {getByText} = renderWithTheme(
      <LiveReadingPanel reading={mockReading} lastUpdated={Date.now()} />,
    );
    expect(getByText('22.5')).toBeTruthy();
  });

  it('renders battery value with two decimals and V unit', () => {
    const {getByText} = renderWithTheme(
      <LiveReadingPanel reading={mockReading} lastUpdated={Date.now()} />,
    );
    expect(getByText('10.20')).toBeTruthy();
    expect(getByText('V')).toBeTruthy();
  });

  it('renders a dash instead of a fake 0.00 V when the battery read failed', () => {
    const {getByText, queryByText} = renderWithTheme(
      <LiveReadingPanel
        reading={{...mockReading, batteryMv: null}}
        lastUpdated={Date.now()}
      />,
    );
    expect(getByText('—')).toBeTruthy();
    expect(queryByText('0.00')).toBeNull();
    expect(queryByText('V')).toBeNull();
  });

  it('renders Lid cell with Open when lidClosed is false', () => {
    const {getByText} = renderWithTheme(
      <LiveReadingPanel reading={mockReading} lastUpdated={Date.now()} />,
    );
    expect(getByText('Open')).toBeTruthy();
  });

  it('renders Lid cell with Closed when lidClosed is true', () => {
    const {getByText} = renderWithTheme(
      <LiveReadingPanel
        reading={{...mockReading, lidClosed: true}}
        lastUpdated={Date.now()}
      />,
    );
    expect(getByText('Closed')).toBeTruthy();
  });

  it('shows LIVE with the green dot for a fresh reading', () => {
    const {getByText, queryByText} = renderWithTheme(
      <LiveReadingPanel reading={mockReading} lastUpdated={Date.now()} />,
    );
    expect(getByText('LIVE')).toBeTruthy();
    expect(queryByText('STALE')).toBeNull();
  });

  it('shows STALE when age exceeds 3x the default 30s cadence', () => {
    const {getByText, queryByText} = renderWithTheme(
      <LiveReadingPanel
        reading={mockReading}
        lastUpdated={Date.now() - 100_000}
      />,
    );
    expect(getByText('STALE')).toBeTruthy();
    expect(queryByText('LIVE')).toBeNull();
  });

  it('uses the provided cadence for the stale threshold', () => {
    // 20s old: stale at cadence 5 (>15s), still live at the default 30.
    const {getByText} = renderWithTheme(
      <LiveReadingPanel
        reading={mockReading}
        lastUpdated={Date.now() - 20_000}
        cadenceSec={5}
      />,
    );
    expect(getByText('STALE')).toBeTruthy();

    const {getByText: getByText2} = renderWithTheme(
      <LiveReadingPanel
        reading={mockReading}
        lastUpdated={Date.now() - 20_000}
      />,
    );
    expect(getByText2('LIVE')).toBeTruthy();
  });

  it('has live reading panel testID', () => {
    const {getByTestId} = renderWithTheme(
      <LiveReadingPanel reading={mockReading} lastUpdated={Date.now()} />,
    );
    expect(getByTestId('live-reading-panel')).toBeTruthy();
  });

  it('renders ⚠ for CO2 when CO2_ERROR flag is set', () => {
    const reading: LiveReading = {...mockReading, co2Ppm: 0, flags: 0x01};
    const {getByTestId, queryByText} = renderWithTheme(
      <LiveReadingPanel reading={reading} lastUpdated={Date.now()} />,
    );
    expect(getByTestId('co2-error-icon')).toBeTruthy();
    expect(queryByText('ppm')).toBeNull();
  });

  it('renders ⚠ for env metrics when ENV_ERROR flag is set', () => {
    const reading: LiveReading = {
      ...mockReading,
      tempC: 0,
      humidityPct: 0,
      pressureHpa: 0,
      flags: 0x02,
    };
    const {getByTestId} = renderWithTheme(
      <LiveReadingPanel reading={reading} lastUpdated={Date.now()} />,
    );
    expect(getByTestId('temp-error-icon')).toBeTruthy();
    expect(getByTestId('humidity-error-icon')).toBeTruthy();
    expect(getByTestId('pressure-error-icon')).toBeTruthy();
  });

  it('renders ⚠ on all sensors when both flags set', () => {
    const reading: LiveReading = {
      ...mockReading,
      co2Ppm: 0,
      tempC: 0,
      humidityPct: 0,
      pressureHpa: 0,
      flags: 0x03,
    };
    const {getByTestId} = renderWithTheme(
      <LiveReadingPanel reading={reading} lastUpdated={Date.now()} />,
    );
    expect(getByTestId('co2-error-icon')).toBeTruthy();
    expect(getByTestId('temp-error-icon')).toBeTruthy();
    expect(getByTestId('humidity-error-icon')).toBeTruthy();
    expect(getByTestId('pressure-error-icon')).toBeTruthy();
  });

  it('renders no error icons when flags=0', () => {
    const {queryByTestId} = renderWithTheme(
      <LiveReadingPanel reading={mockReading} lastUpdated={Date.now()} />,
    );
    expect(queryByTestId('co2-error-icon')).toBeNull();
    expect(queryByTestId('temp-error-icon')).toBeNull();
    expect(queryByTestId('humidity-error-icon')).toBeNull();
    expect(queryByTestId('pressure-error-icon')).toBeNull();
  });
});
