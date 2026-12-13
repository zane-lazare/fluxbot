import React, {useCallback, useEffect, useRef, useState} from 'react';
import {ActivityIndicator, Alert, BackHandler, ScrollView, StyleSheet, Text, View} from 'react-native';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {NativeStackScreenProps} from '@react-navigation/native-stack';
import {FileUp, CloudUpload} from 'lucide-react-native';
import {RootStackParamList} from '../navigation/AppNavigator';
import {FxScreenHeader, FxCard, FxSectionLabel, FxButton} from '../components/ui';
import {useTheme} from '../theme';
import {getBLE} from '../ble/instance';
import {firmwareAtLeast, MIN_FIRMWARE} from '../ble/FluxbotBLE';
import {holdSession} from '../ble/SessionLifecycle';
import {useKeepAwake} from '../hooks/useKeepAwake';
import {compareFirmwareVersion} from '../ble/mcubootImage';
import {batteryLevel, BATTERY_WARNING_MV} from '../ble/batteryThresholds';
import {cycleCountdown} from '../models/schedule';
import type {ConnectedDevice} from '../models/types';
import {
  cancelFirmwareUpgrade,
  pickFirmwareFile,
  PickedFirmware,
  startFirmwareUpgrade,
  UpgradeState,
} from '../ble/firmwareUpdate';

type Props = NativeStackScreenProps<RootStackParamList, 'FirmwareUpdate'>;

// MCUboot swap-using-move of a ~350 KB image: about 30 s estimated by the
// firmware design (3 page erases per 4 KB sector); the library waits this
// long after the reset before it reports completion.
export const SWAP_WAIT_MS = 40_000;
// After the swap: how long the screen keeps trying to reconnect to read the
// running version. The unit may not advertise after the restart (it goes
// back to its schedule), so not finding it is not a failure.
export const RECONNECT_WINDOW_MS = 90_000;
// No upload progress for this long stops the update.
export const STALL_TIMEOUT_MS = 60_000;

type Phase = 'select' | 'uploading' | 'restarting' | 'reconnecting' | 'done';

type Outcome =
  | {kind: 'updated'; version: string}
  | {kind: 'reverted'; version: string}
  | {kind: 'other'; version: string}
  | {kind: 'not_seen'}
  | {kind: 'failed'; message: string; pending: boolean}
  | {kind: 'cancelled'; pending: boolean};

// From mcumgr's TEST step on, the image is marked pending on the unit and
// installs at its next restart of any kind, so stopping no longer keeps the
// running firmware.
const PENDING_STATES: ReadonlySet<UpgradeState> = new Set<UpgradeState>(['TEST', 'RESET', 'CONFIRM']);

const STATE_LABEL: Record<UpgradeState, string> = {
  NONE: 'Starting…',
  VALIDATE: 'Checking the unit…',
  UPLOAD: 'Uploading…',
  TEST: 'Marking the image for a test boot…',
  RESET: 'Restarting the unit…',
  CONFIRM: 'Confirming…',
};

/**
 * Reasons to think twice before an update, from what the app already holds
 * about the connected unit; empty when none applies. They warn, never block.
 */
export function updateWarnings(
  dev: ConnectedDevice | null,
  liveBatteryMv: number | null,
  nowMs: number,
): string[] {
  const warnings: string[] = [];
  if (cycleCountdown(dev, nowMs)?.due) {
    warnings.push('A measurement cycle is under way on the unit. The restart at the end of the update loses it.');
  }
  // The live stream's reading is the freshest; the connect read is 0 or
  // null while the lid is closed.
  const mv = liveBatteryMv != null && liveBatteryMv > 0 ? liveBatteryMv : dev?.batteryMv ?? null;
  if (mv != null && mv > 0 && batteryLevel(mv) !== 'normal') {
    warnings.push(
      `The battery is low (${(mv / 1000).toFixed(2)} V, below ${(BATTERY_WARNING_MV / 1000).toFixed(1)} V). ` +
        'Charge or replace it first if you can.',
    );
  }
  return warnings;
}

function kb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

