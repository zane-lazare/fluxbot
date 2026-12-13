import React from 'react';
import {Text} from 'react-native';
import {fireEvent} from '@testing-library/react-native';
import {renderWithTheme} from '../../../test-utils/renderWithTheme';
import {FxButton} from '../FxButton';

describe('FxButton', () => {
  it('renders children', () => {
    const {getByText} = renderWithTheme(<FxButton><Text>Tap</Text></FxButton>);
    expect(getByText('Tap')).toBeTruthy();
  });

  it('fires onPress', () => {
    const fn = jest.fn();
    const {getByText} = renderWithTheme(<FxButton onPress={fn}><Text>Tap</Text></FxButton>);
    fireEvent.press(getByText('Tap'));
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('does not fire when disabled', () => {
    const fn = jest.fn();
    const {getByText} = renderWithTheme(<FxButton onPress={fn} disabled><Text>Tap</Text></FxButton>);
    fireEvent.press(getByText('Tap'));
    expect(fn).not.toHaveBeenCalled();
  });

  it('renders all four variants without crashing', () => {
    for (const variant of ['primary', 'secondary', 'ghost', 'danger'] as const) {
      const {toJSON} = renderWithTheme(<FxButton variant={variant}><Text>x</Text></FxButton>);
      expect(toJSON()).not.toBeNull();
    }
  });
});
