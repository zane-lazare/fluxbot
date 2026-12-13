import {TextStyle} from 'react-native';
import {BRAND, BEACON} from './colors';

export interface Theme {
  mode: 'light' | 'dark';

  // surfaces
  bg: string;
  bgRaised: string;
  bgSunk: string;

  // ink (text + iconography)
  ink: string;
  ink2: string;
  ink3: string;
  ink4: string;

  // borders
  line: string;
  line2: string;

  // semantic — `*` = legible-on-bg variant for text
  //           `*Accent` = saturated variant for fills, dots, beacons
  green: string;
  greenAccent: string;
  amber: string;
  amberAccent: string;
  red: string;
  redAccent: string;
  blue: string;

  // brand passthrough (no per-theme variation in v1)
  brand500: string;
  brand600: string;
  brand300: string;
  brandFg: string;

  // fonts (variable-font style fragments — spread into Text style: <Text style={[t.uiSemiBold, ...]}>)
  uiRegular: TextStyle;
  uiMedium: TextStyle;
  uiSemiBold: TextStyle;
  uiBold: TextStyle;
  monoRegular: TextStyle;
  monoMedium: TextStyle;
  monoSemiBold: TextStyle;

  // radii (corner radius tokens for use in borderRadius)
  radii: {pill: number; lg: number; md: number; sm: number};

  // beacon (always orange, theme-invariant)
  beacon: string;
}

export const lightTheme: Theme = {
  mode: 'light',
  bg: '#F7F5F1',
  bgRaised: '#FFFFFF',
  bgSunk: '#EEEAE2',
  ink: '#1B1A17',
  ink2: '#3A362F',
  ink3: '#6E665A',
  ink4: '#A39A8A',
  line: '#E2DCCF',
  line2: '#D3CCBB',
  green: '#246B3A',
  greenAccent: '#3F9D5C',
  amber: '#925B12',
  amberAccent: '#D98B1E',
  red: '#8D2C2C',
  redAccent: '#D14545',
  blue: '#3E78C2',
  brand500: BRAND[500],
  brand600: BRAND[600],
  brand300: BRAND[300],
  brandFg: BRAND.fg,
  uiRegular:    {fontFamily: 'InterTight',   fontWeight: '400'},
  uiMedium:     {fontFamily: 'InterTight',   fontWeight: '500'},
  uiSemiBold:   {fontFamily: 'InterTight',   fontWeight: '600'},
  uiBold:       {fontFamily: 'InterTight',   fontWeight: '700'},
  monoRegular:  {fontFamily: 'JetBrainsMono', fontWeight: '400'},
  monoMedium:   {fontFamily: 'JetBrainsMono', fontWeight: '500'},
  monoSemiBold: {fontFamily: 'JetBrainsMono', fontWeight: '600'},
  radii: {pill: 999, lg: 14, md: 10, sm: 6},
  beacon: BEACON,
};

export const darkTheme: Theme = {
  mode: 'dark',
  bg: '#15140F',
  bgRaised: '#1F1D17',
  bgSunk: '#0E0D0A',
  ink: '#F4EFE4',
  ink2: '#D3CCBB',
  ink3: '#958D7D',
  ink4: '#5F5848',
  line: '#2C2920',
  line2: '#3D392D',
  green: '#77C48C',
  greenAccent: '#3F9D5C',
  amber: '#E6A958',
  amberAccent: '#D98B1E',
  red: '#E8807F',
  redAccent: '#D14545',
  blue: '#3E78C2',
  brand500: BRAND[500],
  brand600: BRAND[600],
  brand300: BRAND[300],
  brandFg: BRAND.fg,
  uiRegular:    {fontFamily: 'InterTight',   fontWeight: '400'},
  uiMedium:     {fontFamily: 'InterTight',   fontWeight: '500'},
  uiSemiBold:   {fontFamily: 'InterTight',   fontWeight: '600'},
  uiBold:       {fontFamily: 'InterTight',   fontWeight: '700'},
  monoRegular:  {fontFamily: 'JetBrainsMono', fontWeight: '400'},
  monoMedium:   {fontFamily: 'JetBrainsMono', fontWeight: '500'},
  monoSemiBold: {fontFamily: 'JetBrainsMono', fontWeight: '600'},
  radii: {pill: 999, lg: 14, md: 10, sm: 6},
  beacon: BEACON,
};
