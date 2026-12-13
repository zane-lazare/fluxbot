import {convertTemp, tempLabel, convertPressure, pressureLabel} from '../unitConvert';

describe('convertTemp', () => {
  it('returns same value for Celsius', () => {
    expect(convertTemp(22.5, 'C')).toBe(22.5);
  });

  it('converts Celsius to Fahrenheit', () => {
    expect(convertTemp(0, 'F')).toBeCloseTo(32, 5);
    expect(convertTemp(100, 'F')).toBeCloseTo(212, 5);
    expect(convertTemp(22.5, 'F')).toBeCloseTo(72.5, 5);
  });

  it('converts negative temperatures', () => {
    expect(convertTemp(-40, 'F')).toBeCloseTo(-40, 5);
  });
});

describe('tempLabel', () => {
  it('returns °C for Celsius', () => {
    expect(tempLabel('C')).toBe('°C');
  });

  it('returns °F for Fahrenheit', () => {
    expect(tempLabel('F')).toBe('°F');
  });
});

describe('convertPressure', () => {
  it('returns same value for hPa', () => {
    expect(convertPressure(1013.2, 'hPa')).toBe(1013.2);
  });

  it('returns same value for mbar (numerically equal to hPa)', () => {
    expect(convertPressure(1013.2, 'mbar')).toBe(1013.2);
  });

  it('converts hPa to mmHg', () => {
    expect(convertPressure(1013.25, 'mmHg')).toBeCloseTo(760, 0);
  });

  it('converts zero pressure', () => {
    expect(convertPressure(0, 'mmHg')).toBe(0);
  });
});

describe('pressureLabel', () => {
  it('returns the unit string', () => {
    expect(pressureLabel('hPa')).toBe('hPa');
    expect(pressureLabel('mbar')).toBe('mbar');
    expect(pressureLabel('mmHg')).toBe('mmHg');
  });
});
