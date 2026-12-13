import React from 'react';
import {View, Text, Pressable, StyleSheet} from 'react-native';
import {useTheme} from '../../theme';

interface Props<K extends string> {
  value: K;
  onChange: (k: K) => void;
  options: Array<[K, string]>;
}

export function FxSegmented<K extends string>({value, onChange, options}: Props<K>) {
  const t = useTheme();
  return (
    <View style={[styles.wrap, {
      backgroundColor: t.bgSunk,
      borderColor: t.line,
      borderRadius: t.radii.sm,
    }]}>
      {options.map(([k, label]) => {
        const active = k === value;
        const backgroundColor = active ? t.bgRaised : 'transparent';
        const color = active ? t.ink : t.ink3;
        const fontStyle = active ? t.uiSemiBold : t.uiMedium;
        return (
          <Pressable
            key={k}
            onPress={() => onChange(k)}
            style={[styles.btn, {
              borderRadius: t.radii.sm - 2,
              backgroundColor,
            }]}>
            <Text style={[
              fontStyle,
              styles.label,
              {color},
            ]}>
              {label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  // alignSelf: 'stretch' so callers can drop FxSegmented into a column-direction
  // parent without it collapsing to zero height (no flex: 1 — that needs a row parent).
  wrap: {flexDirection: 'row', alignSelf: 'stretch', padding: 3, gap: 2, borderWidth: 1},
  btn: {flex: 1, paddingVertical: 7, paddingHorizontal: 10, alignItems: 'center', justifyContent: 'center'},
  label: {fontSize: 12},
});
