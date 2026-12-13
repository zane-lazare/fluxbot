import React, {useId, useMemo} from 'react';
import {View, Text, StyleSheet} from 'react-native';
import Svg, {Path, Line, Text as SvgText, G, Defs, LinearGradient, Stop, Circle} from 'react-native-svg';
import {useTheme, Theme} from '../theme';
import {FxCard} from './ui/FxCard';
import {FxStat} from './ui/FxStat';
import {EXT_FLAGS} from '../models/types';

type Metric = 'flux' | 'slope' | 'r2';

interface CycleLike {
  cycleNumber: number;
  startTimestamp: number;
  fluxUmol: number | null;
  slopePpmMin: number | null;
  rSquared: number | null;
  crcValid: boolean;
  statusFlags: number;
  extFlags?: number;
  deviceMac?: string;
}

// Test cycles and lid-drifted cycles stay out of the trends: a 1+1 min test
// burst or a burst with the lid ajar is not a measurement of the plot.
export const TREND_EXCLUDED_EXT = EXT_FLAGS.TEST_CYCLE | EXT_FLAGS.LID_DRIFTED;

export function isTrendCycle(c: CycleLike): boolean {
  return c.crcValid && c.statusFlags === 0 && ((c.extFlags ?? 0) & TREND_EXCLUDED_EXT) === 0;
}

// "Stable" band for the Δ stat: within 10 % of the mean for flux and slope,
// within 0.05 for R² (a fixed 0.3 never tripped for R²).
function isStable(delta: number, mean: number, m: Metric): boolean {
  return m === 'r2' ? Math.abs(delta) < 0.05 : Math.abs(delta) < 0.1 * Math.abs(mean);
}

interface Props {
  cycles: ReadonlyArray<CycleLike>;
  metric: Metric;
  testIDPrefix?: string;
}

function metricValue(c: CycleLike, m: Metric): number | null {
  if (m === 'flux') return c.fluxUmol;
  if (m === 'slope') return c.slopePpmMin;
  return c.rSquared;
}

function metricUnit(m: Metric): string {
  if (m === 'flux') return 'µmol·m⁻²·s⁻¹';
  if (m === 'slope') return 'ppm·min⁻¹';
  return '';
}

function formatValue(v: number, m: Metric): string {
  return m === 'r2' ? v.toFixed(3) : v.toFixed(2);
}

function deviceColor(idx: number, total: number, t: Theme): string {
  if (total <= 1) return t.brand500;
  const hue = Math.round((idx * 360) / total);
  return `hsl(${hue}, 60%, 55%)`;
}

