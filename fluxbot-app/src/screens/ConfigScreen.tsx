import React, {useCallback, useEffect, useRef, useState} from 'react';
import {
  ActivityIndicator,
  Alert,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';
import {KeyboardAwareScrollView, KeyboardToolbar} from 'react-native-keyboard-controller';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {NativeStackScreenProps} from '@react-navigation/native-stack';
import {RootStackParamList} from '../navigation/AppNavigator';
import {getBLE} from '../ble/instance';
import {
  isCardSaveFailedError,
  isValueNotAllowedError,
  isWriteNotPermittedError,
} from '../ble/FluxbotBLE';
import {CARD_SWAP_MESSAGE, isCardSwapReloadError} from '../data/cycleRestart';
import {PasskeyChangeDialog} from '../components/PasskeyChangeDialog';
import {ReadFailedNotice} from '../components/ReadFailedNotice';
import {
  FxScreenHeader,
  FxSectionLabel,
  FxCard,
  FxInput,
  FxButton,
} from '../components/ui';
import {useTheme, blend} from '../theme';
import {DeviceConfig} from '../models/types';
import {
  ValidationResult,
  deriveSampleCount,
  validateBaselineInterval,
  validateBurstInterval,
  validateCycleOffset,
  validateDeviceId,
  validateDuration,
  validateDurations,
  validateIdleTimeout,
  validateSiteId,
  validateWakeInterval,
} from '../models/configValidation';

type Props = NativeStackScreenProps<RootStackParamList, 'Config'>;

interface FormState {
  deviceId: string;
  siteId: string;
  wakeIntervalMin: string;
  cycleOffsetMin: string;
  baselineDurationMin: string;
  baselineIntervalSec: string;
  burstDurationMin: string;
  burstIntervalSec: string;
  startMode: boolean;
  // '' when the device's idle timeout (0x0028) could not be read.
  idleTimeoutSec: string;
}

const EMPTY_FORM: FormState = {
  deviceId: '',
  siteId: '',
  wakeIntervalMin: '',
  cycleOffsetMin: '',
  baselineDurationMin: '',
  baselineIntervalSec: '',
  burstDurationMin: '',
  burstIntervalSec: '',
  startMode: false,
  idleTimeoutSec: '',
};

// Shown after a save that changed a schedule field. The firmware freezes a
// running cycle's schedule at cycle start and applies writes from the next
// cycle; there is no "cycle active" status over BLE, so the note is
// unconditional. startMode is not a schedule field (read at IDLE only).
export const SCHEDULE_NOTE =
  'Saved. Schedule changes start with the next measurement cycle — a cycle already in progress finishes on its old schedule.';

const SCHEDULE_FIELDS: Array<keyof FormState> = [
  'wakeIntervalMin',
  'cycleOffsetMin',
  'baselineDurationMin',
  'baselineIntervalSec',
  'burstDurationMin',
  'burstIntervalSec',
];

function configToForm(config: DeviceConfig, idleTimeoutSec: number | null): FormState {
  return {
    deviceId: config.deviceId,
    siteId: config.siteId,
    wakeIntervalMin: String(config.wakeIntervalMin),
    cycleOffsetMin: String(config.cycleOffsetMin),
    baselineDurationMin: String(config.baselineDurationMin),
    baselineIntervalSec: String(config.baselineIntervalSec),
    burstDurationMin: String(config.burstDurationMin),
    burstIntervalSec: String(config.burstIntervalSec),
    startMode: config.startMode === 1,
    idleTimeoutSec: idleTimeoutSec === null ? '' : String(idleTimeoutSec),
  };
}

function fxState(v: ValidationResult | null): 'default' | 'valid' | 'error' {
  if (!v) return 'default';
  return v.valid ? 'valid' : 'error';
}

export function ConfigScreen({navigation, route}: Props) {
  const {mac} = route.params;
  const ble = getBLE();
  const insets = useSafeAreaInsets();
  const t = useTheme();

  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [scheduleNote, setScheduleNote] = useState(false);
  const [original, setOriginal] = useState<FormState>(EMPTY_FORM);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [passkeyDialogVisible, setPasskeyDialogVisible] = useState(false);
  // False when the idle timeout read failed: the field is shown disabled and
  // never written, and the rest of the form works as before.
  const [idleAvailable, setIdleAvailable] = useState(false);
  const unmountedRef = useRef(false);

  // readConfig resolves null when any field read failed — never populate
  // the form with a partially-read (zero-filled) config. The idle timeout is
  // read separately and only hides its own field when it fails.
  const readForm = useCallback(async (): Promise<FormState | null> => {
    const config = await ble.readConfig(mac);
    if (config === null) {return null;}
    const idle = await ble.readIdleTimeout(mac);
    if (!unmountedRef.current) {setIdleAvailable(idle !== null);}
    return configToForm(config, idle);
  }, [mac]); // eslint-disable-line react-hooks/exhaustive-deps

  // --- Load config (on mount + Retry) ---
  const loadConfig = useCallback(() => {
    setLoading(true);
    setLoadFailed(false);
    readForm().then(loaded => {
      if (unmountedRef.current) {return;}
      if (loaded === null) {
        setLoadFailed(true);
        setLoading(false);
        return;
      }
      setOriginal(loaded);
      setForm(loaded);
      setLoading(false);
    });
  }, [readForm]);

  useEffect(() => {
    unmountedRef.current = false;
    loadConfig();
    return () => {
      unmountedRef.current = true;
    };
  }, [loadConfig]);

  const setField = useCallback(
    (field: keyof FormState) => (value: string) => {
      setForm(prev => ({...prev, [field]: value}));
    },
    [],
  );

  // --- Validations (preserved verbatim from previous file, lines 102–135) ---
  const wakeIntervalNum = parseInt(form.wakeIntervalMin, 10);
  const cycleOffsetNum = parseInt(form.cycleOffsetMin, 10);
  const baselineDurationNum = parseInt(form.baselineDurationMin, 10);
  const baselineIntervalNum = parseInt(form.baselineIntervalSec, 10);
  const burstDurationNum = parseInt(form.burstDurationMin, 10);
  const burstIntervalNum = parseInt(form.burstIntervalSec, 10);

  const validDeviceId = validateDeviceId(form.deviceId);
  // The field keeps what the keyboard typed; the site ID is upper-cased here
  // and when written, never in the field per keystroke.
  const siteIdOut = form.siteId.toUpperCase();
  const validSiteId = validateSiteId(siteIdOut);
  const validWakeInterval = loading
    ? null
    : validateWakeInterval(isNaN(wakeIntervalNum) ? 0 : wakeIntervalNum);
  const validCycleOffset = loading
    ? null
    : validateCycleOffset(
        isNaN(cycleOffsetNum) ? 0 : cycleOffsetNum,
        isNaN(wakeIntervalNum) ? 0 : wakeIntervalNum,
      );
  const validBaselineInterval = loading
    ? null
    : validateBaselineInterval(isNaN(baselineIntervalNum) ? 0 : baselineIntervalNum);
  const validBurstInterval = loading
    ? null
    : validateBurstInterval(isNaN(burstIntervalNum) ? 0 : burstIntervalNum);

  const durationValidation: ValidationResult | null = loading
    ? null
    : validateDurations(
        isNaN(baselineDurationNum) ? 0 : baselineDurationNum,
        isNaN(burstDurationNum) ? 0 : burstDurationNum,
        isNaN(wakeIntervalNum) ? 0 : wakeIntervalNum,
      );

  const baselineSamples = deriveSampleCount(
    isNaN(baselineDurationNum) ? 0 : baselineDurationNum,
    isNaN(baselineIntervalNum) ? 0 : baselineIntervalNum,
  );
  const burstSamples = deriveSampleCount(
    isNaN(burstDurationNum) ? 0 : burstDurationNum,
    isNaN(burstIntervalNum) ? 0 : burstIntervalNum,
  );

  const validBaselineDuration: ValidationResult | null = loading
    ? null
    : validateDuration(form.baselineDurationMin);
  const validBurstDuration: ValidationResult | null = loading
    ? null
    : validateDuration(form.burstDurationMin);
  const validIdleTimeout: ValidationResult | null =
    loading || !idleAvailable ? null : validateIdleTimeout(form.idleTimeoutSec);

  const changed =
    !loading &&
    (form.deviceId !== original.deviceId ||
      form.siteId !== original.siteId ||
      form.wakeIntervalMin !== original.wakeIntervalMin ||
      form.cycleOffsetMin !== original.cycleOffsetMin ||
      form.baselineDurationMin !== original.baselineDurationMin ||
      form.baselineIntervalSec !== original.baselineIntervalSec ||
      form.burstDurationMin !== original.burstDurationMin ||
      form.burstIntervalSec !== original.burstIntervalSec ||
      form.startMode !== original.startMode ||
      (idleAvailable && form.idleTimeoutSec !== original.idleTimeoutSec));

  const allValid =
    validDeviceId.valid &&
    validSiteId.valid &&
    (validWakeInterval?.valid ?? false) &&
    (validCycleOffset?.valid ?? false) &&
    (validBaselineInterval?.valid ?? false) &&
    (validBurstInterval?.valid ?? false) &&
    (validBaselineDuration?.valid ?? false) &&
    (validBurstDuration?.valid ?? false) &&
    (!idleAvailable || (validIdleTimeout?.valid ?? false)) &&
    (durationValidation?.valid ?? false);

  const saveEnabled = changed && allValid && !saving;

  // --- Save (sequential writes, schedule fields ordered shrink-first) ---
  //
  // The firmware re-validates the WHOLE schedule invariant set (baseline +
  // burst <= wake, cycle offset < wake, duration/interval-derived
  // sample-count caps of 250) on EVERY config write, against the partially-
  // updated config, and answers ATT 0x13 on violation. A fixed write order
  // therefore has dead ends — e.g. wake first made every schedule shrink
  // impossible, and durations-in-form-order made a budget swap (baseline
  // grows, burst shrinks, wake constant) reject identically on every retry.
  //
  // Ordering rule: fields whose VALUE SHRINKS go first, then wake, then
  // fields whose value grows. Within the shrink group durations precede
  // intervals; within the grow group intervals precede durations — i.e.
  // count-decreasing writes (duration down / interval up) always land before
  // the count-increasing ones (duration up / interval down) they make room
  // for. New schedule field? Classify it the same way: shrink group when its
  // new value is smaller, grow group otherwise, count-decreasing before
  // count-increasing within the group.
  //
  // With this order, any save whose start and end configs are BOTH valid on
  // the device keeps every intermediate config valid too: the shrink phase
  // only lowers sums and derived sample counts below their already-accepted
  // bounds, wake moves while the durations are at their minimum, and the
  // grow phase raises values toward the final (validated) bounds. Remaining
  // 0x13 causes are not ordering: an end state the firmware rejects but the
  // app doesn't pre-validate (the app doesn't check the 250-sample caps), or
  // device config drift from `original`. The rejection path below makes
  // those survivable: accepted writes stay applied, `original` resyncs to
  // the device, and the form keeps the user's edits for a corrected retry.
  const handleSave = useCallback(async () => {
    if (!saveEnabled) {return;}
    setSaving(true);

    const scheduleChanged = SCHEDULE_FIELDS.some(f => form[f] !== original[f]);

    const shrinks = (field: Exclude<keyof FormState, 'startMode'>) =>
      parseInt(form[field], 10) < parseInt(original[field], 10);

    const wakeWrite = {
      label: 'Wake interval',
      changed: form.wakeIntervalMin !== original.wakeIntervalMin,
      write: () => ble.writeWakeInterval(mac, parseInt(form.wakeIntervalMin, 10)),
    };
    const offsetWrite = {
      label: 'Cycle offset',
      changed: form.cycleOffsetMin !== original.cycleOffsetMin,
      shrinks: shrinks('cycleOffsetMin'),
      write: () => ble.writeCycleOffset(mac, parseInt(form.cycleOffsetMin, 10)),
    };
    const baselineDurWrite = {
      label: 'Baseline duration',
      changed: form.baselineDurationMin !== original.baselineDurationMin,
      shrinks: shrinks('baselineDurationMin'),
      write: () =>
        ble.writeBaselineDuration(mac, parseInt(form.baselineDurationMin, 10)),
    };
    const baselineIntWrite = {
      label: 'Baseline sample interval',
      changed: form.baselineIntervalSec !== original.baselineIntervalSec,
      shrinks: shrinks('baselineIntervalSec'),
      write: () =>
        ble.writeBaselineInterval(mac, parseInt(form.baselineIntervalSec, 10)),
    };
    const burstDurWrite = {
      label: 'Burst duration',
      changed: form.burstDurationMin !== original.burstDurationMin,
      shrinks: shrinks('burstDurationMin'),
      write: () =>
        ble.writeBurstDuration(mac, parseInt(form.burstDurationMin, 10)),
    };
    const burstIntWrite = {
      label: 'Burst sample interval',
      changed: form.burstIntervalSec !== original.burstIntervalSec,
      shrinks: shrinks('burstIntervalSec'),
      write: () =>
        ble.writeBurstInterval(mac, parseInt(form.burstIntervalSec, 10)),
    };
    // Shrink group: durations before intervals (count-decreasing first).
    const shrinkGroup = [
      offsetWrite,
      baselineDurWrite,
      baselineIntWrite,
      burstDurWrite,
      burstIntWrite,
    ].filter(w => w.shrinks);
    // Grow group: intervals before durations (count-decreasing first).
    const growGroup = [
      offsetWrite,
      baselineIntWrite,
      baselineDurWrite,
      burstIntWrite,
      burstDurWrite,
    ].filter(w => !w.shrinks);

    const writes = [
      {
        label: 'Device ID',
        changed: form.deviceId !== original.deviceId,
        write: () => ble.writeDeviceId(mac, form.deviceId),
      },
      {
        label: 'Site ID',
        changed: form.siteId !== original.siteId,
        write: () => ble.writeSiteId(mac, siteIdOut),
      },
      ...shrinkGroup,
      wakeWrite,
      ...growGroup,
      {
        label: 'Immediate start',
        changed: form.startMode !== original.startMode,
        write: () => ble.writeStartMode(mac, form.startMode ? 1 : 0),
      },
      {
        label: 'Idle timeout',
        changed: idleAvailable && form.idleTimeoutSec !== original.idleTimeoutSec,
        write: () => ble.writeIdleTimeout(mac, parseInt(form.idleTimeoutSec, 10)),
      },
    ];

    let attempted = '';
    try {
      for (const w of writes) {
        if (!w.changed) {continue;}
        attempted = w.label;
        await w.write();
      }

      const updatedForm = await readForm();
      if (updatedForm === null) {
        // Writes applied but the verify re-read failed — show the failed
        // state (with Retry) rather than a form we can no longer trust.
        setLoadFailed(true);
      } else {
        setOriginal(updatedForm);
        setForm(updatedForm);
        setScheduleNote(scheduleChanged);
      }
    } catch (e) {
      setScheduleNote(false);
      let message =
        e instanceof Error ? e.message : 'Could not write configuration to device.';
      if (isCardSwapReloadError(e)) {
        // ATT 0x81: the card was swapped during this session; the device
        // refuses saves until it reloads the new card at disconnect.
        message = CARD_SWAP_MESSAGE;
      } else if (isWriteNotPermittedError(e)) {
        // Device is on RAM defaults (SD config never loaded). Nothing was
        // applied and nothing will be until the card reads; keep the edits.
        message =
          "The device is running on default settings because it could not read the config file on its SD card. Settings can't be saved until the card is readable — the device retries between cycles. Check the card, then reconnect.";
      } else if (isValueNotAllowedError(e) || isCardSaveFailedError(e)) {
        // Device rejected a value (ATT 0x13), or accepted it but could not
        // save it to its SD card and kept the old one (ATT 0x0E, firmware
        // 0.20.0+), and is still connected — re-read so `original` reflects
        // what actually applied before the failure. The form deliberately
        // keeps the user's edits (do NOT setForm here): the remaining diff
        // is what a retry needs to write.
        const cardFailed = isCardSaveFailedError(e);
        message = cardFailed
          ? `Save failed on the card: the device could not write the ${attempted} setting to its SD card and kept the previous value. Values written before it were saved; the form keeps your edits. Check the card, then save again.`
          : `The device rejected the ${attempted} write. Values written before it were applied; the form keeps your edits so you can adjust and save again.`;
        // If the resync read fails too, `original` is out of sync with the
        // device: show the failed state (with Retry) instead of the form —
        // and don't promise kept edits the failed state can't show.
        const resyncFailedMessage = cardFailed
          ? `Save failed on the card: the device could not write the ${attempted} setting to its SD card, and re-reading its config failed. Reload the config before editing again.`
          : `The device rejected the ${attempted} write, and re-reading its config failed. Values written before the rejection were applied — reload the config before editing again.`;
        try {
          const actual = await readForm();
          if (actual === null) {
            setLoadFailed(true);
            message = resyncFailedMessage;
          } else {
            setOriginal(actual);
          }
        } catch {
          setLoadFailed(true);
          message = resyncFailedMessage;
        }
      }
      // For other errors (disconnect, timeout, etc.) the user's edits are kept
      // so they can retry without re-entering their changes.
      Alert.alert('Save Failed', message);
    } finally {
      setSaving(false);
    }
  }, [saveEnabled, form, original, mac, idleAvailable, readForm]); // eslint-disable-line react-hooks/exhaustive-deps

  const handlePasskeySubmit = useCallback(
    async (currentPasskey: string, newPasskey: string) => {
      try {
        await ble.writePasskey(mac, currentPasskey, newPasskey);
        setPasskeyDialogVisible(false);
      } catch (e) {
        Alert.alert(
          'Passkey Change Failed',
          isValueNotAllowedError(e)
            ? 'The device rejected the passkey — check the current passkey and use 6 digits.'
            : 'Could not write the new passkey. Check the connection and try again.',
        );
      }
    },
    [mac], // eslint-disable-line react-hooks/exhaustive-deps
  );

  // --- Hint helpers (validation result → hint string for FxInput) ---
  const errorHint = (v: ValidationResult | null): string | undefined =>
    v && !v.valid ? v.error : undefined;
  const cyclesPerDay =
    !isNaN(wakeIntervalNum) && wakeIntervalNum > 0
      ? Math.floor(1440 / wakeIntervalNum)
      : 0;
  const wakeHint =
    errorHint(validWakeInterval) ??
    (validWakeInterval?.valid ? `${cyclesPerDay} cycles/day` : undefined);
  const offsetHint =
    errorHint(validCycleOffset) ?? 'Phase shift from :00';

  return (
    <View style={[styles.root, {paddingTop: insets.top, backgroundColor: t.bg}]}>
      <FxScreenHeader
        title="Configure"
        subtitle={loading ? undefined : original.deviceId}
        onBack={() => navigation.goBack()}
      />

      {loading ? (
        <View style={styles.loadingContainer}>
          <ActivityIndicator size="large" color={t.brand500} />
          <Text style={[t.uiMedium, styles.loadingText, {color: t.ink3}]}>
            Loading config...
          </Text>
        </View>
      ) : loadFailed ? (
        <View style={styles.failedContainer}>
          <FxCard>
            <ReadFailedNotice onRetry={loadConfig} testID="config-read-failed" />
          </FxCard>
        </View>
      ) : (
        <KeyboardAwareScrollView
          style={styles.scroll}
          contentContainerStyle={styles.scrollContent}
          bottomOffset={60}
          keyboardShouldPersistTaps="handled">

          {/* Sectioned form card */}
          <FxCard padding={0}>
            {/* Identity */}
            <View style={styles.section}>
              <Text style={[t.monoMedium, styles.sectionLabel, {color: t.ink3}]}>
                IDENTITY
              </Text>
              <FxInput
                label="Device ID"
                value={form.deviceId}
                onChangeText={setField('deviceId')}
                autoCapitalize="characters"
                autoCorrect={false}
                spellCheck={false}
                state={fxState(validDeviceId)}
                hint={errorHint(validDeviceId)}
                testID="config-field-device-id"
              />
              <View style={styles.fieldGap} />
              <FxInput
                label="Site ID"
                value={form.siteId}
                onChangeText={setField('siteId')}
                autoCapitalize="characters"
                autoCorrect={false}
                spellCheck={false}
                state={fxState(validSiteId)}
                hint={errorHint(validSiteId) ?? 'Uppercase identifier, no spaces'}
                placeholder="e.g. NORTH-RIDGE"
                testID="config-field-site-id"
              />
              <View style={styles.fieldGap} />
              <View style={[styles.toggleRow, styles.toggleDivider, {borderTopColor: t.line}]}>
                <View style={styles.toggleLabelGroup}>
                  <Text style={[t.uiMedium, styles.toggleLabel, {color: t.ink}]}>
                    Immediate start
                  </Text>
                  <Text style={[t.monoMedium, styles.toggleSubLabel, {color: t.ink3}]}>
                    Resume into current cycle window on boot
                  </Text>
                </View>
                <Switch
                  testID="start-mode-switch"
                  value={form.startMode}
                  onValueChange={value => setForm(prev => ({...prev, startMode: value}))}
                  trackColor={{false: t.line2, true: t.brand500}}
                  thumbColor={t.bgRaised}
                />
              </View>
            </View>

            {/* Security */}
            <View style={[styles.section, styles.sectionDivider, {borderTopColor: t.line}]}>
              <Text style={[t.monoMedium, styles.sectionLabel, {color: t.ink3}]}>
                SECURITY
              </Text>
              <View style={styles.passkeyRow}>
                <Text style={[t.uiMedium, styles.passkeyLabel, {color: t.ink}]}>
                  Passkey
                </Text>
                <FxButton
                  variant="ghost"
                  testID="passkey-change-button"
                  onPress={() => setPasskeyDialogVisible(true)}>
                  Change...
                </FxButton>
              </View>
            </View>

            {/* Connection */}
            <View style={[styles.section, styles.sectionDivider, {borderTopColor: t.line}]}>
              <Text style={[t.monoMedium, styles.sectionLabel, {color: t.ink3}]}>
                CONNECTION
              </Text>
              {idleAvailable ? (
                <FxInput
                  label="Idle timeout"
                  mono
                  suffix="sec"
                  value={form.idleTimeoutSec}
                  onChangeText={setField('idleTimeoutSec')}
                  state={fxState(validIdleTimeout)}
                  hint={
                    errorHint(validIdleTimeout) ??
                    'Disconnect after this long with no activity; 0 = never'
                  }
                  keyboardType="numeric"
                  testID="config-field-idle-timeout"
                />
              ) : (
                <Text
                  testID="config-idle-timeout-unavailable"
                  style={[t.monoMedium, styles.toggleSubLabel, {color: t.ink3}]}>
                  Idle timeout: could not read it from the device
                </Text>
              )}
            </View>

            {/* Wake schedule */}
            <View style={[styles.section, styles.sectionDivider, {borderTopColor: t.line}]}>
              <Text style={[t.monoMedium, styles.sectionLabel, {color: t.ink3}]}>
                WAKE SCHEDULE
              </Text>
              <View style={styles.grid2}>
                <View style={styles.gridCell}>
                  <FxInput
                    label="Wake interval"
                    mono
                    suffix="min"
                    value={form.wakeIntervalMin}
                    onChangeText={setField('wakeIntervalMin')}
                    state={fxState(validWakeInterval)}
                    hint={wakeHint}
                    keyboardType="numeric"
                    testID="config-field-wake-interval"
                  />
                </View>
                <View style={styles.gridCell}>
                  <FxInput
                    label="Cycle offset"
                    mono
                    suffix="min"
                    value={form.cycleOffsetMin}
                    onChangeText={setField('cycleOffsetMin')}
                    state={fxState(validCycleOffset)}
                    hint={offsetHint}
                    keyboardType="numeric"
                    testID="config-field-cycle-offset"
                  />
                </View>
              </View>
            </View>

            {/* Baseline */}
            <View style={[styles.section, styles.sectionDivider, {borderTopColor: t.line}]}>
              <Text style={[t.monoMedium, styles.sectionLabel, {color: t.ink3}]}>
                BASELINE (LID OPEN)
              </Text>
              <View style={styles.grid2}>
                <View style={styles.gridCell}>
                  <FxInput
                    label="Duration"
                    mono
                    suffix="min"
                    value={form.baselineDurationMin}
                    onChangeText={setField('baselineDurationMin')}
                    state={fxState(validBaselineDuration)}
                    hint={errorHint(validBaselineDuration)}
                    keyboardType="numeric"
                    testID="config-field-baseline-duration"
                  />
                </View>
                <View style={styles.gridCell}>
                  <FxInput
                    label="Sample interval"
                    mono
                    suffix="sec"
                    value={form.baselineIntervalSec}
                    onChangeText={setField('baselineIntervalSec')}
                    state={fxState(validBaselineInterval)}
                    hint={errorHint(validBaselineInterval)}
                    keyboardType="numeric"
                    testID="config-field-baseline-interval"
                  />
                </View>
              </View>
            </View>

            {/* Burst */}
            <View style={[styles.section, styles.sectionDivider, {borderTopColor: t.line}]}>
              <Text style={[t.monoMedium, styles.sectionLabel, {color: t.ink3}]}>
                BURST (LID CLOSED)
              </Text>
              <View style={styles.grid2}>
                <View style={styles.gridCell}>
                  <FxInput
                    label="Duration"
                    mono
                    suffix="min"
                    value={form.burstDurationMin}
                    onChangeText={setField('burstDurationMin')}
                    state={fxState(validBurstDuration)}
                    hint={errorHint(validBurstDuration)}
                    keyboardType="numeric"
                    testID="config-field-burst-duration"
                  />
                </View>
                <View style={styles.gridCell}>
                  <FxInput
                    label="Sample interval"
                    mono
                    suffix="sec"
                    value={form.burstIntervalSec}
                    onChangeText={setField('burstIntervalSec')}
                    state={fxState(validBurstInterval)}
                    hint={errorHint(validBurstInterval)}
                    keyboardType="numeric"
                    testID="config-field-burst-interval"
                  />
                </View>
              </View>
            </View>
          </FxCard>

          {scheduleNote && !changed && (
            <Text
              testID="config-schedule-note"
              style={[styles.scheduleNote, {color: t.ink3}]}>
              {SCHEDULE_NOTE}
            </Text>
          )}

          {/* Schedule preview */}
          <FxSectionLabel>Preview</FxSectionLabel>
          <FxCard>
            <ScheduleBar form={form} />
            <Text
              style={[
                t.monoMedium,
                styles.previewSummary,
                {color: t.ink3},
              ]}>
              Baseline {baselineDurationNum || 0}m @ {form.baselineIntervalSec || 0}s
              {'  ·  '}
              Burst {burstDurationNum || 0}m @ {form.burstIntervalSec || 0}s
              {'  ·  '}
              Wake every {wakeIntervalNum || 0}m
              {'  ·  '}
              {baselineSamples} baseline / {burstSamples} burst samples
            </Text>
          </FxCard>

          {durationValidation !== null && !durationValidation.valid ? (
            <Text
              testID="duration-error"
              style={[t.uiMedium, styles.durationError, {color: t.red}]}>
              {durationValidation.error}
            </Text>
          ) : null}

          <View style={styles.actionRow}>
            <FxButton
              variant="ghost"
              full
              testID="cancel-button"
              onPress={() => navigation.goBack()}>
              Cancel
            </FxButton>
            <FxButton
              variant="primary"
              full
              testID="save-button"
              disabled={!saveEnabled}
              onPress={handleSave}>
              {saving ? 'Saving...' : 'Save'}
            </FxButton>
          </View>
        </KeyboardAwareScrollView>
      )}

      <KeyboardToolbar />

      <PasskeyChangeDialog
        visible={passkeyDialogVisible}
        onDismiss={() => setPasskeyDialogVisible(false)}
        onSubmit={handlePasskeySubmit}
      />
    </View>
  );
}

// --- Schedule preview bar (private helper) ---
function ScheduleBar({form}: {form: FormState}) {
  const t = useTheme();
  const baseMin = parseFloat(form.baselineDurationMin) || 0;
  const burstMin = parseFloat(form.burstDurationMin) || 0;
  const wakeMin = Math.max(parseFloat(form.wakeIntervalMin) || 1, baseMin + burstMin + 1);
  const sleepMin = Math.max(0, wakeMin - baseMin - burstMin);
  const sum = baseMin + burstMin + sleepMin || 1;

  const baseColor = blend(t.green, t.bgSunk, 0.22);
  const burstColor = blend(t.brand500, t.bgSunk, 0.20);
  const sleepColor = t.bgSunk;

  const segStyle = (flex: number, bg: string) => ({
    flex,
    height: 34,
    backgroundColor: bg,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
    overflow: 'hidden' as const,
  });

  return (
    <View
      testID="schedule-bar"
      style={[
        styles.scheduleBar,
        {borderColor: t.line, borderRadius: t.radii.sm},
      ]}>
      <View style={segStyle(baseMin / sum, baseColor)}>
        <Text style={[t.monoSemiBold, styles.scheduleLabel, {color: t.ink}]}>
          BASE
        </Text>
      </View>
      <View style={segStyle(burstMin / sum, burstColor)}>
        <Text style={[t.monoSemiBold, styles.scheduleLabel, {color: t.ink}]}>
          BURST
        </Text>
      </View>
      <View style={segStyle(sleepMin / sum, sleepColor)}>
        <Text style={[t.monoSemiBold, styles.scheduleLabel, {color: t.ink}]}>
          SLEEP
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {flex: 1},
  loadingContainer: {flex: 1, justifyContent: 'center', alignItems: 'center', gap: 12},
  loadingText: {fontSize: 14},
  failedContainer: {padding: 16},
  scroll: {flex: 1},
  scrollContent: {padding: 16, paddingBottom: 140},
  section: {paddingHorizontal: 14, paddingVertical: 14},
  sectionDivider: {borderTopWidth: 1},
  sectionLabel: {fontSize: 11, letterSpacing: 0.9, marginBottom: 10},
  fieldGap: {height: 10},
  grid2: {flexDirection: 'row', gap: 10},
  gridCell: {flex: 1, minWidth: 0},
  passkeyRow: {flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between'},
  passkeyLabel: {fontSize: 14},
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: 14,
  },
  toggleDivider: {borderTopWidth: 1, marginTop: 4},
  toggleLabelGroup: {flex: 1, marginRight: 12},
  toggleLabel: {fontSize: 14},
  toggleSubLabel: {fontSize: 11, marginTop: 2},
  previewSummary: {fontSize: 11, marginTop: 12, lineHeight: 16},
  scheduleNote: {marginTop: 8, marginHorizontal: 16, fontSize: 12, lineHeight: 16},
  durationError: {fontSize: 13, marginTop: 12},
  actionRow: {flexDirection: 'row', gap: 8, marginTop: 16},
  scheduleBar: {flexDirection: 'row', borderWidth: 1, overflow: 'hidden'},
  scheduleLabel: {fontSize: 10, letterSpacing: 0.5},
});
