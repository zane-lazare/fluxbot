import React, {useCallback, useEffect, useState} from 'react';
import {ActivityIndicator, ScrollView, View, Text, Pressable, StyleSheet} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {RefreshCw} from 'lucide-react-native';
import {FxScreenHeader, FxSectionLabel, FxCard, FxStat, FxChip} from '../components/ui';
import {ReadFailedNotice} from '../components/ReadFailedNotice';
import {useTheme, blend, Theme} from '../theme';
import {getBLE} from '../ble/instance';
import {decodeStatusFlags, DEVICE_MODE_LABELS, DeviceMode} from '../models/types';

interface Props {
  route: {params: {mac: string}};
  navigation: {goBack: () => void};
}

// null = the GATT read failed — rendered as an explicit unknown ("—"),
// never a fake zero.
interface RawStatusData {
  status: DeviceMode | null;
  lastCycleStatus: number;
  lastCycleExt: number;
  deviceTime: number | null;
  batteryMv: number | null;
  cycleCount: number | null;
  lastCollected: number | null;
}

const FLAG_BITS: Array<[number, string]> = [
  [0x01, 'LID_CLOSE_FAILED'],
  [0x02, 'LID_OPEN_FAILED'],
  [0x04, 'CO2_COMMS_ERROR'],
  [0x08, 'CO2_RANGE_ERROR'],
  [0x10, 'SD_WRITE_ERROR'],
  [0x20, 'RTC_SYNC_NEEDED'],
  [0x40, 'LOW_BATTERY'],
  [0x80, 'INCOMPLETE'],
];

const EXT_BITS: Array<[number, string]> = [
  [0x01, 'TEST_CYCLE'],
  [0x02, 'LID_DRIFTED'],
];

const hex = (n: number, w = 2) => '0x' + n.toString(16).toUpperCase().padStart(w, '0');

function modeColor(c: string, t: Theme): string {
  switch (c) {
    case 'green':  return t.greenAccent;
    case 'blue':   return t.blue;
    case 'red':    return t.redAccent;
    case 'amber':  return t.amberAccent;
    case 'purple': return t.brand500;
    default:       return t.ink3;
  }
}

export function RawStatusScreen({route, navigation}: Props) {
  const {mac} = route.params;
  const insets = useSafeAreaInsets();
  const t = useTheme();

  const [data, setData] = useState<RawStatusData | null>(null);
  const [loading, setLoading] = useState(false);
  const [readFailed, setReadFailed] = useState(false);

  const readAll = useCallback(async () => {
    setLoading(true);
    setReadFailed(false);
    try {
      const ble = getBLE();
      const [status, lastCycle, deviceTime, batteryMv, cycleCount, lastCollected] =
        await Promise.all([
          ble.readStatus(mac),
          ble.readLastCycleStatus(mac),
          ble.readDeviceTime(mac),
          ble.readBatteryMv(mac),
          ble.readCycleCount(mac),
          ble.readLastCollected(mac),
        ]);
      setData({
        status,
        lastCycleStatus: lastCycle.status,
        lastCycleExt: lastCycle.ext,
        deviceTime, batteryMv, cycleCount, lastCollected,
      });
      // Safe reads resolve null on failure — surface a partial read
      // explicitly instead of leaving stale/blank values unexplained.
      setReadFailed(
        status === null ||
          deviceTime === null ||
          batteryMv === null ||
          cycleCount === null ||
          lastCollected === null,
      );
    } catch {
      // readLastCycleStatus is not a safe read — it rejects on failure.
      setReadFailed(true);
    } finally {
      setLoading(false);
    }
  }, [mac]);

  useEffect(() => { readAll(); }, [readAll]);

  const modeInfo = data
    ? (data.status === null
        ? {label: 'Unknown', color: 'grey'}
        : DEVICE_MODE_LABELS[data.status] ?? {label: 'Unknown', color: 'grey'})
    : null;
  const flags = data ? data.lastCycleStatus : 0;
  const ext = data ? data.lastCycleExt : 0;
  const flagLabels = data ? decodeStatusFlags(data.lastCycleStatus) : [];
  const pending =
    data && data.cycleCount !== null && data.lastCollected !== null
      ? data.cycleCount - data.lastCollected
      : null;

  return (
    <View style={[styles.container, {backgroundColor: t.bg, paddingTop: insets.top}]}>
      <FxScreenHeader
        title="Raw status"
        onBack={() => navigation.goBack()}
        actions={
          <Pressable
            onPress={readAll}
            accessibilityLabel="Refresh"
            testID="refresh-button"
            style={styles.refreshBtn}>
            <RefreshCw size={18} color={t.ink3} />
          </Pressable>
        }
      />

      {loading && !data && (
        <View style={styles.loading}>
          <ActivityIndicator size="large" color={t.brand500} />
        </View>
      )}

      {!loading && !data && readFailed && (
        <View style={styles.failedWrap}>
          <FxCard>
            <ReadFailedNotice onRetry={readAll} testID="raw-status-read-failed" />
          </FxCard>
        </View>
      )}

      {data && (
        <ScrollView contentContainerStyle={styles.scroll}>
          {readFailed && (
            <View style={styles.failedWrap}>
              <FxCard>
                <ReadFailedNotice
                  onRetry={readAll}
                  message="Some values couldn't be read from the device"
                  testID="raw-status-read-failed"
                />
              </FxCard>
            </View>
          )}
          <FxSectionLabel>Firmware</FxSectionLabel>
          <View style={styles.section}>
            <FxCard padding={0}>
              <KVRow label="Mode" value={modeInfo!.label} icon={
                <View style={[styles.modeDot, {backgroundColor: modeColor(modeInfo!.color, t)}]} />
              } />
              <Divider />
              <KVRow label="MAC" value={mac} />
            </FxCard>
          </View>

          <FxSectionLabel right={`${hex(flags)} · ${flags.toString(2).padStart(8, '0')}`}>
            Status flags
          </FxSectionLabel>
          <View style={styles.section}>
            <FxCard padding={0}>
              {FLAG_BITS.map(([bit, label], i) => (
                <BitRow
                  key={bit}
                  bit={bit}
                  label={label}
                  set={(flags & bit) !== 0}
                  setTone="amber"
                  isLast={i === FLAG_BITS.length - 1}
                />
              ))}
            </FxCard>
          </View>

          <FxSectionLabel right={`${hex(ext)} · ${ext.toString(2).padStart(8, '0')}`}>
            Ext flags
          </FxSectionLabel>
          <View style={styles.section}>
            <FxCard padding={0}>
              {EXT_BITS.map(([bit, label], i) => (
                <BitRow
                  key={bit}
                  bit={bit}
                  label={label}
                  set={(ext & bit) !== 0}
                  setTone="brand"
                  isLast={i === EXT_BITS.length - 1}
                />
              ))}
            </FxCard>
          </View>

          <FxSectionLabel>Live</FxSectionLabel>
          <View style={[styles.section, styles.statGrid]}>
            <View style={styles.statCell}>
              <FxStat
                label="battery_mv"
                value={data.batteryMv === null ? '—' : String(data.batteryMv)}
                unit={data.batteryMv === null ? undefined : 'mV'}
                testID="battery-display"
              />
            </View>
            <View style={styles.statCell}>
              <FxStat
                label="cycle_count"
                value={data.cycleCount === null ? '—' : String(data.cycleCount)}
              />
            </View>
            <View style={styles.statCell}>
              <FxStat label="pending" value={pending === null ? '—' : String(pending)} />
            </View>
            <View style={styles.statCell}>
              <FxStat
                label="device_time"
                value={data.deviceTime === null ? '—' : String(data.deviceTime)}
                testID="device-time-display"
              />
            </View>
          </View>

          {flagLabels.length > 0 && (
            <>
              <FxSectionLabel>Decoded</FxSectionLabel>
              <View style={[styles.section, styles.chipRow]}>
                {flagLabels.map(label => (
                  <FxChip
                    key={label}
                    tone={label === 'Low battery' || label === 'Clock needs sync' || label === 'Incomplete cycle' ? 'amber' : 'red'}>
                    {label}
                  </FxChip>
                ))}
              </View>
            </>
          )}
        </ScrollView>
      )}
    </View>
  );
}

