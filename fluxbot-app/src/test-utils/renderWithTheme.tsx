import React, {ReactElement} from 'react';
import {render, RenderOptions} from '@testing-library/react-native';
import {ThemeContext, ThemeContextValue} from '../theme/useTheme';
import {Theme, lightTheme} from '../theme/themes';

interface Options extends RenderOptions {
  theme?: Theme;
  themeMode?: 'system' | 'light' | 'dark';
  setThemeMode?: (mode: 'system' | 'light' | 'dark') => void;
}

export function renderWithTheme(ui: ReactElement, options: Options = {}) {
  const {theme = lightTheme, themeMode = 'system', setThemeMode = () => {}, ...rest} = options;
  const value: ThemeContextValue = {theme, themeMode, setThemeMode};
  return render(
    <ThemeContext.Provider value={value}>{ui}</ThemeContext.Provider>,
    rest,
  );
}
