import React from 'react';
import {act, fireEvent, waitFor} from '@testing-library/react-native';
import {render} from '@testing-library/react-native';
import {Appearance} from 'react-native';
import {SettingsScreen} from '../SettingsScreen';
import {ThemeProvider} from '../../theme';
import * as settings from '../../data/settings';

jest.mock('../../data/database', () => ({
  sqlExec: jest.fn().mockResolvedValue(undefined),
  getHiddenDevices: jest.fn().mockResolvedValue([]),
  unhideDevice: jest.fn().mockResolvedValue(undefined),
}));

const defaultProps = {
  route: {params: {}} as any,
  navigation: {goBack: jest.fn(), navigate: jest.fn()} as any,
};

let saveSettingSpy: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(Appearance, 'getColorScheme').mockReturnValue('light');
  jest.spyOn(settings, 'loadSettings').mockResolvedValue({
    clockDriftThresholdSec: 30,
    liveReadingIntervalSec: 5,
    chamberVolumeMlDefault: 0,
    chamberAreaCm2Default: 0,
    chamberDiameterMm: 0,
    chamberHeightMm: 0,
    tempUnit: 'C',
    pressureUnit: 'hPa',
    timestampFormat: 'iso',
    csvDelimiter: ',',
    themeMode: 'system',
    walkthroughSeen: true,
  });
  saveSettingSpy = jest.spyOn(settings, 'saveSetting').mockResolvedValue(undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('SettingsScreen — numeric inputs', () => {
  function renderScreen() {
    return render(
      <ThemeProvider>
        <SettingsScreen {...defaultProps} />
      </ThemeProvider>,
    );
  }

  it('keeps typed text while editing and restores the last valid value on a failed parse', async () => {
    const {getByTestId} = renderScreen();
    const input = await waitFor(() => {
      const el = getByTestId('clock-drift-input');
      expect(el.props.value).toBe('30');
      return el;
    });

    // Clearing the field shows an empty field (not a snapped-back value)...
    await act(async () => {
      fireEvent.changeText(input, '');
    });
    expect(input.props.value).toBe('');
    // ...and nothing was saved while editing.
    expect(saveSettingSpy).not.toHaveBeenCalledWith(
      'clockDriftThresholdSec',
      expect.anything(),
    );

    // Blur with unparseable text restores the last valid value.
    await act(async () => {
      fireEvent(input, 'blur');
    });
    expect(input.props.value).toBe('30');
    expect(saveSettingSpy).not.toHaveBeenCalledWith(
      'clockDriftThresholdSec',
      expect.anything(),
    );
  });

  it('parses and saves a valid value on blur', async () => {
    const {getByTestId} = renderScreen();
    const input = await waitFor(() => {
      const el = getByTestId('live-interval-input');
      expect(el.props.value).toBe('5');
      return el;
    });

    await act(async () => {
      fireEvent.changeText(input, '12');
    });
    await act(async () => {
      fireEvent(input, 'blur');
    });
    expect(input.props.value).toBe('12');
    expect(saveSettingSpy).toHaveBeenCalledWith('liveReadingIntervalSec', 12);
  });

  it('commits geometry text on blur and saves the shown value', async () => {
    const {getByTestId, getByText} = renderScreen();
    const input = await waitFor(() => {
      const el = getByTestId('diameter-input');
      expect(el.props.value).toBe('0');
      return el;
    });

    await act(async () => {
      fireEvent.changeText(input, '200');
    });
    await act(async () => {
      fireEvent(input, 'blur');
    });
    expect(input.props.value).toBe('200');

    await act(async () => {
      fireEvent.press(getByText('Save Chamber Geometry'));
    });
    expect(saveSettingSpy).toHaveBeenCalledWith('chamberDiameterMm', 200);
  });

  it('keeps a decimal diameter (the default collar is 103.6 mm inside)', async () => {
    const {getByTestId, getByText} = renderScreen();
    const input = await waitFor(() => {
      const el = getByTestId('diameter-input');
      expect(el.props.value).toBe('0');
      return el;
    });
    await act(async () => {
      fireEvent.changeText(input, '103.6');
    });
    await act(async () => {
      fireEvent(input, 'blur');
    });
    expect(input.props.value).toBe('103.6');
    await act(async () => {
      fireEvent.press(getByText('Save Chamber Geometry'));
    });
    expect(saveSettingSpy).toHaveBeenCalledWith('chamberDiameterMm', 103.6);
    expect(saveSettingSpy).toHaveBeenCalledWith('chamberAreaCm2Default', 84.3);
  });
});

describe('SettingsScreen — Help', () => {
  it('Show walkthrough opens the walkthrough again', async () => {
    const {findByTestId} = render(
      <ThemeProvider>
        <SettingsScreen {...defaultProps} />
      </ThemeProvider>,
    );
    fireEvent.press(await findByTestId('settings-walkthrough'));
    expect(defaultProps.navigation.navigate).toHaveBeenCalledWith('Walkthrough');
  });
});

describe('SettingsScreen — Appearance', () => {
  it('renders the Appearance row with System/Light/Dark options', async () => {
    const {getByText} = render(
      <ThemeProvider>
        <SettingsScreen {...defaultProps} />
      </ThemeProvider>,
    );
    await waitFor(() => getByText('APPEARANCE'));
    expect(getByText('System')).toBeTruthy();
    expect(getByText('Light')).toBeTruthy();
    expect(getByText('Dark')).toBeTruthy();
  });

  it('persists themeMode=dark when Dark is tapped', async () => {
    const {getByText} = render(
      <ThemeProvider>
        <SettingsScreen {...defaultProps} />
      </ThemeProvider>,
    );
    const darkLabel = await waitFor(() => getByText('Dark'));
    await act(async () => {
      fireEvent.press(darkLabel);
    });
    expect(saveSettingSpy).toHaveBeenCalledWith('themeMode', 'dark');
  });

  it('persists themeMode=system when System is tapped', async () => {
    const {getByText} = render(
      <ThemeProvider>
        <SettingsScreen {...defaultProps} />
      </ThemeProvider>,
    );
    const darkLabel = await waitFor(() => getByText('Dark'));
    await act(async () => {
      fireEvent.press(darkLabel);
    });
    const systemLabel = getByText('System');
    await act(async () => {
      fireEvent.press(systemLabel);
    });
    expect(saveSettingSpy).toHaveBeenLastCalledWith('themeMode', 'system');
  });
});