function KVRow({label, value, icon}: {label: string; value: string; icon?: React.ReactNode}) {
  const t = useTheme();
  return (
    <View style={styles.kvRow}>
      <View style={styles.kvLeft}>
        {icon}
        <Text style={[t.monoMedium, styles.mono12, {color: t.ink3}]}>{label}</Text>
      </View>
      <Text style={[t.monoSemiBold, styles.mono12, {color: t.ink}]}>{value}</Text>
    </View>
  );
}

function Divider() {
  const t = useTheme();
  return <View style={[styles.divider, {backgroundColor: t.line}]} />;
}

function BitRow({bit, label, set, setTone, isLast}: {
  bit: number; label: string; set: boolean;
  setTone: 'amber' | 'brand'; isLast: boolean;
}) {
  const t = useTheme();
  const setBg = setTone === 'amber'
    ? blend(t.amberAccent, t.bgRaised, 0.16)
    : blend(t.brand500, t.bgRaised, 0.16);
  const setFg = setTone === 'amber' ? t.amber : t.brand500;
  const setBorder = setTone === 'amber' ? t.amberAccent : t.brand500;

  return (
    <View>
      <View style={styles.bitRow}>
        <Text style={[t.monoMedium, styles.mono12, {color: set ? t.ink : t.ink3}]}>
          {hex(bit)} {label}
        </Text>
        <Text style={[t.monoSemiBold, styles.bitChip, {
          backgroundColor: set ? setBg : t.bgSunk,
          color: set ? setFg : t.ink3,
          borderColor: set ? setBorder : t.line,
        }]}>
          {set ? 'SET' : 'clear'}
        </Text>
      </View>
      {!isLast && <Divider />}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {flex: 1},
  refreshBtn: {padding: 6},
  loading: {flex: 1, alignItems: 'center', justifyContent: 'center'},
  failedWrap: {paddingHorizontal: 16, paddingTop: 8},
  scroll: {paddingBottom: 100},
  section: {paddingHorizontal: 16},
  statGrid: {flexDirection: 'row', flexWrap: 'wrap', gap: 8},
  statCell: {flex: 1, minWidth: '30%'},
  chipRow: {flexDirection: 'row', flexWrap: 'wrap', gap: 6},
  modeDot: {width: 10, height: 10, borderRadius: 5},
  kvRow: {flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 10, paddingHorizontal: 12},
  kvLeft: {flexDirection: 'row', alignItems: 'center', gap: 8},
  divider: {height: 1},
  bitRow: {flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 8, paddingHorizontal: 12},
  bitChip: {fontSize: 11, paddingVertical: 3, paddingHorizontal: 7, borderRadius: 3, borderWidth: 1},
  mono12: {fontSize: 12},
});