export function FirmwareUpdateScreen({navigation, route}: Props) {
  const {mac} = route.params;
  const ble = getBLE();
  const insets = useSafeAreaInsets();
  const t = useTheme();

  const connectedAtOpen = ble.connectedMac === mac;
  const [currentVersion] = useState<string>(ble.getCachedDevice(mac)?.firmwareVersion ?? '?');
  const [file, setFile] = useState<PickedFirmware | null>(null);
  const [picking, setPicking] = useState(false);
  const [phase, setPhase] = useState<Phase>('select');
  const [upgradeState, setUpgradeState] = useState<UpgradeState>('NONE');
  const [progress, setProgress] = useState<{sent: number; total: number}>({sent: 0, total: 0});
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  const busy = phase === 'uploading' || phase === 'restarting' || phase === 'reconnecting';
  useKeepAwake(busy);
  // The file picker and the update both hide or occupy the app for longer
  // than the background-disconnect grace.
  useEffect(() => (busy || picking ? holdSession() : undefined), [busy, picking]);
  // MCUmgr traffic does not count as activity for the unit's BLE idle
  // timer; the live stream's notifies do. Hold the stream for the upload so
  // the unit cannot idle out mid-upload, whether or not the device screen
  // (which holds it too) is open underneath.
  useEffect(() => (phase === 'uploading' ? ble.acquireLiveStream() : undefined), [ble, phase]);

  const mountedRef = useRef(true);
  const removeListenersRef = useRef<(() => void) | null>(null);
  const stallTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stalledRef = useRef(false);
  const stopReconnectRef = useRef(false);
  const pendingRef = useRef(false);
  const phaseRef = useRef<Phase>('select');
  phaseRef.current = phase;

  const clearStall = () => {
    if (stallTimerRef.current) clearTimeout(stallTimerRef.current);
    stallTimerRef.current = null;
  };
  const armStall = useCallback(() => {
    clearStall();
    stallTimerRef.current = setTimeout(() => {
      stalledRef.current = true;
      cancelFirmwareUpgrade();
    }, STALL_TIMEOUT_MS);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopReconnectRef.current = true;
      clearStall();
      if (phaseRef.current === 'uploading') cancelFirmwareUpgrade();
      removeListenersRef.current?.();
    };
  }, []);

  useEffect(() => {
    if (!busy) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => true);
    return () => sub.remove();
  }, [busy]);

  const handlePick = useCallback(async () => {
    setPicking(true);
    try {
      const f = await pickFirmwareFile();
      if (!mountedRef.current) return;
      if (f) {
        setFile(f);
        setOutcome(null);
      }
    } catch (e: any) {
      if (mountedRef.current) Alert.alert('Could not open the file', String(e?.message ?? e));
    } finally {
      if (mountedRef.current) setPicking(false);
    }
  }, []);

  const verify = useCallback(async (imageVersion: {major: number; minor: number; revision: number}) => {
    setPhase('reconnecting');
    const deadline = Date.now() + RECONNECT_WINDOW_MS;
    while (Date.now() < deadline && !stopReconnectRef.current) {
      try {
        const dev = await ble.connect(mac, () => {});
        if (!mountedRef.current) return;
        const running = dev.firmwareVersion ?? '?';
        const previous = parseTriple(currentVersion);
        setOutcome(
          compareFirmwareVersion(running, imageVersion) === 0 ? {kind: 'updated', version: running}
          : previous && compareFirmwareVersion(running, previous) === 0 ? {kind: 'reverted', version: running}
          : {kind: 'other', version: running},
        );
        setPhase('done');
        return;
      } catch {
        if (!mountedRef.current) return;
        await sleep(2000);
      }
    }
    if (!mountedRef.current) return;
    setOutcome({kind: 'not_seen'});
    setPhase('done');
  }, [ble, mac, currentVersion]);

  const runUpdate = useCallback(async (f: PickedFirmware) => {
    if (!f.check.ok) return;
    const info = f.check.info;
    stalledRef.current = false;
    stopReconnectRef.current = false;
    pendingRef.current = false;
    setOutcome(null);
    setUpgradeState('NONE');
    setProgress({sent: 0, total: f.size});
    setPhase('uploading');
    ble.expectDfuReset(true);
    try {
      removeListenersRef.current = await startFirmwareUpgrade(mac, f.uri, SWAP_WAIT_MS, {
        onState: s => {
          if (!mountedRef.current) return;
          if (PENDING_STATES.has(s)) {
            pendingRef.current = true;
            // No more upload progress to watch, and a stop now would not
            // undo the pending image.
            clearStall();
          }
          setUpgradeState(s);
          if (s === 'UPLOAD') armStall();
          if (s === 'RESET') {
            clearStall();
            setPhase('restarting');
          }
        },
        onProgress: (sent, total) => {
          if (!mountedRef.current) return;
          setProgress({sent, total});
          armStall();
        },
        onDone: (result, _state, message) => {
          clearStall();
          removeListenersRef.current?.();
          removeListenersRef.current = null;
          if (!mountedRef.current) return;
          if (result === 'completed') {
            verify(info);
            return;
          }
          // The link is still up after a failed or cancelled upload: the
          // next disconnect is an ordinary one again.
          if (ble.connectedMac === mac) ble.expectDfuReset(false);
          const pending = pendingRef.current;
          setOutcome(
            result === 'cancelled' && !stalledRef.current ? {kind: 'cancelled', pending}
            : {kind: 'failed', pending, message: stalledRef.current
                ? `No upload progress for ${STALL_TIMEOUT_MS / 1000} s, so the update was stopped.`
                : message || 'The update stopped with an error.'},
          );
          setPhase('done');
        },
      });
    } catch (e: any) {
      if (ble.connectedMac === mac) ble.expectDfuReset(false);
      if (!mountedRef.current) return;
      setOutcome({kind: 'failed', pending: false, message: String(e?.message ?? e)});
      setPhase('done');
    }
  }, [ble, mac, armStall, verify]);

  const handleStart = useCallback(() => {
    if (!file?.check.ok) return;
    const v = file.check.info.version;
    const warnings = updateWarnings(ble.getCachedDevice(mac), ble.getLatestLiveReadings()?.batteryMv ?? null, Date.now());
    Alert.alert(
      'Update firmware',
      `Send firmware ${v} to this unit?\n\nThe upload takes several minutes. Keep the phone near the unit with this screen open. ` +
        'The unit then restarts to install it; if the new firmware does not start properly, the unit goes back to the firmware it runs now.' +
        warnings.map(w => `\n\n${w}`).join(''),
      [
        {text: 'Cancel', style: 'cancel'},
        {text: 'Update', onPress: () => runUpdate(file)},
      ],
    );
  }, [ble, mac, file, runUpdate]);

  // --- what the chosen file allows ---
  const info = file?.check.ok ? file.check.info : null;
  const tooOldForApp = info !== null && !firmwareAtLeast(info.version, MIN_FIRMWARE);
  const cmpToUnit = info ? compareFirmwareVersion(currentVersion, info) : null;
  const canStart = connectedAtOpen && info !== null && !tooOldForApp && cmpToUnit !== 0;
  const warnings = canStart
    ? updateWarnings(ble.getCachedDevice(mac), ble.getLatestLiveReadings()?.batteryMv ?? null, Date.now())
    : [];
  const pct = progress.total > 0 ? Math.min(100, Math.round((progress.sent / progress.total) * 100)) : 0;

  return (
    <View style={[styles.container, {backgroundColor: t.bg, paddingTop: insets.top}]}>
      <FxScreenHeader title="Firmware update" onBack={busy ? undefined : () => navigation.goBack()} />
      <ScrollView contentContainerStyle={styles.scroll}>
        <FxCard>
          <Row label="Running now" value={currentVersion} t={t} testID="fw-current" />
          {info && <Row label="Update file" value={info.version} t={t} testID="fw-file-version" />}
        </FxCard>

        {!connectedAtOpen && (
          <Text style={[t.uiMedium, styles.note, {color: t.amber}]} testID="fw-not-connected">
            Connect to the unit first: the update is sent over the connection.
          </Text>
        )}

        {phase === 'select' && (
          <>
            <FxSectionLabel>File</FxSectionLabel>
            <FxCard>
              {file ? (
                <>
                  <Text style={[t.uiSemiBold, styles.fileName, {color: t.ink}]} testID="fw-file-name">{file.name}</Text>
                  <Text style={[t.monoMedium, styles.small, {color: t.ink3}]}>{kb(file.size)}</Text>
                  {!file.check.ok && (
                    <Text style={[t.uiMedium, styles.note, {color: t.red}]} testID="fw-file-invalid">
                      {file.check.reason}
                    </Text>
                  )}
                  {tooOldForApp && (
                    <Text style={[t.uiMedium, styles.note, {color: t.red}]} testID="fw-too-old">
                      {`This app needs firmware ${MIN_FIRMWARE.major}.${MIN_FIRMWARE.minor}.${MIN_FIRMWARE.patch} or later and could not connect to a unit running ${info!.version}.`}
                    </Text>
                  )}
                  {!tooOldForApp && cmpToUnit === 0 && (
                    <Text style={[t.uiMedium, styles.note, {color: t.ink3}]} testID="fw-same">
                      The unit already runs this version, so there is nothing to update.
                    </Text>
                  )}
                  {!tooOldForApp && cmpToUnit === 1 && (
                    <Text style={[t.uiMedium, styles.note, {color: t.amber}]} testID="fw-older">
                      {`This is older than the firmware the unit runs (${currentVersion}).`}
                    </Text>
                  )}
                  {warnings.map((w, i) => (
                    <Text key={i} style={[t.uiMedium, styles.note, {color: t.amber}]} testID="fw-warning">
                      {w}
                    </Text>
                  ))}
                </>
              ) : (
                <Text style={[t.uiMedium, styles.small, {color: t.ink3}]}>
                  Choose the signed update image (.bin) from a firmware release.
                </Text>
              )}
            </FxCard>
          </>
        )}

        {phase === 'uploading' && (
          <FxCard>
            <Text style={[t.uiSemiBold, styles.stateLabel, {color: t.ink}]} testID="fw-state">
              {STATE_LABEL[upgradeState]}
            </Text>
            <View style={[styles.barBg, {backgroundColor: t.bgSunk}]}>
              <View style={[styles.barFill, {backgroundColor: t.brand500, width: `${pct}%`}]} />
            </View>
            <Text style={[t.monoMedium, styles.small, {color: t.ink3}]} testID="fw-progress">
              {`${pct} %  ·  ${kb(progress.sent)} of ${kb(progress.total)}`}
            </Text>
            <Text style={[t.uiMedium, styles.note, {color: t.ink3}]}>
              Keep the phone near the unit and this screen open.
            </Text>
          </FxCard>
        )}

        {(phase === 'restarting' || phase === 'reconnecting') && (
          <FxCard>
            <View style={styles.waitRow}>
              <ActivityIndicator color={t.brand500} />
              <Text style={[t.uiSemiBold, styles.stateLabel, {color: t.ink}]} testID="fw-state">
                {phase === 'restarting' ? 'The unit is restarting to install the update…' : 'Looking for the unit…'}
              </Text>
            </View>
            <Text style={[t.uiMedium, styles.note, {color: t.ink3}]}>
              {phase === 'restarting'
                ? 'This takes up to a minute. Do not power the unit off.'
                : 'Reconnecting to read the firmware it now runs.'}
            </Text>
          </FxCard>
        )}

        {phase === 'done' && outcome && <OutcomeCard outcome={outcome} currentVersion={currentVersion} imageVersion={info?.version ?? '?'} t={t} />}
      </ScrollView>

      <View style={[styles.actions, {borderTopColor: t.line}]}>
        {phase === 'select' && (
          <>
            <FxButton
              variant={file ? 'secondary' : 'primary'}
              size="lg"
              full
              icon={<FileUp size={18} color={file ? t.ink : t.brandFg} />}
              onPress={handlePick}
              disabled={picking || !connectedAtOpen}
              testID="fw-pick">
              {file ? 'Choose another file' : 'Choose file'}
            </FxButton>
            {file && (
              <FxButton
                variant="primary"
                size="lg"
                full
                icon={<CloudUpload size={18} color={t.brandFg} />}
                onPress={handleStart}
                disabled={!canStart}
                testID="fw-start">
                Update
              </FxButton>
            )}
          </>
        )}
        {phase === 'uploading' && !PENDING_STATES.has(upgradeState) && (
          <FxButton variant="danger" size="lg" full onPress={() => cancelFirmwareUpgrade()} testID="fw-cancel">
            Cancel
          </FxButton>
        )}
        {phase === 'reconnecting' && (
          <FxButton
            variant="secondary"
            size="lg"
            full
            onPress={() => { stopReconnectRef.current = true; }}
            testID="fw-stop-waiting">
            Stop looking
          </FxButton>
        )}
        {phase === 'done' && (
          <>
            {(outcome?.kind === 'failed' || outcome?.kind === 'cancelled') && ble.connectedMac === mac && (
              <FxButton variant="secondary" size="lg" full onPress={() => setPhase('select')} testID="fw-again">
                Try again
              </FxButton>
            )}
            <FxButton variant="primary" size="lg" full onPress={() => navigation.goBack()} testID="fw-done">
              Done
            </FxButton>
          </>
        )}
      </View>
    </View>
  );
}

