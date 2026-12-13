import React, {useMemo} from 'react';
import {View, Text, StyleSheet} from 'react-native';
import {CartesianChart, Line, useLinePath, useChartPressState} from 'victory-native';
import {
  matchFont,
  Path,
  DashPathEffect,
  Line as SkiaLine,
  Text as SkiaText,
  Circle,
  vec,
} from '@shopify/react-native-skia';
import {format} from 'date-fns';
import {useTheme, Theme} from '../theme';

const axisFont = matchFont({fontSize: 10, fontFamily: 'sans-serif'});
const annotationFont = matchFont({fontSize: 11, fontFamily: 'sans-serif'});
const tooltipFont = matchFont({fontSize: 12, fontFamily: 'sans-serif'});

interface DataPoint {
  timestamp: number;
  value: number;
  phase?: 'baseline' | 'burst';
}

// The regression overlay is the actual least-squares fit: slope (ppm/sec) and
// intercept both in RAW epoch-second coordinates, i.e. value(t) = intercept +
// slope * t for the same t plotted on the x axis. fluxCalc's linearRegression
// centers time internally for numerical stability but returns the intercept
// already mapped back to uncentered coordinates, so no conversion is needed
// here. (Double precision holds: slope*t ~ 1e8-1e10 carries ~1e-6 ppm of
// rounding — invisible at chart scale.)
interface Props {
  data: DataPoint[];
  label: string;
  height?: number;
  phaseBreakTimestamp?: number;
  regressionLine?: {slope: number; intercept: number};
  live?: boolean;
  domain?: {x: [number, number]};
}

export function SampleChart({
  data,
  label,
  height = 200,
  phaseBreakTimestamp,
  regressionLine,
  live,
  domain: externalDomain,
}: Props) {
  const t = useTheme();

  const baselineData = useMemo(
    () => data.filter(d => d.phase === 'baseline' || !d.phase),
    [data],
  );
  const burstData = useMemo(
    () => data.filter(d => d.phase === 'burst'),
    [data],
  );

  const regressionPoints = useMemo(() => {
    if (!regressionLine || burstData.length < 2) return [];
    const burstTs = burstData.map(d => d.timestamp);
    const startTs = Math.min(...burstTs);
    const endTs = Math.max(...burstTs);
    const {slope, intercept} = regressionLine;
    return [
      {timestamp: startTs, value: intercept + slope * startTs},
      {timestamp: endTs, value: intercept + slope * endTs},
    ];
  }, [regressionLine, burstData]);

  const chartData = useMemo(() => {
    const points: {timestamp: number; baseline: number | null; burst: number | null; regression: number | null}[] = [];

    for (const d of baselineData) {
      points.push({timestamp: d.timestamp, baseline: d.value, burst: null, regression: null});
    }
    for (const d of burstData) {
      points.push({timestamp: d.timestamp, baseline: null, burst: d.value, regression: null});
    }
    for (const d of regressionPoints) {
      points.push({timestamp: d.timestamp, baseline: null, burst: null, regression: d.value});
    }

    points.sort((a, b) => a.timestamp - b.timestamp);
    return points;
  }, [baselineData, burstData, regressionPoints]);

  const liveDomain = useMemo(() => {
    if (!live || data.length === 0) return undefined;
    const latest = data[data.length - 1].timestamp;
    const earliest = data[0].timestamp;
    return {x: [earliest, latest + 5] as [number, number]};
  }, [live, data]);

  const chartDomain = externalDomain ?? liveDomain;

  const {state: pressState, isActive} = useChartPressState({
    x: 0,
    y: {baseline: 0, burst: 0, regression: 0},
  });

  if (data.length === 0) {
    return (
      <View style={[styles.container, {height}]}>
        <Text style={[t.uiSemiBold, styles.label, {color: t.ink}]}>{label}</Text>
        <Text style={[t.uiMedium, styles.noData, {color: t.ink4}]}>No data</Text>
      </View>
    );
  }

  return (
    <View style={[styles.container, height ? {height} : styles.chartFlex]}>
      <Text style={[t.uiSemiBold, styles.label, {color: t.ink}]}>{label}</Text>
      <View style={styles.chartFlex}>
        <CartesianChart
          data={chartData}
          xKey="timestamp"
          yKeys={['baseline', 'burst', 'regression']}
          domain={chartDomain}
          domainPadding={{top: 10, bottom: 10}}
          chartPressState={pressState}
          xAxis={{
            font: axisFont,
            formatXLabel: (v: number) => format(new Date(v * 1000), 'HH:mm'),
            labelColor: t.ink3,
            lineColor: t.line2,
            tickCount: 5,
          }}
          yAxis={[{
            font: axisFont,
            labelColor: t.ink3,
            lineColor: t.line2,
            tickCount: 5,
          }]}
          frame={{
            lineColor: t.line,
          }}>
          {({points, chartBounds, xScale, yScale}) => (
            <>
              {baselineData.length > 0 && (
                <Line
                  points={points.baseline}
                  color={t.ink3}
                  strokeWidth={1.5}
                  connectMissingData={false}
                  animate={{type: 'timing', duration: 300}}
                />
              )}

              {burstData.length > 0 && (
                <Line
                  points={points.burst}
                  color={t.brand500}
                  strokeWidth={2}
                  connectMissingData={false}
                  animate={{type: 'timing', duration: 300}}
                />
              )}

              {points.baseline
                .filter(p => p.y != null && !isNaN(p.y))
                .map((p, i) => (
                  <Circle key={`b${i}`} cx={p.x} cy={p.y!} r={2} color={t.ink3} />
                ))}

              {points.burst
                .filter(p => p.y != null && !isNaN(p.y))
                .map((p, i) => (
                  <Circle key={`u${i}`} cx={p.x} cy={p.y!} r={2.5} color={t.brand500} />
                ))}

              <RegressionOverlay
                t={t}
                points={points.regression}
                regressionLine={regressionLine}
                burstData={burstData}
                xScale={xScale}
                yScale={yScale}
                chartBounds={chartBounds}
              />

              {phaseBreakTimestamp != null && (
                <PhaseSeparator
                  t={t}
                  timestamp={phaseBreakTimestamp}
                  xScale={xScale}
                  chartBounds={chartBounds}
                />
              )}

              {isActive && (
                <PressIndicator
                  t={t}
                  pressState={pressState}
                  phaseBreakTimestamp={phaseBreakTimestamp}
                  chartBounds={chartBounds}
                />
              )}
            </>
          )}
        </CartesianChart>
      </View>
    </View>
  );
}

