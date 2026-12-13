import {parseCycleRecord} from '../CycleParser';
import {crc32} from '../crc32';

function buildSample(
  timestamp: number,
  co2: number,
  tempCx100: number,
  humidityx100: number,
  pressurex10: number,
  flags: number,
): Uint8Array {
  const buf = new Uint8Array(13);
  const view = new DataView(buf.buffer);
  view.setUint32(0, timestamp, true);
  view.setUint16(4, co2, true);
  view.setInt16(6, tempCx100, true);
  view.setUint16(8, humidityx100, true);
  view.setUint16(10, pressurex10, true);
  buf[12] = flags;
  return buf;
}

function buildCycleRecord(
  startTs: number,
  baselineCount: number,
  burstCount: number,
  statusFlags: number,
  extFlags: number,
  baselineSamples: Uint8Array[],
  burstSamples: Uint8Array[],
): Uint8Array {
  const headerSize = 10;
  const sampleSize = 13;
  const dataSize = headerSize + (baselineCount + burstCount) * sampleSize;
  const totalSize = dataSize + 4;
  const buf = new Uint8Array(totalSize);
  const view = new DataView(buf.buffer);
  view.setUint32(0, startTs, true);
  view.setUint16(4, baselineCount, true);
  view.setUint16(6, burstCount, true);
  buf[8] = statusFlags;
  buf[9] = extFlags;
  let offset = 10;
  for (const s of baselineSamples) { buf.set(s, offset); offset += sampleSize; }
  for (const s of burstSamples) { buf.set(s, offset); offset += sampleSize; }
  const crcValue = crc32(buf.slice(0, dataSize));
  view.setUint32(dataSize, crcValue, true);
  return buf;
}

const CYCLE_EXT_FLAG_V3 = 0x80;

function buildV3CycleRecord(opts: {
  startTimestamp?: number;
  statusFlags?: number;
  extFlags?: number;
  batteryMv?: number;
  baselineSamples?: Uint8Array[];
  burstSamples?: Uint8Array[];
}): Uint8Array {
  const baselineSamples = opts.baselineSamples ?? [];
  const burstSamples = opts.burstSamples ?? [];
  const headerSize = 15;
  const sampleSize = 13;
  const crcSize = 4;
  const total = headerSize + (baselineSamples.length + burstSamples.length) * sampleSize + crcSize;

  const buf = new Uint8Array(total);
  const view = new DataView(buf.buffer);

  view.setUint32(0, opts.startTimestamp ?? 1_700_000_000, true);
  view.setUint16(4, baselineSamples.length, true);
  view.setUint16(6, burstSamples.length, true);
  view.setUint8(8, opts.statusFlags ?? 0);
  view.setUint8(9, (opts.extFlags ?? 0) | CYCLE_EXT_FLAG_V3);
  view.setUint8(10, 0x03);                              // format_version
  view.setUint16(11, opts.batteryMv ?? 0, true);
  view.setUint16(13, 0, true);   /* v3 burst_end byte — value no longer asserted */

  let offset = headerSize;
  for (const s of [...baselineSamples, ...burstSamples]) {
    buf.set(s, offset);
    offset += sampleSize;
  }
  const crc = crc32(buf.slice(0, offset));
  view.setUint32(offset, crc, true);

  return buf;
}

const CYCLE_EXT_FLAG_V4 = 0x40;

function buildV4CycleRecord(opts: {
  baselineCount?: number;
  burstCount?: number;
  statusFlags?: number;
  extFlags?: number;
  batteryMv?: number;
} = {}): Uint8Array {
  const baselineCount = opts.baselineCount ?? 1;
  const burstCount = opts.burstCount ?? 1;
  const totalSamples = baselineCount + burstCount;
  const headerSize = 13;
  const sampleSize = 13;
  const crcSize = 4;
  const total = headerSize + totalSamples * sampleSize + crcSize;

  const buf = new Uint8Array(total);
  const view = new DataView(buf.buffer);

  view.setUint32(0, 1700000000, true);                  // start_timestamp
  view.setUint16(4, baselineCount, true);
  view.setUint16(6, burstCount, true);
  view.setUint8(8, opts.statusFlags ?? 0);
  view.setUint8(9, (opts.extFlags ?? 0) | CYCLE_EXT_FLAG_V4); // CYCLE_EXT_FLAG_V4
  view.setUint8(10, 0x04);                              // format_version
  view.setUint16(11, opts.batteryMv ?? 0, true);

  // samples are zero-filled by default (Uint8Array initialises to 0)
  const samplesEnd = headerSize + totalSamples * sampleSize;
  const crc = crc32(buf.slice(0, samplesEnd));
  view.setUint32(samplesEnd, crc, true);

  return buf;
}

