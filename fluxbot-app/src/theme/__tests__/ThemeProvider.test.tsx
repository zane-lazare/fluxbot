import React from 'react';
import {act, fireEvent, render} from '@testing-library/react-native';
import {Text, Pressable, Appearance} from 'react-native';
import {ThemeProvider, useTheme, useThemeMode} from '../';
import * as settings from '../../data/settings';

function Probe() {
  const t = useTheme();
  return <Text testID="mode">{t.mode}</Text>;
}

function ProbeWithSetter() {
  const t = useTheme();
  const {themeMode, setThemeMode} = useThemeMode();
  return (
    <>
      <Text testID="resolved">{t.mode}</Text>
      <Text testID="mode-state">{themeMode}</Text>
      <Pressable testID="set-dark" onPress={() => setThemeMode('dark')}>
        <Text>dark</Text>
      </Pressable>
      <Pressable testID="set-system" onPress={() => setThemeMode('system')}>
        <Text>system</Text>
      </Pressable>
    </>
  );
}

describe('ThemeProvider', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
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
    jest.spyOn(settings, 'saveSetting').mockResolvedValue(undefined);
  });

  it('uses light theme when system is light and themeMode is system', () => {
    jest.spyOn(Appearance, 'getColorScheme').mockReturnValue('light');
    const {getByTestId} = render(
      <ThemeProvider><Probe /></ThemeProvider>,
    );
    expect(getByTestId('mode').props.children).toBe('light');
  });

  it('uses dark theme when system is dark and themeMode is system', () => {
    jest.spyOn(Appearance, 'getColorScheme').mockReturnValue('dark');
    const {getByTestId} = render(
      <ThemeProvider><Probe /></ThemeProvider>,
    );
    expect(getByTestId('mode').props.children).toBe('dark');
  });

  it('honors themeMode=light when OS is dark', async () => {
    jest.spyOn(Appearance, 'getColorScheme').mockReturnValue('dark');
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
      themeMode: 'light',
      walkthroughSeen: true,
    });
    const {findByTestId} = render(
      <ThemeProvider><Probe /></ThemeProvider>,
    );
    const node = await findByTestId('mode');
    await act(async () => {});
    expect(node.props.children).toBe('light');
  });

  it('honors themeMode=dark when OS is light', async () => {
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
      themeMode: 'dark',
      walkthroughSeen: true,
    });
    const {findByTestId} = render(
      <ThemeProvider><Probe /></ThemeProvider>,
    );
    const node = await findByTestId('mode');
    await act(async () => {});
    expect(node.props.children).toBe('dark');
  });

  it('setThemeMode updates the resolved theme and persists', async () => {
    jest.spyOn(Appearance, 'getColorScheme').mockReturnValue('light');
    const saveSpy = jest.spyOn(settings, 'saveSetting').mockResolvedValue(undefined);
    const {getByTestId} = render(
      <ThemeProvider><ProbeWithSetter /></ThemeProvider>,
    );
    expect(getByTestId('resolved').props.children).toBe('light');

    await act(async () => {
      fireEvent.press(getByTestId('set-dark'));
    });

    expect(getByTestId('resolved').props.children).toBe('dark');
    expect(getByTestId('mode-state').props.children).toBe('dark');
    expect(saveSpy).toHaveBeenCalledWith('themeMode', 'dark');
  });

  it('setThemeMode back to system follows OS again', async () => {
    jest.spyOn(Appearance, 'getColorScheme').mockReturnValue('dark');
    const {getByTestId} = render(
      <ThemeProvider><ProbeWithSetter /></ThemeProvider>,
    );

    await act(async () => {
      fireEvent.press(getByTestId('set-dark'));
    });
    expect(getByTestId('resolved').props.children).toBe('dark');

    await act(async () => {
      fireEvent.press(getByTestId('set-system'));
    });
    expect(getByTestId('resolved').props.children).toBe('dark');
    expect(getByTestId('mode-state').props.children).toBe('system');
  });

  it('useTheme falls back to light theme when no provider mounted', () => {
    const {getByTestId} = render(<Probe />);
    expect(getByTestId('mode').props.children).toBe('light');
  });
});
