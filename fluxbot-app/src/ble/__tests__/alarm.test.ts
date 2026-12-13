import {alarmMessage, alarmReasons, parseAlarm, FILE_REFUSED_MESSAGE} from '../alarm';
import {ALARM_FLAGS} from '../../models/types';

describe('parseAlarm', () => {
  it('parses flags, lost cycles and first time (LE)', () => {
    // flags 0x05, lostCycles 1084 (0x0000043C), firstTs 1788134400 (0x6A94C400)
    const bytes = new Uint8Array([0x05, 0x3c, 0x04, 0x00, 0x00, 0x00, 0xc4, 0x94, 0x6a]);
    expect(parseAlarm(bytes)).toEqual({flags: 0x05, lostCycles: 1084, firstTs: 1788134400});
  });

  it('returns null on a short read', () => {
    expect(parseAlarm(new Uint8Array([0x01, 0x02]))).toBeNull();
  });
});

describe('alarmReasons', () => {
  it('lists the most serious reason first', () => {
    expect(alarmReasons(ALARM_FLAGS.SD_FAULT | ALARM_FLAGS.DATA_FILE_LOST)).toEqual([
      'data file missing or damaged',
      'SD card errors',
    ]);
  });
});

describe('alarmMessage', () => {
  it('names the start date, the reasons and the lost cycle count', () => {
    const msg = alarmMessage({
      flags: ALARM_FLAGS.SD_FAULT | ALARM_FLAGS.CYCLES_DROPPED,
      lostCycles: 1084,
      firstTs: 1788134400,  // 2026-08-31 00:00 UTC
    });
    expect(msg).toContain('SD card problem since');
    expect(msg).toContain('2026');
    expect(msg).toContain('cycles not saved, SD card errors.');
    expect(msg).toContain('1,084 cycles were not saved.');
  });

  it('uses the singular for one lost cycle and omits an unknown date', () => {
    expect(alarmMessage({flags: ALARM_FLAGS.CYCLES_DROPPED, lostCycles: 1, firstTs: 0}))
      .toBe('SD card problem: cycles not saved. 1 cycle was not saved.');
  });
});

describe('alarmMessage with bit 3 (data file refused)', () => {
  it('stands alone when no other bit is set', () => {
    expect(alarmMessage({flags: ALARM_FLAGS.FILE_REFUSED, lostCycles: 0, firstTs: 0})).toBe(FILE_REFUSED_MESSAGE);
  });

  it('follows the other reasons and precedes the lost count', () => {
    const msg = alarmMessage({flags: ALARM_FLAGS.FILE_REFUSED | ALARM_FLAGS.CYCLES_DROPPED, lostCycles: 3, firstTs: 0});
    expect(msg).toBe(`SD card problem: cycles not saved. ${FILE_REFUSED_MESSAGE} 3 cycles were not saved.`);
  });

  it('says the unit holds five cycles, not that nothing is lost', () => {
    expect(FILE_REFUSED_MESSAGE).toContain('up to five cycles');
    expect(FILE_REFUSED_MESSAGE).not.toMatch(/Nothing is lost/);
  });
});
