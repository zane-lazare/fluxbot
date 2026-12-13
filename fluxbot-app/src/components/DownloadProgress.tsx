import React from 'react';
import {Text, View, StyleSheet} from 'react-native';
import {TransferState} from '../models/types';
import {CycleStatusBadge} from './CycleStatusBadge';
import {useTheme, blend} from '../theme';

interface Props {
  state: TransferState;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function DownloadProgress({state}: Props) {
  const t = useTheme();
  const storedPct =
    state.totalCycles > 0
      ? Math.round((state.completedCycles / state.totalCycles) * 100)
      : 0;
  const receivedPct =
    state.totalCycles > 0
      ? Math.round((state.receivedCycles / state.totalCycles) * 100)
      : 0;
  const drainLagging =
    state.status === 'downloading' &&
    state.receivedCycles > state.completedCycles;

  // A CRC-failed cycle can be retried, producing multiple results for the
  // same cycleNumber. Keep only the latest attempt per cycle — one row per
  // cycle, no duplicate React keys.
  const latestByCycle = new Map<number, TransferState['cycleResults'][number]>();
  for (const item of state.cycleResults) {
    latestByCycle.set(item.cycleNumber, item);
  }
  const resultRows = [...latestByCycle.values()].reverse();

  // A file whose count is not known yet (downloading to its end) has no total.
  const ofTotal = state.totalCycles > 0 ? ` of ${state.totalCycles}` : '';
  return (
    <View style={styles.container}>
      <View style={[styles.barTrack, {backgroundColor: t.bgSunk, borderColor: t.line}]}>
        <View style={[
          styles.barReceivedFill,
          {width: `${receivedPct}%`, backgroundColor: blend(t.brand500, t.bgSunk, 0.55)},
        ]} />
        <View style={[
          styles.barStoredFill,
          {width: `${storedPct}%`, backgroundColor: t.brand500},
        ]} />
      </View>

      <Text style={[t.uiSemiBold, styles.statusText, {color: t.ink}]}>
        {state.status === 'complete'
          ? `Download complete — ${state.savedCycles} cycles`
          : state.status === 'error'
            ? `Error: ${state.errorMessage ?? 'Unknown'}`
            : state.status === 'cancelled'
              ? `Cancelled — ${state.savedCycles} cycles saved`
              : drainLagging
                ? `Saving ${state.completedCycles}${ofTotal}`
                : state.resumedFromCycle
                  ? `Resumed — cycle ${state.completedCycles}${ofTotal}`
                  : `Downloading cycle ${state.completedCycles}${ofTotal}`}
      </Text>
      <Text style={[t.monoMedium, styles.bytesText, {color: t.ink3}]}>
        {formatBytes(state.bytesReceived)}
      </Text>

      <View style={styles.list}>
        {resultRows.map(item => (
          <View key={item.cycleNumber} style={[styles.resultRow, {borderBottomColor: t.line}]}>
            <Text style={[t.monoMedium, styles.cycleNum, {color: t.ink2}]}>#{item.cycleNumber}</Text>
            <Text style={[t.monoMedium, styles.sampleCount, {color: t.ink3}]}>
              {item.sampleCount} samples
            </Text>
            <CycleStatusBadge crcValid={item.crcValid} />
          </View>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {paddingVertical: 8},
  barTrack: {
    height: 8,
    borderRadius: 999,
    overflow: 'hidden',
    marginBottom: 8,
    position: 'relative',
    borderWidth: 1,
  },
  barReceivedFill: {position: 'absolute', top: 0, left: 0, bottom: 0, borderRadius: 999},
  barStoredFill: {position: 'absolute', top: 0, left: 0, bottom: 0, borderRadius: 999},
  statusText: {fontSize: 14, marginBottom: 2},
  bytesText: {fontSize: 12, marginBottom: 12},
  list: {},
  resultRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 6,
    borderBottomWidth: 1,
  },
  cycleNum: {fontSize: 13, width: 60},
  sampleCount: {fontSize: 12, flex: 1},
});
