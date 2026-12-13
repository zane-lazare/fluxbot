import React, {useEffect, useMemo, useRef, useState} from 'react';
import {View, Text, StyleSheet, ActivityIndicator, TouchableOpacity, Modal, ScrollView} from 'react-native';
import {
  AppSettings,
  CrossDeviceCycleSummary,
  CycleTrace,
  Sample,
  TrendMeasurement,
  TrendMode,
  TrendBin,
  SAMPLE_FLAG_BLE_GAP,
  SAMPLE_FLAG_RESET_GAP,
} from '../models/types';
import {getSamplesForCycles} from '../data/database';
import {alignToPhaseBreak, binAndAggregate, computePhaseBreak} from '../data/cycleTrendAgg';
import {co2TrustFilter, envTrustFilter} from '../data/sampleFilters';
import {convertTemp, tempLabel} from '../data/unitConvert';
import {TrendChart, TrendTrace} from '../components/TrendChart';
import {useTheme} from '../theme';

const BIN_SEC = 5;

const MEASUREMENT_OPTIONS: TrendMeasurement[] = ['temp', 'humidity', 'pressure'];

interface Props {
  cycles: CrossDeviceCycleSummary[];
  settings: AppSettings;
  // [startSec, endSec] window to use as the spanning chart's X domain.
  // Driven by the active date filter so the axis matches what the user picked,
  // rather than auto-fitting to data (which can blow out if a sample slips
  // through with timestamp <= 0).
  xRangeSec?: [number, number];
}

function measurementLabel(m: TrendMeasurement, settings: AppSettings): string {
  switch (m) {
    case 'co2': return 'CO₂ (ppm)';
    case 'temp': return `Temperature (${tempLabel(settings.tempUnit)})`;
    case 'humidity': return 'Humidity (%RH)';
    case 'pressure': return 'Pressure (hPa)';
  }
}

function measurementMenuLabel(m: TrendMeasurement): string {
  switch (m) {
    case 'temp': return 'Temperature';
    case 'humidity': return 'Humidity';
    case 'pressure': return 'Pressure';
    case 'co2': return 'CO₂';
  }
}

function sampleValue(s: Sample, m: TrendMeasurement, settings: AppSettings): number {
  switch (m) {
    case 'co2': return s.co2Ppm;
    case 'temp': return convertTemp(s.tempC, settings.tempUnit);
    case 'humidity': return s.humidityPct;
    case 'pressure': return s.pressureHpa;
  }
}

