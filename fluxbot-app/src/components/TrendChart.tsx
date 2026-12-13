import React, {useMemo} from 'react';
import {View, Text, StyleSheet} from 'react-native';
import {CartesianChart, Line} from 'victory-native';
import {matchFont, Path, Skia} from '@shopify/react-native-skia';
import {format} from 'date-fns';
import {useTheme} from '../theme';
import {TrendBin, TrendMode} from '../models/types';

const axisFont = matchFont({fontSize: 10, fontFamily: 'sans-serif'});

export interface TrendTrace {
  key: string;
  points: {x: number; y: number}[]; // x is timestamp in seconds (spanning) or tSec (overlay)
  colorHint: number; // 0..1 used for gradient color in spanning mode; ignored otherwise
}

interface Props {
  label: string;
  mode: TrendMode;
  bins: TrendBin[];
  traces: TrendTrace[];
  height?: number;
  // When true and mode === 'overlay', show faint individual cycle lines under the band.
  showTraces?: boolean;
  // When provided in spanning mode, clamp the X axis to this [startSec, endSec]
  // window instead of auto-fitting to data. Lets the caller pin the chart to
  // the active date filter and protects the axis from samples with bad
  // timestamps. Ignored in overlay mode (overlay uses relative time).
  xRangeSec?: [number, number];
}

const COLOR_BAND = 'rgba(76, 175, 80, 0.18)';   // translucent green
const COLOR_MEDIAN = '#4CAF50';

