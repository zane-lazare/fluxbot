import {
  ScheduleInputs,
  countdownLine,
  currentSlotWindow,
  cycleCountdown,
  downloadNote,
  msToNextDeviceMinute,
  nextSlotStart,
  openChamberLine,
  shouldWarn,
} from '../schedule';

// Local-time formatting is checked against the same Date getters, so the
// cases hold in any time zone.
const utc = (h: number, m: number, s = 0, day = 2) => Date.UTC(2026, 11, day, h, m, s) / 1000;
const hhmm = (sec: number) => {
  const local = new Date(sec * 1000);
  return [local.getHours(), local.getMinutes()].map(n => String(n).padStart(2, '0')).join(':');
};

describe('nextSlotStart', () => {
  it.each([
    ['hourly, mid-hour', utc(13, 20), 60, 0, utc(14, 0)],
    ['hourly, one second before the slot', utc(13, 59, 59), 60, 0, utc(14, 0)],
    ['hourly, offset 10, before the offset', utc(13, 5), 60, 10, utc(13, 10)],
    ['hourly, offset 10, after the offset', utc(13, 20), 60, 10, utc(14, 10)],
    ['bench 4 min interval', utc(13, 21), 4, 0, utc(13, 24)],
    ['bench 4 min interval, offset 1', utc(13, 21, 30), 4, 1, utc(13, 25)],
    ['offset larger than the interval', utc(13, 20), 30, 70, utc(13, 40)],
    ['midnight wrap, offset 0', utc(23, 58), 60, 0, utc(0, 0, 0, 3)],
    ['midnight wrap, offset 10', utc(23, 58), 60, 10, utc(0, 10, 0, 3)],
    ['daily, before the slot', utc(5, 0), 1440, 360, utc(6, 0)],
    ['daily, after the slot', utc(7, 0), 1440, 360, utc(6, 0, 0, 3)],
  ])('%s', (_name, now, interval, offset, expected) => {
    expect(nextSlotStart(now, interval, offset)).toBe(expected);
  });

  it('is one interval on when now is exactly on a slot start', () => {
    expect(nextSlotStart(utc(14, 0), 60, 0)).toBe(utc(15, 0));
  });

  it.each([
    ['null now', null, 60, 0],
    ['null interval', utc(13, 0), null, 0],
    ['null offset', utc(13, 0), 60, null],
    ['interval 0', utc(13, 0), 0, 0],
    ['interval which does not divide the day', utc(13, 0), 7, 0],
  ])('is null for %s', (_name, now, interval, offset) => {
    expect(nextSlotStart(now, interval, offset)).toBeNull();
  });
});

describe('currentSlotWindow', () => {
  it('holds the slot start and excludes the window end', () => {
    const w = {start: utc(14, 0), end: utc(14, 10)};
    expect(currentSlotWindow(utc(13, 59, 59), 60, 0, 5, 5)).toBeNull();
    expect(currentSlotWindow(utc(14, 0), 60, 0, 5, 5)).toEqual(w);
    expect(currentSlotWindow(utc(14, 9, 59), 60, 0, 5, 5)).toEqual(w);
    expect(currentSlotWindow(utc(14, 10), 60, 0, 5, 5)).toBeNull();
  });

  it('follows the bench 4/2/1 schedule, with a one-minute gap between windows', () => {
    expect(currentSlotWindow(utc(13, 22, 30), 4, 0, 2, 1)).toEqual({
      start: utc(13, 20),
      end: utc(13, 23),
    });
    expect(currentSlotWindow(utc(13, 23, 30), 4, 0, 2, 1)).toBeNull();
  });

  it('follows the offset across midnight', () => {
    expect(currentSlotWindow(utc(0, 5, 0, 3), 60, 55, 10, 5)).toEqual({
      start: utc(23, 55),
      end: utc(0, 10, 0, 3),
    });
  });

  it.each([
    ['null interval', null, 0, 5, 5],
    ['null offset', 60, null, 5, 5],
    ['null baseline', 60, 0, null, 5],
    ['null burst', 60, 0, 5, null],
    ['interval 0', 0, 0, 5, 5],
    ['interval which does not divide the day', 7, 0, 5, 5],
  ])('is null for %s', (_name, interval, offset, baseline, burst) => {
    expect(currentSlotWindow(utc(14, 1), interval, offset, baseline, burst)).toBeNull();
  });
});

