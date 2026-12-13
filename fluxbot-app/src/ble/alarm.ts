import {ALARM_FLAGS, DeviceAlarm} from '../models/types';

/** Write this byte to the Alarm characteristic (0x0029) to acknowledge. */
export const ALARM_ACK_CODE = 0xa5;

/** Parse the 9-byte Alarm read (u8 flags, u32 lostCycles, u32 firstTs, LE). null on a short read. */
export function parseAlarm(bytes: Uint8Array): DeviceAlarm | null {
  if (bytes.length < 9) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    flags: view.getUint8(0),
    lostCycles: view.getUint32(1, true),
    firstTs: view.getUint32(5, true),
  };
}

/** Short reasons, most serious first, for the alarm banner. */
export function alarmReasons(flags: number): string[] {
  const reasons: string[] = [];
  if (flags & ALARM_FLAGS.DATA_FILE_LOST) reasons.push('data file missing or damaged');
  if (flags & ALARM_FLAGS.CYCLES_DROPPED) reasons.push('cycles not saved');
  if (flags & ALARM_FLAGS.SD_FAULT) reasons.push('SD card errors');
  return reasons;
}

/**
 * Bit 3: the unit refused the card's data file (it needs conversion, or
 * another unit wrote it). The download screen gives the specific reason
 * from 0x002A.
 */
export const FILE_REFUSED_MESSAGE =
  'The unit refused the data file on the card (it needs conversion, or another unit wrote it). The unit holds up to five cycles in memory; after that the oldest are lost until the card is converted or replaced.';

/**
 * One-paragraph banner text, e.g. "SD card problem since 31 Aug 2026:
 * cycles not saved, SD card errors. 1,084 cycles were not saved." Bit 3
 * adds FILE_REFUSED_MESSAGE, and stands alone when no other bit is set.
 */
export function alarmMessage(alarm: DeviceAlarm): string {
  const since = alarm.firstTs > 0
    ? ` since ${new Date(alarm.firstTs * 1000).toLocaleDateString('en-GB', {day: 'numeric', month: 'short', year: 'numeric'})}`
    : '';
  const reasons = alarmReasons(alarm.flags);
  const refused = (alarm.flags & ALARM_FLAGS.FILE_REFUSED) !== 0;
  const parts: string[] = [];
  if (reasons.length > 0 || !refused) {
    parts.push(reasons.length > 0
      ? `SD card problem${since}: ${reasons.join(', ')}.`
      : `SD card problem${since}.`);
  }
  if (refused) {
    parts.push(FILE_REFUSED_MESSAGE);
  }
  if (alarm.lostCycles > 0) {
    const n = alarm.lostCycles.toLocaleString('en-US');
    parts.push(`${n} ${alarm.lostCycles === 1 ? 'cycle was' : 'cycles were'} not saved.`);
  }
  return parts.join(' ');
}
