import React, {useCallback, useEffect, useRef, useState} from 'react';
import {ScrollView, StyleSheet, Text, View, ActivityIndicator} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {NativeStackScreenProps} from '@react-navigation/native-stack';
import {RefreshCw, Check} from 'lucide-react-native';
import {RootStackParamList} from '../navigation/AppNavigator';
import {FxScreenHeader, FxCard, FxSectionLabel, FxButton} from '../components/ui';
import {ReadFailedNotice} from '../components/ReadFailedNotice';
import {useTheme} from '../theme';
import {getBLE} from '../ble/instance';
import {loadSettings} from '../data/settings';

type Props = NativeStackScreenProps<RootStackParamList, 'SyncTime'>;

function fmtTime(unix: number): string {
  const d = new Date(unix * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function fmtDate(unix: number): string {
  // Local date parts, matching fmtTime's local convention — toISOString()
  // renders the UTC date, which can disagree with the local time shown
  // right above it near midnight.
  const d = new Date(unix * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function driftSeverity(driftAbs: number, threshold: number): 'green' | 'amber' | 'red' {
  if (driftAbs < 5) return 'green';
  if (driftAbs <= threshold) return 'amber';
  return 'red';
}

export function SyncTimeScreen({navigation, route}: Props) {
  const {mac} = route.params;
  const ble = getBLE();
  const insets = useSafeAreaInsets();
  const t = useTheme();

  const [deviceTime, setDeviceTime] = useState<number | null>(null);
  // true while no device-time read has completed yet (initial or Retry)
  const [reading, setReading] = useState(true);
  // true when the last device-time read failed — the device column shows an
  // explicit failed state instead of a fabricated epoch-0 (1970) time.
  const [readFailed, setReadFailed] = useState(false);
  const [phoneTimeAtRead, setPhoneTimeAtRead] = useState<number | null>(null);
  const [phoneTime, setPhoneTime] = useState<number>(Math.floor(Date.now() / 1000));
  const [syncResult, setSyncResult] = useState<{deviceTimeBefore: number | null; phoneTime: number} | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncFailed, setSyncFailed] = useState(false);
  const [driftThreshold, setDriftThreshold] = useState(30);

  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const unmountedRef = useRef(false);

  useEffect(() => {
    loadSettings().then(s => setDriftThreshold(s.clockDriftThresholdSec));
  }, []);

  const readDeviceClock = useCallback(() => {
    setReading(true);
    setReadFailed(false);
    ble.readDeviceTime(mac).then(time => {
      if (unmountedRef.current) return;
      setReading(false);
      if (time === null) {
        setReadFailed(true);
        return;
      }
      setDeviceTime(time);
      setPhoneTimeAtRead(Math.floor(Date.now() / 1000));
    });
  }, [mac]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    unmountedRef.current = false;
    readDeviceClock();

    intervalRef.current = setInterval(() => {
      setPhoneTime(Math.floor(Date.now() / 1000));
    }, 1000);

    return () => {
      unmountedRef.current = true;
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSync = useCallback(async () => {
    setSyncing(true);
    setSyncFailed(false);
    try {
      const result = await ble.syncTime(mac);
      setSyncResult(result);
      setDeviceTime(result.phoneTime);
      setPhoneTimeAtRead(result.phoneTime);
      setReading(false);
      setReadFailed(false);
    } catch {
      // Without this the rejection was unhandled — the spinner cleared and
      // the user got no feedback at all that the write never landed.
      setSyncFailed(true);
    } finally {
      setSyncing(false);
    }
  }, [ble, mac]);

  const driftSigned = deviceTime !== null && deviceTime !== 0 && phoneTimeAtRead !== null
    ? deviceTime - phoneTimeAtRead
    : null;
  const driftAbs = driftSigned !== null ? Math.abs(driftSigned) : null;
  const severity = driftAbs !== null ? driftSeverity(driftAbs, driftThreshold) : null;

  const driftColor = severity === 'red' ? t.red
    : severity === 'amber' ? t.amber
    : severity === 'green' ? t.green
    : t.ink3;

  const driftSignWord = driftSigned === null ? ''
    : driftSigned > 0 ? 'Device is ahead of phone'
    : driftSigned < 0 ? 'Device is behind phone'
    : 'In sync';

  const driftLabel = driftAbs === null ? '—'
    : driftAbs < 60 ? `${driftAbs.toFixed(0)} s`
    : driftAbs < 3600 ? `${(driftAbs / 60).toFixed(1)} min`
    : `${(driftAbs / 3600).toFixed(1)} h`;

  const driftSign = driftSigned !== null && driftSigned > 0 ? '+'
    : driftSigned !== null && driftSigned < 0 ? '−'
    : '';

  const deviceTimeColor = severity === 'red' ? t.red
    : severity === 'amber' ? t.amber
    : t.ink;

  return (
    <View style={[styles.container, {backgroundColor: t.bg, paddingTop: insets.top}]}>
      <FxScreenHeader title="Sync time" onBack={() => navigation.goBack()} />
      <ScrollView contentContainerStyle={styles.scroll}>
        {/* Phone vs Device card */}
        <FxCard>
          <View style={styles.row}>
            <View style={styles.col}>
              <Text style={[t.monoMedium, styles.colLabel, {color: t.ink3}]}>
                Phone
              </Text>
              <Text style={[t.monoSemiBold, styles.timeText, {color: t.ink}]}>
                {fmtTime(phoneTime)}
              </Text>
              <Text style={[t.monoMedium, styles.dateText, {color: t.ink3}]}>
                {fmtDate(phoneTime)}
              </Text>
            </View>
            <View style={styles.col}>
              <Text style={[t.monoMedium, styles.colLabel, {color: t.ink3}]}>
                Device
              </Text>
              {readFailed ? (
                <ReadFailedNotice
                  onRetry={readDeviceClock}
                  testID="device-time-read-failed"
                />
              ) : reading || deviceTime === null ? (
                <Text style={[t.uiMedium, styles.readingText, {color: t.ink3}]}>Reading…</Text>
              ) : deviceTime === 0 ? (
                <Text style={[t.uiMedium, styles.unavailableText, {color: t.amber}]} testID="device-time-display">
                  Device time unavailable — sync will still work
                </Text>
              ) : (
                <>
                  <Text style={[t.monoSemiBold, styles.timeText, {color: deviceTimeColor}]} testID="device-time-display">
                    {fmtTime(deviceTime + (phoneTime - (phoneTimeAtRead ?? phoneTime)))}
                  </Text>
                  <Text style={[t.monoMedium, styles.dateText, {color: t.ink3}]}>
                    {fmtDate(deviceTime)}
                  </Text>
                </>
              )}
            </View>
          </View>
        </FxCard>

        {/* Drift section */}
        {driftSigned !== null && (
          <>
            <FxSectionLabel>Drift</FxSectionLabel>
            <FxCard>
              {syncResult === null ? (
                <>
                  <View style={styles.driftRow}>
                    <Text style={[t.monoSemiBold, styles.driftNum, {color: driftColor}]} testID="drift-display">
                      {`${driftSign}${driftLabel}`}
                    </Text>
                    <Text style={[t.uiMedium, styles.driftWord, {color: t.ink3}]}>
                      {driftSignWord}
                    </Text>
                  </View>
                  <Text style={[t.uiMedium, styles.driftHint, {color: t.ink3}]}>
                    {driftAbs! >= 30
                      ? 'Cycle timestamps will drift further until synced.'
                      : 'Within tolerance — no sync needed.'}
                  </Text>
                </>
              ) : (
                <View style={styles.syncedRow}>
                  <View style={[styles.syncedIcon, {backgroundColor: t.greenAccent}]}>
                    <Check size={18} color={t.brandFg} />
                  </View>
                  <View>
                    <Text style={[t.uiSemiBold, styles.syncedTitle, {color: t.ink}]}>Synced</Text>
                    <Text style={[t.monoMedium, styles.syncedSub, {color: t.ink3}]} testID="drift-display">
                      {syncResult.deviceTimeBefore === null
                        ? 'Device clock set from phone time'
                        : `Corrected ${Math.abs(syncResult.deviceTimeBefore - syncResult.phoneTime)}s of drift`}
                    </Text>
                  </View>
                </View>
              )}
            </FxCard>
          </>
        )}

        {/* Sync button */}
        <View style={styles.btnWrap}>
          {syncing ? (
            <View style={[styles.syncingRow, {backgroundColor: t.bgRaised, borderColor: t.line}]}>
              <ActivityIndicator color={t.brand500} />
              <Text style={[t.uiMedium, styles.syncingText, {color: t.ink2}]}>
                Writing time to device…
              </Text>
            </View>
          ) : (
            <FxButton
              variant="primary"
              size="lg"
              full
              icon={<RefreshCw size={18} color={t.brandFg} />}
              onPress={handleSync}
              disabled={syncing}>
              Sync Time
            </FxButton>
          )}
          {syncFailed && !syncing && (
            <Text
              style={[t.uiMedium, styles.syncErrorText, {color: t.red}]}
              testID="sync-error">
              Sync failed — device connection lost?
            </Text>
          )}
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {flex: 1},
  scroll: {padding: 16, paddingBottom: 40},
  row: {flexDirection: 'row', gap: 12},
  col: {flex: 1},
  colLabel: {fontSize: 10, textTransform: 'uppercase', letterSpacing: 0.8, marginBottom: 6},
  timeText: {fontSize: 22},
  dateText: {fontSize: 11, marginTop: 4},
  readingText: {fontSize: 14},
  unavailableText: {fontSize: 13},
  driftRow: {flexDirection: 'row', alignItems: 'baseline', gap: 8},
  driftNum: {fontSize: 32},
  driftWord: {fontSize: 13},
  driftHint: {fontSize: 12, marginTop: 14, lineHeight: 17},
  syncedRow: {flexDirection: 'row', alignItems: 'center', gap: 12},
  syncedIcon: {width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center'},
  syncedTitle: {fontSize: 16},
  syncedSub: {fontSize: 12, marginTop: 2},
  btnWrap: {marginTop: 16},
  syncErrorText: {fontSize: 13, textAlign: 'center', marginTop: 10},
  syncingRow: {flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14, borderRadius: 8, borderWidth: 1},
  syncingText: {fontSize: 13},
});
