import {
  CAL_RECORD_SIZE,
  calibrationCsvText,
  calibrationDate,
  lastCalibratedText,
  parseCalRecord,
  sameCalibration,
  CalibrationRecord,
} from '../calRecord';

// Build a 0x002B read the way the firmware packs struct cal_record.
function packRecord(f: {
  version?: number; kind?: number; result?: number; flags?: number;
  timestamp?: number; before?: number; after?: number;
  pressure10?: number; temp100?: number; fw?: [number, number, number];
}): Uint8Array {
  const b = new Uint8Array(CAL_RECORD_SIZE);
  const v = new DataView(b.buffer);
  v.setUint8(0, f.version ?? 1);
  v.setUint8(1, f.kind ?? 1);
  v.setUint8(2, f.result ?? 2);
  v.setUint8(3, f.flags ?? 0x0f);
  v.setUint32(4, f.timestamp ?? 1796220300, true);
  v.setUint16(8, f.before ?? 412, true);
  v.setUint16(10, f.after ?? 401, true);
  v.setUint16(12, f.pressure10 ?? 10123, true);
  v.setInt16(14, f.temp100 ?? 2140, true);
  const fw = f.fw ?? [0, 19, 0];
  v.setUint8(16, fw[0]);
  v.setUint8(17, fw[1]);
  v.setUint8(18, fw[2]);
  return b;
}

describe('parseCalRecord', () => {
  it('decodes every field of a full record', () => {
    expect(parseCalRecord(packRecord({}))).toEqual({
      kind: 1,
      result: 2,
      flags: 0x0f,
      timestamp: 1796220300,
      rtcValid: true,
      co2BeforePpm: 412,
      co2AfterPpm: 401,
      pressureHpa: 1012.3,
      temperatureC: 21.4,
      firmwareVersion: '0.19.0',
    });
  });

  it('decodes a negative temperature', () => {
    const rec = parseCalRecord(packRecord({temp100: -525})) as CalibrationRecord;
    expect(rec.temperatureC).toBeCloseTo(-5.25, 5);
  });

  it('nulls readings the device marked invalid', () => {
    const rec = parseCalRecord(packRecord({flags: 0x00})) as CalibrationRecord;
    expect(rec.co2BeforePpm).toBeNull();
    expect(rec.co2AfterPpm).toBeNull();
    expect(rec.pressureHpa).toBeNull();
    expect(rec.temperatureC).toBeNull();
    expect(rec.rtcValid).toBe(false);
  });

  it("returns 'none' for version 0 (no calibration recorded)", () => {
    expect(parseCalRecord(new Uint8Array(CAL_RECORD_SIZE))).toBe('none');
  });

  it('returns null on a short read', () => {
    expect(parseCalRecord(packRecord({}).slice(0, 18))).toBeNull();
    expect(parseCalRecord(new Uint8Array(0))).toBeNull();
  });

  it('reads the first 19 bytes of a longer, later layout', () => {
    const longer = new Uint8Array(24);
    longer.set(packRecord({version: 2}));
    expect((parseCalRecord(longer) as CalibrationRecord).co2AfterPpm).toBe(401);
  });

  it('honours a byte offset into a larger buffer', () => {
    const outer = new Uint8Array(CAL_RECORD_SIZE + 3);
    outer.set(packRecord({before: 999}), 3);
    const rec = parseCalRecord(outer.subarray(3)) as CalibrationRecord;
    expect(rec.co2BeforePpm).toBe(999);
  });
});

describe('text helpers', () => {
  const rec = parseCalRecord(packRecord({})) as CalibrationRecord;

  it('lastCalibratedText covers record, none and unknown', () => {
    expect(lastCalibratedText(rec)).toBe(`${calibrationDate(rec)}, fresh-air calibration`);
    expect(lastCalibratedText('none')).toBe('Never');
    expect(lastCalibratedText(null)).toBe('Unknown');
  });

  it('names failed and factory outcomes', () => {
    expect(lastCalibratedText({...rec, result: 3})).toMatch(/fresh-air calibration failed$/);
    expect(lastCalibratedText({...rec, kind: 2, result: 4})).toMatch(/factory calibration restored$/);
    expect(lastCalibratedText({...rec, kind: 2, result: 3})).toMatch(/factory restore failed$/);
  });

  it('does not show a date from an unset clock', () => {
    expect(calibrationDate({...rec, rtcValid: false})).toBe('date unknown');
  });

  it('calibrationCsvText gives ISO time, both readings, pressure, temperature and firmware', () => {
    expect(calibrationCsvText(rec)).toBe(
      `${new Date(1796220300 * 1000).toISOString()}, fresh-air calibration, CO2 before 412 ppm, after 401 ppm, pressure 1012.3 hPa, temperature 21.40 °C, firmware 0.19.0`,
    );
  });

  it('calibrationCsvText marks missing readings and an unset clock', () => {
    const text = calibrationCsvText({
      ...rec, rtcValid: false, co2AfterPpm: null, pressureHpa: null, temperatureC: null,
    });
    expect(text).toBe(
      'clock not set (device time 1796220300), fresh-air calibration, CO2 before 412 ppm, after n/a, pressure n/a, temperature n/a, firmware 0.19.0',
    );
  });
});

describe('sameCalibration', () => {
  const rec = parseCalRecord(packRecord({})) as CalibrationRecord;
  it('matches on time, kind and result', () => {
    expect(sameCalibration(rec, {...rec, co2AfterPpm: 1})).toBe(true);
    expect(sameCalibration(rec, {...rec, timestamp: rec.timestamp + 1})).toBe(false);
    expect(sameCalibration(rec, {...rec, result: 3})).toBe(false);
    expect(sameCalibration(rec, 'none')).toBe(false);
    expect(sameCalibration('none', 'none')).toBe(true);
    expect(sameCalibration(null, null)).toBe(true);
  });
});