// A snapshot whose unit reads `deviceSec` when the phone reads `phoneSec`.
const snapshot = (deviceSec: number, phoneSec = deviceSec): ScheduleInputs => ({
  deviceTime: deviceSec,
  clockDrift: phoneSec - deviceSec,
  wakeIntervalMin: 60,
  cycleOffsetMin: 0,
  baselineDurationMin: 5,
  burstDurationMin: 5,
});
const at = (sec: number) => cycleCountdown(snapshot(sec), sec * 1000);

describe('cycleCountdown', () => {
  it('counts down to the next slot and its lid close', () => {
    expect(at(utc(13, 48))).toEqual({
      slotStart: utc(14, 0), remainingSec: 720, due: false,
      phase: 'idle', lidCloseAt: utc(14, 5), toLidCloseSec: 1020,
    });
  });

  it('is baseline from the slot start to lid close, then burst to the end of the window', () => {
    expect(at(utc(14, 0))).toEqual({
      slotStart: utc(14, 0), remainingSec: 0, due: true,
      phase: 'baseline', lidCloseAt: utc(14, 5), toLidCloseSec: 300,
    });
    expect(at(utc(14, 4, 59))!.phase).toBe('baseline');
    expect(at(utc(14, 5))).toEqual({
      slotStart: utc(14, 0), remainingSec: 0, due: true,
      phase: 'burst', lidCloseAt: utc(14, 5), toLidCloseSec: 0,
    });
    expect(at(utc(14, 9, 59))!.phase).toBe('burst');
    expect(at(utc(14, 10))).toEqual({
      slotStart: utc(15, 0), remainingSec: 3000, due: false,
      phase: 'idle', lidCloseAt: utc(15, 5), toLidCloseSec: 3300,
    });
  });

  it("runs on the unit's clock: a unit 240 s slow opens its slot 240 s later", () => {
    const phone = utc(13, 50);
    const slow = cycleCountdown(snapshot(phone - 240, phone), phone * 1000);
    expect(slow!.remainingSec).toBe(600 + 240);
  });

  it('advances the unit clock by the time elapsed on the phone since the read', () => {
    const phone = utc(13, 50);
    const dev = snapshot(phone - 240, phone);
    expect(cycleCountdown(dev, (phone + 60) * 1000)!.remainingSec).toBe(600 + 240 - 60);
  });

  it('a time sync moves the countdown by the step written', () => {
    const phone = utc(13, 50);
    const dev = snapshot(phone - 240, phone);
    const synced = {...dev, deviceTime: phone, clockDrift: 0};
    expect(cycleCountdown(dev, phone * 1000)!.remainingSec).toBe(840);
    expect(cycleCountdown(synced, phone * 1000)!.remainingSec).toBe(600);
  });

  it('is null when the clock, interval or offset was not read, or the clock was never set', () => {
    const now = utc(13, 50);
    const dev = snapshot(now);
    const nowMs = now * 1000;
    expect(cycleCountdown(null, nowMs)).toBeNull();
    expect(cycleCountdown({...dev, deviceTime: null, clockDrift: null}, nowMs)).toBeNull();
    expect(cycleCountdown({...dev, wakeIntervalMin: null}, nowMs)).toBeNull();
    expect(cycleCountdown({...dev, cycleOffsetMin: null}, nowMs)).toBeNull();
    expect(cycleCountdown({...dev, baselineDurationMin: null}, nowMs)).toBeNull();
    expect(cycleCountdown({...dev, burstDurationMin: null}, nowMs)).toBeNull();
    const before2024 = Date.UTC(2023, 11, 31, 23, 59, 59) / 1000;
    expect(cycleCountdown(snapshot(before2024, now), nowMs)).toBeNull();
    expect(cycleCountdown(snapshot(before2024 + 1, now), nowMs)).not.toBeNull();
  });
});

