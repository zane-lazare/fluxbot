import React from 'react';
import {StyleSheet} from 'react-native';
import {renderWithTheme} from '../../test-utils/renderWithTheme';
import {CycleMetricChart} from '../CycleMetricChart';

type Cycle = React.ComponentProps<typeof CycleMetricChart>['cycles'][number];

function makeCycle(over: Partial<Cycle> = {}): Cycle {
  return {
    cycleNumber: 1,
    startTimestamp: 1_700_000_000,
    fluxUmol: 4.2,
    slopePpmMin: 7.8,
    rSquared: 0.97,
    crcValid: true,
    statusFlags: 0,
    ...over,
  };
}

describe('CycleMetricChart', () => {
  it('renders empty state when fewer than 2 valid cycles', () => {
    const {getByTestId, queryByTestId} = renderWithTheme(
      <CycleMetricChart cycles={[makeCycle()]} metric="flux" />,
    );
    expect(getByTestId('metric-chart-empty')).toBeTruthy();
    expect(queryByTestId('metric-chart-svg')).toBeNull();
  });

  it('treats CRC-invalid cycles as ineligible', () => {
    const cycles = [
      makeCycle({cycleNumber: 1, startTimestamp: 100, crcValid: false}),
      makeCycle({cycleNumber: 2, startTimestamp: 200, crcValid: false}),
    ];
    const {getByTestId} = renderWithTheme(
      <CycleMetricChart cycles={cycles} metric="flux" />,
    );
    expect(getByTestId('metric-chart-empty')).toBeTruthy();
  });

  it('treats nonzero statusFlags as ineligible', () => {
    const cycles = [
      makeCycle({cycleNumber: 1, startTimestamp: 100, statusFlags: 0x80}),
      makeCycle({cycleNumber: 2, startTimestamp: 200, statusFlags: 0x80}),
    ];
    const {getByTestId} = renderWithTheme(
      <CycleMetricChart cycles={cycles} metric="flux" />,
    );
    expect(getByTestId('metric-chart-empty')).toBeTruthy();
  });

  it('renders chart with one path when single-device', () => {
    const cycles = [
      makeCycle({cycleNumber: 1, startTimestamp: 100, fluxUmol: 4.0}),
      makeCycle({cycleNumber: 2, startTimestamp: 200, fluxUmol: 5.0}),
      makeCycle({cycleNumber: 3, startTimestamp: 300, fluxUmol: 6.0}),
    ];
    const {getByTestId, queryAllByTestId} = renderWithTheme(
      <CycleMetricChart cycles={cycles} metric="flux" />,
    );
    expect(getByTestId('metric-chart-svg')).toBeTruthy();
    const paths = queryAllByTestId(/^metric-chart-path-/);
    expect(paths.length).toBe(1);
  });

  it('renders one path per device when given multiple device groups', () => {
    const cycles = [
      makeCycle({cycleNumber: 1, startTimestamp: 100, fluxUmol: 4.0, deviceMac: 'AA:AA'}),
      makeCycle({cycleNumber: 2, startTimestamp: 200, fluxUmol: 5.0, deviceMac: 'AA:AA'}),
      makeCycle({cycleNumber: 3, startTimestamp: 150, fluxUmol: 6.0, deviceMac: 'BB:BB'}),
      makeCycle({cycleNumber: 4, startTimestamp: 250, fluxUmol: 7.0, deviceMac: 'BB:BB'}),
    ];
    const {queryAllByTestId} = renderWithTheme(
      <CycleMetricChart cycles={cycles} metric="flux" />,
    );
    const paths = queryAllByTestId(/^metric-chart-path-/);
    expect(paths.length).toBe(2);
  });

  it('renders stats strip — Latest, Mean, Δ values', () => {
    const cycles = [
      makeCycle({cycleNumber: 1, startTimestamp: 100, fluxUmol: 4.0}),
      makeCycle({cycleNumber: 2, startTimestamp: 200, fluxUmol: 6.0}),  // mean = 5, latest = 6, Δ = +1
    ];
    const {getByText} = renderWithTheme(
      <CycleMetricChart cycles={cycles} metric="flux" />,
    );
    expect(getByText('Latest')).toBeTruthy();
    expect(getByText('Mean')).toBeTruthy();
    expect(getByText('Δ')).toBeTruthy();
    expect(getByText('6.00')).toBeTruthy();
    expect(getByText('5.00')).toBeTruthy();
    expect(getByText('+1.00')).toBeTruthy();
  });

  it('renders insight strip — stable when |Δ| is under 10 % of the mean', () => {
    const cycles = [
      makeCycle({cycleNumber: 1, startTimestamp: 100, fluxUmol: 5.0}),
      makeCycle({cycleNumber: 2, startTimestamp: 200, fluxUmol: 5.1}),  // mean = 5.05, latest = 5.1, Δ = +0.05
    ];
    const {getByText} = renderWithTheme(
      <CycleMetricChart cycles={cycles} metric="flux" />,
    );
    expect(getByText(/Stable\./)).toBeTruthy();
  });

  it('renders insight strip — trending up when Δ is 10 % of the mean or more', () => {
    const cycles = [
      makeCycle({cycleNumber: 1, startTimestamp: 100, fluxUmol: 4.0}),
      makeCycle({cycleNumber: 2, startTimestamp: 200, fluxUmol: 6.0}),  // mean = 5, latest = 6, Δ = +1
    ];
    const {getByText} = renderWithTheme(
      <CycleMetricChart cycles={cycles} metric="flux" />,
    );
    expect(getByText(/Trending up/)).toBeTruthy();
    expect(getByText(/20\.0% above mean/)).toBeTruthy();
  });

  it('uses 3 decimal places for r2 metric', () => {
    const cycles = [
      makeCycle({cycleNumber: 1, startTimestamp: 100, rSquared: 0.973}),
      makeCycle({cycleNumber: 2, startTimestamp: 200, rSquared: 0.985}),
    ];
    const {getByText} = renderWithTheme(
      <CycleMetricChart cycles={cycles} metric="r2" />,
    );
    expect(getByText('0.985')).toBeTruthy();
  });

  it('honors a custom testIDPrefix', () => {
    const cycles = [
      makeCycle({cycleNumber: 1, startTimestamp: 100, fluxUmol: 4.0}),
      makeCycle({cycleNumber: 2, startTimestamp: 200, fluxUmol: 6.0}),
    ];
    const {getByTestId} = renderWithTheme(
      <CycleMetricChart cycles={cycles} metric="flux" testIDPrefix="flux-trend" />,
    );
    expect(getByTestId('flux-trend-svg')).toBeTruthy();
  });

  it('skips cycles with null metric value', () => {
    const cycles = [
      makeCycle({cycleNumber: 1, startTimestamp: 100, fluxUmol: 4.0}),
      makeCycle({cycleNumber: 2, startTimestamp: 200, fluxUmol: null}),
    ];
    const {getByTestId} = renderWithTheme(
      <CycleMetricChart cycles={cycles} metric="flux" />,
    );
    // only 1 cycle remains valid → empty state
    expect(getByTestId('metric-chart-empty')).toBeTruthy();
  });

  it('shows an excluded-count caption when flagged cycles are dropped', () => {
    const cycles = [
      makeCycle({cycleNumber: 1, startTimestamp: 100, fluxUmol: 4.0}),
      makeCycle({cycleNumber: 2, startTimestamp: 200, fluxUmol: 5.0}),
      makeCycle({cycleNumber: 3, startTimestamp: 300, crcValid: false}),
      makeCycle({cycleNumber: 4, startTimestamp: 400, statusFlags: 0x80}),
    ];
    const {getByTestId, getByText} = renderWithTheme(
      <CycleMetricChart cycles={cycles} metric="flux" />,
    );
    expect(getByTestId('metric-chart-excluded')).toBeTruthy();
    expect(getByText('2 excluded (flagged or test)')).toBeTruthy();
  });

  it('drops test cycles and lid-drifted cycles from the trend and counts them', () => {
    const cycles = [
      makeCycle({cycleNumber: 1, startTimestamp: 100, fluxUmol: 4.0}),
      makeCycle({cycleNumber: 2, startTimestamp: 200, fluxUmol: 5.0}),
      makeCycle({cycleNumber: 3, startTimestamp: 300, fluxUmol: 50.0, extFlags: 0x01}),
      makeCycle({cycleNumber: 4, startTimestamp: 400, fluxUmol: 60.0, extFlags: 0x02}),
    ];
    const {getByText, queryByText} = renderWithTheme(
      <CycleMetricChart cycles={cycles} metric="flux" />,
    );
    expect(getByText('2 excluded (flagged or test)')).toBeTruthy();
    // Latest is cycle 2 (5.00), mean 4.50: the test and drifted values never count.
    expect(getByText('+0.50')).toBeTruthy();
    expect(queryByText('60.00')).toBeNull();
  });

  it('R² Δ turns amber past 0.05, which a fixed 0.3 never reached', () => {
    const cycles = [
      makeCycle({cycleNumber: 1, startTimestamp: 100, rSquared: 0.99}),
      makeCycle({cycleNumber: 2, startTimestamp: 200, rSquared: 0.99}),
      makeCycle({cycleNumber: 3, startTimestamp: 300, rSquared: 0.75}),
    ];
    const {getByText} = renderWithTheme(
      <CycleMetricChart cycles={cycles} metric="r2" />,
    );
    expect(getByText(/Trending down/)).toBeTruthy();
  });

  it('shows no excluded caption when nothing was flagged', () => {
    const cycles = [
      makeCycle({cycleNumber: 1, startTimestamp: 100, fluxUmol: 4.0}),
      makeCycle({cycleNumber: 2, startTimestamp: 200, fluxUmol: 5.0}),
    ];
    const {queryByTestId} = renderWithTheme(
      <CycleMetricChart cycles={cycles} metric="flux" />,
    );
    expect(queryByTestId('metric-chart-excluded')).toBeNull();
  });

  it('shows the excluded caption in the empty state too', () => {
    const cycles = [
      makeCycle({cycleNumber: 1, startTimestamp: 100, crcValid: false}),
      makeCycle({cycleNumber: 2, startTimestamp: 200, statusFlags: 0x80}),
    ];
    const {getByTestId, getByText} = renderWithTheme(
      <CycleMetricChart cycles={cycles} metric="flux" />,
    );
    expect(getByTestId('metric-chart-empty')).toBeTruthy();
    expect(getByText('2 excluded (flagged or test)')).toBeTruthy();
  });

  it('renders a visible dot for a device with a single valid cycle', () => {
    const cycles = [
      makeCycle({cycleNumber: 1, startTimestamp: 100, fluxUmol: 4.0, deviceMac: 'AA:AA'}),
      makeCycle({cycleNumber: 2, startTimestamp: 200, fluxUmol: 5.0, deviceMac: 'AA:AA'}),
      makeCycle({cycleNumber: 3, startTimestamp: 150, fluxUmol: 6.0, deviceMac: 'BB:BB'}),
    ];
    const {getByTestId, queryAllByTestId} = renderWithTheme(
      <CycleMetricChart cycles={cycles} metric="flux" />,
    );
    // BB:BB has one point — a bare SVG path segment would be invisible.
    expect(getByTestId('metric-chart-dot-BB:BB')).toBeTruthy();
    const paths = queryAllByTestId(/^metric-chart-path-/);
    expect(paths.length).toBe(1); // only AA:AA draws a line
  });

  it('renders chart with explicit aspect-ratio wrapper so Svg has non-zero height on Android', () => {
    const cycles = [
      {cycleNumber: 1, startTimestamp: 1000, fluxUmol: 1.0, slopePpmMin: null, rSquared: null, crcValid: true, statusFlags: 0},
      {cycleNumber: 2, startTimestamp: 2000, fluxUmol: 2.0, slopePpmMin: null, rSquared: null, crcValid: true, statusFlags: 0},
    ];
    const {getByTestId} = renderWithTheme(
      <CycleMetricChart cycles={cycles} metric="flux" />,
    );
    const wrap = getByTestId('metric-chart-svg-wrap');
    const flat = StyleSheet.flatten(wrap.props.style);
    expect(flat.aspectRatio).toBeGreaterThan(0);
  });
});
