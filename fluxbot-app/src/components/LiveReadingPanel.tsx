import React, {useEffect, useState} from 'react';
import {View, Text, StyleSheet} from 'react-native';
import {LiveReading, SAMPLE_FLAG_CO2_ERROR, SAMPLE_FLAG_ENV_ERROR} from '../models/types';
import {convertTemp, tempLabel, convertPressure, pressureLabel} from '../data/unitConvert';
import {batteryLevel} from '../ble/batteryThresholds';
import {FxStat} from './ui';
import {useTheme} from '../theme';

interface LiveReadingPanelProps {
  reading: LiveReading | null;
  lastUpdated: number | null;
  tempUnit?: 'C' | 'F';
  pressureUnit?: 'hPa' | 'mbar' | 'mmHg';
  // Expected stream interval in seconds. The device's actual cadence lives
  // in its config.txt and is not readable over BLE, so callers that don't
  // know it get a conservative 30 s default.
  cadenceSec?: number;
}

export function LiveReadingPanel({
  reading,
  lastUpdated,
  tempUnit = 'C',
  pressureUnit = 'hPa',
  cadenceSec = 30,
}: LiveReadingPanelProps) {
  const t = useTheme();
  const [ageSec, setAgeSec] = useState<number | null>(null);

  useEffect(() => {
    if (!lastUpdated) {
      setAgeSec(null);
      return;
    }
    const update = () => {
      setAgeSec(Math.floor((Date.now() - lastUpdated) / 1000));
    };
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [lastUpdated]);

  const ageStr = ageSec === null ? '--' : `${ageSec}s ago`;
  // The stream is considered stale once we've missed ~3 expected readings.
  const stale = ageSec !== null && ageSec > cadenceSec * 3;

  if (!reading) {
    return (
      <View style={styles.container} testID="live-reading-panel">
        <Text style={[t.uiMedium, styles.waiting, {color: t.ink3}]}>
          Waiting for reading...
        </Text>
      </View>
    );
  }

  const co2Error = (reading.flags & SAMPLE_FLAG_CO2_ERROR) !== 0;
  const envError = (reading.flags & SAMPLE_FLAG_ENV_ERROR) !== 0;

  // batteryMv is null when the inline battery read failed — show an explicit
  // unknown instead of a fabricated 0.00 V.
  const battLevel =
    reading.batteryMv === null ? 'unknown' : batteryLevel(reading.batteryMv);
  const battTone =
    battLevel === 'critical' ? 'red'
    : battLevel === 'warning' ? 'amber'
    : 'default';

  const lidValue =
    reading.lidClosed === null
      ? '—'
      : reading.lidClosed
        ? 'Closed'
        : 'Open';
  const lidTone = reading.lidClosed === null ? 'grey' : 'default';

  return (
    <View style={styles.container} testID="live-reading-panel">
      <View style={styles.header}>
        <View
          testID="live-dot"
          style={[styles.liveDot, {backgroundColor: stale ? t.ink4 : t.greenAccent}]}
        />
        <Text style={[t.monoSemiBold, styles.liveLabel, {color: stale ? t.ink3 : t.green}]}>
          {stale ? 'STALE' : 'LIVE'}
        </Text>
        <Text style={[t.monoMedium, styles.age, {color: t.ink3}]}>{ageStr}</Text>
      </View>

      <View style={styles.row}>
        <View style={styles.cell}>
          <FxStat
            label="CO₂"
            value={reading.co2Ppm.toString()}
            unit={co2Error ? undefined : 'ppm'}
            error={co2Error}
            testID={co2Error ? 'co2-error-icon' : undefined}
          />
        </View>
        <View style={styles.cell}>
          <FxStat
            label="Battery"
            value={reading.batteryMv === null ? '—' : (reading.batteryMv / 1000).toFixed(2)}
            unit={reading.batteryMv === null ? undefined : 'V'}
            tone={battTone}
          />
        </View>
        <View style={styles.cell}>
          <FxStat
            label="Pressure"
            value={convertPressure(reading.pressureHpa, pressureUnit).toFixed(0)}
            unit={envError ? undefined : pressureLabel(pressureUnit)}
            error={envError}
            testID={envError ? 'pressure-error-icon' : undefined}
          />
        </View>
      </View>

      <View style={[styles.row, styles.row2]}>
        <View style={styles.cell}>
          <FxStat
            label="Temp"
            value={convertTemp(reading.tempC, tempUnit).toFixed(1)}
            unit={envError ? undefined : tempLabel(tempUnit)}
            error={envError}
            testID={envError ? 'temp-error-icon' : undefined}
          />
        </View>
        <View style={styles.cell}>
          <FxStat
            label="Humidity"
            value={reading.humidityPct.toFixed(1)}
            unit={envError ? undefined : '%'}
            error={envError}
            testID={envError ? 'humidity-error-icon' : undefined}
          />
        </View>
        <View style={styles.cell}>
          <FxStat label="Lid" value={lidValue} tone={lidTone} />
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 8,
    gap: 6,
  },
  liveDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  liveLabel: {
    fontSize: 11,
    letterSpacing: 0.8,
    flex: 1,
  },
  age: {
    fontSize: 11,
  },
  row: {
    flexDirection: 'row',
    gap: 8,
  },
  row2: {
    marginTop: 8,
  },
  cell: {
    flex: 1,
  },
  waiting: {
    fontSize: 13,
    textAlign: 'center',
    paddingVertical: 20,
  },
});
