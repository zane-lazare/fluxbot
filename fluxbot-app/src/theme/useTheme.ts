import {createContext, useContext} from 'react';
import {Theme, lightTheme} from './themes';

export type ThemeMode = 'system' | 'light' | 'dark';

export interface ThemeContextValue {
  theme: Theme;
  themeMode: ThemeMode;
  setThemeMode: (mode: ThemeMode) => void;
}

const defaultValue: ThemeContextValue = {
  theme: lightTheme,
  themeMode: 'system',
  setThemeMode: () => {},
};

export const ThemeContext = createContext<ThemeContextValue>(defaultValue);

export function useTheme(): Theme {
  return useContext(ThemeContext).theme;
}

export function useThemeMode(): {
  themeMode: ThemeMode;
  setThemeMode: (mode: ThemeMode) => void;
} {
  const {themeMode, setThemeMode} = useContext(ThemeContext);
  return {themeMode, setThemeMode};
}
