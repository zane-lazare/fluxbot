import React from 'react';
import {View, Text, Pressable, StyleSheet} from 'react-native';
import {Signal, SignalLow, SignalMedium, SignalHigh} from 'lucide-react-native';
import {ConnectedDevice, ScannedDevice, DeviceMode} from '../models/types';
import {BatteryReadout} from './BatteryReadout';
import {batteryLevel, BatteryLevel} from '../ble/batteryThresholds';
import {FxChip} from './ui';
import {useTheme} from '../theme';

interface DeviceCardProps {
  // ConnectedDevice carries nullable cycleCount/mode (a post-connect GATT
  // read may have failed) — render those as an explicit unknown.
  device: ScannedDevice | ConnectedDevice;
  cached?: boolean;
  isConnected?: boolean;
  siteId?: string;
  onPress: () => void;
  onLongPress?: () => void;
}

function rssiIcon(rssi: number) {
  if (rssi > -60) return Signal;
  if (rssi > -70) return SignalHigh;
  if (rssi > -80) return SignalMedium;
  return SignalLow;
}

function modeBadge(mode: DeviceMode | null): {tone: 'green' | 'brand' | 'red' | 'amber' | 'default'; text: string} {
  if (mode === null) return {tone: 'default', text: 'Unknown'};
  switch (mode) {
    case DeviceMode.Normal:        return {tone: 'green',   text: 'OK'};
    case DeviceMode.DfuReady:      return {tone: 'brand',   text: 'DFU'};
    case DeviceMode.Error:         return {tone: 'red',     text: 'Error'};
    case DeviceMode.LowPower:      return {tone: 'amber',   text: 'Low Power'};
    case DeviceMode.GatewayPaired: return {tone: 'brand',   text: 'Gateway'};
    case DeviceMode.Defaults:      return {tone: 'amber',   text: 'Defaults'};
    default:                       return {tone: 'default', text: 'Unknown'};
  }
}

export const DeviceCard = React.memo(function DeviceCard({
  device, cached, isConnected, siteId, onPress, onLongPress,
}: DeviceCardProps) {
  const t = useTheme();
  const mode = modeBadge(device.mode);
  const RssiIcon = rssiIcon(device.rssi);
  const [batteryPrev, setBatteryPrev] = React.useState<BatteryLevel | undefined>(undefined);

  React.useEffect(() => {
    setBatteryPrev(batteryLevel(device.batteryVoltage, batteryPrev));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [device.batteryVoltage]);

  const siteIsKnown = siteId !== undefined && siteId !== 'UNKNOWN';

  return (
    <Pressable
      onPress={onPress}
      onLongPress={onLongPress}
      delayLongPress={500}
      testID={`device-card-${device.mac}`}
      style={({pressed}) => [
        styles.card,
        {
          backgroundColor: t.bgRaised,
          borderColor: isConnected ? t.brand500 : t.line,
          borderRadius: t.radii.md,
          opacity: cached ? 0.55 : pressed ? 0.9 : 1,
        },
      ]}>
      <View style={styles.header}>
        <Text style={[t.uiSemiBold, styles.name, {color: t.ink}]}>
          {device.name}
        </Text>
        <View style={styles.badgeRow}>
          {isConnected && <FxChip tone="brand">Connected</FxChip>}
          {device.alarmFlags !== 0 && <FxChip tone="red">Data loss</FxChip>}
          <FxChip tone={mode.tone}>{mode.text}</FxChip>
        </View>
      </View>

      <Text style={[t.uiMedium, siteIsKnown ? styles.siteLabel : styles.siteLabelEmpty, {color: siteIsKnown ? t.ink3 : t.ink4}]}>
        {siteIsKnown ? siteId : 'No site assigned'}
      </Text>

      <View style={styles.row}>
        <View style={styles.rssiRow}>
          <RssiIcon size={14} color={t.ink2} strokeWidth={2} />
          <Text style={[t.monoMedium, styles.mono, {color: t.ink2}]}>
            {device.rssi} dBm
          </Text>
        </View>
        <BatteryReadout
          mv={device.batteryVoltage}
          format="short"
          size="card"
          previousLevel={batteryPrev}
        />
      </View>

      <View style={styles.row}>
        <Text style={[t.uiMedium, styles.detail, {color: t.ink3}]}>
          Cycles: {device.cycleCount ?? '—'}
        </Text>
        <Text style={[t.uiMedium, styles.detail, {color: t.ink3}]}>
          FW {device.firmwareVersion}
        </Text>
      </View>

      <Text style={[t.monoMedium, styles.mac, {color: t.ink4}]}>{device.mac}</Text>
    </Pressable>
  );
});

const styles = StyleSheet.create({
  card: {
    padding: 12,
    marginHorizontal: 16,
    marginVertical: 4,
    borderWidth: 1,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 4,
  },
  name: {fontSize: 16},
  badgeRow: {flexDirection: 'row', gap: 4, alignItems: 'center'},
  row: {flexDirection: 'row', justifyContent: 'space-between', marginBottom: 4, alignItems: 'center'},
  rssiRow: {flexDirection: 'row', alignItems: 'center', gap: 6},
  mono: {fontSize: 13},
  detail: {fontSize: 13},
  mac: {fontSize: 11, marginTop: 4},
  siteLabel: {fontSize: 12, marginBottom: 8},
  siteLabelEmpty: {fontSize: 12, marginBottom: 8, fontStyle: 'italic'},
});
