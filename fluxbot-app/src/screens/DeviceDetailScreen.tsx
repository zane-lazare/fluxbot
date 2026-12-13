import React, {useCallback, useEffect, useRef, useState} from 'react';
import {Alert, Pressable, ScrollView, Text, View, StyleSheet} from 'react-native';
import {NativeStackScreenProps} from '@react-navigation/native-stack';
import {useFocusEffect} from '@react-navigation/native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {
  Settings as SettingsIcon,
  Download,
  BarChart3,
  Wrench,
  LogOut,
  Clock,
} from 'lucide-react-native';

import {RootStackParamList} from '../navigation/AppNavigator';
import {
  ConnectedDevice,
  STATUS_FLAGS,
  AppSettings,
  DEFAULT_SETTINGS,
  ReconnectObserverState,
  decodeStatusFlags,
} from '../models/types';
import {loadSettings} from '../data/settings';
import {getBLE} from '../ble/instance';
import {alarmMessage} from '../ble/alarm';
import {DataTransferManager} from '../ble/DataTransferManager';
import {isSessionHeld} from '../ble/SessionLifecycle';
import {useCycleCountdown} from '../hooks/useCycleCountdown';
import {useLiveReadings} from '../hooks/useLiveReadings';
import {countdownLine, openChamberLine, shouldWarn} from '../models/schedule';
import {POWERED_OFF_MESSAGE} from '../models/powerOff';
import {insertCalibration, upsertDevice} from '../data/database';
import {getOpenDeployment, Deployment} from '../data/deployments';

import {
  FxScreenHeader,
  FxSectionLabel,
  FxCard,
  FxChip,
  FxButton,
  FxBotAvatar,
} from '../components/ui';
import {LiveReadingPanel} from '../components/LiveReadingPanel';
import {ReadFailedNotice} from '../components/ReadFailedNotice';
import {useTheme, blend, Theme} from '../theme';

type Props = NativeStackScreenProps<RootStackParamList, 'DeviceDetail'>;

function formatMv(mv: number | null): string {
  if (mv === null || mv <= 0) return 'N/A';
  return `${(mv / 1000).toFixed(2)} V`;
}

function driftTone(driftAbs: number, threshold: number): 'green' | 'red' | 'default' {
  if (driftAbs < 5) return 'green';
  if (driftAbs > threshold) return 'red';
  return 'default';
}

function alertTone(label: string): 'red' | 'amber' {
  if (label === 'Lid close failed' || label === 'Lid open failed' || label === 'CO₂ sensor error') {
    return 'red';
  }
  return 'amber';
}