const PENDING_TEXT =
  'The new firmware is already marked on the unit and installs at its next restart, whatever the cause.';

function parseTriple(v: string): {major: number; minor: number; revision: number} | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v.trim());
  return m ? {major: Number(m[1]), minor: Number(m[2]), revision: Number(m[3])} : null;
}

function OutcomeCard({outcome, currentVersion, imageVersion, t}: {
  outcome: Outcome;
  currentVersion: string;
  imageVersion: string;
  t: ReturnType<typeof useTheme>;
}) {
  let title: string;
  let body: string;
  let color: string;
  switch (outcome.kind) {
    case 'updated':
      title = `Updated to ${outcome.version}`;
      body = 'The unit restarted on the new firmware.';
      color = t.green;
      break;
    case 'reverted':
      title = 'Update not kept';
      body = `The unit still runs ${outcome.version}. It either refused the image (for example, one signed with another key) or went back to its previous firmware because the new one did not start properly.`;
      color = t.red;
      break;
    case 'other':
      title = `The unit runs ${outcome.version}`;
      body = `Expected ${imageVersion}.`;
      color = t.amber;
      break;
    case 'not_seen':
      title = 'Update sent, unit not seen';
      body = `The unit restarted to install ${imageVersion} and was not seen within ${RECONNECT_WINDOW_MS / 1000} s. It may have kept its old firmware (${currentVersion}) or still be restarting. Swipe the magnet over the reed switch and connect again to read the firmware it runs.`;
      color = t.ink;
      break;
    case 'failed':
      title = 'Update failed';
      body = `${outcome.message}\n\n${outcome.pending ? PENDING_TEXT : 'The unit keeps the firmware it runs now.'}`;
      color = t.red;
      break;
    case 'cancelled':
      title = 'Update cancelled';
      body = outcome.pending ? PENDING_TEXT : 'The unit keeps the firmware it runs now.';
      color = t.ink;
      break;
  }
  return (
    <FxCard>
      <Text style={[t.uiSemiBold, styles.outcomeTitle, {color}]} testID="fw-outcome-title">{title}</Text>
      <Text style={[t.uiMedium, styles.note, {color: t.ink2}]} testID="fw-outcome-body">{body}</Text>
    </FxCard>
  );
}

function Row({label, value, t, testID}: {label: string; value: string; t: ReturnType<typeof useTheme>; testID?: string}) {
  return (
    <View style={styles.row}>
      <Text style={[t.uiMedium, styles.small, {color: t.ink3}]}>{label}</Text>
      <Text style={[t.monoSemiBold, styles.small, {color: t.ink}]} testID={testID}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {flex: 1},
  scroll: {padding: 16, paddingBottom: 40},
  row: {flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 3},
  small: {fontSize: 13},
  note: {fontSize: 13, lineHeight: 18, marginTop: 10},
  fileName: {fontSize: 15, marginBottom: 2},
  stateLabel: {fontSize: 15, marginBottom: 10, flexShrink: 1},
  barBg: {height: 8, borderRadius: 4, overflow: 'hidden', marginBottom: 6},
  barFill: {height: 8, borderRadius: 4},
  waitRow: {flexDirection: 'row', alignItems: 'center', gap: 12},
  outcomeTitle: {fontSize: 16},
  actions: {paddingHorizontal: 16, paddingVertical: 12, borderTopWidth: 1, gap: 8},
});
