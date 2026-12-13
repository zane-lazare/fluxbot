import React, {useCallback, useEffect, useRef, useState} from 'react';
import {
  Animated,
  type DimensionValue,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';
import Slider from '@react-native-community/slider';
import {NativeStackScreenProps} from '@react-navigation/native-stack';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {RootStackParamList} from '../navigation/AppNavigator';
import {getBLE} from '../ble/instance';
import {isCardSaveFailedError} from '../ble/FluxbotBLE';
import {isCardSwapReloadError} from '../data/cycleRestart';
import {
  FxScreenHeader,
  FxCard,
  FxSectionLabel,
} from '../components/ui';
import {ReadFailedNotice} from '../components/ReadFailedNotice';
import {snapServoMoveDuration} from '../models/configValidation';
import {useTheme, blend} from '../theme';

type Props = NativeStackScreenProps<RootStackParamList, 'ServoCalibration'>;

const MIN_US = 500;
const MAX_US = 2500;
const STEP = 10;

// Saves, rest and speed are config writes: firmware 0.20.0+ fails them with
// ATT 0x0E when the SD card save fails and keeps the old value.
function failText(e: unknown): string {
  if (isCardSwapReloadError(e)) return 'the SD card was changed; reconnect in a minute';
  return isCardSaveFailedError(e) ? 'save failed on the card' : 'write failed';
}

function markerPercent(us: number): DimensionValue {
  return `${((us - MIN_US) / (MAX_US - MIN_US)) * 100}%`;
}

export function ServoCalibrationScreen({navigation, route}: Props) {
  const insets = useSafeAreaInsets();
  const t = useTheme();
  const {mac} = route.params;
  const ble = getBLE();

  const [position, setPosition] = useState(1500);
  const [hold, setHold] = useState(false);
  const holdRef = useRef(false);
  // Last values the device actually acknowledged (via a successful read or
  // write) — what the optimistic UI reverts to when a write fails. null
  // means never acknowledged: a failed write then keeps the UI value rather
  // than "reverting" to a fabricated default.
  const committedPositionRef = useRef<number | null>(null);
  const committedDurationRef = useRef<number | null>(null);
  const committedHoldRef = useRef(false);
  // Position writes not yet answered. The firmware saves its own cached
  // position, so a save while one is in flight could store the old one.
  const positionWritesInFlight = useRef(0);
  const [savedOpen, setSavedOpen] = useState(0);
  const [savedClosed, setSavedClosed] = useState(0);
  const [savedRest, setSavedRest] = useState(0);
  const [toast, setToast] = useState<{message: string; tone: 'success' | 'error'} | null>(null);
  const toastOpacity = useRef(new Animated.Value(0)).current;
  const [lidClosed, setLidClosed] = useState<boolean | null>(null);
  const [restEnabled, setRestEnabled] = useState(true);
  const [moveDuration, setMoveDuration] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  // Bumped by Retry to re-run the initial read effect.
  const [loadAttempt, setLoadAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoadFailed(false);

    Promise.all([
      ble.readServoPosition(mac),
      ble.readServoHold(mac),
      ble.readServoOpenUs(mac),
      ble.readServoClosedUs(mac),
      ble.readServoRestUs(mac),
    ]).then(async ([pos, h, openUs, closedUs, restUs]) => {
      if (cancelled) return;
      // Safe reads resolve null on failure. Leave the screen defaults in
      // place for failed reads: 0 already renders as "—" / disabled for the
      // saved positions, and the slider keeps its neutral midpoint.
      if (pos !== null) {
        setPosition(pos);
        committedPositionRef.current = pos;
      }
      if (h !== null) {
        setHold(h);
        holdRef.current = h;
        committedHoldRef.current = h;
      }
      if (openUs !== null) setSavedOpen(openUs);
      if (closedUs !== null) setSavedClosed(closedUs);
      if (restUs !== null) setSavedRest(restUs);
      const restEn = await ble.readServoRestEnabled(mac);
      if (cancelled) return;
      if (restEn !== null) setRestEnabled(restEn);
      const moveDur = await ble.readServoMoveDuration(mac);
      if (cancelled) return;
      if (moveDur !== null) {
        setMoveDuration(moveDur);
        committedDurationRef.current = moveDur;
      }
    }).catch(() => {
      // A rejected read (as opposed to a safe-read null) means the device
      // state is unknown — show a failed state instead of defaults that
      // look like real calibration values.
      if (!cancelled) setLoadFailed(true);
    });

    return () => {
      cancelled = true;
      // Unmount safety contract (servo risk row, batch review 2026-05-07):
      // release the hold flag regardless of in-flight Promise state.
      // holdRef.current reflects the latest committed hold value;
      // if a slider drag wrote hold=true and unmount fires before the
      // user toggled it back, this releases it. Do not await — cleanup
      // functions cannot be async. writeServoHold returns a Promise we
      // intentionally do not chain off.
      if (holdRef.current) {
        ble.writeServoHold(mac, false).catch(() => {
          // Swallow — the device may already be disconnected.
        });
      }
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadAttempt]);

  useEffect(() => {
    ble.readLidState(mac).then((v) => {
      if (v !== null) setLidClosed(v);
    }).catch(() => {});
    ble.subscribeLidState(mac, setLidClosed).catch((e) => {
      console.warn('LidState subscribe failed (older firmware?):', e);
    });
    return () => {
      ble.unsubscribeLidState(mac).catch(() => {});
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const showToast = useCallback((message: string, tone: 'success' | 'error' = 'success') => {
    setToast({message, tone});
    toastOpacity.setValue(1);
    Animated.timing(toastOpacity, {
      toValue: 0,
      duration: 300,
      delay: 1700,
      useNativeDriver: true,
    }).start(({finished}) => {
      // A newer toast interrupts this fade (finished=false) — it must not
      // clear the message the newer toast just set.
      if (finished) setToast(null);
    });
  }, [toastOpacity]);

  const handleSliderChange = useCallback((value: number) => {
    setPosition(value);
  }, []);

  const handleSliderComplete = useCallback(
    async (value: number) => {
      setPosition(value);
      positionWritesInFlight.current++;
      try {
        await ble.writeServoPosition(mac, value);
        committedPositionRef.current = value;
      } catch {
        const committed = committedPositionRef.current;
        if (committed !== null) {
          setPosition(committed);
          showToast("Couldn't move servo — position write failed", 'error');
        } else {
          // No acknowledged position to revert to — keep the UI value.
          showToast(
            "Couldn't move servo — position write failed (device position unknown)",
            'error',
          );
        }
      } finally {
        positionWritesInFlight.current--;
      }
    },
    [ble, mac, showToast],
  );

  const handleHoldToggle = useCallback(
    async (value: boolean) => {
      setHold(value);
      holdRef.current = value;
      try {
        await ble.writeServoHold(mac, value);
        committedHoldRef.current = value;
      } catch {
        setHold(committedHoldRef.current);
        holdRef.current = committedHoldRef.current;
        showToast("Couldn't change hold — write failed", 'error');
      }
    },
    [ble, mac, showToast],
  );

  const goToPosition = useCallback(async (us: number) => {
    const prevHold = holdRef.current;
    if (!prevHold) {
      setHold(true);
      holdRef.current = true;
    }
    setPosition(us);
    positionWritesInFlight.current++;
    try {
      if (!prevHold) {
        await ble.writeServoHold(mac, true);
        committedHoldRef.current = true;
      }
      await ble.writeServoPosition(mac, us);
      committedPositionRef.current = us;
    } catch {
      // Revert hold to the value the device acknowledged. If the hold write
      // succeeded but the position write failed, hold is ENGAGED on the
      // device — the UI must keep showing it so the unmount cleanup (which
      // keys off holdRef) still releases it.
      setHold(committedHoldRef.current);
      holdRef.current = committedHoldRef.current;
      const committedPos = committedPositionRef.current;
      if (committedPos !== null) setPosition(committedPos);
      showToast("Couldn't move servo — write failed", 'error');
    } finally {
      positionWritesInFlight.current--;
    }
  }, [ble, mac, showToast]);

  // Save the device's current position as Open, Closed or Rest. The
  // firmware stores its own cached position, not a value from the app, so
  // the toast and the button show the saved value read back from the device.
  const savePosition = useCallback(
    async (kind: 'Open' | 'Closed' | 'Rest') => {
      if (positionWritesInFlight.current > 0) {
        showToast(`Not saved — wait for the servo to finish moving, then save ${kind}`, 'error');
        return;
      }
      const shown = committedPositionRef.current;
      if (shown === null) {
        showToast(
          `Not saved — the device has not confirmed a position yet; move the servo first`,
          'error',
        );
        return;
      }
      const save = {Open: ble.saveServoOpen, Closed: ble.saveServoClosed, Rest: ble.saveServoRest}[kind];
      const read = {Open: ble.readServoOpenUs, Closed: ble.readServoClosedUs, Rest: ble.readServoRestUs}[kind];
      const setSaved = {Open: setSavedOpen, Closed: setSavedClosed, Rest: setSavedRest}[kind];
      try {
        await save.call(ble, mac);
      } catch (e) {
        showToast(`Couldn't save ${kind} position — ${failText(e)}`, 'error');
        return;
      }
      let saved: number | null = null;
      try {
        saved = await read.call(ble, mac);
      } catch {}
      if (saved === null) {
        setSaved(shown);
        showToast(`Saved as ${kind}, but the saved value could not be read back`, 'error');
      } else if (saved !== shown) {
        setSaved(saved);
        showToast(`Saved ${saved} µs as ${kind} (the screen showed ${shown} µs)`, 'error');
      } else {
        setSaved(saved);
        showToast(`Saved ${saved} µs as ${kind}`);
      }
    },
    [ble, mac, showToast],
  );
  const handleSaveOpen = useCallback(() => savePosition('Open'), [savePosition]);
  const handleSaveClosed = useCallback(() => savePosition('Closed'), [savePosition]);
  const handleSaveRest = useCallback(() => savePosition('Rest'), [savePosition]);

  const handleRestEnabledToggle = useCallback(async (val: boolean) => {
    setRestEnabled(val);
    try {
      await ble.writeServoRestEnabled(mac, val);
    } catch (e) {
      setRestEnabled(!val);
      showToast(`Couldn't change rest setting — ${failText(e)}`, 'error');
    }
  }, [ble, mac, showToast]);

  const handleMoveDurationComplete = useCallback(async (val: number) => {
    const rounded = snapServoMoveDuration(val);
    setMoveDuration(rounded);
    try {
      await ble.writeServoMoveDuration(mac, rounded);
      committedDurationRef.current = rounded;
    } catch (e) {
      const committed = committedDurationRef.current;
      if (committed !== null) {
        setMoveDuration(committed);
        showToast(`Couldn't set movement speed — ${failText(e)}`, 'error');
      } else {
        // No acknowledged duration to revert to — keep the UI value.
        showToast(
          `Couldn't set movement speed — ${failText(e)} (device speed unknown)`,
          'error',
        );
      }
    }
  }, [ble, mac, showToast]);

  const lidPillStyle =
    lidClosed === null
      ? {borderColor: t.line2, backgroundColor: 'transparent'}
      : lidClosed
        ? {borderColor: t.redAccent, backgroundColor: t.redAccent}
        : {borderColor: t.greenAccent, backgroundColor: 'transparent'};
  const lidPillTextColor =
    lidClosed === null ? t.ink3 : lidClosed ? t.brandFg : t.ink;
  const lidPillText =
    lidClosed === null ? 'Lid: —' : lidClosed ? 'Lid: CLOSED' : 'Lid: OPEN';

  const warningTextColor = t.mode === 'dark' ? t.amberAccent : t.amber;

  if (loadFailed) {
    return (
      <ScrollView
        style={[styles.container, {backgroundColor: t.bg, paddingTop: insets.top}]}
        contentContainerStyle={styles.content}>
        <FxScreenHeader
          title="Servo calibration"
          subtitle={mac}
          onBack={() => navigation.goBack()}
        />
        <View style={styles.cardSpacer} />
        <FxCard>
          <ReadFailedNotice
            onRetry={() => setLoadAttempt(a => a + 1)}
            message="Couldn't read servo state from the device"
            testID="servo-read-failed"
          />
        </FxCard>
      </ScrollView>
    );
  }

  return (
    <ScrollView
      style={[styles.container, {backgroundColor: t.bg, paddingTop: insets.top}]}
      contentContainerStyle={styles.content}>
      <FxScreenHeader
        title="Servo calibration"
        subtitle={mac}
        onBack={() => navigation.goBack()}
      />

      <View style={styles.cardSpacer} />

      <FxCard padding={14}>
        <View style={styles.holdRow}>
          <View style={styles.holdLabelGroup}>
            <Text style={[t.uiSemiBold, styles.holdLabel, {color: t.ink}]}>
              Hold
            </Text>
            <Text style={[t.uiMedium, styles.holdSubLabel, {color: t.ink3}]}>
              Enable to move servo
            </Text>
          </View>
          <Switch
            testID="hold-switch"
            value={hold}
            onValueChange={handleHoldToggle}
            trackColor={{false: t.line2, true: t.amberAccent}}
            thumbColor={hold ? '#FFFFFF' : t.ink3}
          />
        </View>

        {hold && (
          <View
            style={[
              styles.warningBanner,
              {
                backgroundColor: blend(t.amberAccent, t.bgSunk, 0.16),
                borderColor: t.amber,
              },
            ]}>
            <Text style={[t.uiMedium, styles.warningText, {color: warningTextColor}]}>
              Drawing power — release when done
            </Text>
          </View>
        )}
      </FxCard>

      <View style={styles.cardSpacer} />

      <FxCard padding={14}>
        <View style={styles.lidRow}>
          <View
            testID="lid-pill"
            style={[styles.lidPill, lidPillStyle]}>
            <Text style={[t.uiSemiBold, styles.lidPillText, {color: lidPillTextColor}]}>
              {lidPillText}
            </Text>
          </View>
        </View>

        <View style={hold ? styles.controlsActive : styles.controlsDimmed}>
          <Text style={[t.monoSemiBold, styles.positionDisplay, {color: t.ink}]}>
            {`${position} µs`}
          </Text>
          <Text style={[t.uiMedium, styles.helperText, {color: t.ink3}]}>
            {hold ? 'Drag slider to move servo' : 'Enable hold to move servo'}
          </Text>

          <View style={styles.sliderContainer}>
            <View style={styles.sliderLabelRow}>
              <Text style={[t.monoMedium, styles.sliderRange, {color: t.ink3}]}>
                {MIN_US}
              </Text>
              <Text style={[t.monoMedium, styles.sliderRange, {color: t.ink3}]}>
                {MAX_US}
              </Text>
            </View>

            <View style={styles.sliderWrapper}>
              <Slider
                testID="servo-slider"
                style={styles.slider}
                minimumValue={MIN_US}
                maximumValue={MAX_US}
                step={STEP}
                value={position}
                onValueChange={handleSliderChange}
                onSlidingComplete={handleSliderComplete}
                minimumTrackTintColor={t.greenAccent}
                maximumTrackTintColor={t.line2}
                thumbTintColor={t.greenAccent}
                disabled={!hold}
              />

              <View style={styles.markerContainer} pointerEvents="none">
                {savedClosed > 0 && (
                  <View
                    style={[
                      styles.marker,
                      {backgroundColor: t.redAccent, left: markerPercent(savedClosed)},
                    ]}
                  />
                )}
                {savedRest > 0 && (
                  <View
                    style={[
                      styles.marker,
                      {backgroundColor: t.brand500, left: markerPercent(savedRest)},
                    ]}
                  />
                )}
                {savedOpen > 0 && (
                  <View
                    style={[
                      styles.marker,
                      {backgroundColor: t.greenAccent, left: markerPercent(savedOpen)},
                    ]}
                  />
                )}
              </View>

              <View style={styles.markerLabelContainer}>
                {savedClosed > 0 && (
                  <Text
                    style={[
                      t.monoSemiBold,
                      styles.markerLabel,
                      {color: t.redAccent, left: markerPercent(savedClosed)},
                    ]}>
                    C
                  </Text>
                )}
                {savedRest > 0 && (
                  <Text
                    style={[
                      t.monoSemiBold,
                      styles.markerLabel,
                      {color: t.brand500, left: markerPercent(savedRest)},
                    ]}>
                    R
                  </Text>
                )}
                {savedOpen > 0 && (
                  <Text
                    style={[
                      t.monoSemiBold,
                      styles.markerLabel,
                      {color: t.greenAccent, left: markerPercent(savedOpen)},
                    ]}>
                    O
                  </Text>
                )}
              </View>
            </View>
          </View>

          <View style={styles.buttonRow}>
            <PosButton
              testID="btn-open"
              name="Open"
              value={savedOpen}
              color={t.greenAccent}
              fgColor={t.brandFg}
              onPress={() => goToPosition(savedOpen)}
              onLongPress={handleSaveOpen}
              disabled={savedOpen === 0}
              uiSemiBold={t.uiSemiBold}
              monoMedium={t.monoMedium}
              radius={t.radii.sm}
            />
            <PosButton
              testID="btn-rest"
              name="Rest"
              value={savedRest}
              color={t.brand500}
              fgColor={t.brandFg}
              onPress={() => goToPosition(savedRest)}
              onLongPress={handleSaveRest}
              disabled={savedRest === 0 || !restEnabled}
              uiSemiBold={t.uiSemiBold}
              monoMedium={t.monoMedium}
              radius={t.radii.sm}
            />
            <PosButton
              testID="btn-closed"
              name="Closed"
              value={savedClosed}
              color={t.redAccent}
              fgColor={t.brandFg}
              onPress={() => goToPosition(savedClosed)}
              onLongPress={handleSaveClosed}
              disabled={savedClosed === 0}
              uiSemiBold={t.uiSemiBold}
              monoMedium={t.monoMedium}
              radius={t.radii.sm}
            />
          </View>
          <Text style={[t.uiMedium, styles.hintText, {color: t.ink3}]}>
            Tap to go · Hold to save current position · Watch the Lid pill for real position
          </Text>
        </View>
      </FxCard>

      <View style={styles.cardSpacer} />

      <FxSectionLabel>Servo settings</FxSectionLabel>

      <FxCard padding={14}>
        <View style={[styles.settingRow, styles.settingRowTop, {borderBottomColor: t.line}]}>
          <View style={styles.settingLabelGroup}>
            <Text style={[t.uiSemiBold, styles.settingLabel, {color: t.ink}]}>
              Rest position
            </Text>
            <Text style={[t.uiMedium, styles.settingSubLabel, {color: t.ink3}]}>
              Return to rest after open/close
            </Text>
          </View>
          <Switch
            testID="rest-enabled-switch"
            value={restEnabled}
            onValueChange={handleRestEnabledToggle}
            trackColor={{false: t.line2, true: t.greenAccent}}
            thumbColor={restEnabled ? '#FFFFFF' : t.ink3}
          />
        </View>

        <View style={[styles.settingRow, styles.settingRowBottom]}>
          <View style={styles.settingLabelGroup}>
            <Text style={[t.uiSemiBold, styles.settingLabel, {color: t.ink}]}>
              Movement speed
            </Text>
            <Text style={[t.monoMedium, styles.settingSubLabel, {color: t.ink2}]}>
              {moveDuration === 0 ? 'Instant' : `${moveDuration} ms`}
            </Text>
          </View>
        </View>
        <Slider
          testID="move-duration-slider"
          style={styles.settingSlider}
          minimumValue={0}
          maximumValue={5000}
          step={100}
          value={moveDuration}
          onValueChange={v => setMoveDuration(snapServoMoveDuration(v))}
          onSlidingComplete={handleMoveDurationComplete}
          minimumTrackTintColor={t.brand500}
          maximumTrackTintColor={t.line2}
          thumbTintColor={t.brand500}
        />
      </FxCard>

      {toast !== null && (
        <Animated.View
          style={[
            styles.toast,
            {
              opacity: toastOpacity,
              backgroundColor: t.bgRaised,
              borderColor: toast.tone === 'error' ? t.redAccent : t.greenAccent,
              bottom: insets.bottom + 16,
            },
          ]}>
          <Text
            style={[
              t.uiSemiBold,
              styles.toastText,
              {color: toast.tone === 'error' ? t.red : t.green},
            ]}>
            {toast.message}
          </Text>
        </Animated.View>
      )}
    </ScrollView>
  );
}

interface PosButtonProps {
  testID: string;
  name: string;
  value: number;
  color: string;
  fgColor: string;
  onPress: () => void;
  onLongPress: () => void;
  disabled: boolean;
  uiSemiBold: object;
  monoMedium: object;
  radius: number;
}

function PosButton({
  testID,
  name,
  value,
  color,
  fgColor,
  onPress,
  onLongPress,
  disabled,
  uiSemiBold,
  monoMedium,
  radius,
}: PosButtonProps) {
  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      onLongPress={onLongPress}
      delayLongPress={500}
      disabled={disabled}
      style={[
        styles.posButton,
        {backgroundColor: color, borderRadius: radius},
        disabled && styles.posButtonDisabled,
      ]}>
      <Text style={[uiSemiBold, styles.posButtonName, {color: fgColor}]}>
        {name}
      </Text>
      <Text style={[monoMedium, styles.posButtonValue, {color: fgColor}]}>
        {value > 0 ? `${value} µs` : '—'}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  container: {flex: 1},
  content: {paddingHorizontal: 16, paddingBottom: 40},
  cardSpacer: {height: 12},
  holdRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  holdLabelGroup: {flex: 1, marginRight: 12},
  holdLabel: {fontSize: 16},
  holdSubLabel: {fontSize: 12, marginTop: 2},
  warningBanner: {
    borderRadius: 8,
    padding: 10,
    marginTop: 12,
    borderWidth: 1,
  },
  warningText: {fontSize: 14},
  lidRow: {alignItems: 'center', marginBottom: 12},
  lidPill: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1.5,
  },
  lidPillText: {fontSize: 13},
  positionDisplay: {
    fontSize: 36,
    textAlign: 'center',
    letterSpacing: -0.5,
    marginBottom: 2,
  },
  helperText: {fontSize: 12, textAlign: 'center', marginBottom: 10},
  sliderContainer: {marginHorizontal: 4},
  sliderLabelRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 4,
  },
  sliderRange: {fontSize: 10},
  sliderWrapper: {position: 'relative'},
  slider: {width: '100%', height: 40},
  markerContainer: {
    position: 'absolute',
    top: 14,
    left: 0,
    right: 0,
    height: 14,
  },
  marker: {
    position: 'absolute',
    width: 3,
    height: 14,
    borderRadius: 1,
    transform: [{translateX: -1.5}],
  },
  markerLabelContainer: {
    position: 'relative',
    height: 16,
    marginTop: 2,
  },
  markerLabel: {
    position: 'absolute',
    fontSize: 9,
    transform: [{translateX: -4}],
  },
  buttonRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 16,
    marginBottom: 6,
  },
  posButton: {
    flex: 1,
    padding: 10,
    alignItems: 'center',
  },
  posButtonName: {fontSize: 13},
  posButtonValue: {fontSize: 10, marginTop: 1, opacity: 0.85},
  posButtonDisabled: {opacity: 0.35},
  hintText: {fontSize: 10, textAlign: 'center'},
  controlsActive: {opacity: 1},
  controlsDimmed: {opacity: 0.35},
  settingRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  settingRowTop: {borderBottomWidth: 1, paddingBottom: 10},
  settingRowBottom: {paddingTop: 10},
  settingLabelGroup: {flex: 1},
  settingLabel: {fontSize: 15},
  settingSubLabel: {fontSize: 12, marginTop: 2},
  settingSlider: {width: '100%', height: 40, marginTop: 8},
  toast: {
    position: 'absolute',
    left: 16,
    right: 16,
    borderRadius: 8,
    padding: 10,
    borderWidth: 1,
    alignItems: 'center',
  },
  toastText: {fontSize: 13},
});
