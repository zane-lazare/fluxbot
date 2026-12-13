/// <reference types="node" />
import {TextEncoder} from 'util';
import {crc32} from '../crc32';

describe('crc32', () => {
  it('returns 0x00000000 for empty input', () => {
    expect(crc32(new Uint8Array([]))).toBe(0x00000000);
  });

  it('computes correct CRC for ASCII "123456789"', () => {
    const input = new TextEncoder().encode('123456789');
    expect(crc32(input)).toBe(0xcbf43926);
  });

  it('computes correct CRC for single zero byte', () => {
    expect(crc32(new Uint8Array([0x00]))).toBe(0xd202ef8d);
  });

  it('computes correct CRC for all zeros (4 bytes)', () => {
    expect(crc32(new Uint8Array(4))).toBe(0x2144df1c);
  });

  it('computes correct CRC for all 0xFF (4 bytes)', () => {
    expect(crc32(new Uint8Array([0xff, 0xff, 0xff, 0xff]))).toBe(0xffffffff);
  });
});
