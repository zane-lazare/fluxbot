import React from 'react';
import {BatteryReadout} from '../BatteryReadout';
import {renderWithTheme} from '../../test-utils/renderWithTheme';
import {lightTheme} from '../../theme/themes';

function flatStyle(node: any): Record<string, unknown> {
  const style = node.props.style;
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.flat().filter(Boolean));
  }
  return (style ?? {}) as Record<string, unknown>;
}

describe('BatteryReadout', () => {
  it('renders short format with one decimal and V suffix', () => {
    const {getByText} = renderWithTheme(
      <BatteryReadout mv={12130} format="short" size="inline" />,
    );
    expect(getByText('12.1 V')).toBeTruthy();
  });

  it('renders long format with two decimals and V suffix', () => {
    const {getByText} = renderWithTheme(
      <BatteryReadout mv={12130} format="long" size="inline" />,
    );
    expect(getByText('12.13 V')).toBeTruthy();
  });

  it('renders N/A for unknown battery', () => {
    const {getByText} = renderWithTheme(
      <BatteryReadout mv={0} format="short" size="inline" />,
    );
    expect(getByText('N/A')).toBeTruthy();
  });

  it('uses theme amber for warning-level battery', () => {
    const {getByText} = renderWithTheme(
      <BatteryReadout mv={10000} format="short" size="inline" />,
      {theme: lightTheme},
    );
    const flat = flatStyle(getByText('10.0 V'));
    expect(flat.color).toBe(lightTheme.amber);
  });

  it('uses theme red with underline for critical-level battery', () => {
    const {getByText} = renderWithTheme(
      <BatteryReadout mv={8500} format="short" size="inline" />,
      {theme: lightTheme},
    );
    const flat = flatStyle(getByText('8.5 V'));
    expect(flat.color).toBe(lightTheme.red);
    expect(flat.textDecorationLine).toBe('underline');
  });

  it('uses theme ink4 for unknown battery color', () => {
    const {getByText} = renderWithTheme(
      <BatteryReadout mv={0} format="short" size="inline" />,
      {theme: lightTheme},
    );
    const flat = flatStyle(getByText('N/A'));
    expect(flat.color).toBe(lightTheme.ink4);
  });

  it('forwards testID', () => {
    const {getByTestId} = renderWithTheme(
      <BatteryReadout
        mv={12130}
        format="short"
        size="inline"
        testID="battery-display"
      />,
    );
    expect(getByTestId('battery-display')).toBeTruthy();
  });

  it('respects previousLevel for hysteresis', () => {
    const {getByText: getNormal} = renderWithTheme(
      <BatteryReadout mv={10250} format="short" size="inline" />,
      {theme: lightTheme},
    );
    const normalFlat = flatStyle(getNormal('10.3 V'));
    expect(normalFlat.color).toBe(lightTheme.ink3);

    const {getByText: getHyst} = renderWithTheme(
      <BatteryReadout
        mv={10250}
        format="short"
        size="inline"
        previousLevel="warning"
      />,
      {theme: lightTheme},
    );
    const hystFlat = flatStyle(getHyst('10.3 V'));
    expect(hystFlat.color).toBe(lightTheme.amber);
  });

  it('applies card size with JetBrains Mono style and fontSize 13', () => {
    const {getByText} = renderWithTheme(
      <BatteryReadout mv={12130} format="short" size="card" />,
    );
    const flat = flatStyle(getByText('12.1 V'));
    expect(flat.fontSize).toBe(13);
    expect(flat.fontFamily).toBe('JetBrainsMono');
  });
});
