import React, {useCallback, useEffect, useRef, useState} from 'react';
import {
  ScrollView,
  View,
  Text,
  StyleSheet,
  Alert,
  useWindowDimensions,
} from 'react-native';
import {NativeStackScreenProps} from '@react-navigation/native-stack';
import {RootStackParamList} from '../navigation/AppNavigator';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {Square} from 'lucide-react-native';

import {LiveSample, Sample, FluxResult, TransferState, decodeStatusFlags} from '../models/types';
import {getBLE} from '../ble/instance';
import {computeFluxResult} from '../data/fluxCalc';
import {getDevice} from '../data/database';
import {geometryForCycles, getOpenDeployment} from '../data/deployments';
import {DataTransferManager} from '../ble/DataTransferManager';
import {holdSession} from '../ble/SessionLifecycle';
import * as db from '../data/database';
import {sleep} from '../util/sleep';

import {SampleChart} from '../components/SampleChart';
import {
  FxScreenHeader,
  FxCard,
  FxButton,
  FxStat,
  FxBotAvatar,
} from '../components/ui';
import {useTheme} from '../theme';

type Props = NativeStackScreenProps<RootStackParamList, 'TestCycle'>;

type TestState = 'idle' | 'running' | 'complete' | 'error';
type DownloadState = 'idle' | 'downloading' | 'complete' | 'error';

// Completion watchdog: the compressed test cycle the device runs is the plan
// shown in PREVIEW_ROWS — 6 baseline samples (~60 s) + 10 burst samples
// (~60 s) plus two lid actions (~15 s each incl. hall-verified retries).
// If the exact final burst notification is dropped, the screen would
// otherwise wait on it forever: expected duration + 30 s margin.
const TEST_CYCLE_EXPECTED_MS = (60 + 60 + 2 * 15) * 1000;
const TEST_CYCLE_WATCHDOG_MS = TEST_CYCLE_EXPECTED_MS + 30_000;

function fluxTone(r2: number | null | undefined): 'green' | 'amber' | 'grey' {
  if (r2 == null || isNaN(r2)) return 'grey';
  return r2 >= 0.98 ? 'green' : 'amber';
}

const PREVIEW_ROWS: ReadonlyArray<readonly [string, string]> = [
  ['Baseline', '6 samples · ~1 min'],
  ['Lid action', 'Close → seal'],
  ['Burst', '10 samples · ~1 min'],
  ['Lid action', 'Open → rest'],
];

