import type {ConnectedDevice} from './types';

// The unit's measurement schedule, computed in the app from values read at
// connect. Mirrors first_slot_at_or_after() and calculate_cycle_slot_start()
// in firmware/src/main.c: a slot falls on every whole UTC minute m where
// (m - cycle_offset_min) is a multiple of wake_interval_min.

// What a connected phone costs a cycle (firmware/src/main.c, resume_after_ble
// and resume_new_slots_after_ble): the unit does not sample while the link is
// up. A disconnect inside the baseline window resumes the baseline, with the
// missed samples marked as gaps, and the burst runs in full, so the flux is
// kept. Once the lid should have closed the cycle is saved Incomplete with no
// flux, so the deadline which matters is lid close, not the slot start.

/** The device screen warns this long before lid close... */
export const COUNTDOWN_WARN_MIN = 5;
/**
 * ...plus this slack, since the burst starts when the lid closes, up to one
 * baseline interval before the nominal end of the baseline window.
 */
export const LID_CLOSE_SLACK_MIN = 2;
/** Further away than this, the line gives a clock time instead of minutes. */
const CLOCK_TIME_ABOVE_MIN = 90;
/** 2024-01-01 UTC, RTC_MIN_VALID_TIMESTAMP in firmware/include/rtc.h. */
const RTC_MIN_VALID_SEC = 1704067200;

type Maybe = number | null | undefined;

// The firmware refuses an interval which does not divide the day, so any
// other value is a schedule the app cannot trust.
function validInterval(intervalMin: Maybe): intervalMin is number {
  return intervalMin != null && intervalMin > 0 && 1440 % intervalMin === 0;
}

function minutesIntoSlot(minute: number, intervalMin: number, offsetMin: number): number {
  return (((minute - offsetMin) % intervalMin) + intervalMin) % intervalMin;
}

/** The first slot start strictly after nowSec, in UTC seconds. */
export function nextSlotStart(nowSec: Maybe, intervalMin: Maybe, offsetMin: Maybe): number | null {
  if (nowSec == null || offsetMin == null || !validInterval(intervalMin)) return null;
  const minute = Math.floor(nowSec / 60);
  return (minute - minutesIntoSlot(minute, intervalMin, offsetMin) + intervalMin) * 60;
}

/** The baseline-plus-burst window holding nowSec (end exclusive), or null. */
export function currentSlotWindow(
  nowSec: Maybe,
  intervalMin: Maybe,
  offsetMin: Maybe,
  baselineMin: Maybe,
  burstMin: Maybe,
): {start: number; end: number} | null {
  if (
    nowSec == null ||
    offsetMin == null ||
    baselineMin == null ||
    burstMin == null ||
    !validInterval(intervalMin)
  ) {
    return null;
  }
  const minute = Math.floor(nowSec / 60);
  const start = (minute - minutesIntoSlot(minute, intervalMin, offsetMin)) * 60;
  const end = start + (baselineMin + burstMin) * 60;
  return nowSec < end ? {start, end} : null;
}

export type ScheduleInputs = Pick<
  ConnectedDevice,
  | 'deviceTime'
  | 'clockDrift'
  | 'wakeIntervalMin'
  | 'cycleOffsetMin'
  | 'baselineDurationMin'
  | 'burstDurationMin'
>;

/** Where the unit's clock sits in the schedule. */
export type CyclePhase = 'idle' | 'baseline' | 'burst';

export interface CycleCountdown {
  /** Start of the next slot, or of the one now due (UTC seconds). */
  slotStart: number;
  /** Seconds to slotStart; 0 when due. */
  remainingSec: number;
  /** The unit's clock is inside the slot's baseline-plus-burst window. */
  due: boolean;
  /** baseline: before the lid closes; burst: after it; idle: between windows. */
  phase: CyclePhase;
  /** The slot's nominal lid close, slotStart plus the baseline (UTC seconds). */
  lidCloseAt: number;
  /** Seconds to lidCloseAt; negative in the burst window. */
  toLidCloseSec: number;
}

/**
 * The countdown on the unit's own clock, or null when the clock or schedule
 * is unknown. clockDrift (phone minus device at the read) anchors the unit's
 * clock to the phone's. The phone's wall clock is used for the elapsed time
 * because performance.now() stands still while the phone is suspended.
 */
