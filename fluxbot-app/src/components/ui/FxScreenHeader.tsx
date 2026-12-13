import React, {ReactNode} from 'react';
import {View, Text, Pressable, StyleSheet} from 'react-native';
import {ChevronLeft} from 'lucide-react-native';
import {useTheme} from '../../theme';
import {FluxLogo} from '../FluxLogo';

interface Props {
  title: string;
  subtitle?: string;
  onBack?: () => void;
  actions?: ReactNode;
}

export function FxScreenHeader({title, subtitle, onBack, actions}: Props) {
  const t = useTheme();
  return (
    <View style={[styles.wrap, {
      backgroundColor: t.bg,
      borderBottomColor: t.line,
    }]}>
      {onBack ? (
        <Pressable
          onPress={onBack}
          accessibilityLabel="Back"
          testID="header-back"
          style={[styles.backBtn, {borderRadius: t.radii.sm}]}>
          <ChevronLeft size={22} color={t.ink} />
        </Pressable>
      ) : (
        <FluxLogo size={26} />
      )}
      <View style={styles.titleWrap}>
        <Text style={[t.uiSemiBold, styles.title, {color: t.ink}]}>
          {title}
        </Text>
        {subtitle && (
          <Text style={[t.monoMedium, styles.subtitle, {color: t.ink3}]}>
            {subtitle}
          </Text>
        )}
      </View>
      {actions && <View style={styles.actions}>{actions}</View>}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    paddingTop: 12, paddingBottom: 10, paddingHorizontal: 16,
    borderBottomWidth: 1,
    flexDirection: 'row', alignItems: 'center', gap: 12,
  },
  backBtn: {width: 36, height: 36, alignItems: 'center', justifyContent: 'center'},
  titleWrap: {flex: 1, minWidth: 0},
  title: {fontSize: 17, letterSpacing: -0.2},
  subtitle: {fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.9, marginTop: 2},
  actions: {flexDirection: 'row', gap: 8},
});
