import React from 'react';
import Svg, {Circle, G, Line, Path, Rect} from 'react-native-svg';
import {useTheme} from '../theme';

export type FluxBotPose =
  | 'idle' | 'listen' | 'sniff' | 'sleep' | 'alert'
  | 'busy' | 'error' | 'download' | 'connect';

interface Props {
  pose?: FluxBotPose;
  size?: number;
  stroke?: string;
  accent?: string;
  withGround?: boolean;
}

type BeaconHue = 'line' | 'green' | 'amber' | 'red' | 'brand' | 'beacon';

interface Posture {
  tilt: number;
  visor: 'neutral' | 'happy' | 'closed' | 'wide' | 'x' | 'arrow';
  beacon: 'on' | 'off' | 'flash' | 'cycle';
  beaconHue: BeaconHue;
  body: 'stand' | 'lean' | 'slump';
  tag: string;
}

const POSES: Record<FluxBotPose, Posture> = {
  idle:     {tilt: 0,   visor: 'neutral', beacon: 'on',    beaconHue: 'beacon', body: 'stand', tag: 'Idle'},
  listen:   {tilt: -8,  visor: 'neutral', beacon: 'on',    beaconHue: 'line',   body: 'stand', tag: 'Listening'},
  sniff:    {tilt: 10,  visor: 'happy',   beacon: 'on',    beaconHue: 'green',  body: 'lean',  tag: 'Sampling'},
  sleep:    {tilt: 6,   visor: 'closed',  beacon: 'off',   beaconHue: 'line',   body: 'slump', tag: 'Asleep'},
  alert:    {tilt: -4,  visor: 'wide',    beacon: 'flash', beaconHue: 'amber',  body: 'stand', tag: 'Alert'},
  busy:     {tilt: 0,   visor: 'neutral', beacon: 'cycle', beaconHue: 'line',   body: 'stand', tag: 'Busy'},
  error:    {tilt: -6,  visor: 'x',       beacon: 'flash', beaconHue: 'red',    body: 'stand', tag: 'Error'},
  download: {tilt: 0,   visor: 'arrow',   beacon: 'on',    beaconHue: 'line',   body: 'stand', tag: 'Downloading'},
  connect:  {tilt: -2,  visor: 'wide',    beacon: 'flash', beaconHue: 'green',  body: 'stand', tag: 'Connected'},
};

export function FluxBot({
  pose = 'idle',
  size = 56,
  stroke,
  accent,
  withGround = false,
}: Props) {
  const t = useTheme();
  const strokeCol = stroke ?? t.ink;
  const accentCol = accent ?? t.brand500;
  const p = POSES[pose];
  const sw = 2.4;

  const beaconHueColor: Record<BeaconHue, string> = {
    line: strokeCol,
    green: t.greenAccent,
    amber: t.amberAccent,
    red: t.redAccent,
    brand: accentCol,
    beacon: t.beacon,
  };
  const bCol = beaconHueColor[p.beaconHue];

  const cx = 50, cy = 42;
  const visorEye = renderVisor(p.visor, cx, cy, accentCol, sw);

  const bx = 50, by = 14;
  const beaconSvg = renderBeacon(p.beacon, bx, by, bCol, strokeCol, sw);

  const bodyPath =
    p.body === 'slump' ? 'M 30 62 Q 30 90 40 95 L 60 95 Q 70 90 70 62 Z' :
    p.body === 'lean'  ? 'M 32 62 Q 28 84 38 92 L 62 92 Q 72 84 68 62 Z'
                       : 'M 32 62 Q 30 86 38 92 L 62 92 Q 70 86 68 62 Z';

  return (
    <Svg viewBox="0 0 100 100" width={size} height={size}>
      {withGround && (
        <Line x1={10} y1={96} x2={90} y2={96} stroke={strokeCol} strokeOpacity={0.25} strokeWidth={1.5} strokeDasharray="2 3" />
      )}
      <Path d={bodyPath} fill="none" stroke={strokeCol} strokeWidth={sw} strokeLinejoin="round" />
      <Rect x={64} y={70} width={12} height={18} rx={2} fill="none" stroke={strokeCol} strokeWidth={sw} />
      <Circle cx={70} cy={79} r={1.5} fill={accentCol} />
      <G transform={`rotate(${p.tilt} 50 48)`}>
        <Line x1={50} y1={28} x2={50} y2={18} stroke={strokeCol} strokeWidth={sw} strokeLinecap="round" />
        {beaconSvg}
        <Path d="M 30 48 Q 30 28 50 28 Q 70 28 70 48 L 70 58 Q 70 62 66 62 L 34 62 Q 30 62 30 58 Z"
              fill="none" stroke={strokeCol} strokeWidth={sw} strokeLinejoin="round" />
        <Path d="M 36 46 Q 36 36 50 36 Q 64 36 64 46 L 64 50 Q 64 52 62 52 L 38 52 Q 36 52 36 50 Z"
              fill="none" stroke={strokeCol} strokeWidth={sw} strokeLinejoin="round" />
        {visorEye}
        <Line x1={34} y1={62} x2={66} y2={62} stroke={strokeCol} strokeWidth={sw} strokeLinecap="round" />
      </G>
    </Svg>
  );
}