export function cycleCountdown(
  inputs: ScheduleInputs | null,
  phoneNowMs: number,
): CycleCountdown | null {
  if (inputs?.deviceTime == null || inputs.clockDrift == null) return null;
  if (inputs.deviceTime < RTC_MIN_VALID_SEC) return null;
  const now = phoneNowMs / 1000 - inputs.clockDrift;
  const {wakeIntervalMin, cycleOffsetMin, baselineDurationMin, burstDurationMin} = inputs;
  if (baselineDurationMin == null || burstDurationMin == null) return null;
  const baselineSec = baselineDurationMin * 60;
  const window = currentSlotWindow(
    now, wakeIntervalMin, cycleOffsetMin, baselineDurationMin, burstDurationMin,
  );
  if (window) {
    const lidCloseAt = window.start + baselineSec;
    return {
      slotStart: window.start,
      remainingSec: 0,
      due: true,
      phase: now < lidCloseAt ? 'baseline' : 'burst',
      lidCloseAt,
      toLidCloseSec: lidCloseAt - now,
    };
  }
  const next = nextSlotStart(now, wakeIntervalMin, cycleOffsetMin);
  if (next === null) return null;
  return {
    slotStart: next,
    remainingSec: next - now,
    due: false,
    phase: 'idle',
    lidCloseAt: next + baselineSec,
    toLidCloseSec: next + baselineSec - now,
  };
}

/** Time to the next whole minute on the unit's clock, when the text changes. */
export function msToNextDeviceMinute(clockDriftSec: number, phoneNowMs: number): number {
  const deviceMs = phoneNowMs - clockDriftSec * 1000;
  return 60_000 - (((deviceMs % 60_000) + 60_000) % 60_000);
}

// Rounded up, so the minutes shown are the difference between the slot's
// clock time and the unit's.
function inMinutes(remainingSec: number): string {
  return remainingSec < 60 ? 'under 1 min' : `${Math.ceil(remainingSec / 60)} min`;
}

/** "14:50" in the phone's local time. */
function clockTime(sec: number): string {
  const local = new Date(sec * 1000);
  const hh = String(local.getHours()).padStart(2, '0');
  const mm = String(local.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/** True from COUNTDOWN_WARN_MIN plus LID_CLOSE_SLACK_MIN before lid close until it. */
export function shouldWarn(c: CycleCountdown): boolean {
  return (
    c.phase !== 'burst' &&
    c.toLidCloseSec > 0 &&
    c.toLidCloseSec <= (COUNTDOWN_WARN_MIN + LID_CLOSE_SLACK_MIN) * 60
  );
}

/**
 * The device screen's status line with the lid open, agreeing with the
 * countdown line under it: the unit does not sample while connected.
 */
export function openChamberLine(c: CycleCountdown | null): string {
  if (c?.phase === 'baseline') return 'Chamber open. Baseline paused while connected.';
  if (c?.phase === 'burst') return 'Chamber open.';
  return 'Chamber open. Awaiting schedule.';
}

/** The countdown line; the device screen shows it in amber when shouldWarn. */
export function countdownLine(c: CycleCountdown): string {
  if (shouldWarn(c)) {
    return `Lid closes at ${clockTime(c.lidCloseAt)}. Disconnect now to keep this cycle's flux.`;
  }
  if (c.phase === 'baseline') return `Lid closes at ${clockTime(c.lidCloseAt)}`;
  if (c.phase === 'burst') return 'This cycle is missed while connected.';
  if (c.remainingSec > CLOCK_TIME_ABOVE_MIN * 60) {
    return `Next cycle at ${clockTime(c.slotStart)}`;
  }
  return `Next cycle in ${inMinutes(c.remainingSec)}`;
}

/**
 * The note shown for a download started now; null when the download cannot
 * cost a cycle's flux. Inside the baseline window any download may run past
 * lid close, so the note shows for the whole window.
 */
export function downloadNote(c: CycleCountdown): string | null {
  if (c.phase === 'burst') return null;
  if (c.phase === 'idle' && !shouldWarn(c)) return null;
  return `The lid closes at ${clockTime(c.lidCloseAt)}; if the download is still running then, that cycle's flux is lost.`;
}
