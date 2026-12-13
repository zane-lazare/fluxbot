import React from 'react';
import {fireEvent} from '@testing-library/react-native';
import {renderWithTheme} from '../../../test-utils/renderWithTheme';
import {FxInput} from '../FxInput';

describe('FxInput', () => {
  it('renders with label uppercased', () => {
    const {getByText} = renderWithTheme(<FxInput value="" onChangeText={() => {}} label="Site" />);
    expect(getByText('SITE')).toBeTruthy();
  });

  it('controlled change', () => {
    const fn = jest.fn();
    const {getByDisplayValue} = renderWithTheme(<FxInput value="abc" onChangeText={fn} />);
    fireEvent.changeText(getByDisplayValue('abc'), 'def');
    expect(fn).toHaveBeenCalledWith('def');
  });

  it('shows hint in error state', () => {
    const {getByText} = renderWithTheme(<FxInput value="" onChangeText={() => {}} state="error" hint="bad" />);
    expect(getByText('bad')).toBeTruthy();
  });

  it('passes the identifier keyboard props to the text input', () => {
    const {getByTestId} = renderWithTheme(
      <FxInput value="" onChangeText={() => {}} testID="id"
        autoCapitalize="characters" autoCorrect={false} spellCheck={false} />,
    );
    expect(getByTestId('id').props).toMatchObject({
      autoCapitalize: 'characters', autoCorrect: false, spellCheck: false,
    });
  });

  it('renders suffix', () => {
    const {getByText} = renderWithTheme(<FxInput value="5" onChangeText={() => {}} suffix="min" />);
    expect(getByText('min')).toBeTruthy();
  });
});
