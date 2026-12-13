import {parseLiveSample} from '../LiveSampleParser';

function buildLiveSampleBytes(
  timestamp: number,
  co2: number,
  tempCx100: number,
  humidityx100: number,
  pressurex10: number,
  flags: number,
  phase: number,
  sampleIndex: number,
  sampleTotal: number,
): Uint8Array {
  const buf = new Uint8Array(16);
  const view = new DataView(buf.buffer);
  view.setUint32(0, timestamp, true);
  view.setUint16(4, co2, true);
  view.setInt16(6, tempCx100, true);
  view.setUint16(8, humidityx100, true);
  view.setUint16(10, pressurex10, true);
  buf[12] = flags;
  buf[13] = phase;
  buf[14] = sampleIndex;
  buf[15] = sampleTotal;
  return buf;
}

describe('parseLiveSample', () => {
  it('decodes a baseline sample', () => {
    const data = buildLiveSampleBytes(1704067200, 421, 2250, 6530, 10132, 0x00, 0x01, 3, 6);
    const sample = parseLiveSample(data);
    expect(sample.timestamp).toBe(1704067200);
    expect(sample.co2Ppm).toBe(421);
    expect(sample.tempC).toBeCloseTo(22.5, 2);
    expect(sample.humidityPct).toBeCloseTo(65.3, 2);
    expect(sample.pressureHpa).toBeCloseTo(1013.2, 1);
    expect(sample.flags).toBe(0x00);
    expect(sample.phase).toBe('baseline');
    expect(sample.sampleIndex).toBe(3);
    expect(sample.sampleTotal).toBe(6);
  });

  it('decodes a burst sample', () => {
    const data = buildLiveSampleBytes(1704070500, 435, 2245, 6610, 10131, 0x00, 0x02, 12, 50);
    const sample = parseLiveSample(data);
    expect(sample.co2Ppm).toBe(435);
    expect(sample.phase).toBe('burst');
    expect(sample.sampleIndex).toBe(12);
    expect(sample.sampleTotal).toBe(50);
  });

  it('decodes negative temperature', () => {
    const data = buildLiveSampleBytes(1704067200, 400, -550, 8000, 10100, 0x00, 0x01, 0, 6);
    const sample = parseLiveSample(data);
    expect(sample.tempC).toBeCloseTo(-5.5, 2);
  });

  it('decodes error flags', () => {
    const data = buildLiveSampleBytes(1704067200, 0, 2250, 6530, 10132, 0x05, 0x02, 5, 50);
    const sample = parseLiveSample(data);
    expect(sample.flags).toBe(0x05);
  });

  it('throws on short buffer', () => {
    expect(() => parseLiveSample(new Uint8Array(10))).toThrow();
  });
});
