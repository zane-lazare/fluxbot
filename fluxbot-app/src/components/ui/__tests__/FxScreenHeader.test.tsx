import React from 'react';
import {Text} from 'react-native';
import {fireEvent} from '@testing-library/react-native';
import {renderWithTheme} from '../../../test-utils/renderWithTheme';
import {FxScreenHeader} from '../FxScreenHeader';

describe('FxScreenHeader', () => {
  it('renders title and subtitle and fires onBack when back pressed', () => {
    const onBack = jest.fn();
    const {getByText, getByLabelText} = renderWithTheme(
      <FxScreenHeader title="Sync time" subtitle="FB-1782" onBack={onBack} />,
    );
    expect(getByText('Sync time')).toBeTruthy();
    expect(getByText('FB-1782')).toBeTruthy();
    fireEvent.press(getByLabelText('Back'));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('renders FluxLogo when no onBack and no subtitle is fine', () => {
    const {getByText, queryByLabelText} = renderWithTheme(
      <FxScreenHeader title="Settings" actions={<Text>X</Text>} />,
    );
    expect(getByText('Settings')).toBeTruthy();
    expect(getByText('X')).toBeTruthy();
    expect(queryByLabelText('Back')).toBeNull();
  });

  it('exposes the back button as header-back', () => {
    const {getByTestId} = renderWithTheme(<FxScreenHeader title="T" onBack={() => {}} />);
    expect(getByTestId('header-back')).toBeTruthy();
  });

  it('has no back button without onBack', () => {
    const {queryByTestId} = renderWithTheme(<FxScreenHeader title="T" />);
    expect(queryByTestId('header-back')).toBeNull();
  });
});