describe('texts', () => {
  it('line between windows: minutes, under a minute, and a clock time past 90 min', () => {
    expect(countdownLine(at(utc(13, 48))!)).toBe('Next cycle in 12 min');
    expect(countdownLine(at(utc(13, 48, 30))!)).toBe('Next cycle in 12 min');
    expect(countdownLine(at(utc(13, 57, 59))!)).toBe('Next cycle in 3 min');
    // Every 3 hours, so a slot can be more than 90 min away.
    const threeHourly = (sec: number) =>
      cycleCountdown({...snapshot(sec), wakeIntervalMin: 180}, sec * 1000)!;
    expect(countdownLine(threeHourly(utc(13, 30)))).toBe('Next cycle in 90 min');
    expect(countdownLine(threeHourly(utc(13, 29, 59)))).toBe(`Next cycle at ${hhmm(utc(15, 0))}`);
  });

  it('warns from 7 min before lid close (5 min plus 2 min slack) until lid close', () => {
    expect(shouldWarn(at(utc(13, 57, 59))!)).toBe(false);
    expect(shouldWarn(at(utc(13, 58))!)).toBe(true);
    expect(shouldWarn(at(utc(14, 3))!)).toBe(true);
    expect(shouldWarn(at(utc(14, 4, 59))!)).toBe(true);
    expect(shouldWarn(at(utc(14, 5))!)).toBe(false);
    expect(shouldWarn(at(utc(14, 9))!)).toBe(false);
  });

  it('a long baseline warns only near its lid close, not at the slot start', () => {
    const long = (sec: number) =>
      cycleCountdown({...snapshot(sec), baselineDurationMin: 50, burstDurationMin: 10}, sec * 1000)!;
    expect(shouldWarn(long(utc(13, 55)))).toBe(false);
    expect(shouldWarn(long(utc(14, 0)))).toBe(false);
    expect(countdownLine(long(utc(14, 0)))).toBe(`Lid closes at ${hhmm(utc(14, 50))}`);
    expect(shouldWarn(long(utc(14, 42, 59)))).toBe(false);
    expect(shouldWarn(long(utc(14, 43)))).toBe(true);
  });

  it('line while warned, in the baseline and in the burst', () => {
    const warned = `Lid closes at ${hhmm(utc(14, 5))}. Disconnect now to keep this cycle's flux.`;
    expect(countdownLine(at(utc(13, 58))!)).toBe(warned);
    expect(countdownLine(at(utc(14, 3))!)).toBe(warned);
    expect(countdownLine(at(utc(14, 5))!)).toBe('This cycle is missed while connected.');
  });

  it('status line with the lid open agrees with the countdown line', () => {
    expect(openChamberLine(null)).toBe('Chamber open. Awaiting schedule.');
    expect(openChamberLine(at(utc(13, 48)))).toBe('Chamber open. Awaiting schedule.');
    expect(openChamberLine(at(utc(14, 1)))).toBe('Chamber open. Baseline paused while connected.');
    expect(openChamberLine(at(utc(14, 6)))).toBe('Chamber open.');
  });

  it('download note for the whole baseline and the warning before it, none in the burst', () => {
    const note = `The lid closes at ${hhmm(utc(14, 5))}; if the download is still running then, that cycle's flux is lost.`;
    expect(downloadNote(at(utc(13, 57, 59))!)).toBeNull();
    expect(downloadNote(at(utc(13, 58))!)).toBe(note);
    expect(downloadNote(at(utc(14, 1))!)).toBe(note);
    expect(downloadNote(at(utc(14, 5))!)).toBeNull();
    const long = cycleCountdown(
      {...snapshot(utc(14, 10)), baselineDurationMin: 50, burstDurationMin: 10}, utc(14, 10) * 1000,
    )!;
    expect(downloadNote(long)).toBe(
      `The lid closes at ${hhmm(utc(14, 50))}; if the download is still running then, that cycle's flux is lost.`,
    );
  });
});

describe('msToNextDeviceMinute', () => {
  it("is the time to the next whole minute on the unit's clock", () => {
    expect(msToNextDeviceMinute(0, utc(13, 50, 20) * 1000)).toBe(40_000);
    expect(msToNextDeviceMinute(0, utc(13, 50) * 1000)).toBe(60_000);
    // 15 s slow: the unit reads 13:50:05.
    expect(msToNextDeviceMinute(15, utc(13, 50, 20) * 1000)).toBe(55_000);
  });
});
