import React from 'react';
import {Text, View, StyleSheet} from 'react-native';

interface Props {
  crcValid: boolean;
}

export function CycleStatusBadge({crcValid}: Props) {
  return (
    <View style={[styles.badge, crcValid ? styles.badgeOk : styles.badgeFail]}>
      <Text style={styles.text}>{crcValid ? 'CRC OK' : 'CRC FAIL'}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  badge: {paddingHorizontal: 8, paddingVertical: 2, borderRadius: 4},
  badgeOk: {backgroundColor: '#1B5E20'},
  badgeFail: {backgroundColor: '#B71C1C'},
  text: {color: '#FFF', fontSize: 11, fontWeight: '600', fontFamily: 'monospace'},
});