export function DeviceDetailScreen({route, navigation}: Props) {
  const insets = useSafeAreaInsets();
  const t = useTheme();
  const {mac} = route.params;
  const ble = getBLE();

  const cachedDevice = ble.getCachedDevice(mac);
  const [device, setDevice] = useState<ConnectedDevice | null>(cachedDevice);
  // Live readings come from the stream held by useLiveReadings (ref-counted
  // through ble.acquireLiveStream) — this screen just observes via the
  // hook. The stream keeps running on child screens (ServoCal/Config/etc.)
  // because this screen stays mounted beneath them, so navigating there
  // never tears it down or trips the firmware's 5-min idle disconnect.
  const {reading, lastUpdated} = useLiveReadings();
  const [lastCycleStatus, setLastCycleStatus] = useState(0);
  const [connecting, setConnecting] = useState(false);
  const [connected, setConnected] = useState(!!cachedDevice);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [reconnectState, setReconnectState] = useState<ReconnectObserverState | null>(null);
  const [backgroundHint, setBackgroundHint] = useState(false);
  const hasNavigatedAway = useRef(false);
  // False once the screen unmounts. A connect() that resolves after the
  // user left re-arms hasNavigatedAway, so the disconnect callback checks
  // this first to never alert or navigate from a screen that is gone.
  const mountedRef = useRef(true);

  const handleConnect = useCallback(async () => {
    const isResuming = ble.connectedMac === mac && !!ble.getCachedDevice(mac);
    if (!isResuming) {
      setConnecting(true);
    }
    try {
      const s = await loadSettings();
      setSettings(s);

      const dev = await ble.connect(mac, () => {
        if (!mountedRef.current) return;
        setConnected(false);
        setDevice(null);

        const classification = ble.lastDisconnectClassification;

        // The firmware update screen above this one owns a 'dfu_upload'
        // reset: an alert here would send the user to Scan mid-update.
        if (classification === 'intentional' || classification === 'dfu_upload') {
          return;
        }
        if (classification === 'background') {
          setBackgroundHint(true);
          return;
        }

        const messages: Record<string, string> = {
          timeout: 'Device disconnected — idle timeout. The device sleeps after inactivity to conserve battery.',
          shutdown: 'Device disconnected — low battery.',
          device_initiated: 'Device disconnected by reed switch.',
          auth_failed: 'Pairing failed — check your passkey. The default is 123456 unless you have changed it.',
          powered_off: POWERED_OFF_MESSAGE,
          unexpected: 'Connection to device was lost.',
        };
        const msg = messages[classification] ?? 'Connection to device was lost.';
        const title =
          classification === 'auth_failed' ? 'Pairing Failed'
            : classification === 'powered_off' ? 'Unit switched off'
              : 'Disconnected';

        if (!hasNavigatedAway.current) {
          hasNavigatedAway.current = true;
          Alert.alert(title, msg, [
            {text: 'OK', onPress: () => navigation.navigate('Scan')},
          ]);
        }
      });
      setDevice(dev);
      setConnected(true);
      setBackgroundHint(false);
      // Re-arm the disconnect alert: a previous unexpected disconnect set
      // this true to suppress duplicate alerts, but after a successful
      // (re)connect a later unexpected disconnect must alert again.
      hasNavigatedAway.current = false;

      // Skip the DB upsert when the identity or counter reads failed — an
      // upsert would overwrite the cached row with fabricated values (a null
      // lastCollected written as 0 rewinds the local pointer).
      if (
        dev.deviceId !== null &&
        dev.siteId !== null &&
        dev.lastCollected !== null &&
        dev.cycleCount !== null
      ) {
        try {
          await upsertDevice({
            mac,
            deviceId: dev.deviceId,
            siteId: dev.siteId,
            firmwareVersion: dev.firmwareVersion,
            lastCollected: dev.lastCollected,
            totalCycles: dev.cycleCount,
            wakeIntervalMin: dev.wakeIntervalMin ?? undefined,
            cycleOffsetMin: dev.cycleOffsetMin ?? undefined,
            baselineDurationMin: dev.baselineDurationMin ?? undefined,
            baselineIntervalSec: dev.baselineIntervalSec ?? undefined,
            burstDurationMin: dev.burstDurationMin ?? undefined,
            burstIntervalSec: dev.burstIntervalSec ?? undefined,
          });
        } catch (e) {
          console.error('upsertDevice failed:', e);
        }
      } else {
        console.log('DeviceDetail: skipping upsertDevice — some reads failed');
      }

      // Keep the device's latest calibration in the app's history (a record
      // already held is left alone, so this is safe on every connect).
      if (dev.lastCalibration && dev.lastCalibration !== 'none') {
        try {
          await insertCalibration(mac, dev.deviceId, dev.lastCalibration);
        } catch (e) {
          console.error('insertCalibration failed:', e);
        }
      }

      try {
        const lastCycle = await ble.readLastCycleStatus(mac);
        setLastCycleStatus(lastCycle.status);
      } catch {}

      // The live readings stream is held by useLiveReadings above (via
      // ble.acquireLiveStream), not started here; the connect tail starts it
      // for any holder, so readings arrive without per-screen polling.
    } catch (error) {
      if (!ble.lastConnectFailedAuth) {
        Alert.alert(
          'Connection Failed',
          error instanceof Error ? error.message : 'Unknown error',
        );
      }
    } finally {
      setConnecting(false);
    }
  }, [ble, mac, navigation]);

  const [ackingAlarm, setAckingAlarm] = useState(false);

  const handleAckAlarm = useCallback(() => {
    Alert.alert(
      'Clear the alarm?',
      'Do this once the SD card has been checked or replaced. The device keeps the alarm until it is cleared here.',
      [
        {text: 'Cancel', style: 'cancel'},
        {
          text: 'Clear',
          style: 'destructive',
          onPress: async () => {
            setAckingAlarm(true);
            try {
              const alarm = await ble.ackAlarm(mac);
              setDevice(d => (d ? {...d, alarm, alarmFlags: alarm?.flags ?? 0} : d));
            } catch (e) {
              Alert.alert(
                'Could not clear the alarm',
                e instanceof Error ? e.message : 'Unknown error',
              );
            } finally {
              setAckingAlarm(false);
            }
          },
        },
      ],
    );
  }, [ble, mac]);

  const handleDisconnect = useCallback(async () => {
    hasNavigatedAway.current = true;
    try {
      await ble.disconnect();
    } catch (e) {
      console.error('BLE: disconnect error:', e);
    }
    setConnected(false);
    setDevice(null);
    navigation.navigate('Scan');
  }, [ble, navigation]);

  useEffect(() => {
    const sub = ble.onReconnectState((state: ReconnectObserverState) => {
      setReconnectState(state.status === 'idle' ? null : state);
      if (state.status === 'connected') {
        setReconnectState(null);
        // Auto-reconnect succeeded without going through handleConnect —
        // re-arm the disconnect alert here too.
        hasNavigatedAway.current = false;
      }
    });
    return () => sub.remove();
  }, [ble]);

  useEffect(() => {
    if (!connecting && !ble.isConnectingNow && ble.connectedMac === mac) {
      handleConnect();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Back on this screen with the session up but the screen showing it
  // disconnected: another screen reconnected while this one was covered
  // (the Firmware update screen does after the update's restart, with its
  // own onDisconnect). Re-sync so the screen shows the link the unit holds
  // (the live stream held above keeps the unit in BLE mode) and the user
  // can disconnect normally. The first focus is the mount, handled above.
  const connectedRef = useRef(connected);
  connectedRef.current = connected;
  const firstFocusRef = useRef(true);
  useFocusEffect(
    useCallback(() => {
      if (firstFocusRef.current) {
        firstFocusRef.current = false;
        return;
      }
      if (!connectedRef.current && !ble.isConnectingNow && ble.connectedMac === mac) {
        handleConnect();
      }
    }, [ble, mac, handleConnect]),
  );

  // The onDisconnect closure outlives this screen (the session stays up
  // after back-nav until the firmware idle timer ends it). Mark navigated-
  // away so that later disconnect does not alert over the Scan screen.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      hasNavigatedAway.current = true;
    };
  }, []);

  // Re-read the counters + clock. Failed reads resolve null and are stored
  // as null so the UI shows an explicit unknown with a Retry affordance —
  // never a stale or fabricated number.
  const refreshDeviceState = useCallback(async () => {
    const cycleCount = await ble.readCycleCount(mac);
    const lastCollected = await ble.readLastCollected(mac);
    const deviceTime = await ble.readDeviceTime(mac);
    const phoneTime = Math.floor(Date.now() / 1000);
    const clockDrift = deviceTime === null ? null : phoneTime - deviceTime;
    const pendingCycles =
      cycleCount === null || lastCollected === null
        ? null
        : cycleCount - lastCollected;
    // A calibration run from the CO2 screen and a save from the Config
    // screen refresh the cached snapshot (the Config screen re-reads every
    // field after a save); pick them up without another read.
    const cached = ble.getCachedDevice(mac);
    setDevice(prev =>
      prev
        ? {
            ...prev,
            cycleCount,
            lastCollected,
            pendingCycles,
            deviceTime,
            clockDrift,
            ...(cached && {
              lastCalibration: cached.lastCalibration,
              alarm: cached.alarm,
              alarmFlags: cached.alarmFlags,
              deviceId: cached.deviceId,
              siteId: cached.siteId,
              wakeIntervalMin: cached.wakeIntervalMin,
              cycleOffsetMin: cached.cycleOffsetMin,
              baselineDurationMin: cached.baselineDurationMin,
              baselineIntervalSec: cached.baselineIntervalSec,
              burstDurationMin: cached.burstDurationMin,
              burstIntervalSec: cached.burstIntervalSec,
            }),
          }
        : prev,
    );
  }, [ble, mac]);

  useFocusEffect(
    useCallback(() => {
      if (!connected) return;
      refreshDeviceState();
    }, [connected, refreshDeviceState]),
  );

  // The countdown ticks only while this screen is in front.
  const [focused, setFocused] = useState(true);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );
  const schedule = useCycleCountdown(device, focused);
  // A download, test cycle or calibration holds the link by the user's choice.
  const countdown =
    DataTransferManager.isAnyActive() || isSessionHeld() ? null : schedule;

  // The open deployment's chamber geometry, re-read when the screen regains
  // focus (e.g. back from the Chamber screen). undefined = not read yet or
  // the read failed; null = no deployment yet (no cycles downloaded).
  const [deployment, setDeployment] = useState<Deployment | null | undefined>(undefined);
  useFocusEffect(
    useCallback(() => {
      getOpenDeployment(mac).then(setDeployment, () => setDeployment(undefined));
    }, [mac]),
  );

  if (!connected && !connecting) {
    return (
      <View style={[styles.container, {backgroundColor: t.bg, paddingTop: insets.top}]}>
        <FxScreenHeader title="" onBack={() => navigation.goBack()} />
        <View style={styles.center}>
          <Text style={[t.monoMedium, styles.preMac, {color: t.ink3}]}>{mac}</Text>
          <FxButton
            variant="primary"
            onPress={handleConnect}
            style={styles.connectButton}
            testID="connect-button">
            Connect
          </FxButton>
          {backgroundHint && (
            <Text style={[t.uiMedium, styles.hint, {color: t.ink3}]}>
              Disconnected while the app was in the background. Swipe the reed
              switch to wake the device, then tap Connect.
            </Text>
          )}
        </View>
      </View>
    );
  }

  if (connecting) {
    return (
      <View style={[styles.container, {backgroundColor: t.bg, paddingTop: insets.top}]}>
        <FxScreenHeader title="" onBack={() => navigation.goBack()} />
        <View style={styles.center}>
          <Text style={[t.uiSemiBold, styles.connecting, {color: t.ink}]}>
            Connecting...
          </Text>
          <Text style={[t.uiMedium, styles.hint, {color: t.ink3}]}>
            Enter passkey when prompted
          </Text>
        </View>
      </View>
    );
  }

  // clockDrift is null when the device-time read failed — show no drift
  // chip and no sync prompt rather than a fabricated 1.7-billion-second drift.
  const showDriftAction =
    device?.clockDrift != null &&
    Math.abs(device.clockDrift) > settings.clockDriftThresholdSec;
  const readFailed =
    device != null &&
    (device.cycleCount === null ||
      device.lastCollected === null ||
      device.deviceTime === null);
  const lidStuck =
    (lastCycleStatus & STATUS_FLAGS.LID_CLOSE_FAILED) !== 0 ||
    (lastCycleStatus & STATUS_FLAGS.LID_OPEN_FAILED) !== 0;
  const subtitle = device
    ? device.siteId && device.siteId !== 'UNKNOWN'
      ? device.siteId
      : mac
    : '';

  return (
    <View style={[styles.container, {backgroundColor: t.bg, paddingTop: insets.top}]}>
      <FxScreenHeader
        title={device?.deviceId ?? device?.name ?? mac}
        subtitle={subtitle}
        onBack={() => navigation.goBack()}
        actions={
          device ? (
            <Pressable
              testID="config-button"
              onPress={() => navigation.navigate('Config', {mac})}
              style={styles.headerActionBtn}
              hitSlop={8}>
              <SettingsIcon size={20} color={t.ink3} />
            </Pressable>
          ) : null
        }
      />

      <ScrollView contentContainerStyle={styles.scrollContent}>
        {reconnectState?.status === 'reconnecting' && (
          <View style={styles.cardWrap}>
            <View style={[styles.overlay, {
              backgroundColor: blend(t.brand500, t.bgRaised, 0.10),
              borderColor: blend(t.brand500, t.bgRaised, 0.30),
              borderRadius: t.radii.md,
            }]}>
              <Text style={[t.monoMedium, styles.overlayText, {color: t.brand500}]}>
                Reconnecting... (attempt {reconnectState.attempt}/{reconnectState.maxAttempts})
              </Text>
            </View>
          </View>
        )}

        {reconnectState?.status === 'failed' && (
          <View style={styles.cardWrap}>
            <View style={[styles.overlay, {
              backgroundColor: blend(t.redAccent, t.bgRaised, 0.10),
              borderColor: blend(t.redAccent, t.bgRaised, 0.30),
              borderRadius: t.radii.md,
            }]}>
              <Text style={[t.monoMedium, styles.overlayText, {color: t.red}]}>
                Reconnection failed
              </Text>
              <View style={styles.overlayActionWrap}>
                <FxButton
                  variant="ghost"
                  size="sm"
                  onPress={() => {
                    setReconnectState(null);
                    navigation.navigate('Scan');
                  }}>
                  Back to Scan
                </FxButton>
              </View>
            </View>
          </View>
        )}

        {device?.alarm && device.alarm.flags !== 0 && (
          <View style={styles.cardWrap} testID="alarm-banner">
            <View style={[styles.overlay, {
              backgroundColor: blend(t.redAccent, t.bgRaised, 0.10),
              borderColor: blend(t.redAccent, t.bgRaised, 0.30),
              borderRadius: t.radii.md,
            }]}>
              <Text style={[t.uiSemiBold, styles.overlayText, {color: t.red}]}>
                {alarmMessage(device.alarm)}
              </Text>
              <View style={styles.overlayActionWrap}>
                <FxButton
                  variant="ghost"
                  size="sm"
                  disabled={ackingAlarm}
                  onPress={handleAckAlarm}>
                  Acknowledge
                </FxButton>
              </View>
            </View>
          </View>
        )}

        {device && (
          <>
            <View style={styles.cardWrap}>
              <FxCard>
                <View style={styles.heroRow}>
                  <FxBotAvatar pose="idle" size={84} />
                  <View style={styles.heroBody}>
                    <View style={styles.chipRow}>
                      <LidChip
                        isOpen={
                          reading?.lidClosed == null ? null : !reading.lidClosed
                        }
                        stuck={lidStuck}
                      />
                      <CycleChip phase="idle" />
                      {showDriftAction && device.clockDrift != null && (
                        <FxChip tone="amber" dot>
                          {`Drift ${Math.abs(device.clockDrift)}s`}
                        </FxChip>
                      )}
                      {decodeStatusFlags(device.statusFlags).map(label => (
                        <FxChip key={label} tone={alertTone(label)} dot>
                          {label}
                        </FxChip>
                      ))}
                    </View>
                    <Text style={[t.uiMedium, styles.heroStatus, {color: t.ink2}]}>
                      {(() => {
                        const lidCloseFailed = (lastCycleStatus & STATUS_FLAGS.LID_CLOSE_FAILED) !== 0;
                        const lidOpenFailed = (lastCycleStatus & STATUS_FLAGS.LID_OPEN_FAILED) !== 0;
                        if (lidCloseFailed) {
                          return 'Lid stuck open — close failed';
                        }
                        if (lidOpenFailed) {
                          return 'Lid stuck closed — open failed';
                        }
                        return reading?.lidClosed
                          ? 'Chamber closed. Collecting flux.'
                          : openChamberLine(countdown);
                      })()}
                    </Text>
                    {countdown && (
                      <Text
                        testID="cycle-countdown"
                        style={[
                          shouldWarn(countdown) ? t.uiSemiBold : t.uiMedium,
                          styles.heroCountdown,
                          {color: shouldWarn(countdown) ? t.amber : t.ink2},
                        ]}>
                        {countdownLine(countdown)}
                      </Text>
                    )}
                  </View>
                </View>
              </FxCard>
            </View>

            <FxSectionLabel>Device info</FxSectionLabel>
            <View style={styles.cardWrap}>
              <FxCard padding={12}>
                <View style={styles.infoGrid}>
                  <View style={styles.infoCol}>
                    <InfoRow t={t} label="Device ID" value={device.deviceId ?? '—'} />
                    <InfoRow t={t} label="Site" value={device.siteId || 'UNKNOWN'} />
                    <InfoRow t={t} label="Firmware" value={device.firmwareVersion || '?'} />
                    <InfoRow t={t} label="Battery" value={formatMv(device.batteryMv)} />
                    <InfoRow
                      t={t}
                      label="Clock drift"
                      value={
                        device.clockDrift === null
                          ? '—'
                          : `${device.clockDrift >= 0 ? '+' : ''}${device.clockDrift}s`
                      }
                      tone={
                        device.clockDrift === null
                          ? 'default'
                          : driftTone(Math.abs(device.clockDrift), settings.clockDriftThresholdSec)
                      }
                    />
                  </View>
                  <View style={styles.infoCol}>
                    <InfoRow
                      t={t}
                      label="Cycles"
                      value={device.cycleCount === null ? '—' : String(device.cycleCount)}
                    />
                    <InfoRow
                      t={t}
                      label="Pending"
                      value={device.pendingCycles === null ? '—' : String(device.pendingCycles)}
                    />
                    <InfoRow
                      t={t}
                      label="Wake"
                      value={device.wakeIntervalMin === null ? '—' : `${device.wakeIntervalMin} min`}
                    />
                  </View>
                </View>
                <Pressable
                  style={styles.infoRow}
                  testID="device-chamber-row"
                  onPress={() => navigation.navigate('Deployment', {mac})}>
                  <Text style={[t.uiMedium, styles.infoLabel, {color: t.ink3}]}>
                    Chamber
                  </Text>
                  <Text
                    style={[
                      t.monoMedium,
                      styles.infoValue,
                      styles.infoValueWide,
                      {color: deployment && deployment.volumeMl !== null ? t.ink : t.amber},
                    ]}>
                    {deployment === undefined
                      ? '—'
                      : deployment && deployment.volumeMl !== null && deployment.areaCm2 !== null
                        ? `${deployment.volumeMl} mL · ${deployment.areaCm2} cm²  ›`
                        : 'Not set  ›'}
                  </Text>
                </Pressable>
                {readFailed && (
                  <View style={[styles.readFailedWrap, {borderTopColor: t.line}]}>
                    <ReadFailedNotice
                      onRetry={refreshDeviceState}
                      testID="device-read-failed"
                    />
                  </View>
                )}
              </FxCard>
            </View>

            <FxSectionLabel right={lastUpdated ? 'live' : 'waiting…'}>
              Live readings
            </FxSectionLabel>
            <LiveReadingPanel
              reading={reading}
              lastUpdated={lastUpdated}
              tempUnit={settings.tempUnit}
              pressureUnit={settings.pressureUnit}
            />

            <FxSectionLabel>Actions</FxSectionLabel>
            <View style={styles.actionsGrid}>
              <View style={styles.actionCell}>
                <FxButton
                  variant="primary"
                  full
                  disabled={device.cycleCount === null}
                  icon={<Download size={16} color={t.brandFg} />}
                  onPress={() => navigation.navigate('DataDownload', {mac})}
                  testID="download-data-button">
                  {device.pendingCycles === null
                    ? 'Download'
                    : `Download (${device.pendingCycles})`}
                </FxButton>
              </View>
              <View style={styles.actionCell}>
                <FxButton
                  variant="ghost"
                  full
                  onPress={() => navigation.navigate('DataBrowser', {mac})}
                  testID="browse-data-button">
                  Browse data
                </FxButton>
              </View>
              <View style={styles.actionCell}>
                <FxButton
                  variant="ghost"
                  full
                  icon={<BarChart3 size={16} color={t.ink2} />}
                  onPress={() =>
                    navigation.navigate('DataBrowser', {mac, view: 'trend'})
                  }
                  testID="trend-button">
                  Trend
                </FxButton>
              </View>
              <View style={styles.actionCell}>
                <FxButton
                  variant="ghost"
                  full
                  icon={<Wrench size={16} color={t.ink2} />}
                  onPress={() => navigation.navigate('DeviceTools', {mac})}
                  testID="device-tools-button">
                  Device tools
                </FxButton>
              </View>
            </View>

            {showDriftAction && (
              <View style={styles.cardWrap}>
                <FxButton
                  variant="secondary"
                  full
                  icon={<Clock size={16} color={t.brand500} />}
                  onPress={() => navigation.navigate('SyncTime', {mac})}
                  testID="sync-clock-button">
                  Sync clock
                </FxButton>
              </View>
            )}

            <View style={[styles.cardWrap, styles.disconnectWrap]}>
              <FxButton
                variant="danger"
                full
                icon={<LogOut size={16} color={t.brandFg} />}
                onPress={handleDisconnect}
                testID="disconnect-button">
                Disconnect
              </FxButton>
            </View>
          </>
        )}
      </ScrollView>
    </View>
  );
}

