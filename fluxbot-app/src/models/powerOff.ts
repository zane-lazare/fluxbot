import {CyclePhase} from './schedule';

// Text for the Power Off (0x002D) control in Device Tools. The unit closes
// its lid, disconnects and enters System OFF; only a reed swipe wakes it.

export const POWER_OFF_TITLE = 'Switch off the unit?';

export const POWERED_OFF_MESSAGE =
  'The unit closed its lid and switched off. Swipe the magnet over the reed switch to wake it.';

export const POWER_OFF_UNSUPPORTED_MESSAGE =
  "This unit's firmware has no switch-off command. Update it to 0.22.0 or later.";

export const POWER_OFF_BUSY_MESSAGE =
  'The unit is running a test cycle or a calibration. Try again when it finishes.';

export interface PowerOffState {
  /** Cycles on the card not yet downloaded; null when the counters could not be read. */
  pendingCycles: number | null;
  /** Where the unit's clock sits in the schedule; null when unknown. */
  phase: CyclePhase | null;
}

export function powerOffMessage({pendingCycles, phase}: PowerOffState): string {
  const parts = [
    'The unit closes its lid and stops measuring. It stays off until you swipe the magnet over the reed switch.',
  ];
  if (pendingCycles === null) {
    parts.push('The number of cycles not yet downloaded could not be read.');
  } else if (pendingCycles > 0) {
    const noun = pendingCycles === 1 ? 'cycle has' : 'cycles have';
    parts.push(`${pendingCycles} ${noun} not been downloaded. They stay on the card until you wake the unit.`);
  }
  if (phase === 'baseline') {
    parts.push("A cycle's baseline is in progress; that cycle is lost.");
  }
  return parts.join('\n\n');
}

/** Offer "Download first" unless the counters show nothing is waiting. */
export function offerDownloadFirst({pendingCycles}: PowerOffState): boolean {
  return pendingCycles === null || pendingCycles > 0;
}
