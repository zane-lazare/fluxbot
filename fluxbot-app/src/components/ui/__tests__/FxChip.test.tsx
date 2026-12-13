import React from 'react';
import {Text} from 'react-native';
import {renderWithTheme} from '../../../test-utils/renderWithTheme';
import {FxChip} from '../FxChip';

describe('FxChip', () => {
  it('renders children', () => {
    const {getByText} = renderWithTheme(<FxChip><Text>OK</Text></FxChip>);
    expect(getByText('OK')).toBeTruthy();
  });

  it('renders all six tones', () => {
    for (const tone of ['green', 'amber', 'red', 'brand', 'default', 'outlined'] as const) {
      const {toJSON} = renderWithTheme(<FxChip tone={tone}><Text>x</Text></FxChip>);
      expect(toJSON()).not.toBeNull();
    }
  });

  it('renders dot when prop set', () => {
    const {toJSON} = renderWithTheme(<FxChip tone="green" dot><Text>x</Text></FxChip>);
    expect(toJSON()).not.toBeNull();
  });
});
