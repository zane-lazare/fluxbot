import React, {ReactNode} from 'react';
import {View, ViewStyle, StyleSheet, StyleProp} from 'react-native';
import {useTheme} from '../../theme';

interface Props {
  children: ReactNode;
  padding?: number;
  style?: StyleProp<ViewStyle>;
}

export function FxCard({children, padding, style}: Props) {
  const t = useTheme();
  return (
    <View style={[styles.card, {
      backgroundColor: t.bgRaised,
      borderColor: t.line,
      borderRadius: t.radii.md,
      padding: padding ?? 14,
    }, style]}>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {borderWidth: 1},
});
