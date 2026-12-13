// src/screens/__tests__/DevGattScreen.test.tsx
import React from 'react';
import {fireEvent, waitFor} from '@testing-library/react-native';
import {renderWithTheme as render} from '../../test-utils/renderWithTheme';
import {ThemeContext} from '../../theme/useTheme';
import {lightTheme} from '../../theme/themes';
import {DevGattScreen} from '../DevGattScreen';

// renderWithTheme wraps the first render in a ThemeContext.Provider; a bare
// rerender would swap the root element type and remount the screen with empty
// state. Wrap the rerendered element the same way so only props change.
const withTheme = (ui: React.ReactElement) => (
  <ThemeContext.Provider value={{theme: lightTheme, themeMode: 'system', setThemeMode: () => {}}}>
    {ui}
  </ThemeContext.Provider>
);

const mockDevReadBytes = jest.fn().mockResolvedValue(new Uint8Array([0x2c, 0x01]));
const mockDevWriteBytes = jest.fn().mockResolvedValue(undefined);
const mockDevSetNotify = jest.fn().mockResolvedValue(undefined);
const mockConnect = jest.fn().mockResolvedValue(undefined);
const mockDisconnect = jest.fn().mockResolvedValue(undefined);
const mockGetCachedDevice = jest.fn().mockReturnValue({mac: 'AA:BB:CC:DD:EE:FF'});
const mockAcquireLiveStream = jest.fn().mockReturnValue(jest.fn());

jest.mock('../../ble/instance', () => ({
  getBLE: () => ({
    devReadBytes: mockDevReadBytes,
    devWriteBytes: mockDevWriteBytes,
    devSetNotify: mockDevSetNotify,
    connect: mockConnect,
    disconnect: mockDisconnect,
    getCachedDevice: mockGetCachedDevice,
    acquireLiveStream: mockAcquireLiveStream,
  }),
}));

const MAC = 'AA:BB:CC:DD:EE:FF';
const nav = {goBack: jest.fn()} as any;
let logSpy: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => logSpy.mockRestore());

describe('DevGattScreen', () => {
  it('runs the route action on mount and shows the line', async () => {
    const {findByTestId} = render(
      <DevGattScreen route={{params: {mac: MAC, action: 'read', char: '0028'}}} navigation={nav} />,
    );
    const line = await findByTestId('devgatt-line-0');
    expect(line.props.children).toBe('DEVGATT read 0028 2C01');
    expect(logSpy).toHaveBeenCalledWith('DEVGATT read 0028 2C01');
  });

  it('does nothing on mount without an action', async () => {
    const {queryByTestId} = render(
      <DevGattScreen route={{params: {mac: MAC}}} navigation={nav} />,
    );
    await waitFor(() => expect(mockDevReadBytes).not.toHaveBeenCalled());
    expect(queryByTestId('devgatt-line-0')).toBeNull();
  });

  it('form write uses the typed char and hex', async () => {
    const {getByTestId, findByTestId} = render(
      <DevGattScreen route={{params: {mac: MAC}}} navigation={nav} />,
    );
    fireEvent.changeText(getByTestId('devgatt-char'), '0028');
    fireEvent.changeText(getByTestId('devgatt-hex'), '2C01');
    fireEvent.press(getByTestId('devgatt-write'));
    await findByTestId('devgatt-line-0');
    expect(mockDevWriteBytes).toHaveBeenCalledWith(MAC, '0028', [0x2c, 0x01]);
  });

  it('re-runs when params change (onNewIntent)', async () => {
    const {rerender, findByTestId} = render(
      <DevGattScreen route={{params: {mac: MAC, action: 'read', char: '0028'}}} navigation={nav} />,
    );
    await findByTestId('devgatt-line-0');
    rerender(
      withTheme(
        <DevGattScreen route={{params: {mac: MAC, action: 'read', char: '0004'}}} navigation={nav} />,
      ),
    );
    await findByTestId('devgatt-line-1');
    expect(mockDevReadBytes).toHaveBeenLastCalledWith(MAC, '0004');
  });

  it('releases a held stream on unmount', async () => {
    const release = jest.fn();
    mockAcquireLiveStream.mockReturnValue(release);
    const {unmount, findByTestId} = render(
      <DevGattScreen route={{params: {mac: MAC, action: 'hold-stream', on: '1'}}} navigation={nav} />,
    );
    await findByTestId('devgatt-line-0');
    unmount();
    expect(release).toHaveBeenCalled();
  });
});
