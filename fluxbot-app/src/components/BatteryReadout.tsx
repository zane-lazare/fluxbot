import React from 'react';
import {Text, TextStyle} from 'react-native';
import {batteryLevel, BatteryLevel} from '../ble/batteryThresholds';
import {useTheme} from '../theme';

interface BatteryReadoutProps {
  mv: number;
  format: 'short' | 'long';
  size: 'inline' | 'card';
  testID?: string;
  previousLevel?: BatteryLevel;
}

function formatMv(mv: number, format: 'short' | 'long'): string {
  if (mv <= 0) return 'N/A';
  const v = mv / 1000;
  return `${format === 'short' ? v.toFixed(1) : v.toFixed(2)} V`;
}

export function BatteryReadout({
  mv,
  format,
  size,
  testID,
  previousLevel,
}: BatteryReadoutProps) {
  const t = useTheme();
  const level = batteryLevel(mv, previousLevel);

  const levelStyle: TextStyle =
    level === 'warning' ? {color: t.amber}
    : level === 'critical' ? {color: t.red, textDecorationLine: 'underline'}
    : level === 'unknown' ? {color: t.ink4}
    : size === 'inline' ? {color: t.ink3}
    : {color: t.ink};

  const sizeStyle: TextStyle | TextStyle[] =
    size === 'card' ? [t.monoMedium, {fontSize: 13}] : {};

  return (
    <Text style={[sizeStyle, levelStyle].flat()} testID={testID}>
      {formatMv(mv, format)}
    </Text>
  );
}
