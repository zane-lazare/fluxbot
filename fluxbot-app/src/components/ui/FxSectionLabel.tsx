import React, {ReactNode} from 'react';
import {View, Text, StyleSheet} from 'react-native';
import {useTheme} from '../../theme';

interface Props {
  children: ReactNode;
  right?: ReactNode;
}

export function FxSectionLabel({children, right}: Props) {
  const t = useTheme();
  const baseStyle = [t.monoMedium, styles.label, {color: t.ink3}];
  return (
    <View style={styles.wrap}>
      <Text style={[baseStyle, styles.flex]}>
        {typeof children === 'string' ? String(children).toUpperCase() : children}
      </Text>
      {right && (typeof right === 'string'
        ? <Text style={baseStyle}>{String(right).toUpperCase()}</Text>
        : right
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {flexDirection: 'row', alignItems: 'baseline', gap: 12, marginHorizontal: 16, marginTop: 14, marginBottom: 8},
  label: {fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.9},
  flex: {flex: 1},
});