interface InfoRowProps {
  t: Theme;
  label: string;
  value: string;
  tone?: 'green' | 'red' | 'default';
}

function InfoRow({t, label, value, tone = 'default'}: InfoRowProps) {
  const valueColor =
    tone === 'green' ? t.green
    : tone === 'red' ? t.red
    : t.ink;
  return (
    <View style={styles.infoRow}>
      <Text style={[t.uiMedium, styles.infoLabel, {color: t.ink3}]}>{label}</Text>
      <Text style={[t.monoMedium, styles.infoValue, {color: valueColor}]}>
        {value}
      </Text>
    </View>
  );
}

interface LidChipProps {
  isOpen: boolean | null;
  stuck?: boolean;
}

function LidChip({isOpen, stuck}: LidChipProps) {
  if (stuck) return <FxChip tone="amber" dot>Lid stuck</FxChip>;
  if (isOpen === null) return <FxChip tone="default" dot>Lid unknown</FxChip>;
  return isOpen
    ? <FxChip tone="green" dot>Lid open</FxChip>
    : <FxChip tone="red" dot>Lid closed</FxChip>;
}

interface CycleChipProps {
  phase: 'idle' | 'baseline' | 'burst';
  current?: number;
  total?: number;
}

function CycleChip({phase, current, total}: CycleChipProps) {
  if (phase === 'idle') return <FxChip tone="default" dot>Idle</FxChip>;
  const progress = current != null && total != null ? ` ${current}/${total}` : '';
  const label = phase === 'baseline' ? `Baseline${progress}` : `Burst${progress}`;
  return <FxChip tone="brand" dot>{label}</FxChip>;
}

