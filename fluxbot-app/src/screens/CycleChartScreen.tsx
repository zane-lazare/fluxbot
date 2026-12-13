import React, {useCallback, useEffect, useMemo, useState} from 'react';
import {
  View,
  Text,
  StyleSheet,
  Alert,
  Pressable,
  ScrollView,
  useWindowDimensions,
} from 'react-native';
import Share from 'react-native-share';
import {Buffer} from 'buffer';
import {NativeStackScreenProps} from '@react-navigation/native-stack';
import {RootStackParamList} from '../navigation/AppNavigator';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {format} from 'date-fns';
import {Download} from 'lucide-react-native';

import {
  CycleSummary,
  Sample,
  FluxResult,
  AppSettings,
  DEFAULT_SETTINGS,
  decodeStatusFlags,
} from '../models/types';
import {convertTemp, tempLabel} from '../data/unitConvert';
import {getCyclesFiltered, getSamplesTyped, getDevice, getCalibrationsForDevices} from '../data/database';
import {loadSettings} from '../data/settings';
import {
  linearRegression,
  burstPressureCorrection,
  burstDilution,
} from '../data/fluxCalc';
import {co2TrustFilter, envTrustFilter} from '../data/sampleFilters';
import {buildCycleCsv, cycleLabels} from '../data/csvExport';

import {SampleChart} from '../components/SampleChart';
import {BatteryReadout} from '../components/BatteryReadout';
import {ReadFailedNotice} from '../components/ReadFailedNotice';
import {
  FxScreenHeader,
  FxStat,
  FxChip,
  FxCard,
} from '../components/ui';
import {useTheme} from '../theme';

type Props = NativeStackScreenProps<RootStackParamList, 'CycleChart'>;

function alertTone(label: string): 'red' | 'amber' {
  if (label === 'Lid close failed' || label === 'Lid open failed' || label === 'CO₂ sensor error') {
    return 'red';
  }
  return 'amber';
}

function fluxTone(r2: number | null | undefined): 'green' | 'amber' | 'grey' {
  if (r2 == null || isNaN(r2)) return 'grey';
  return r2 >= 0.98 ? 'green' : 'amber';
}

