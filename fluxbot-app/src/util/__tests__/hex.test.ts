// src/util/__tests__/hex.test.ts
import {parseHex, toHex, isCharSuffix} from '../hex';

describe('parseHex', () => {
  it('parses upper and lower case', () => {
    expect(parseHex('2C01')).toEqual([0x2c, 0x01]);
    expect(parseHex('2c01')).toEqual([0x2c, 0x01]);
  });
  it('rejects odd length', () => {
    expect(() => parseHex('2C0')).toThrow('even');
  });
  it('rejects non-hex', () => {
    expect(() => parseHex('2G01')).toThrow('hex');
  });
  it('rejects empty', () => {
    expect(() => parseHex('')).toThrow('empty');
  });
  it('rejects more than 20 bytes', () => {
    expect(() => parseHex('00'.repeat(21))).toThrow('20');
    expect(parseHex('00'.repeat(20))).toHaveLength(20);
  });
});

describe('toHex', () => {
  it('formats upper-case without separators', () => {
    expect(toHex(new Uint8Array([0x2c, 0x01, 0xff]))).toBe('2C01FF');
    expect(toHex([])).toBe('');
  });
});

describe('isCharSuffix', () => {
  it('accepts exactly four hex digits', () => {
    expect(isCharSuffix('0028')).toBe(true);
    expect(isCharSuffix('002a')).toBe(true);
    expect(isCharSuffix('28')).toBe(false);
    expect(isCharSuffix('00281')).toBe(false);
    expect(isCharSuffix('00G8')).toBe(false);
  });
});