function RegressionOverlay({
  t,
  points,
  regressionLine,
  burstData,
  xScale,
  yScale,
  chartBounds,
}: {
  t: Theme;
  points: any;
  regressionLine?: {slope: number; intercept: number};
  burstData: DataPoint[];
  xScale: any;
  yScale: any;
  chartBounds: {left: number; right: number; top: number; bottom: number};
}) {
  const {path} = useLinePath(points, {connectMissingData: true});

  if (!regressionLine || burstData.length < 2) return null;

  const burstTs = burstData.map(d => d.timestamp);
  const midTs = (Math.min(...burstTs) + Math.max(...burstTs)) / 2;
  const midVal = regressionLine.intercept + regressionLine.slope * midTs;
  const midX = xScale(midTs);
  const midY = yScale(midVal);
  const slopeText = `${(regressionLine.slope * 60).toFixed(1)} ppm/min`;

  const textWidth = slopeText.length * 7;
  const clampedX = chartBounds.right - textWidth - 6;
  const clampedY = chartBounds.bottom - 8;

  return (
    <>
      <Path path={path} color={t.green} strokeWidth={1.5} style="stroke">
        <DashPathEffect intervals={[6, 3]} />
      </Path>
      {!isNaN(midX) && !isNaN(midY) && (
        <SkiaText
          x={clampedX}
          y={clampedY}
          text={slopeText}
          font={annotationFont}
          color={t.green}
        />
      )}
    </>
  );
}

function PhaseSeparator({
  t,
  timestamp,
  xScale,
  chartBounds,
}: {
  t: Theme;
  timestamp: number;
  xScale: any;
  chartBounds: {top: number; bottom: number};
}) {
  const x = xScale(timestamp);
  if (isNaN(x)) return null;

  return (
    <>
      <SkiaLine
        p1={vec(x, chartBounds.top)}
        p2={vec(x, chartBounds.bottom)}
        color={t.ink3}
        strokeWidth={1}>
        <DashPathEffect intervals={[4, 4]} />
      </SkiaLine>
      <SkiaText
        x={x + 4}
        y={chartBounds.top + 12}
        text="Burst"
        font={annotationFont}
        color={t.ink3}
      />
    </>
  );
}

function PressIndicator({
  t,
  pressState,
  phaseBreakTimestamp,
  chartBounds,
}: {
  t: Theme;
  pressState: any;
  phaseBreakTimestamp?: number;
  chartBounds: {left: number; right: number; top: number; bottom: number};
}) {
  const xTimestamp = pressState.x.value.value;
  const inBurst = phaseBreakTimestamp != null && xTimestamp > phaseBreakTimestamp;

  const displayVal = inBurst
    ? pressState.y.burst.value.value
    : pressState.y.baseline.value.value;
  const yPos = inBurst
    ? pressState.y.burst.position.value
    : pressState.y.baseline.position.value;
  const dotColor = inBurst ? t.brand500 : t.ink3;

  if (displayVal == null || isNaN(displayVal)) return null;

  const xPos = pressState.x.position.value;
  const tooltipText = typeof displayVal === 'number' ? displayVal.toFixed(1) : String(displayVal);
  const textWidth = tooltipText.length * 8;
  const tooltipX = xPos + textWidth + 8 > chartBounds.right ? xPos - textWidth - 8 : xPos + 8;

  return (
    <>
      <Circle cx={xPos} cy={yPos} r={5} color={dotColor} />
      <SkiaText
        x={tooltipX}
        y={yPos - 8}
        text={tooltipText}
        font={tooltipFont}
        color={t.ink}
      />
    </>
  );
}

const styles = StyleSheet.create({
  container: {marginHorizontal: 16, marginVertical: 1},
  label: {fontSize: 11, marginBottom: 0, marginLeft: 4},
  noData: {fontSize: 12, textAlign: 'center', marginTop: 40},
  chartFlex: {flex: 1},
});