export function CycleTrendView({cycles, settings, xRangeSec}: Props) {
  const t = useTheme();
  const [mode, setMode] = useState<TrendMode>('overlay');
  const [slot2, setSlot2] = useState<TrendMeasurement>('temp');
  const [slot3, setSlot3] = useState<TrendMeasurement>('humidity');
  const [showTraces, setShowTraces] = useState(false);
  const [traces, setTraces] = useState<CycleTrace[]>([]);
  const [loading, setLoading] = useState(false);
  const [pickerSlot, setPickerSlot] = useState<2 | 3 | null>(null);

  const requestIdRef = useRef(0);

  useEffect(() => {
    if (cycles.length === 0) {
      setTraces([]);
      setLoading(false);
      return;
    }
    const reqId = ++requestIdRef.current;
    setLoading(true);
    const ids = cycles.map(c => c.id);
    getSamplesForCycles(ids)
      .then((map: Map<number, Sample[]>) => {
        if (requestIdRef.current !== reqId) return;
        const out: CycleTrace[] = [];
        for (const c of cycles) {
          // Drop gap markers AND samples with bogus timestamps (e.g., records
          // written before the firmware's RTC was synced sit at timestamp 0
          // and would yank the spanning chart's X axis back to Jan 1 1970).
          const samples = (map.get(c.id) ?? []).filter(
            (s: Sample) =>
              (s.flags & (SAMPLE_FLAG_BLE_GAP | SAMPLE_FLAG_RESET_GAP)) === 0 &&
              s.timestamp > 0,
          );
          out.push({
            cycleId: c.id,
            cycleNumber: c.cycleNumber,
            deviceMac: c.deviceMac,
            phaseBreakTimestamp: computePhaseBreak(samples),
            samples,
          });
        }
        setTraces(out);
        setLoading(false);
      })
      .catch(() => {
        if (requestIdRef.current === reqId) setLoading(false);
      });
  }, [cycles]);

  const chartInputs = useMemo(() => {
    const measurements: TrendMeasurement[] = ['co2', slot2, slot3];

    return measurements.map(m => {
      const aligned = traces
        .filter(tr => tr.phaseBreakTimestamp !== null)
        .map(tr =>
          alignToPhaseBreak(tr.samples, tr.phaseBreakTimestamp!, m).map(p => ({
            tSec: p.tSec,
            value: m === 'temp' ? convertTemp(p.value, settings.tempUnit) : p.value,
          })),
        );
      const bins: TrendBin[] = binAndAggregate(aligned, BIN_SEC);

      const trendTraces: TrendTrace[] = traces.map((tr, idx) => {
        const colorHint = traces.length > 1 ? idx / (traces.length - 1) : 0;
        const trustFilter = m === 'co2' ? co2TrustFilter : envTrustFilter;
        if (mode === 'overlay') {
          if (tr.phaseBreakTimestamp === null) return {key: String(tr.cycleId), points: [], colorHint};
          const points = tr.samples.filter(trustFilter).map(s => ({
            x: s.timestamp - tr.phaseBreakTimestamp!,
            y: sampleValue(s, m, settings),
          }));
          return {key: String(tr.cycleId), points, colorHint};
        }
        const points = tr.samples.filter(trustFilter).map(s => ({
          x: s.timestamp,
          y: sampleValue(s, m, settings),
        }));
        return {key: String(tr.cycleId), points, colorHint};
      });

      return {measurement: m, bins, traces: trendTraces};
    });
  }, [traces, slot2, slot3, mode, settings]);

  if (cycles.length === 0) {
    return (
      <View style={styles.center}>
        <Text style={[styles.empty, {color: t.ink3}]}>No cycles match your filter.</Text>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <View style={styles.controls}>
        <View style={[styles.segmented, {backgroundColor: t.bgSunk, borderRadius: t.radii.pill}]}>
          <TouchableOpacity
            style={[styles.segBtn, mode === 'overlay' && {backgroundColor: t.brand500}]}
            onPress={() => setMode('overlay')}>
            <Text style={[styles.segText, {color: mode === 'overlay' ? t.brandFg : t.ink3}]}>Overlay</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.segBtn, mode === 'spanning' && {backgroundColor: t.brand500}]}
            onPress={() => setMode('spanning')}>
            <Text style={[styles.segText, {color: mode === 'spanning' ? t.brandFg : t.ink3}]}>Spanning</Text>
          </TouchableOpacity>
        </View>

        <TouchableOpacity
          style={[styles.slotBtn, {backgroundColor: t.bgSunk, borderRadius: t.radii.pill}]}
          testID="slot2-dropdown"
          onPress={() => setPickerSlot(2)}>
          <Text style={[styles.slotText, {color: t.ink}]}>{measurementMenuLabel(slot2)} ▾</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.slotBtn, {backgroundColor: t.bgSunk, borderRadius: t.radii.pill}]}
          testID="slot3-dropdown"
          onPress={() => setPickerSlot(3)}>
          <Text style={[styles.slotText, {color: t.ink}]}>{measurementMenuLabel(slot3)} ▾</Text>
        </TouchableOpacity>

        {mode === 'overlay' && (
          <TouchableOpacity
            style={styles.checkbox}
            testID="show-traces-toggle"
            onPress={() => setShowTraces(v => !v)}>
            <Text style={[styles.checkboxText, {color: t.ink}]}>{showTraces ? '☑' : '☐'} Show traces</Text>
          </TouchableOpacity>
        )}
      </View>

      <ScrollView style={styles.charts} contentContainerStyle={styles.chartsContent}>
        {chartInputs.map((ci) => (
          <TrendChart
            key={ci.measurement}
            label={measurementLabel(ci.measurement, settings)}
            mode={mode}
            bins={ci.bins}
            traces={ci.traces}
            showTraces={showTraces}
            xRangeSec={mode === 'spanning' ? xRangeSec : undefined}
            height={240}
          />
        ))}
      </ScrollView>

      {loading && (
        <View style={[styles.center, styles.loadingOverlay]} testID="trend-loading">
          <ActivityIndicator color={t.green} />
          <Text style={[styles.loadingText, {color: t.ink3}]}>Loading samples…</Text>
        </View>
      )}

      <Modal visible={pickerSlot !== null} transparent animationType="fade">
        <TouchableOpacity style={styles.modalOverlay} activeOpacity={1} onPress={() => setPickerSlot(null)}>
          <View style={[styles.modalContent, {backgroundColor: t.bgRaised, borderRadius: t.radii.lg}]}>
            <Text style={[styles.modalTitle, {color: t.ink}]}>Select Measurement</Text>
            {MEASUREMENT_OPTIONS.map(opt => (
              <TouchableOpacity
                key={opt}
                style={styles.modalOption}
                onPress={() => {
                  if (pickerSlot === 2) setSlot2(opt);
                  else if (pickerSlot === 3) setSlot3(opt);
                  setPickerSlot(null);
                }}>
                <Text style={[styles.modalOptionText, {color: t.ink}]}>{measurementMenuLabel(opt)}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </TouchableOpacity>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {flex: 1},
  center: {flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24},
  empty: {fontSize: 13},
  loadingText: {fontSize: 12, marginTop: 8},
  controls: {flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: 16, paddingBottom: 8, gap: 8, alignItems: 'center'},
  segmented: {flexDirection: 'row', overflow: 'hidden'},
  segBtn: {paddingHorizontal: 12, paddingVertical: 6},
  segText: {fontSize: 12},
  slotBtn: {paddingHorizontal: 10, paddingVertical: 6},
  slotText: {fontSize: 12},
  checkbox: {paddingHorizontal: 8, paddingVertical: 6},
  checkboxText: {fontSize: 12},
  charts: {flex: 1},
  chartsContent: {paddingBottom: 12},
  loadingOverlay: {position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.4)'},
  modalOverlay: {flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'center', alignItems: 'center'},
  modalContent: {padding: 16, minWidth: 220},
  modalTitle: {fontSize: 16, fontWeight: '600', marginBottom: 12},
  modalOption: {paddingVertical: 10, paddingHorizontal: 4},
  modalOptionText: {fontSize: 14},
});
