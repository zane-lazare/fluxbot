import React, {ReactNode} from 'react';
import {Pressable, View, Text, ViewStyle, StyleSheet, StyleProp} from 'react-native';
import {useTheme, blend} from '../../theme';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger';
type Size = 'sm' | 'md' | 'lg';

interface Props {
  variant?: Variant;
  size?: Size;
  icon?: ReactNode;
  children: ReactNode;
  onPress?: () => void;
  disabled?: boolean;
  full?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

export function FxButton({
  variant = 'primary', size = 'md', icon, children,
  onPress, disabled, full, style, testID,
}: Props) {
  const t = useTheme();

  const padding = size === 'lg' ? {paddingVertical: 14, paddingHorizontal: 22}
    : size === 'sm' ? {paddingVertical: 8, paddingHorizontal: 14}
    : {paddingVertical: 12, paddingHorizontal: 18};

  const palette = (() => {
    switch (variant) {
      case 'primary':   return {bg: t.brand500,                           fg: t.brandFg,  border: 'transparent'};
      case 'secondary': return {bg: blend(t.brand500, t.bgRaised, 0.10), fg: t.brand500, border: 'transparent'};
      case 'ghost':     return {bg: 'transparent',                        fg: t.ink2,     border: t.line2};
      case 'danger':    return {bg: t.redAccent,                          fg: t.brandFg,  border: 'transparent'};
      default: { const _exhaustive: never = variant; throw new Error(`unreachable: ${_exhaustive}`); }
    }
  })();

  const fontSize = size === 'lg' ? 15 : size === 'sm' ? 13 : 14;

  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      disabled={disabled}
      style={({pressed}) => [
        {
          ...padding,
          borderRadius: t.radii.pill,
          borderWidth: variant === 'ghost' ? 1 : 0,
          borderColor: palette.border,
          backgroundColor: variant === 'primary' && pressed ? t.brand600 : palette.bg,
          alignItems: 'center', justifyContent: 'center', flexDirection: 'row',
          opacity: disabled ? 0.5 : 1,
          alignSelf: full ? 'stretch' : 'flex-start',
        },
        style,
      ]}>
      {icon ? <View style={styles.iconWrap}>{icon}</View> : null}
      {isTextChildren(children)
        ? <Text style={[t.uiSemiBold, {color: palette.fg, fontSize}]}>{children}</Text>
        : <>{children}</>}
    </Pressable>
  );
}

function isTextChildren(children: ReactNode): boolean {
  if (typeof children === 'string' || typeof children === 'number') return true;
  if (Array.isArray(children)) {
    return children.every(c => c == null || c === false || typeof c === 'string' || typeof c === 'number');
  }
  return false;
}

const styles = StyleSheet.create({
  iconWrap: {marginRight: 8},
});