export function CycleMetricChart({cycles, metric, testIDPrefix = 'metric-chart'}: Props) {
  const t = useTheme();
  const gradientId = useId();

  const valid = useMemo(() => {
    const filtered = cycles
      .filter(isTrendCycle)
      .filter(c => {
        const v = metricValue(c, metric);
        return v !== null && Number.isFinite(v);
      });
    return filtered.slice().sort((a, b) => a.startTimestamp - b.startTimestamp);
  }, [cycles, metric]);

  // Cycles the trust filter drops (CRC-invalid, flagged, test or lid
  // drifted). Surfaced as a caption so the exclusion is never silent.
  const flaggedCount = useMemo(
    () => cycles.filter(c => !isTrendCycle(c)).length,
    [cycles],
  );

  const excludedCaption =
    flaggedCount > 0 ? (
      <Text
        testID={`${testIDPrefix}-excluded`}
        style={[t.uiMedium, styles.excludedCaption, {color: t.ink3}]}>
        {flaggedCount} excluded (flagged or test)
      </Text>
    ) : null;

  const groups = useMemo(() => {
    const map = new Map<string, CycleLike[]>();
    for (const c of valid) {
      const key = c.deviceMac ?? 'self';
      const arr = map.get(key);
      if (arr) arr.push(c);
      else map.set(key, [c]);
    }
    return Array.from(map.entries());
  }, [valid]);

  if (valid.length < 2) {
    return (
      <View style={styles.container} testID={`${testIDPrefix}-empty`}>
        <FxCard padding={14}>
          <Text style={[t.uiMedium, styles.emptyText, {color: t.ink3}]}>
            Not enough valid cycles to plot a trend. Adjust filters or download more data.
          </Text>
        </FxCard>
        {excludedCaption}
      </View>
    );
  }

  const ys = valid.map(c => metricValue(c, metric)!);
  const yMin = Math.min(...ys);
  const yMax = Math.max(...ys);
  const yLo = metric === 'r2' ? Math.min(0.95, yMin) : Math.floor(yMin - 0.5);
  const yHi = metric === 'r2' ? 1.0 : Math.ceil(yMax + 0.5);

  const xMin = valid[0].startTimestamp;
  const xMax = valid[valid.length - 1].startTimestamp;
  const xRange = Math.max(xMax - xMin, 1);

  const W = 360;
  const H = 200;
  const P = {top: 12, right: 14, bottom: 24, left: 40};
  const innerW = W - P.left - P.right;
  const innerH = H - P.top - P.bottom;

  const xPos = (ts: number) => P.left + ((ts - xMin) / xRange) * innerW;
  const yPos = (v: number) => P.top + (1 - (v - yLo) / (yHi - yLo)) * innerH;

  const fmt = (v: number) => formatValue(v, metric);

  const mean = ys.reduce((a, b) => a + b, 0) / ys.length;
  const latest = ys[ys.length - 1];
  const delta = latest - mean;

  const pathFor = (cs: CycleLike[]) => {
    const sorted = cs.slice().sort((a, b) => a.startTimestamp - b.startTimestamp);
    return sorted.map((c, j) => {
      const v = metricValue(c, metric)!;
      return `${j ? 'L' : 'M'} ${xPos(c.startTimestamp).toFixed(2)} ${yPos(v).toFixed(2)}`;
    }).join(' ');
  };

  const singleAreaPath = groups.length === 1 ? (() => {
    const sorted = groups[0][1].slice().sort((a, b) => a.startTimestamp - b.startTimestamp);
    const linePath = pathFor(sorted);
    const last = sorted[sorted.length - 1];
    const first = sorted[0];
    return `${linePath} L ${xPos(last.startTimestamp).toFixed(2)} ${(P.top + innerH).toFixed(2)} L ${xPos(first.startTimestamp).toFixed(2)} ${(P.top + innerH).toFixed(2)} Z`;
  })() : null;

  return (
    <View style={styles.container}>
      <View style={styles.statsRow}>
        <View style={styles.statCell}>
          <FxStat label="Latest" value={fmt(latest)} unit={metricUnit(metric)} />
        </View>
        <View style={styles.statCell}>
          <FxStat label="Mean" value={fmt(mean)} unit={metricUnit(metric)} />
        </View>
        <View style={styles.statCell}>
          <FxStat
            label="Δ"
            value={(delta >= 0 ? '+' : '') + fmt(delta)}
            tone={isStable(delta, mean, metric) ? 'green' : 'amber'}
          />
        </View>
      </View>

      <FxCard padding={0}>
        <View style={[styles.svgWrap, {aspectRatio: W / H}]} testID={`${testIDPrefix}-svg-wrap`}>
        <Svg viewBox={`0 0 ${W} ${H}`} width="100%" height="100%" testID={`${testIDPrefix}-svg`}>
          <Defs>
            <LinearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <Stop offset="0%" stopColor={t.brand500} stopOpacity="0.18" />
              <Stop offset="100%" stopColor={t.brand500} stopOpacity="0" />
            </LinearGradient>
          </Defs>

          {[0, 0.25, 0.5, 0.75, 1].map((f, i) => {
            const v = yLo + (yHi - yLo) * (1 - f);
            return (
              <G key={i}>
                <Line
                  x1={P.left} y1={P.top + f * innerH}
                  x2={P.left + innerW} y2={P.top + f * innerH}
                  stroke={t.line} strokeWidth="1"
                  strokeDasharray={i === 0 || i === 4 ? undefined : '2 3'}
                />
                <SvgText
                  x={P.left - 6} y={P.top + f * innerH + 3}
                  textAnchor="end" fontSize="9" fill={t.ink3}>
                  {metric === 'r2' ? v.toFixed(2) : v.toFixed(1)}
                </SvgText>
              </G>
            );
          })}

          <Line
            x1={P.left} y1={yPos(mean)}
            x2={P.left + innerW} y2={yPos(mean)}
            stroke={t.green} strokeWidth="1" strokeDasharray="3 3" opacity="0.55"
          />

          {singleAreaPath && (
            <Path d={singleAreaPath} fill={`url(#${gradientId})`} />
          )}

          {groups.map(([key, cs], i) =>
            cs.length === 1 ? (
              // A single-point series has no line to draw — render a dot so
              // the device is visible at all.
              <Circle
                key={key}
                testID={`${testIDPrefix}-dot-${key}`}
                cx={xPos(cs[0].startTimestamp)}
                cy={yPos(metricValue(cs[0], metric)!)}
                r={3}
                fill={deviceColor(i, groups.length, t)}
              />
            ) : (
              <Path
                key={key}
                testID={`${testIDPrefix}-path-${key}`}
                d={pathFor(cs)}
                fill="none"
                stroke={deviceColor(i, groups.length, t)}
                strokeWidth="1.6"
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            ),
          )}
        </Svg>
        </View>
      </FxCard>

      {excludedCaption}

      <View style={[styles.insight, {backgroundColor: t.bgRaised, borderColor: t.line, borderRadius: t.radii.sm}]}>
        <Text style={[t.uiMedium, styles.insightText, {color: t.ink2}]}>
          {isStable(delta, mean, metric)
            ? `Stable. Latest ${(Math.abs(delta) / Math.max(Math.abs(mean), 0.0001) * 100).toFixed(1)}% from mean across ${valid.length} cycles.`
            : delta > 0
              ? `Trending up — latest ${(delta / Math.max(Math.abs(mean), 0.0001) * 100).toFixed(1)}% above mean.`
              : `Trending down — latest ${(Math.abs(delta) / Math.max(Math.abs(mean), 0.0001) * 100).toFixed(1)}% below mean.`}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {paddingHorizontal: 16, paddingBottom: 8},
  svgWrap: {width: '100%'},
  statsRow: {flexDirection: 'row', gap: 8, marginBottom: 8},
  statCell: {flex: 1},
  emptyText: {fontSize: 12, lineHeight: 17, textAlign: 'center'},
  excludedCaption: {fontSize: 11, marginTop: 6, textAlign: 'right'},
  insight: {marginTop: 8, paddingHorizontal: 10, paddingVertical: 8, borderWidth: 1},
  insightText: {fontSize: 12, lineHeight: 17},
});