// Low-alpha derivative of a theme hex token (#RRGGBB). Real alpha rather than
// an opaque blend so overlapping faint traces darken where they stack.
function withAlpha(hex: string, alpha: number): string {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

// Map colorHint (0..1) to a cool→warm gradient for spanning mode.
function gradientColor(t: number): string {
  // 0 = grey-blue (#5C6B8A), 1 = warm orange (#F39C12)
  const r = Math.round(0x5c + (0xf3 - 0x5c) * t);
  const g = Math.round(0x6b + (0x9c - 0x6b) * t);
  const b = Math.round(0x8a + (0x12 - 0x8a) * t);
  return `rgb(${r}, ${g}, ${b})`;
}

export function TrendChart({label, mode, bins, traces, height = 200, showTraces = false, xRangeSec}: Props) {
  const t = useTheme();
  const traceFaint = withAlpha(t.ink, 0.13);
  const hasBins = bins.length > 0;
  const hasTraces = traces.length > 0;

  // X domain. In spanning mode, prefer the caller-provided window over
  // auto-fit — see Props.xRangeSec.
  const xDomain = useMemo<[number, number] | undefined>(() => {
    if (mode === 'spanning' && xRangeSec) return xRangeSec;
    const xs: number[] = [];
    if (mode === 'overlay' && hasBins) {
      xs.push(bins[0].tSec, bins[bins.length - 1].tSec);
    }
    if ((mode === 'spanning' || (mode === 'overlay' && showTraces)) && hasTraces) {
      for (const tr of traces) {
        if (tr.points.length === 0) continue;
        xs.push(tr.points[0].x, tr.points[tr.points.length - 1].x);
      }
    }
    if (xs.length === 0) return undefined;
    return [Math.min(...xs), Math.max(...xs)];
  }, [mode, bins, traces, hasBins, hasTraces, showTraces, xRangeSec]);

  // CartesianChart derives x- and y-domain from chartData. Pass q25/median/q75 so
  // overlay mode spans the IQR band, and flatten trace points in spanning mode so
  // the y-domain reflects real values (not zeros).
  const chartData = useMemo(() => {
    if (mode === 'overlay' && hasBins) {
      return bins.map(b => ({x: b.tSec, q25: b.q25, median: b.median, q75: b.q75}));
    }
    if (mode === 'spanning' && hasTraces) {
      const out: {x: number; q25: number; median: number; q75: number}[] = [];
      for (const tr of traces) {
        for (const p of tr.points) {
          out.push({x: p.x, q25: p.y, median: p.y, q75: p.y});
        }
      }
      out.sort((a, b) => a.x - b.x);
      return out;
    }
    return [];
  }, [mode, bins, traces, hasBins, hasTraces]);

  if (!hasBins && !hasTraces) {
    return (
      <View style={[styles.container, {height}]}>
        <Text style={[t.uiSemiBold, styles.label, {color: t.ink}]}>{label}</Text>
        <Text style={[t.uiMedium, styles.noData, {color: t.ink4}]}>No data</Text>
      </View>
    );
  }

  const formatXLabel = (v: number): string => {
    if (mode === 'overlay') {
      const sign = v > 0 ? '+' : '';
      return `${sign}${Math.round(v)}s`;
    }
    return format(new Date(v * 1000), 'MMM d');
  };

  return (
    <View style={[styles.container, {height}]}>
      <Text style={[t.uiSemiBold, styles.label, {color: t.ink}]}>{label}</Text>
      <View style={styles.chartFlex}>
        <CartesianChart
          data={chartData}
          xKey="x"
          yKeys={['q25', 'median', 'q75']}
          domain={xDomain ? {x: xDomain} : undefined}
          domainPadding={{top: 10, bottom: 10}}
          xAxis={{font: axisFont, formatXLabel, labelColor: t.ink3, lineColor: t.line2, tickCount: 5}}
          yAxis={[{font: axisFont, labelColor: t.ink3, lineColor: t.line2, tickCount: 5}]}
          frame={{lineColor: t.line}}>
          {({points, xScale, yScale}) => {
            const showFaintTraces = (mode === 'spanning' && hasTraces) || (mode === 'overlay' && showTraces && hasTraces);
            return (
              <>
                {showFaintTraces &&
                  traces.map(tr => {
                    if (tr.points.length < 2) return null;
                    const builder = Skia.PathBuilder.Make();
                    let started = false;
                    for (const p of tr.points) {
                      const sx = xScale(p.x);
                      const sy = yScale(p.y);
                      if (!Number.isFinite(sx) || !Number.isFinite(sy)) continue;
                      if (!started) { builder.moveTo(sx, sy); started = true; }
                      else { builder.lineTo(sx, sy); }
                    }
                    const path = builder.build();
                    const color = mode === 'spanning' ? gradientColor(tr.colorHint) : traceFaint;
                    return <Path key={tr.key} path={path} color={color} style="stroke" strokeWidth={1} />;
                  })}

                {mode === 'overlay' && hasBins && (
                  <>
                    {/* IQR band: closed polygon q75 →→ q25 ←← */}
                    {(() => {
                      const builder = Skia.PathBuilder.Make();
                      let started = false;
                      for (const b of bins) {
                        const sx = xScale(b.tSec);
                        const sy = yScale(b.q75);
                        if (!Number.isFinite(sx) || !Number.isFinite(sy)) continue;
                        if (!started) { builder.moveTo(sx, sy); started = true; }
                        else { builder.lineTo(sx, sy); }
                      }
                      for (let i = bins.length - 1; i >= 0; i--) {
                        const b = bins[i];
                        const sx = xScale(b.tSec);
                        const sy = yScale(b.q25);
                        if (!Number.isFinite(sx) || !Number.isFinite(sy)) continue;
                        builder.lineTo(sx, sy);
                      }
                      builder.close();
                      const path = builder.build();
                      return <Path path={path} color={COLOR_BAND} style="fill" />;
                    })()}

                    {/* Median line: use the points that CartesianChart already mapped */}
                    <Line points={points.median} color={COLOR_MEDIAN} strokeWidth={2} connectMissingData={false} />
                  </>
                )}
              </>
            );
          }}
        </CartesianChart>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {paddingHorizontal: 4, paddingVertical: 4},
  label: {fontSize: 11, marginLeft: 8, marginBottom: 2},
  noData: {textAlign: 'center', flex: 1, marginTop: 30, fontSize: 12},
  chartFlex: {flex: 1},
});