export function TestCycleScreen({route, navigation}: Props) {
  const insets = useSafeAreaInsets();
  const t = useTheme();
  const {height: screenHeight} = useWindowDimensions();
  const {mac} = route.params;
  const ble = getBLE();

  const [testState, setTestState] = useState<TestState>('idle');
  const [samples, setSamples] = useState<LiveSample[]>([]);
  const [fluxResult, setFluxResult] = useState<FluxResult | null>(null);
  const [_chamberGeometry, setChamberGeometry] = useState<{
    volumeMl: number;
    areaCm2: number;
  }>({volumeMl: 0, areaCm2: 0});
  const [downloadState, setDownloadState] = useState<DownloadState>('idle');
  const [downloadedCycleNumber, setDownloadedCycleNumber] = useState<number | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [deviceLabel, setDeviceLabel] = useState<string>('');
  const [cycleStatusFlags, setCycleStatusFlags] = useState<number>(0);
  // Set when the test cycle could not be started; replaces the default
  // "no completion arrived" text in the error pane.
  const [startError, setStartError] = useState<string | null>(null);

  const samplesRef = useRef<LiveSample[]>([]);
  const watchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortedRef = useRef(false);
  const managerRef = useRef<DataTransferManager | null>(null);

  useEffect(() => {
    (async () => {
      const dev = await getDevice(mac);
      setDeviceLabel(dev?.device_id ?? mac);
    })();
  }, [mac]);

  // Keep the BLE session up while the test cycle runs and while its result
  // is saved and downloaded, so a background disconnect cannot cut it short.
  // The hold ends on complete, error, stop, or unmount.
  const holdingSession = testState === 'running' || downloadState === 'downloading';
  useEffect(() => (holdingSession ? holdSession() : undefined), [holdingSession]);

  const clearWatchdog = useCallback(() => {
    if (watchdogRef.current) {
      clearTimeout(watchdogRef.current);
      watchdogRef.current = null;
    }
  }, []);

  // Leaving the screen must stop everything it started: the live-sample
  // subscription, the completion watchdog, the post-cycle poll loop, and
  // any background download it spawned.
  useEffect(() => {
    return () => {
      abortedRef.current = true;
      if (watchdogRef.current) {
        clearTimeout(watchdogRef.current);
        watchdogRef.current = null;
      }
      ble.unsubscribeLiveSample(mac);
      managerRef.current?.cancel();
      managerRef.current = null;
    };
    // ble is a module singleton — depending on it would re-run the effect
    // (and tear the test down) every render when a test mock returns a
    // fresh object per getBLE() call.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mac]);

  // The live flux uses the open deployment's geometry (0 = not set, flux blank).
  const loadGeometry = useCallback(async () => {
    const d = await getOpenDeployment(mac);
    return {volumeMl: d?.volumeMl ?? 0, areaCm2: d?.areaCm2 ?? 0};
  }, [mac]);

  const handleStart = useCallback(async () => {
    Alert.alert(
      'Start Test Cycle',
      'This will trigger a short test cycle on the device. Continue?',
      [
        {text: 'Cancel', style: 'cancel'},
        {
          text: 'Start',
          onPress: async () => {
            try {
              // Cycle count before the trigger: the test cycle is only ours
              // once the device count rises above this.
              const countBeforeTrigger = await ble.readCycleCount(mac);
              if (countBeforeTrigger === null) {
                throw new Error(
                  'Could not read the cycle count from the device. Reconnect and try again.',
                );
              }
              const geom = await loadGeometry();
              setChamberGeometry(geom);
              setSamples([]);
              setFluxResult(null);
              samplesRef.current = [];
              setDownloadState('idle');
              setDownloadedCycleNumber(null);
              setDownloadError(null);
              setCycleStatusFlags(0);
              setStartError(null);
              setTestState('running');
              abortedRef.current = false;

              // If the final notification never arrives, fail loudly instead
              // of waiting forever.
              clearWatchdog();
              watchdogRef.current = setTimeout(() => {
                watchdogRef.current = null;
                ble.unsubscribeLiveSample(mac);
                setTestState('error');
              }, TEST_CYCLE_WATCHDOG_MS);

              await ble.subscribeLiveSample(mac, (sample: LiveSample) => {
                samplesRef.current = [...samplesRef.current, sample];
                setSamples([...samplesRef.current]);

                if (sample.phase === 'burst') {
                  const burstSamples: Sample[] = samplesRef.current
                    .filter(s => s.phase === 'burst')
                    .map(s => ({
                      timestamp: s.timestamp,
                      co2Ppm: s.co2Ppm,
                      tempC: s.tempC,
                      humidityPct: s.humidityPct,
                      pressureHpa: s.pressureHpa,
                      flags: s.flags,
                      isValid: s.flags === 0,
                      isBleGap: (s.flags & 0x08) !== 0,
                    }));
                  if (burstSamples.length >= 2) {
                    setFluxResult(
                      computeFluxResult(burstSamples, geom.volumeMl, geom.areaCm2),
                    );
                  }
                }

                if (
                  sample.phase === 'burst' &&
                  sample.sampleIndex === sample.sampleTotal - 1
                ) {
                  clearWatchdog();
                  ble.unsubscribeLiveSample(mac);
                  setTestState('complete');
                  setDownloadState('downloading');
                  (async () => {
                    try {
                      // Poll cycle count until firmware finishes saving (SAVE state → SD write).
                      // First read now, then up to 10 × 2s = 20s. Only a count above the
                      // pre-trigger value is the test cycle; anything else would download
                      // the previous real cycle.
                      let cycleNum: number | null = null;
                      for (let attempt = 0; attempt <= 10; attempt++) {
                        if (attempt > 0) {
                          await sleep(2000);
                          // The loop parks on the sleep — check for an unmount
                          // abort as soon as it wakes, before touching BLE again.
                          if (abortedRef.current) return;
                        }
                        // A failed poll read (null) just means "try again".
                        const polled = await ble.readCycleCount(mac);
                        if (polled !== null && polled > countBeforeTrigger) {
                          cycleNum = polled;
                          break;
                        }
                      }
                      if (abortedRef.current) return;
                      if (cycleNum === null) {
                        throw new Error(
                          'The device did not save the test cycle within 20 s, so nothing was downloaded. It may still appear later on the Download screen.',
                        );
                      }
                      const savedCycleNum = cycleNum;
                      setDownloadedCycleNumber(savedCycleNum);
                      const mgr = new DataTransferManager(
                        ble,
                        db,
                        mac,
                        (state: TransferState) => {
                          if (state.status === 'complete') {
                            setDownloadState('complete');
                            // start() resolves at request-write, not completion —
                            // the cycle row only exists once the transfer finishes.
                            const file = mgr.getFile();
                            (file ? db.getCycleInFile(file, savedCycleNum) : Promise.resolve(null))
                              .then((cycle: any) => {
                                if (cycle) {
                                  setCycleStatusFlags(cycle.status_flags ?? 0);
                                }
                              })
                              .catch(() => {});
                          } else if (state.status === 'error') {
                            setDownloadState('error');
                            setDownloadError(state.errorMessage ?? 'Download failed');
                          }
                        },
                        geometryForCycles,
                        {skipLastCollected: true},
                      );
                      managerRef.current = mgr;
                      await mgr.start(savedCycleNum, savedCycleNum);
                    } catch (e) {
                      setDownloadState('error');
                      setDownloadError(e instanceof Error ? e.message : String(e));
                    }
                  })();
                }
              });

              await ble.triggerTestCycle(mac);
            } catch (e) {
              console.error('Test cycle start failed:', e);
              clearWatchdog();
              ble.unsubscribeLiveSample(mac).catch(() => {});
              setStartError(e instanceof Error ? e.message : String(e));
              setTestState('error');
            }
          },
        },
      ],
    );
  }, [ble, mac, loadGeometry, clearWatchdog]);

  const handleStop = useCallback(async () => {
    clearWatchdog();
    await ble.unsubscribeLiveSample(mac);
    setTestState('idle');
    setSamples([]);
    setFluxResult(null);
    samplesRef.current = [];
  }, [ble, mac, clearWatchdog]);

  const handleRunAgain = useCallback(() => {
    setTestState('idle');
    setSamples([]);
    setFluxResult(null);
    samplesRef.current = [];
    setDownloadState('idle');
    setDownloadedCycleNumber(null);
    setDownloadError(null);
    setCycleStatusFlags(0);
  }, []);

  const co2Data = samples.map(s => ({
    timestamp: s.timestamp,
    value: s.co2Ppm,
    phase: s.phase,
  }));

  const baselineSamples = samples.filter(s => s.phase === 'baseline');
  const burstSamples = samples.filter(s => s.phase === 'burst');

  const phaseBreakTimestamp =
    baselineSamples.length > 0 && burstSamples.length > 0
      ? baselineSamples[baselineSamples.length - 1].timestamp
      : undefined;

  // Draw the actual least-squares fit. computeFluxResult already trust-filters
  // the burst samples, so slope/intercept come from the same fit the flux math
  // used — the overlay no longer anchors on burstSamples[0], which may be a
  // flagged sample (e.g. co2=0 during warmup) that dragged the line through
  // garbage. Intercept is in raw epoch-second coordinates (see FluxResult).
  const regressionLine =
    fluxResult && !isNaN(fluxResult.slopePpmSec) && !isNaN(fluxResult.intercept)
      ? {slope: fluxResult.slopePpmSec, intercept: fluxResult.intercept}
      : undefined;

  const currentSample = samples.length > 0 ? samples[samples.length - 1] : null;

  const baseAvg =
    baselineSamples.length > 0
      ? baselineSamples.reduce((a, b) => a + b.co2Ppm, 0) / baselineSamples.length
      : null;

  const lastCo2 = currentSample?.co2Ppm ?? null;
  const phaseUpper = currentSample
    ? currentSample.phase === 'baseline'
      ? 'BASELINE'
      : 'BURST'
    : 'STARTING';
  const sampleProgress = currentSample
    ? `Sample ${currentSample.sampleIndex + 1} of ${currentSample.sampleTotal}`
    : 'Preparing...';

  // Chart heights: running pane gets the bigger slice; complete pane shares space with stats + buttons.
  const headerSpace = 64 + 96; // FxScreenHeader + phase header
  const footerSpace = insets.bottom + 24;
  const availableHeight = screenHeight - insets.top - headerSpace - footerSpace;
  const runningChartHeight = Math.max(180, Math.round(availableHeight * 0.55));
  const completeChartHeight = Math.max(160, Math.round(availableHeight * 0.45));

  const subtitle = deviceLabel || mac;

  return (
    <View style={[styles.container, {backgroundColor: t.bg, paddingTop: insets.top}]}>
      <FxScreenHeader
        title="Test cycle"
        subtitle={subtitle}
        onBack={() => navigation.goBack()}
      />

      {testState === 'idle' && (
        <ScrollView contentContainerStyle={styles.paneContent}>
          <View style={styles.heroRow}>
            <FxBotAvatar size={64} pose="idle" />
            <View style={styles.heroText}>
              <Text style={[t.uiSemiBold, styles.heroTitle, {color: t.ink}]}>
                Run a compressed cycle
              </Text>
              <Text style={[t.uiMedium, styles.heroDesc, {color: t.ink3}]}>
                Confirms lid action, sensors, and burst response. Streams live to phone, marked as test cycle on device.
              </Text>
            </View>
          </View>

          <FxCard padding={12}>
            {PREVIEW_ROWS.map(([k, v], i) => (
              <View
                key={k + i}
                style={[
                  i < PREVIEW_ROWS.length - 1 ? styles.previewRowMid : styles.previewRowLast,
                  i < PREVIEW_ROWS.length - 1 && {borderBottomColor: t.line},
                ]}>
                <Text style={[t.uiMedium, styles.previewKey, {color: t.ink2}]}>{k}</Text>
                <Text style={[t.monoMedium, styles.previewVal, {color: t.ink3}]}>{v}</Text>
              </View>
            ))}
          </FxCard>

          <View style={styles.startWrap}>
            <FxButton
              variant="primary"
              size="lg"
              full
              onPress={handleStart}
              testID="start-test-cycle-button">
              Start test cycle
            </FxButton>
          </View>
        </ScrollView>
      )}

      {testState === 'running' && (
        <View style={styles.runningPane}>
          <View style={styles.phaseHeader}>
            <FxBotAvatar size={56} pose="sniff" />
            <View style={styles.phaseLabels}>
              <Text style={[t.uiSemiBold, styles.phaseUpper, {color: t.ink}]}>
                {phaseUpper}
              </Text>
              <Text style={[t.monoMedium, styles.phaseProgress, {color: t.ink3}]}>
                {sampleProgress}
              </Text>
            </View>
            <View style={styles.phaseValue}>
              <Text style={[t.monoSemiBold, styles.phaseCo2, {color: t.brand500}]}>
                {lastCo2 != null ? Math.round(lastCo2) : '—'}
              </Text>
              <Text style={[t.monoMedium, styles.phaseUnit, {color: t.ink3}]}>
                {' ppm'}
              </Text>
            </View>
          </View>

          <SampleChart
            data={co2Data}
            label="CO₂ (ppm)"
            height={runningChartHeight}
            phaseBreakTimestamp={phaseBreakTimestamp}
            regressionLine={regressionLine}
            live
          />

          <View style={styles.statRow}>
            <View style={styles.statCell}>
              <FxStat
                label="Baseline avg"
                value={baseAvg != null ? baseAvg.toFixed(0) : '—'}
                unit="ppm"
                testID="baseline-avg-stat"
              />
            </View>
            <View style={styles.statCell}>
              <FxStat
                label="Burst slope"
                value={
                  fluxResult && !isNaN(fluxResult.slope)
                    ? fluxResult.slope.toFixed(1)
                    : '—'
                }
                unit="ppm·min⁻¹"
                tone={
                  fluxResult && isFinite(fluxResult.slope) ? 'green' : 'default'
                }
                testID="burst-slope-stat"
              />
            </View>
          </View>

          <View style={styles.abortWrap}>
            <FxButton
              variant="ghost"
              full
              icon={<Square size={14} color={t.ink2} />}
              onPress={handleStop}
              testID="abort-button">
              Abort
            </FxButton>
          </View>
        </View>
      )}

      {testState === 'error' && (
        <ScrollView contentContainerStyle={styles.paneContent}>
          <View style={styles.heroRow}>
            <FxBotAvatar size={64} pose="idle" />
            <View style={styles.heroText}>
              <Text style={[t.uiSemiBold, styles.heroTitle, {color: t.ink}]}>
                Test cycle didn't complete
              </Text>
              <Text style={[t.uiMedium, styles.heroDesc, {color: t.ink3}]}>
                {startError ??
                  'No completion arrived from the device — check the device. If the cycle did finish, its data is still on the SD card and can be downloaded from the Download screen.'}
              </Text>
            </View>
          </View>

          <View style={styles.finishRow}>
            <View style={styles.finishCell}>
              <FxButton
                variant="ghost"
                full
                onPress={handleRunAgain}
                testID="run-again-button">
                Run again
              </FxButton>
            </View>
            <View style={styles.finishCell}>
              <FxButton
                variant="primary"
                full
                onPress={() => navigation.goBack()}
                testID="done-button">
                Done
              </FxButton>
            </View>
          </View>
        </ScrollView>
      )}

      {testState === 'complete' && (
        <ScrollView contentContainerStyle={styles.paneContent}>
          <View style={styles.heroRow}>
            <FxBotAvatar size={64} pose="sniff" />
            <View style={styles.heroText}>
              <Text style={[t.uiSemiBold, styles.heroTitle, {color: t.ink}]}>
                Test cycle complete
              </Text>
              <Text style={[t.monoMedium, styles.heroDesc, {color: t.ink3}]}>
                {samples.length} samples · {cycleStatusFlags === 0 ? 'all valid' : decodeStatusFlags(cycleStatusFlags).join(', ')}
              </Text>
            </View>
          </View>

          <SampleChart
            data={co2Data}
            label="CO₂ (ppm)"
            height={completeChartHeight}
            phaseBreakTimestamp={phaseBreakTimestamp}
            regressionLine={regressionLine}
          />

          <View style={styles.heroStatRow}>
            <View style={styles.heroStatCell}>
              <FxStat
                label="Flux"
                value={
                  fluxResult?.flux != null ? fluxResult.flux.toFixed(2) : '—'
                }
                unit="µmol·m⁻²·s⁻¹"
                tone={fluxTone(fluxResult?.r2 ?? null)}
              />
            </View>
            <View style={styles.heroStatCell}>
              <FxStat
                label="Slope"
                value={
                  fluxResult && !isNaN(fluxResult.slope)
                    ? fluxResult.slope.toFixed(1)
                    : '—'
                }
                unit="ppm·min⁻¹"
                tone={fluxTone(fluxResult?.r2 ?? null)}
              />
            </View>
            <View style={styles.heroStatCell}>
              <FxStat
                label="R²"
                value={
                  fluxResult && !isNaN(fluxResult.r2)
                    ? fluxResult.r2.toFixed(2)
                    : '—'
                }
                tone={fluxTone(fluxResult?.r2 ?? null)}
              />
            </View>
          </View>

          {downloadState === 'downloading' && (
            <FxCard>
              <Text style={[t.uiMedium, styles.downloadText, {color: t.ink3}]}>
                Saving cycle data...
              </Text>
              <Text style={[t.monoMedium, styles.downloadFootnote, {color: t.ink4}]}>
                Up to 20s
              </Text>
            </FxCard>
          )}
          {downloadState === 'complete' && downloadedCycleNumber !== null && (
            <View style={styles.viewCycleWrap}>
              <FxButton
                variant="primary"
                full
                onPress={() =>
                  navigation.navigate('CycleChart', {
                    mac,
                    cycleNumber: downloadedCycleNumber,
                  })
                }
                testID="view-cycle-button">
                {`View cycle ${downloadedCycleNumber}`}
              </FxButton>
            </View>
          )}
          {downloadState === 'error' && (
            <FxCard>
              <Text style={[t.uiMedium, styles.errorText, {color: t.red}]}>
                {downloadError}
              </Text>
              <Text style={[t.monoMedium, styles.errorFootnote, {color: t.ink3}]}>
                Download this cycle's data from the Download screen to save it permanently.
              </Text>
            </FxCard>
          )}

          <View style={styles.finishRow}>
            <View style={styles.finishCell}>
              <FxButton
                variant="ghost"
                full
                onPress={handleRunAgain}
                testID="run-again-button">
                Run again
              </FxButton>
            </View>
            <View style={styles.finishCell}>
              <FxButton
                variant="primary"
                full
                onPress={() => navigation.goBack()}
                testID="done-button">
                Done
              </FxButton>
            </View>
          </View>
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {flex: 1},
  paneContent: {paddingHorizontal: 16, paddingTop: 12, paddingBottom: 32},
  runningPane: {flex: 1, paddingTop: 12},
  heroRow: {flexDirection: 'row', alignItems: 'center', gap: 14, marginBottom: 14},
  heroText: {flex: 1},
  heroTitle: {fontSize: 17, letterSpacing: -0.2},
  heroDesc: {fontSize: 12, marginTop: 4, lineHeight: 18},
  previewRowMid: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  previewRowLast: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 8,
  },
  previewKey: {fontSize: 13},
  previewVal: {fontSize: 12},
  startWrap: {marginTop: 16},
  phaseHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    paddingHorizontal: 16,
    paddingBottom: 12,
  },
  phaseLabels: {flex: 1},
  phaseUpper: {fontSize: 14, letterSpacing: 1.2, textTransform: 'uppercase'},
  phaseProgress: {fontSize: 12, marginTop: 4},
  phaseValue: {flexDirection: 'row', alignItems: 'baseline'},
  phaseCo2: {fontSize: 22},
  phaseUnit: {fontSize: 11},
  statRow: {
    flexDirection: 'row',
    paddingHorizontal: 16,
    paddingTop: 12,
    gap: 8,
  },
  statCell: {flex: 1},
  abortWrap: {paddingHorizontal: 16, paddingTop: 16},
  heroStatRow: {
    flexDirection: 'row',
    paddingTop: 12,
    gap: 8,
  },
  heroStatCell: {flex: 1},
  downloadText: {fontSize: 13},
  downloadFootnote: {fontSize: 11, marginTop: 4},
  errorText: {fontSize: 13},
  errorFootnote: {fontSize: 11, marginTop: 6, lineHeight: 16},
  viewCycleWrap: {marginTop: 12},
  finishRow: {flexDirection: 'row', gap: 8, marginTop: 16},
  finishCell: {flex: 1},
});
