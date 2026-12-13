import {parseLiveReadingPayload} from '../readLiveParser';

describe('parseLiveReadingPayload', () => {
  function makePayload(
    co2: number,
    temp: number,
    hum: number,
    press: number,
    ts: number,
    flags: number,
  ): Uint8Array {
    const buf = new Uint8Array(13);
    const view = new DataView(buf.buffer);
    view.setUint16(0, co2, true);
    view.setInt16(2, temp, true);
    view.setUint16(4, hum, true);
    view.setUint16(6, press, true);
    view.setUint32(8, ts, true);
    buf[12] = flags;
    return buf;
  }

  it('parses a healthy 13-byte payload', () => {
    const data = makePayload(450, 2250, 6530, 10132, 1704067200, 0x00);
    const r = parseLiveReadingPayload(data);
    expect(r).not.toBeNull();
    expect(r!.co2Ppm).toBe(450);
    expect(r!.tempC).toBeCloseTo(22.5);
    expect(r!.humidityPct).toBeCloseTo(65.3);
    expect(r!.pressureHpa).toBeCloseTo(1013.2);
    expect(r!.timestamp).toBe(1704067200);
    expect(r!.flags).toBe(0x00);
  });

  it('parses CO2_ERROR flag', () => {
    const data = makePayload(0, 2250, 6530, 10132, 1704067200, 0x01);
    const r = parseLiveReadingPayload(data);
    expect(r!.flags).toBe(0x01);
    expect(r!.co2Ppm).toBe(0);
  });

  it('parses ENV_ERROR flag', () => {
    const data = makePayload(450, 0, 0, 0, 1704067200, 0x02);
    const r = parseLiveReadingPayload(data);
    expect(r!.flags).toBe(0x02);
    expect(r!.tempC).toBe(0);
  });

  it('parses both flags set', () => {
    const data = makePayload(0, 0, 0, 0, 1704067200, 0x03);
    const r = parseLiveReadingPayload(data);
    expect(r!.flags).toBe(0x03);
  });

  it('returns null for too-short payload', () => {
    expect(parseLiveReadingPayload(new Uint8Array(12))).toBeNull();
  });
});
