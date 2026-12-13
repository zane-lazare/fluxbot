import React, {useCallback, useEffect, useRef, useState} from 'react';
import {
  ActivityIndicator,
  Alert,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {NativeStackScreenProps} from '@react-navigation/native-stack';
import {RootStackParamList} from '../navigation/AppNavigator';
import {getBLE} from '../ble/instance';
import {holdSession} from '../ble/SessionLifecycle';
import {isProcedureInProgressError, isUnlikelyError, isValueNotAllowedError} from '../ble/FluxbotBLE';
import {getDevice, getLatestCalibration, insertCalibration} from '../data/database';
import {
  LastCalibration,
  lastCalibratedText,
  sameCalibration,
} from '../ble/calRecord';
import {CO2CalStatus} from '../models/types';
import {sleep} from '../util/sleep';
import {
  FxScreenHeader,
  FxCard,
  FxButton,
  FxBotAvatar,
} from '../components/ui';
import {useTheme, blend} from '../theme';

type Props = NativeStackScreenProps<RootStackParamList, 'CO2Calibration'>;

type CalOp = 'background' | 'restore';

type CalPhase =
  | 'idle'
  | 'running'
  | 'bg-ok'
  | 'restored'
  | 'failed'
  | 'timeout'
  | 'busy'
  | 'unsupported'
  | 'lid-closed'
  | 'write-failed';

// The firmware confirms within ~45 s: the Sunrise applies the command at its
// next 16 s measurement and the firmware gives up after 40 s. Poll every 2 s
// for up to 60 s.
export const CAL_POLL_INTERVAL_MS = 2000;
export const CAL_POLL_MAX = 30;

// The device stores the calibration record after it reports the result (it
// takes one more CO2 reading first), so re-read Last Calibration (0x002B)
// every 2 s for up to 20 s until a new record appears.
export const RECORD_POLL_MAX = 10;

export function CO2CalibrationScreen({navigation, route}: Props) {
  const {mac} = route.params;
  const ble = getBLE();
  const insets = useSafeAreaInsets();
  const t = useTheme();

  const [phase, setPhase] = useState<CalPhase>('idle');
  const [op, setOp] = useState<CalOp>('background');
  const [deviceLabel, setDeviceLabel] = useState<string>('');
  // The device's latest calibration as read over BLE this session (null when
  // the firmware has no 0x002B or the read failed), and the newest one the
  // app holds, shown when there is no BLE answer.
  const [lastCal, setLastCal] = useState<LastCalibration>(
    () => ble.getCachedDevice(mac)?.lastCalibration ?? null,
  );
  const [storedCal, setStoredCal] = useState<LastCalibration>(null);
  const [awaitingRecord, setAwaitingRecord] = useState(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Keep the BLE session up while the write and the status poll run, so a
  // background disconnect cannot cut the poll short.
  // The hold also covers the record re-read after the result.
  const holding = phase === 'running' || awaitingRecord;
  useEffect(() => (holding ? holdSession() : undefined), [holding]);

  useEffect(() => {
    (async () => {
      const dev = await getDevice(mac);
      setDeviceLabel(dev?.device_id ?? mac);
      try {
        const stored = await getLatestCalibration(mac);
        if (mounted.current) {
          setStoredCal(stored);
        }
      } catch {}
    })();
  }, [mac]);

  // Wait for the record of the calibration which just ran, keep it in the
  // app's history and show it. Stops at once on firmware without 0x002B.
  const awaitRecord = useCallback(
    async (previous: LastCalibration) => {
      setAwaitingRecord(true);
      try {
        for (let i = 0; i < RECORD_POLL_MAX; i++) {
          const rec = await ble.readLastCalibration(mac);
          if (!mounted.current || rec === null) {
            return;
          }
          if (rec !== 'none' && !sameCalibration(rec, previous)) {
            setLastCal(rec);
            try {
              const dev = await getDevice(mac);
              await insertCalibration(mac, dev?.device_id ?? null, rec);
            } catch (e) {
              console.error('insertCalibration failed:', e);
            }
            return;
          }
          await sleep(CAL_POLL_INTERVAL_MS);
          if (!mounted.current) {
            return;
          }
        }
      } finally {
        if (mounted.current) {
          setAwaitingRecord(false);
        }
      }
    },
    [ble, mac],
  );

  const runOp = useCallback(
    async (which: CalOp) => {
      setOp(which);
      setPhase('running');
      // The record before this run, so the re-read can tell the new one
      // apart; read it now if connect did not get it.
      let previous = lastCal;
      if (previous === null) {
        try {
          previous = await ble.readLastCalibration(mac);
        } catch {}
      }
      try {
        if (which === 'background') {
          await ble.calibrateCO2(mac);
        } else {
          await ble.restoreCO2FactoryCalibration(mac);
        }
      } catch (e) {
        if (!mounted.current) {
          return;
        }
        if (isProcedureInProgressError(e)) {
          setPhase('busy');
        } else if (isUnlikelyError(e)) {
          setPhase('unsupported');
        } else if (which === 'background' && isValueNotAllowedError(e)) {
          // Firmware 0.20.0+ refuses a fresh-air calibration while the lid
          // reads closed (ATT 0x13); a factory restore is still allowed.
          setPhase('lid-closed');
        } else {
          setPhase('write-failed');
        }
        return;
      }

      const wanted =
        which === 'background'
          ? CO2CalStatus.BackgroundOk
          : CO2CalStatus.FactoryRestored;
      for (let i = 0; i < CAL_POLL_MAX; i++) {
        await sleep(CAL_POLL_INTERVAL_MS);
        if (!mounted.current) {
          return;
        }
        const s = await ble.readCO2CalStatus(mac);
        if (!mounted.current) {
          return;
        }
        if (s === wanted) {
          setPhase(which === 'background' ? 'bg-ok' : 'restored');
          await awaitRecord(previous);
          return;
        }
        if (s === CO2CalStatus.Failed) {
          setPhase('failed');
          await awaitRecord(previous);
          return;
        }
        // InProgress, Idle or a failed read (null): keep polling.
      }
      setPhase('timeout');
    },
    [ble, mac, lastCal, awaitRecord],
  );

  const handleCalibrate = useCallback(() => {
    Alert.alert(
      'Confirm Calibration',
      'Is the sensor exposed to fresh outdoor air? The CO₂ level should be ~400 ppm.',
      [
        {text: 'Cancel', style: 'cancel'},
        {text: 'Calibrate', onPress: () => runOp('background')},
      ],
    );
  }, [runOp]);

  const handleRestore = useCallback(() => {
    Alert.alert(
      'Restore Factory Calibration',
      'This discards any field calibration and returns the sensor to its factory calibration. Use it if a calibration went wrong.',
      [
        {text: 'Cancel', style: 'cancel'},
        {text: 'Restore', style: 'destructive', onPress: () => runOp('restore')},
      ],
    );
  }, [runOp]);

  const subtitle = deviceLabel || mac;
  const running = phase === 'running';

  return (
    <ScrollView
      style={[styles.container, {backgroundColor: t.bg, paddingTop: insets.top}]}
      contentContainerStyle={styles.content}>
      <FxScreenHeader
        title="Calibrate CO₂"
        subtitle={subtitle}
        onBack={() => navigation.goBack()}
      />

      <View style={styles.cardSpacer} />

      <View
        style={[
          styles.warningCard,
          {
            backgroundColor: blend(t.amberAccent, t.bgSunk, 0.16),
            borderColor: t.amber,
            borderRadius: t.radii.md,
          },
        ]}>
        <View style={styles.heroRow}>
          <FxBotAvatar size={64} pose="listen" />
          <View style={styles.heroText}>
            <Text style={[t.uiSemiBold, styles.heroTitle, {color: t.ink}]}>
              Fresh air check
            </Text>
            <Text style={[t.uiMedium, styles.heroDesc, {color: t.ink2}]}>
              Sensor must be in outdoor air, ~400 ppm. Do not calibrate indoors.
            </Text>
          </View>
        </View>
      </View>

      <View style={styles.cardSpacer} />

      <FxCard padding={12}>
        <View style={styles.lastCalRow} testID="last-calibrated">
          <Text style={[t.uiMedium, styles.lastCalLabel, {color: t.ink3}]}>
            Last calibrated
          </Text>
          <Text
            style={[t.monoMedium, styles.lastCalValue, {color: t.ink}]}
            testID="last-calibrated-value">
            {lastCalibratedText(lastCal ?? storedCal)}
          </Text>
        </View>
      </FxCard>

      <View style={styles.cardSpacer} />

      <FxButton
        variant="primary"
        size="lg"
        full
        disabled={running}
        onPress={handleCalibrate}
        testID="calibrate-button">
        Calibrate
      </FxButton>

      <View style={styles.cardSpacer} />

      <FxButton
        variant="ghost"
        size="md"
        full
        disabled={running}
        onPress={handleRestore}
        testID="restore-factory-button">
        Restore Factory Calibration
      </FxButton>

      {phase !== 'idle' && (
        <>
          <View style={styles.cardSpacer} />
          <FxCard padding={14}>
            <StatusBlock phase={phase} op={op} t={t} />
          </FxCard>
        </>
      )}
    </ScrollView>
  );
}

interface StatusBlockProps {
  phase: CalPhase;
  op: CalOp;
  t: ReturnType<typeof useTheme>;
}

function StatusBlock({phase, op, t}: StatusBlockProps) {
  const good = (testID: string, text: string) => (
    <Text
      testID={testID}
      style={[t.uiSemiBold, styles.statusText, {color: t.green}]}>
      {text}
    </Text>
  );
  const bad = (testID: string, text: string) => (
    <Text
      testID={testID}
      style={[t.uiMedium, styles.statusText, {color: t.red}]}>
      {text}
    </Text>
  );

  switch (phase) {
    case 'running':
      return (
        <View style={styles.statusRow} testID="calibration-running">
          <ActivityIndicator color={t.brand500} style={styles.spinner} />
          <Text style={[t.uiSemiBold, styles.runningText, {color: t.ink3}]}>
            {op === 'restore'
              ? 'Restoring factory calibration… the sensor confirms within about a minute.'
              : 'Calibrating… the sensor confirms within about a minute.'}
          </Text>
        </View>
      );
    case 'bg-ok':
      return good(
        'calibration-result-bg-ok',
        'Calibration confirmed by the sensor. Fresh air now reads as 400 ppm — check the live reading settles near 400 ppm over the next minute.',
      );
    case 'restored':
      return good(
        'calibration-result-restored',
        'Factory calibration restored. Any earlier field calibration is gone.',
      );
    case 'failed':
      return bad(
        'calibration-result-failed',
        op === 'restore'
          ? 'The sensor did not confirm the restore. Try again; if it keeps failing, the sensor may need service.'
          : 'The sensor did not confirm the calibration. Check the live CO₂ reading; if it looks wrong, restore factory calibration.',
      );
    case 'timeout':
      return bad(
        'calibration-result-timeout',
        'No result from the device after 60 seconds. Reconnect and check the live CO₂ reading before trusting it.',
      );
    case 'busy':
      return bad(
        'calibration-result-busy',
        'The device is busy with a test cycle or another calibration. Try again when it finishes.',
      );
    case 'unsupported':
      return bad(
        'calibration-result-unsupported',
        "This device's firmware can't calibrate its CO₂ sensor. Update the firmware to v0.19.0 or later.",
      );
    case 'lid-closed':
      return bad(
        'calibration-result-lid-closed',
        'The device refused to calibrate because the lid reads closed. A fresh-air calibration needs the chamber open to outside air: open the lid, let the reading settle, then try again.',
      );
    case 'write-failed':
      return bad(
        'calibration-result-write-failed',
        'Could not reach the device. Check the connection and try again.',
      );
    default:
      return null;
  }
}

const styles = StyleSheet.create({
  container: {flex: 1},
  content: {paddingHorizontal: 16, paddingBottom: 40},
  cardSpacer: {height: 12},
  warningCard: {
    padding: 14,
    borderWidth: 1,
  },
  heroRow: {flexDirection: 'row', alignItems: 'center', gap: 14},
  heroText: {flex: 1},
  heroTitle: {fontSize: 17, letterSpacing: -0.2},
  heroDesc: {fontSize: 13, marginTop: 4, lineHeight: 18},
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
  spinner: {marginRight: 10},
  statusText: {fontSize: 15, textAlign: 'center'},
  runningText: {fontSize: 15, flexShrink: 1},
  lastCalRow: {flexDirection: 'row', justifyContent: 'space-between', gap: 8},
  lastCalLabel: {fontSize: 13},
  lastCalValue: {fontSize: 13, flexShrink: 1, textAlign: 'right'},
});
