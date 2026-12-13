import React, {ReactNode, useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Appearance, ColorSchemeName} from 'react-native';
import {ThemeContext, ThemeContextValue, ThemeMode} from './useTheme';
import {Theme, lightTheme, darkTheme} from './themes';
import {loadSettings, saveSetting} from '../data/settings';

interface Props {
  children: ReactNode;
}

function pickFromScheme(scheme: ColorSchemeName | null | undefined): Theme {
  return scheme === 'dark' ? darkTheme : lightTheme;
}

function resolveTheme(mode: ThemeMode, osScheme: ColorSchemeName | null | undefined): Theme {
  if (mode === 'light') return lightTheme;
  if (mode === 'dark') return darkTheme;
  return pickFromScheme(osScheme);
}

export function ThemeProvider({children}: Props) {
  const [themeMode, setThemeModeState] = useState<ThemeMode>('system');
  const [osScheme, setOsScheme] = useState<ColorSchemeName | null | undefined>(
    () => Appearance.getColorScheme(),
  );
  const userOverrode = useRef(false);

  useEffect(() => {
    let cancelled = false;
    loadSettings()
      .then(s => {
        if (cancelled) return;
        if (userOverrode.current) return;
        setThemeModeState(s.themeMode);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const sub = Appearance.addChangeListener(({colorScheme}) => {
      setOsScheme(colorScheme);
    });
    return () => sub.remove();
  }, []);

  const setThemeMode = useCallback((mode: ThemeMode) => {
    userOverrode.current = true;
    setThemeModeState(mode);
    saveSetting('themeMode', mode).catch(() => {});
  }, []);

  const value = useMemo<ThemeContextValue>(
    () => ({
      theme: resolveTheme(themeMode, osScheme),
      themeMode,
      setThemeMode,
    }),
    [themeMode, osScheme, setThemeMode],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}
