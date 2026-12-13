import React from 'react';
import Svg, {Circle, Line, Path, Rect} from 'react-native-svg';
import {useTheme} from '../theme';

interface Props {
  size?: number;
  fg?: string;
  accent?: string;
}

export function FluxLogo({size = 26, fg, accent}: Props) {
  const t = useTheme();
  const f = fg ?? t.ink;
  const a = accent ?? t.brand500; // eye = stone, NOT beacon

  return (
    <Svg viewBox="0 0 100 100" width={size} height={size}>
      <Line x1={50} y1={26} x2={50} y2={16} stroke={f} strokeWidth={3} strokeLinecap="round" />
      <Circle cx={50} cy={12} r={4} fill={t.beacon} />
      <Rect x={68} y={64} width={10} height={14} rx={2} fill="none" stroke={f} strokeWidth={3} />
      <Path d="M 30 62 Q 28 86 38 92 L 62 92 Q 72 86 70 62 Z" fill="none" stroke={f} strokeWidth={3} strokeLinejoin="round" />
      <Path d="M 28 46 Q 28 26 50 26 Q 72 26 72 46 L 72 56 Q 72 62 66 62 L 34 62 Q 28 62 28 56 Z" fill="none" stroke={f} strokeWidth={3} strokeLinejoin="round" />
      <Path d="M 34 44 Q 34 34 50 34 Q 66 34 66 44 L 66 48 Q 66 50 64 50 L 36 50 Q 34 50 34 48 Z" fill={f} stroke={f} strokeWidth={3} strokeLinejoin="round" />
      <Circle cx={60} cy={42} r={2.5} fill={a} />
    </Svg>
  );
}
