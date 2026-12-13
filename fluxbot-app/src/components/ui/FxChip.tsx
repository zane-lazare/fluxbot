import React, {ReactNode} from 'react';
import {View, Text, StyleSheet} from 'react-native';
import {useTheme, blend} from '../../theme';

type Tone = 'green' | 'amber' | 'red' | 'brand' | 'default' | 'outlined';

interface Props {
  tone?: Tone;
  dot?: boolean;
  children: ReactNode;
}

export function FxChip({tone = 'default', dot, children}: Props) {
  const t = useTheme();

  const palette = (() => {
    switch (tone) {
      case 'green':    return {bg: blend(t.greenAccent, t.bgRaised, 0.14), fg: t.green,    border: blend(t.greenAccent, t.bgRaised, 0.30), dot: t.greenAccent};
      case 'amber':    return {bg: blend(t.amberAccent, t.bgRaised, 0.14), fg: t.amber,    border: blend(t.amberAccent, t.bgRaised, 0.30), dot: t.amberAccent};
      case 'red':      return {bg: blend(t.redAccent,   t.bgRaised, 0.14), fg: t.red,      border: blend(t.redAccent,   t.bgRaised, 0.30), dot: t.redAccent};
      case 'brand':    return {bg: blend(t.brand500,    t.bgRaised, 0.12), fg: t.brand500, border: blend(t.brand500,    t.bgRaised, 0.30), dot: t.brand500};
      case 'default':  return {bg: t.bgSunk,                                fg: t.ink3,    border: t.line,                                  dot: t.ink3};
      case 'outlined': return {bg: 'transparent',                           fg: t.ink2,    border: t.ink2,                                  dot: t.ink2};
      default: { const _exhaustive: never = tone; throw new Error(`unreachable: ${_exhaustive}`); }
    }
  })();

  const isOutlined = tone === 'outlined';
  const textStyle = isOutlined ? styles.textOutlined : styles.textDefault;
  const fontStyle = isOutlined ? t.monoSemiBold : t.uiSemiBold;

  return (
    <View style={[
      styles.container,
      {
        backgroundColor: palette.bg,
        borderColor: palette.border,
      },
    ]}>
      {dot && (
        <View style={[styles.dot, {backgroundColor: palette.dot}]} />
      )}
      <Text style={[
        fontStyle,
        styles.text,
        textStyle,
        {color: palette.fg},
      ]}>
        {children}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 4,
    paddingHorizontal: 10,
    borderRadius: 999,
    borderWidth: 1,
    alignSelf: 'flex-start',
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  text: {
    fontSize: 12,
  },
  textDefault: {
    letterSpacing: 0,
    textTransform: 'none',
  },
  textOutlined: {
    letterSpacing: 0.6,
    textTransform: 'uppercase',
  },
});