describe('CycleParser', () => {
  const ts = 1700000000;

  describe('valid cycle with baseline and burst', () => {
    const baseline = buildSample(ts, 420, 2350, 6500, 10130, 0x00);
    const burst = buildSample(ts + 60, 450, 2400, 6200, 10125, 0x00);
    const record = buildCycleRecord(ts, 1, 1, 0x00, 0x00, [baseline], [burst]);

    it('parses header fields', () => {
      const cycle = parseCycleRecord(record, 42);
      expect(cycle.cycleNumber).toBe(42);
      expect(cycle.startTimestamp).toBe(ts);
      expect(cycle.baselineCount).toBe(1);
      expect(cycle.burstCount).toBe(1);
      expect(cycle.statusFlags).toBe(0x00);
      expect(cycle.extFlags).toBe(0x00);
      expect(cycle.isTestCycle).toBe(false);
    });

    it('parses baseline sample with correct decoding', () => {
      const cycle = parseCycleRecord(record, 42);
      expect(cycle.baselineSamples).toHaveLength(1);
      const s = cycle.baselineSamples[0];
      expect(s.timestamp).toBe(ts);
      expect(s.co2Ppm).toBe(420);
      expect(s.tempC).toBeCloseTo(23.5, 2);
      expect(s.humidityPct).toBeCloseTo(65.0, 2);
      expect(s.pressureHpa).toBeCloseTo(1013.0, 1);
      expect(s.flags).toBe(0x00);
      expect(s.isValid).toBe(true);
      expect(s.isBleGap).toBe(false);
    });

    it('parses burst sample', () => {
      const cycle = parseCycleRecord(record, 42);
      const s = cycle.burstSamples[0];
      expect(s.timestamp).toBe(ts + 60);
      expect(s.co2Ppm).toBe(450);
      expect(s.tempC).toBeCloseTo(24.0, 2);
    });

    it('validates CRC', () => {
      expect(parseCycleRecord(record, 42).crcValid).toBe(true);
    });

    it('preserves raw data', () => {
      expect(parseCycleRecord(record, 42).rawData).toEqual(record);
    });
  });

  describe('realistic 55-baseline 50-burst cycle', () => {
    const baselines: Uint8Array[] = [];
    for (let i = 0; i < 55; i++) {
      baselines.push(buildSample(ts + i * 60, 410 + i, 2300, 6000, 10130, 0x00));
    }
    const bursts: Uint8Array[] = [];
    for (let i = 0; i < 50; i++) {
      bursts.push(buildSample(ts + 3300 + i * 30, 420 + i * 2, 2350, 6100, 10125, 0x00));
    }
    const record = buildCycleRecord(ts, 55, 50, 0x00, 0x00, baselines, bursts);

    it('has correct total size: 10 + 105*13 + 4 = 1379 bytes', () => {
      expect(record.length).toBe(1379);
    });

    it('parses all 55 baseline and 50 burst samples', () => {
      const cycle = parseCycleRecord(record, 1000);
      expect(cycle.baselineSamples).toHaveLength(55);
      expect(cycle.burstSamples).toHaveLength(50);
      expect(cycle.baselineSamples[0].co2Ppm).toBe(410);
      expect(cycle.baselineSamples[54].co2Ppm).toBe(464);
      expect(cycle.burstSamples[49].co2Ppm).toBe(518);
    });

    it('validates CRC for large cycle', () => {
      expect(parseCycleRecord(record, 1000).crcValid).toBe(true);
    });
  });

  describe('CRC failure', () => {
    it('detects corrupted sample data', () => {
      const sample = buildSample(ts, 420, 2350, 6500, 10130, 0x00);
      const record = buildCycleRecord(ts, 1, 0, 0x00, 0x00, [sample], []);
      const corrupted = new Uint8Array(record);
      corrupted[14] ^= 0xff;
      expect(parseCycleRecord(corrupted, 1).crcValid).toBe(false);
    });

    it('detects corrupted CRC footer', () => {
      const sample = buildSample(ts, 420, 2350, 6500, 10130, 0x00);
      const record = buildCycleRecord(ts, 1, 0, 0x00, 0x00, [sample], []);
      const corrupted = new Uint8Array(record);
      corrupted[corrupted.length - 1] ^= 0x01;
      expect(parseCycleRecord(corrupted, 1).crcValid).toBe(false);
    });
  });

  describe('sample flags', () => {
    it('marks valid sample (flags=0x00)', () => {
      const sample = buildSample(ts, 420, 2350, 6500, 10130, 0x00);
      const record = buildCycleRecord(ts, 1, 0, 0x00, 0x00, [sample], []);
      const s = parseCycleRecord(record, 1).baselineSamples[0];
      expect(s.isValid).toBe(true);
      expect(s.isBleGap).toBe(false);
    });

    it('marks CO2 error (flags=0x01) as invalid', () => {
      const sample = buildSample(ts, 0, 0, 0, 0, 0x01);
      const record = buildCycleRecord(ts, 1, 0, 0x00, 0x00, [sample], []);
      const s = parseCycleRecord(record, 1).baselineSamples[0];
      expect(s.isValid).toBe(false);
      expect(s.flags).toBe(0x01);
    });

    it('marks ENV error (flags=0x02) as invalid', () => {
      const sample = buildSample(ts, 420, 0, 0, 0, 0x02);
      const record = buildCycleRecord(ts, 1, 0, 0x00, 0x00, [sample], []);
      const s = parseCycleRecord(record, 1).baselineSamples[0];
      expect(s.isValid).toBe(false);
      expect(s.flags).toBe(0x02);
    });

    it('marks range error (flags=0x04) as invalid', () => {
      const sample = buildSample(ts, 420, 2350, 6500, 10130, 0x04);
      const record = buildCycleRecord(ts, 1, 0, 0x00, 0x00, [sample], []);
      expect(parseCycleRecord(record, 1).baselineSamples[0].isValid).toBe(false);
    });

    it('recognizes BLE gap marker (flags=0x08)', () => {
      const sample = buildSample(ts, 0, 0, 0, 0, 0x08);
      const record = buildCycleRecord(ts, 1, 0, 0x00, 0x00, [sample], []);
      const s = parseCycleRecord(record, 1).baselineSamples[0];
      expect(s.isBleGap).toBe(true);
      expect(s.isValid).toBe(false);
    });
  });

  describe('status and extension flags', () => {
    it('decodes test cycle from ext_flags bit 0', () => {
      const record = buildCycleRecord(ts, 0, 0, 0x00, 0x01, [], []);
      expect(parseCycleRecord(record, 1).isTestCycle).toBe(true);
    });

    it('preserves combined status flags', () => {
      const record = buildCycleRecord(ts, 0, 0, 0x41, 0x00, [], []);
      expect(parseCycleRecord(record, 1).statusFlags).toBe(0x41);
    });
  });

  describe('negative temperature', () => {
    it('correctly decodes negative int16 temperature', () => {
      const sample = buildSample(ts, 420, -550, 6500, 10130, 0x00);
      const record = buildCycleRecord(ts, 1, 0, 0x00, 0x00, [sample], []);
      expect(parseCycleRecord(record, 1).baselineSamples[0].tempC).toBeCloseTo(-5.5, 2);
    });
  });

  describe('zero-sample cycle', () => {
    it('parses header-only cycle', () => {
      const record = buildCycleRecord(ts, 0, 0, 0x80, 0x01, [], []);
      const cycle = parseCycleRecord(record, 5);
      expect(cycle.baselineSamples).toHaveLength(0);
      expect(cycle.burstSamples).toHaveLength(0);
      expect(cycle.statusFlags).toBe(0x80);
      expect(cycle.isTestCycle).toBe(true);
      expect(cycle.crcValid).toBe(true);
    });
  });

  describe('truncated data', () => {
    it('throws on data shorter than header + CRC', () => {
      expect(() => parseCycleRecord(new Uint8Array(12), 1)).toThrow();
    });

    it('throws when sample data is truncated', () => {
      const buf = new Uint8Array(18);
      const view = new DataView(buf.buffer);
      view.setUint32(0, ts, true);
      view.setUint16(4, 1, true);
      view.setUint16(6, 0, true);
      expect(() => parseCycleRecord(buf, 1)).toThrow();
    });
  });

  describe('format v3 (battery fields)', () => {
    it('parses batteryMv from v3 header', () => {
      const record = buildV3CycleRecord({batteryMv: 12100});
      const cycle = parseCycleRecord(record, 1);
      expect(cycle.batteryMv).toBe(12100);
      expect(cycle.crcValid).toBe(true);
    });

    it('returns null batteryMv for v2 cycles', () => {
      const record = buildCycleRecord(1_700_000_000, 0, 0, 0x00, 0x00, [], []);
      const cycle = parseCycleRecord(record, 1);
      expect(cycle.batteryMv).toBeNull();
    });
  });

  describe('v4 cycle parsing', () => {
    it('parses batteryMv from v4 header (13 bytes)', () => {
      const record = buildV4CycleRecord({batteryMv: 12100});
      const cycle = parseCycleRecord(record, 1);

      expect(cycle.batteryMv).toBe(12100);
    });

    it('parses sample offsets correctly with 13-byte header', () => {
      const record = buildV4CycleRecord({
        baselineCount: 2,
        burstCount: 3,
        batteryMv: 11500,
      });
      const cycle = parseCycleRecord(record, 1);

      expect(cycle.baselineSamples).toHaveLength(2);
      expect(cycle.burstSamples).toHaveLength(3);
      expect(cycle.crcValid).toBe(true);
    });

    it('rejects truncated v4 cycles', () => {
      const buf = new Uint8Array(10);
      /* set the v4 ext flag but truncate before full header */
      new DataView(buf.buffer).setUint8(9, 0x40);
      expect(() => parseCycleRecord(buf, 1)).toThrow();
    });
  });
});
