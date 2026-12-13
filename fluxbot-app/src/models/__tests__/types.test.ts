import {decodeExtFlags, decodeStatusFlags, EXT_FLAGS, STATUS_FLAGS} from '../types';

describe('decodeStatusFlags', () => {
  it('returns empty array for no flags', () => {
    expect(decodeStatusFlags(0x00)).toEqual([]);
  });

  it('decodes single flag', () => {
    expect(decodeStatusFlags(STATUS_FLAGS.LOW_BATTERY)).toEqual([
      'Low battery',
    ]);
  });

  it('decodes multiple flags', () => {
    const flags = STATUS_FLAGS.LID_CLOSE_FAILED | STATUS_FLAGS.LOW_BATTERY;
    expect(decodeStatusFlags(flags)).toEqual([
      'Lid close failed',
      'Low battery',
    ]);
  });

  it('decodes all flags', () => {
    expect(decodeStatusFlags(0xff)).toHaveLength(8);
  });
});

describe('decodeExtFlags', () => {
  it('returns empty array for no flags', () => {
    expect(decodeExtFlags(0)).toEqual([]);
  });

  it('decodes TEST_CYCLE', () => {
    expect(decodeExtFlags(EXT_FLAGS.TEST_CYCLE)).toEqual(['Test cycle']);
  });

  it('decodes LID_DRIFTED', () => {
    expect(decodeExtFlags(EXT_FLAGS.LID_DRIFTED)).toEqual(['Lid drifted']);
  });

  it('decodes both flags', () => {
    expect(decodeExtFlags(0x03)).toEqual(['Test cycle', 'Lid drifted']);
  });
});
