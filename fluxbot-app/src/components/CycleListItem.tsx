import React from 'react';
import {View, Text, TouchableOpacity, StyleSheet} from 'react-native';
import {format} from 'date-fns';
import {CycleSummary, decodeStatusFlags} from '../models/types';
import {BatteryReadout} from './BatteryReadout';
import {useTheme} from '../theme';

interface Props {
  cycle: CycleSummary;
  onPress: (cycle: CycleSummary) => void;
  onLongPress?: (cycle: CycleSummary) => void;
  selected: boolean;
  deviceLabel?: string;
}

export const CycleListItem = React.memo(function CycleListItem({
  cycle, onPress, onLongPress, selected, deviceLabel,
}: Props) {
  const t = useTheme();
  const dateStr = format(new Date(cycle.startTimestamp * 1000), 'yyyy-MM-dd HH:mm');

  return (
    <TouchableOpacity
      style={[
        styles.container,
        {
          backgroundColor: t.bgRaised,
          borderColor: t.line,
          borderRadius: t.radii.sm,
        },
        selected && {borderColor: t.brand500, backgroundColor: t.bgSunk},
      ]}
      onPress={() => onPress(cycle)}
      onLongPress={() => onLongPress?.(cycle)}>
      <View style={styles.topRow}>
        <Text style={[styles.cycleNum, t.monoSemiBold, {color: t.ink}]}>#{cycle.cycleNumber}</Text>
        <Text style={[styles.date, {color: t.ink3}]}>{dateStr}</Text>
        {cycle.isTestCycle && (
          <View style={[styles.testBadge, {backgroundColor: t.brand600}]}>
            <Text style={[styles.testBadgeText, {color: t.brandFg}]}>TEST</Text>
          </View>
        )}
      </View>
      {deviceLabel && (
        <Text style={[styles.deviceLabel, {color: t.ink3}]}>{deviceLabel}</Text>
      )}
      <View style={styles.bottomRow}>
        <Text style={[styles.samples, {color: t.ink3}]}>
          {cycle.baselineCount} base · {cycle.burstCount} burst
        </Text>
        {cycle.fluxUmol !== null ? (
          <Text style={[styles.flux, t.monoMedium, {color: t.green}]}>{cycle.fluxUmol.toFixed(2)} µmol·m⁻²·s⁻¹</Text>
        ) : (
          <Text style={[styles.noFlux, {color: t.ink4}]}>—</Text>
        )}
        {!cycle.crcValid && <Text style={[styles.crcWarn, {color: t.red}]}>CRC ✗</Text>}
        {decodeStatusFlags(cycle.statusFlags).map(label => (
          <Text key={label} style={[styles.statusWarn, {color: t.amber}]}>{label}</Text>
        ))}
        <View style={styles.batteryCell} testID="cycle-battery">
          {cycle.batteryMv !== null ? (
            <BatteryReadout mv={cycle.batteryMv} format="short" size="inline" />
          ) : (
            <Text style={[styles.batteryDash, {color: t.ink4}]}>—</Text>
          )}
        </View>
      </View>
    </TouchableOpacity>
  );
});

const styles = StyleSheet.create({
  container: {
    padding: 10,
    marginHorizontal: 16,
    marginBottom: 6,
    borderWidth: 1,
  },
  topRow: {flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 4},
  cycleNum: {fontSize: 14},
  date: {fontSize: 12, flex: 1},
  testBadge: {borderRadius: 3, paddingHorizontal: 5, paddingVertical: 1},
  testBadgeText: {fontSize: 10, fontWeight: '700'},
  deviceLabel: {fontSize: 11, marginBottom: 2},
  bottomRow: {flexDirection: 'row', alignItems: 'center', gap: 12},
  samples: {fontSize: 11, flex: 1},
  flux: {fontSize: 12},
  noFlux: {fontSize: 12},
  crcWarn: {fontSize: 11, fontWeight: '600'},
  statusWarn: {fontSize: 12},
  batteryCell: {alignItems: 'flex-end', marginLeft: 8},
  batteryDash: {fontSize: 16},
});