function renderVisor(visor: Posture['visor'], cx: number, cy: number, accent: string, sw: number) {
  switch (visor) {
    case 'neutral': return <Circle cx={cx} cy={cy} r={3.2} fill={accent} />;
    case 'happy':   return <Path d={`M ${cx-5} ${cy+1} q 5 -5 10 0`} stroke={accent} strokeWidth={sw} fill="none" strokeLinecap="round" />;
    case 'closed':  return <Path d={`M ${cx-5} ${cy+1} q 5 4 10 0`} stroke={accent} strokeWidth={sw} fill="none" strokeLinecap="round" />;
    case 'wide':    return (
      <G>
        <Circle cx={cx} cy={cy} r={4.5} fill="none" stroke={accent} strokeWidth={sw} />
        <Circle cx={cx} cy={cy} r={1.6} fill={accent} />
      </G>
    );
    case 'x':       return <Path d={`M ${cx-4} ${cy-4} L ${cx+4} ${cy+4} M ${cx+4} ${cy-4} L ${cx-4} ${cy+4}`} stroke={accent} strokeWidth={sw} strokeLinecap="round" fill="none" />;
    case 'arrow':   return <Path d={`M ${cx} ${cy-5} L ${cx} ${cy+4} M ${cx-3} ${cy+1} L ${cx} ${cy+4} L ${cx+3} ${cy+1}`} stroke={accent} strokeWidth={sw} strokeLinecap="round" strokeLinejoin="round" fill="none" />;
  }
}

function renderBeacon(beacon: Posture['beacon'], bx: number, by: number, bCol: string, strokeCol: string, sw: number) {
  switch (beacon) {
    case 'on':    return <Circle cx={bx} cy={by} r={3.2} fill={bCol} />;
    case 'off':   return <Circle cx={bx} cy={by} r={3.2} fill="none" stroke={strokeCol} strokeWidth={sw} />;
    case 'flash': return (
      <G>
        <Circle cx={bx} cy={by} r={3.2} fill={bCol} />
        <Circle cx={bx} cy={by} r={6.5} fill="none" stroke={bCol} strokeWidth={1.5} opacity={0.5} />
        <Circle cx={bx} cy={by} r={10}  fill="none" stroke={bCol} strokeWidth={1}   opacity={0.25} />
      </G>
    );
    case 'cycle': return (
      <G>
        <Circle cx={bx} cy={by} r={3.2} fill={bCol} />
        <Path d={`M ${bx-6} ${by} a 6 6 0 1 1 6 6`} fill="none" stroke={bCol} strokeWidth={sw} strokeLinecap="round" />
      </G>
    );
  }
}
