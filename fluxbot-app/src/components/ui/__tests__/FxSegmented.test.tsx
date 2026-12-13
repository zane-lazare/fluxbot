import React from 'react';
import {fireEvent} from '@testing-library/react-native';
import {renderWithTheme} from '../../../test-utils/renderWithTheme';
import {FxSegmented} from '../FxSegmented';

describe('FxSegmented', () => {
  it('renders all options', () => {
    const {getByText} = renderWithTheme(
      <FxSegmented value="a" onChange={() => {}} options={[['a', 'A'], ['b', 'B']]} />,
    );
    expect(getByText('A')).toBeTruthy();
    expect(getByText('B')).toBeTruthy();
  });

  it('calls onChange with new key', () => {
    const fn = jest.fn();
    const {getByText} = renderWithTheme(
      <FxSegmented value="a" onChange={fn} options={[['a', 'A'], ['b', 'B']]} />,
    );
    fireEvent.press(getByText('B'));
    expect(fn).toHaveBeenCalledWith('b');
  });
});
