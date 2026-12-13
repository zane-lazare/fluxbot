import {useEffect, useReducer} from 'react';
import {AppState} from 'react-native';
import {
  CycleCountdown,
  ScheduleInputs,
  cycleCountdown,
  msToNextDeviceMinute,
} from '../models/schedule';

/**
 * The countdown to the unit's next cycle slot, recomputed on every render
 * and re-rendered on each whole minute of the unit's clock. The timer runs
 * only while `active` and the app is in the foreground; on return the
 * countdown is recomputed from its anchor, so no ticks are missed.
 */
export function useCycleCountdown(
  inputs: ScheduleInputs | null,
  active: boolean,
): CycleCountdown | null {
  const [, tick] = useReducer((n: number) => n + 1, 0);
  const clockDrift = inputs?.clockDrift ?? null;

  useEffect(() => {
    if (!active || clockDrift === null) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    const arm = () => {
      timer = setTimeout(() => {
        tick();
        arm();
      }, msToNextDeviceMinute(clockDrift, Date.now()));
    };
    arm();
    const sub = AppState.addEventListener('change', state => {
      if (state === 'background') {
        stop();
      } else if (state === 'active' && !timer) {
        tick();
        arm();
      }
    });
    return () => {
      stop();
      sub.remove();
    };
  }, [active, clockDrift]);

  return cycleCountdown(inputs, Date.now());
}
