import React from 'react';
import {View, Text, StyleSheet} from 'react-native';
import {useTheme} from '../../theme';

/** A no-break space: keeps the unit line's height when there is no unit. */
export const BLANK_UNIT = '\u00a0';

type Tone = 'default' | 'green' | 'amber' | 'red' | 'grey';

interface Props {
  label: string;
  value: string | number;
  unit?: string;
  tone?: Tone;
  error?: boolean;
  testID?: string;
}

export function FxStat({label, value, unit, tone = 'default', error, testID}: Props) {
  const t = useTheme();

  const valColor = (() => {
    if (error) return t.amber;
    switch (tone) {
      case 'default': return t.ink;
      case 'green': return t.green;
      case 'amber': return t.amber;
      case 'red': return t.red;
      case 'grey': return t.ink3;
      default: { const _exhaustive: never = tone; throw new Error(`unreachable: ${_exhaustive}`); }
    }
  })();

  return (
    <View testID={testID} style={[styles.card, {
      backgroundColor: t.bgRaised,
      borderColor: t.line,
      borderRadius: t.radii.md,
    }]}>
      <Text style={[t.monoMedium, styles.label, {color: t.ink3}]}>
        {label}
      </Text>
      <Text style={[t.monoSemiBold, styles.value, {color: valColor}]}>
        {error ? '⚠' : value}
      </Text>
      {/* Always present, blank without a unit or on error, so tiles in a row
          are the same height. */}
      <Text
        style={[t.monoMedium, styles.unit, {color: t.ink3}]}
        numberOfLines={1}
        importantForAccessibility={unit && !error ? 'auto' : 'no-hide-descendants'}>
        {unit && !error ? unit : BLANK_UNIT}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  // alignItems centers each child horizontally so label, value, and unit
  // stack centered in the card. Avoids long units like "µmol·m⁻²·s⁻¹"
  // running past the card edge when value + unit were laid out as a row.
  card: {borderWidth: 1, padding: 12, alignItems: 'center'},
  label: {fontSize: 10, textTransform: 'uppercase', letterSpacing: 0.8},
  value: {fontSize: 22, letterSpacing: -0.2, marginTop: 6},
  unit: {fontSize: 11, marginTop: 2},
});