const styles = StyleSheet.create({
  container: {flex: 1},
  scrollContent: {paddingBottom: 32},
  center: {flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24},
  preMac: {fontSize: 14, marginBottom: 24},
  // FxButton sizes to its label and sits at the start; centre it under the MAC.
  connectButton: {alignSelf: 'center'},
  connecting: {fontSize: 18, marginBottom: 8},
  hint: {fontSize: 13},
  headerActionBtn: {
    width: 36, height: 36,
    alignItems: 'center', justifyContent: 'center',
  },
  cardWrap: {paddingHorizontal: 16, marginTop: 8},
  heroRow: {flexDirection: 'row', alignItems: 'center', gap: 14},
  heroBody: {flex: 1, minWidth: 0},
  chipRow: {flexDirection: 'row', flexWrap: 'wrap', gap: 6, alignItems: 'center'},
  heroStatus: {fontSize: 13, lineHeight: 18, marginTop: 8},
  heroCountdown: {fontSize: 13, lineHeight: 18, marginTop: 2},
  infoGrid: {flexDirection: 'row', gap: 14},
  infoCol: {flex: 1},
  infoRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 4,
    gap: 8,
  },
  infoLabel: {fontSize: 12, lineHeight: 16},
  infoValue: {fontSize: 12, lineHeight: 16, textAlign: 'right'},
  infoValueWide: {flexShrink: 1},
  readFailedWrap: {marginTop: 10, paddingTop: 10, borderTopWidth: 1},
  actionsGrid: {
    flexDirection: 'row', flexWrap: 'wrap',
    paddingHorizontal: 16, gap: 8,
  },
  actionCell: {flex: 1, minWidth: '45%'},
  overlay: {
    padding: 12,
    borderWidth: 1,
    alignItems: 'center',
  },
  overlayText: {fontSize: 13, textAlign: 'center'},
  overlayActionWrap: {marginTop: 10},
  disconnectWrap: {marginTop: 16},
});