export function CycleChartScreen({route, navigation}: Props) {
  const insets = useSafeAreaInsets();
  const t = useTheme();
  const {height: screenHeight} = useWindowDimensions();
  const {mac, cycleNumber, cycleId} = route.params;

  const [cycleMeta, setCycleMeta] = useState<CycleSummary | null>(null);
  const [baselineSamples, setBaselineSamples] = useState<Sample[]>([]);
  const [burstSamples, setBurstSamples] = useState<Sample[]>([]);
  const [fluxResult, setFluxResult] = useState<FluxResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [headerHeight, setHeaderHeight] = useState(0);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [deviceLabel, setDeviceLabel] = useState<string>('');

  const load = useCallback(async () => {
    setLoading(true);
    setLoadFailed(false);
    try {
      const allCycles = await getCyclesFiltered(mac, {type: 'preset', preset: 'all'});
      // Newest data file first, so a bare cycle number finds the newest file's.
      const meta = (cycleId !== undefined
        ? allCycles.find(c => c.id === cycleId)
        : allCycles.find(c => c.cycleNumber === cycleNumber)) ?? null;
      setCycleMeta(meta);

      const rawSamples = meta ? await getSamplesTyped(meta.id) : [];
      const baseline = rawSamples.filter((s: any) => s.phase === 'baseline');
      const burst = rawSamples.filter((s: any) => s.phase === 'burst');
      setBaselineSamples(baseline);
      setBurstSamples(burst);

      const loadedSettings = await loadSettings();
      setSettings(loadedSettings);
      const dev = await getDevice(mac);
      setDeviceLabel(dev?.device_id ?? mac);

      // Stored values only, so this screen, the list and the trend agree:
      // flux was computed with the geometry stored on the cycle (its
      // deployment's), and a range correction rewrites both together.
      if (meta && !meta.crcValid) {
        // No flux for a CRC-invalid cycle: a missed chunk leaves
        // zero-filled samples, so any fit would be of damaged data.
        setFluxResult(null);
      } else if (meta && meta.slopePpmMin !== null && meta.rSquared !== null) {
        setFluxResult({
          flux: meta.fluxUmol,
          slope: meta.slopePpmMin,
          slopePpmSec: meta.slopePpmMin / 60,
          // The DB stores flux/slope/R² only — no intercept. The chart
          // overlay recomputes the full fit locally from the samples (see
          // overlayFit below), so this stat-display result carries none.
          intercept: NaN,
          r2: meta.rSquared,
          chamberVolumeMl: meta.chamberVolumeMl,
          chamberAreaCm2: meta.chamberAreaCm2,
          pressureCorrection: burstPressureCorrection(burst),
          dilutionCorrection: burstDilution(burst)?.factor ?? null,
        });
      } else {
        setFluxResult(null);
      }
    } catch {
      // A DB rejection must not strand the screen on "Loading..." forever.
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, [mac, cycleNumber, cycleId]);

  useEffect(() => {
    load();
  }, [load]);

  const phaseBreakTimestamp = baselineSamples.length > 0 && burstSamples.length > 0
    ? baselineSamples[baselineSamples.length - 1].timestamp
    : undefined;

  // Overlay = the actual least-squares fit over the trusted burst samples,
  // recomputed locally in BOTH paths (stored meta has no intercept, and mixing
  // a stored slope with a locally derived intercept would draw a line that is
  // a fit of nothing). Same trust filter as the flux math, so the drawn line
  // matches the stored slope up to float noise. slope and intercept are in
  // raw epoch-second coordinates — see linearRegression, which centers time
  // internally and maps the intercept back.
  const overlayFit = useMemo(() => {
    const trusted = burstSamples.filter(co2TrustFilter);
    if (trusted.length < 2) return undefined;
    const reg = linearRegression(
      trusted.map(s => s.timestamp),
      trusted.map(s => s.co2Ppm),
    );
    return isNaN(reg.slope) ? undefined : reg;
  }, [burstSamples]);
  const regressionLine = overlayFit
    ? {slope: overlayFit.slope, intercept: overlayFit.intercept}
    : undefined;

  const sharedDomain = useMemo(() => {
    const allTs = [...baselineSamples, ...burstSamples]
      .map(s => s.timestamp)
      .filter(ts => ts > 0);
    if (allTs.length === 0) return undefined;
    return {x: [Math.min(...allTs), Math.max(...allTs)] as [number, number]};
  }, [baselineSamples, burstSamples]);

  const allCo2Data = [
    ...baselineSamples.filter(co2TrustFilter).map(s => ({timestamp: s.timestamp, value: s.co2Ppm, phase: 'baseline' as const})),
    ...burstSamples.filter(co2TrustFilter).map(s => ({timestamp: s.timestamp, value: s.co2Ppm, phase: 'burst' as const})),
  ];
  const allTempData = [
    ...baselineSamples.filter(envTrustFilter).map(s => ({timestamp: s.timestamp, value: convertTemp(s.tempC, settings.tempUnit), phase: 'baseline' as const})),
    ...burstSamples.filter(envTrustFilter).map(s => ({timestamp: s.timestamp, value: convertTemp(s.tempC, settings.tempUnit), phase: 'burst' as const})),
  ];
  const allHumData = [
    ...baselineSamples.filter(envTrustFilter).map(s => ({timestamp: s.timestamp, value: s.humidityPct, phase: 'baseline' as const})),
    ...burstSamples.filter(envTrustFilter).map(s => ({timestamp: s.timestamp, value: s.humidityPct, phase: 'burst' as const})),
  ];

  const handleExport = useCallback(async () => {
    try {
      const exportSettings = await loadSettings();
      const dev = await getDevice(mac);
      const volumeMl = cycleMeta?.chamberVolumeMl ?? 0;
      const areaCm2 = cycleMeta?.chamberAreaCm2 ?? 0;

      const {deviceId, siteId} = cycleLabels(cycleMeta, dev);
      const calibrations = (await getCalibrationsForDevices([mac])).map(c => ({
        deviceId: c.deviceId || dev?.device_id || mac,
        record: c,
      }));
      const csv = buildCycleCsv({
        deviceId,
        siteId,
        firmware: dev?.firmware_version ?? '?',
        cycleNumber,
        statusFlags: cycleMeta?.statusFlags ?? 0,
        extFlags: cycleMeta?.extFlags ?? 0,
        crcValid: cycleMeta?.crcValid ?? true,
        baselineSamples,
        burstSamples,
        chamberVolumeMl: volumeMl,
        chamberAreaCm2: areaCm2,
        file: cycleMeta,
        settings: exportSettings,
      }, calibrations);

      const base64 = Buffer.from(csv, 'utf-8').toString('base64');
      await Share.open({
        title: `Fluxbot Cycle ${cycleNumber}`,
        url: `data:text/csv;base64,${base64}`,
        type: 'text/csv',
        filename: `fluxbot-cycle-${cycleNumber}`,
        failOnCancel: false,
        useInternalStorage: true,
      } as any);
    } catch (e: any) {
      if (!e?.message?.includes('User did not share') && !String(e).includes('cancelled')) {
        Alert.alert('Export Failed', String(e));
      }
    }
  }, [mac, cycleNumber, cycleMeta, baselineSamples, burstSamples]);

  if (loading) {
    return (
      <View style={[styles.container, {backgroundColor: t.bg, paddingTop: insets.top}]}>
        <FxScreenHeader title={`Cycle ${cycleNumber}`} onBack={() => navigation.goBack()} />
        <View style={styles.loadingWrap}>
          <Text style={[t.uiMedium, styles.loading, {color: t.ink3}]}>Loading...</Text>
        </View>
      </View>
    );
  }

  if (loadFailed) {
    return (
      <View style={[styles.container, {backgroundColor: t.bg, paddingTop: insets.top}]}>
        <FxScreenHeader title={`Cycle ${cycleNumber}`} onBack={() => navigation.goBack()} />
        <View style={styles.failedWrap}>
          <FxCard>
            <ReadFailedNotice
              onRetry={load}
              message={`Couldn't load cycle ${cycleNumber} from the local database`}
              testID="cycle-load-failed"
            />
          </FxCard>
        </View>
      </View>
    );
  }

  const subtitle = cycleMeta
    ? `${format(new Date(cycleMeta.startTimestamp * 1000), 'yyyy-MM-dd HH:mm')} · ${deviceLabel}`
    : deviceLabel;

  const validBase = cycleMeta ? baselineSamples.filter(co2TrustFilter).length : 0;
  const validBurst = cycleMeta ? burstSamples.filter(co2TrustFilter).length : 0;
  const hasGaps = cycleMeta
    ? validBase < cycleMeta.baselineCount || validBurst < cycleMeta.burstCount
    : false;

  const statusLabels = cycleMeta ? decodeStatusFlags(cycleMeta.statusFlags) : [];
  const showValidityRow =
    !!cycleMeta && (cycleMeta.isTestCycle || !cycleMeta.crcValid || statusLabels.length > 0);

  const fluxValue = fluxResult?.flux != null ? fluxResult.flux.toFixed(2) : '—';
  const slopeValue =
    fluxResult && !isNaN(fluxResult.slope) ? fluxResult.slope.toFixed(1) : '—';
  const r2Value =
    fluxResult && !isNaN(fluxResult.r2) ? fluxResult.r2.toFixed(2) : '—';
  const heroTone = fluxTone(fluxResult?.r2 ?? null);

  return (
    <View style={[styles.container, {backgroundColor: t.bg, paddingTop: insets.top}]}>
      <View onLayout={e => setHeaderHeight(e.nativeEvent.layout.height)}>
        <FxScreenHeader
          title={`Cycle ${cycleNumber}`}
          subtitle={subtitle}
          onBack={() => navigation.goBack()}
          actions={
            <Pressable
              testID="export-csv-button"
              onPress={handleExport}
              hitSlop={8}
              style={styles.headerActionBtn}>
              <Download size={20} color={t.ink3} />
            </Pressable>
          }
        />

        {showValidityRow && cycleMeta && (
          <View style={styles.chipRow}>
            {cycleMeta.isTestCycle && <FxChip tone="brand">Test cycle</FxChip>}
            {!cycleMeta.crcValid && <FxChip tone="red">CRC invalid</FxChip>}
            {statusLabels.map(label => (
              <FxChip key={label} tone={alertTone(label)}>
                {label}
              </FxChip>
            ))}
          </View>
        )}

        {cycleMeta && (
          <View style={styles.infoRow}>
            <Text
              style={[
                t.monoMedium,
                styles.infoText,
                {color: hasGaps ? t.amber : t.ink3},
              ]}>
              {hasGaps
                ? `${validBase}/${cycleMeta.baselineCount}`
                : String(cycleMeta.baselineCount)}{' '}
              base ·{' '}
              {hasGaps
                ? `${validBurst}/${cycleMeta.burstCount}`
                : String(cycleMeta.burstCount)}{' '}
              burst
            </Text>
            <Text
              style={[
                t.monoMedium,
                styles.infoText,
                {color: cycleMeta.crcValid ? t.green : t.red},
              ]}>
              CRC {cycleMeta.crcValid ? '✓' : '✗'}
            </Text>
            <View style={styles.batteryStat}>
              <Text style={[t.monoMedium, styles.infoText, {color: t.ink3}]}>
                Batt{' '}
              </Text>
              {cycleMeta.batteryMv !== null ? (
                <BatteryReadout
                  mv={cycleMeta.batteryMv}
                  format="long"
                  size="inline"
                />
              ) : (
                <Text style={[t.monoMedium, styles.infoText, {color: t.ink3}]}>
                  —
                </Text>
              )}
            </View>
          </View>
        )}

        {fluxResult &&
          (fluxResult.pressureCorrection != null ||
            fluxResult.dilutionCorrection != null) && (
          <View style={styles.infoRow}>
            {fluxResult.pressureCorrection != null && (
              <Text style={[t.monoMedium, styles.infoText, {color: t.ink3}]}>
                Pressure corr. {`×${fluxResult.pressureCorrection.toFixed(3)}`}
              </Text>
            )}
            {fluxResult.dilutionCorrection != null && (
              <Text style={[t.monoMedium, styles.infoText, {color: t.ink3}]}>
                H₂O dilution {`×${fluxResult.dilutionCorrection.toFixed(3)}`}
              </Text>
            )}
          </View>
        )}

        {cycleMeta && cycleMeta.crcValid &&
          (cycleMeta.chamberVolumeMl === null || cycleMeta.chamberAreaCm2 === null) && (
          <View style={styles.infoRow}>
            <Text
              testID="no-flux-geometry-not-set"
              style={[t.monoMedium, styles.infoText, {color: t.amber}]}>
              Geometry not set for this deployment: set it on the device's Chamber row
            </Text>
          </View>
        )}

        {cycleMeta && !cycleMeta.crcValid && (
          <View style={styles.infoRow}>
            <Text
              testID="no-flux-crc-invalid"
              style={[t.monoMedium, styles.infoText, {color: t.red}]}>
              No flux: CRC invalid
            </Text>
          </View>
        )}

        <View style={styles.heroRow}>
          <View style={styles.heroCell}>
            <FxStat
              label="Flux"
              value={fluxValue}
              unit="µmol·m⁻²·s⁻¹"
              tone={heroTone}
            />
          </View>
          <View style={styles.heroCell}>
            <FxStat label="Slope" value={slopeValue} unit="ppm·min⁻¹" tone={heroTone} />
          </View>
          <View style={styles.heroCell}>
            <FxStat label="R²" value={r2Value} tone={heroTone} />
          </View>
        </View>
      </View>

      {(() => {
        const bottomPadding = insets.bottom + 16;
        const availableHeight =
          screenHeight - insets.top - headerHeight - bottomPadding;
        const chartHeight = Math.max(220, Math.round(availableHeight / 3));
        return (
          <ScrollView
            style={styles.charts}
            contentContainerStyle={{paddingBottom: bottomPadding}}>
            <SampleChart
              data={allCo2Data}
              label="CO₂ (ppm)"
              height={chartHeight}
              phaseBreakTimestamp={phaseBreakTimestamp}
              regressionLine={regressionLine}
              domain={sharedDomain}
            />
            <SampleChart
              data={allTempData}
              label={`Temperature (${tempLabel(settings.tempUnit)})`}
              height={chartHeight}
              phaseBreakTimestamp={phaseBreakTimestamp}
              domain={sharedDomain}
            />
            <SampleChart
              data={allHumData}
              label="Humidity (%RH)"
              height={chartHeight}
              phaseBreakTimestamp={phaseBreakTimestamp}
              domain={sharedDomain}
            />
          </ScrollView>
        );
      })()}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {flex: 1},
  charts: {flex: 1},
  loadingWrap: {flex: 1, justifyContent: 'center', alignItems: 'center'},
  loading: {fontSize: 14, marginTop: 40},
  failedWrap: {paddingHorizontal: 16, paddingTop: 8},
  headerActionBtn: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    paddingHorizontal: 16,
    paddingTop: 4,
    gap: 6,
  },
  infoRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    paddingHorizontal: 16,
    paddingTop: 8,
    gap: 12,
    alignItems: 'center',
  },
  infoText: {fontSize: 12},
  batteryStat: {flexDirection: 'row', alignItems: 'center'},
  heroRow: {
    flexDirection: 'row',
    paddingHorizontal: 16,
    paddingVertical: 8,
    gap: 8,
  },
  heroCell: {flex: 1},
});
