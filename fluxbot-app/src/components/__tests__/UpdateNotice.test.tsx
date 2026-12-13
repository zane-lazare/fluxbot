import React from 'react';
import {Alert, Linking} from 'react-native';
import {act, fireEvent} from '@testing-library/react-native';
import {renderWithTheme as render} from '../../test-utils/renderWithTheme';
import {UpdateBanner, UpdateSettingsRow} from '../UpdateNotice';

const URL = 'https://github.com/zane-lazare/fluxbot/releases/download/app-v0.18.0/Fluxbot.apk';
let mockUpdate: any = null;
const mockDismiss = jest.fn().mockResolvedValue(undefined);
jest.mock('../../data/updateCheck', () => ({
  useAvailableUpdate: () => mockUpdate,
  dismissUpdate: () => mockDismiss(),
}));

beforeEach(() => {
  mockUpdate = {version: '0.18.0', url: URL, dismissed: false};
  mockDismiss.mockClear();
});
afterEach(() => jest.restoreAllMocks());

describe('UpdateBanner', () => {
  it('names the version; Download opens the APK and Dismiss dismisses', () => {
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    const {getByText, getByTestId} = render(<UpdateBanner />);
    expect(getByText('App version 0.18.0 is available')).toBeTruthy();
    fireEvent.press(getByTestId('update-download'));
    expect(open).toHaveBeenCalledWith(URL);
    fireEvent.press(getByTestId('update-dismiss'));
    expect(mockDismiss).toHaveBeenCalledTimes(1);
  });

  it('gives the address when no browser opens', async () => {
    jest.spyOn(Linking, 'openURL').mockRejectedValue(new Error('no activity'));
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const {getByTestId} = render(<UpdateBanner />);
    await act(async () => {
      fireEvent.press(getByTestId('update-download'));
    });
    expect(alert).toHaveBeenCalledWith('Could not open the download', expect.stringContaining(URL));
  });

  it('is absent with no update, or once dismissed', () => {
    mockUpdate = null;
    expect(render(<UpdateBanner />).queryByTestId('update-banner')).toBeNull();
    mockUpdate = {version: '0.18.0', url: URL, dismissed: true};
    expect(render(<UpdateBanner />).queryByTestId('update-banner')).toBeNull();
  });
});

describe('UpdateSettingsRow', () => {
  it('still offers a dismissed version', () => {
    mockUpdate = {version: '0.18.0', url: URL, dismissed: true};
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    const {getByText, getByTestId} = render(<UpdateSettingsRow />);
    expect(getByText('Version 0.18.0 is available')).toBeTruthy();
    fireEvent.press(getByTestId('settings-update-download'));
    expect(open).toHaveBeenCalledWith(URL);
  });

  it('is absent with no update', () => {
    mockUpdate = null;
    expect(render(<UpdateSettingsRow />).queryByTestId('settings-update-download')).toBeNull();
  });
});
