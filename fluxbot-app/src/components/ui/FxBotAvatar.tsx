import React from 'react';
import {View, StyleSheet} from 'react-native';
import {useTheme} from '../../theme';
import {FluxBot, FluxBotPose} from '../FluxBot';

interface Props {
  pose?: FluxBotPose;
  size?: number;
}

export function FxBotAvatar({pose = 'idle', size = 44}: Props) {
  const t = useTheme();
  return (
    <View style={[styles.frame, {
      width: size + 12, height: size + 12,
      backgroundColor: t.bgSunk,
      borderColor: t.line,
    }]}>
      <FluxBot pose={pose} size={size} />
    </View>
  );
}

const styles = StyleSheet.create({
  frame: {borderRadius: 12, borderWidth: 1, alignItems: 'center', justifyContent: 'center', overflow: 'hidden'},
});
