import React from 'react';
import {render} from '@testing-library/react-native';
import {renderWithTheme} from '../../test-utils/renderWithTheme';
import {lightTheme, darkTheme} from '../../theme/themes';
import {TrendChart} from '../TrendChart';

// CartesianChart renders a Skia surface. In Jest/jsdom we mock it to a passthrough
// View so render doesn't crash on the GPU.
jest.mock('victory-native', () => {
  const LocalReact = require('react');
  const {View} = require('react-native');
  return {
    CartesianChart: ({children}: any) => {
      const childFn = typeof children === 'function'
        ? children({points: {}, chartBounds: {left: 0, right: 100, top: 0, bottom: 100}, xScale: (x: number) => x, yScale: (y: number) => y})
        : children;
      return LocalReact.createElement(View, null, childFn);
    },
    Line: () => null,
    useLinePath: () => ({path: ''}),
  };
});

jest.mock('@shopify/react-native-skia', () => {
  const createMockBuilder = () => {
    const builder = {
      moveTo: () => builder,
      lineTo: () => builder,
      close: () => builder,
      build: () => ({}),
    };
    return builder;
  };

  const LocalReact = require('react');
  const {View} = require('react-native');

  return {
    matchFont: () => ({}),
    // Render a View carrying the stroke color so tests can assert theme-derived
    // trace colors (accessibilityLabel is the easiest queryable prop slot).
    Path: ({color}: any) =>
      LocalReact.createElement(View, {testID: 'skia-path', accessibilityLabel: String(color)}),
    DashPathEffect: () => null,
    Line: () => null,
    Text: () => null,
    Circle: () => null,
    vec: () => ({x: 0, y: 0}),
    Group: ({children}: any) => children,
    Skia: {
      Path: {
        Make: () => ({
          moveTo: () => {},
          lineTo: () => {},
          close: () => {},
        }),
      },
      PathBuilder: {
        Make: createMockBuilder,
      },
    },
  };
});

describe('TrendChart', () => {
  it('renders empty state when no data is provided', () => {
    const {getByText} = render(
      <TrendChart label="CO₂ (ppm)" mode="overlay" bins={[]} traces={[]} />,
    );
    expect(getByText('No data')).toBeTruthy();
  });

  it('renders with aggregate bins (overlay mode)', () => {
    const bins = [
      {tSec: -10, median: 400, q25: 395, q75: 405, count: 3},
      {tSec: 0, median: 410, q25: 402, q75: 418, count: 3},
      {tSec: 10, median: 450, q25: 440, q75: 460, count: 3},
    ];
    const {getByText} = render(
      <TrendChart label="CO₂ (ppm)" mode="overlay" bins={bins} traces={[]} />,
    );
    expect(getByText('CO₂ (ppm)')).toBeTruthy();
  });

  it('renders with traces (spanning mode)', () => {
    const traces = [
      {key: 'a', points: [{x: 1000, y: 400}, {x: 1010, y: 410}], colorHint: 0},
      {key: 'b', points: [{x: 2000, y: 420}, {x: 2010, y: 430}], colorHint: 1},
    ];
    const {getByText} = render(
      <TrendChart label="CO₂ (ppm)" mode="spanning" bins={[]} traces={traces} />,
    );
    expect(getByText('CO₂ (ppm)')).toBeTruthy();
  });

  describe('overlay trace color follows the theme ink token', () => {
    const traces = [
      {key: 'a', points: [{x: -10, y: 400}, {x: 10, y: 410}], colorHint: 0},
      {key: 'b', points: [{x: -10, y: 420}, {x: 10, y: 430}], colorHint: 1},
    ];

    it('uses dark ink at low alpha on the light theme (not white)', () => {
      const {getAllByTestId} = renderWithTheme(
        <TrendChart label="CO₂ (ppm)" mode="overlay" bins={[]} traces={traces} showTraces />,
        {theme: lightTheme},
      );
      const colors = getAllByTestId('skia-path').map(v => v.props.accessibilityLabel);
      expect(colors.length).toBeGreaterThan(0);
      for (const c of colors) {
        expect(c).not.toMatch(/^rgba\(255, 255, 255/);
        expect(c).toBe('rgba(27, 26, 23, 0.13)'); // lightTheme.ink #1B1A17 @ 0.13
      }
    });

    it('uses light ink at low alpha on the dark theme', () => {
      const {getAllByTestId} = renderWithTheme(
        <TrendChart label="CO₂ (ppm)" mode="overlay" bins={[]} traces={traces} showTraces />,
        {theme: darkTheme},
      );
      const colors = getAllByTestId('skia-path').map(v => v.props.accessibilityLabel);
      expect(colors.length).toBeGreaterThan(0);
      for (const c of colors) {
        expect(c).toBe('rgba(244, 239, 228, 0.13)'); // darkTheme.ink #F4EFE4 @ 0.13
      }
    });
  });
});
