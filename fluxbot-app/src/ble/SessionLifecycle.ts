import {AppState, AppStateStatus} from 'react-native';

/**
 * Grace between the app going to the background and the BLE disconnect.
 * Far below the firmware idle timer (idle_timeout_sec, min 60 s, default
 * 300 s) so the app ends the session rather than the device; above the
 * few seconds a pairing dialog, share sheet or permission prompt hides the
 * app; 3x the firmware's own 5 s disconnect-event grace.
 */
export const BACKGROUND_DISCONNECT_GRACE_MS = 15_000;

/**
 * Screens that run a multi-step device operation the user is waiting on
 * (a test cycle, a CO2 calibration poll) hold the session so the
 * background disconnect waits for them, the same way it waits for a
 * download. Call holdSession() when the operation starts and the returned
 * release when it ends; the release is safe to call more than once.
 */
let sessionHolds = 0;

export function holdSession(): () => void {
  sessionHolds++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    sessionHolds = Math.max(0, sessionHolds - 1);
  };
}

export function isSessionHeld(): boolean {
  return sessionHolds > 0;
}

export interface SessionLifecycleBle {
  readonly connectedMac: string | null;
  readonly isConnectingNow: boolean;
  // True while the auto-reconnect loop runs, including its backoff waits
  // when there is no link and no connect in flight. disconnect() cancels
  // the loop, so the timer must still fire in that state.
  readonly isReconnectingNow: boolean;
  disconnect(opts?: {background?: boolean}): Promise<void>;
}

export function installSessionLifecycle(
  ble: SessionLifecycleBle,
  opts: {graceMs?: number; isTransferActive: () => boolean},
): () => void {
  const graceMs = opts.graceMs ?? BACKGROUND_DISCONNECT_GRACE_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clear = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const arm = () => {
    timer = setTimeout(() => {
      timer = null;
      if (!ble.connectedMac && !ble.isConnectingNow && !ble.isReconnectingNow) return;
      if (ble.isConnectingNow || opts.isTransferActive() || isSessionHeld()) {
        // A download must finish (or fail on its own timeout), a pairing
        // dialog must resolve, and a held operation (test cycle, CO2
        // calibration) must end before we drop the link. Re-check.
        arm();
        return;
      }
      ble.disconnect({background: true}).catch(e =>
        console.warn('background disconnect failed:', e),
      );
    }, graceMs);
  };

  const onChange = (state: AppStateStatus) => {
    if (state === 'background') {
      if (!timer) arm();
    } else if (state === 'active') {
      clear();
    }
  };

  const sub = AppState.addEventListener('change', onChange);
  return () => {
    clear();
    sub.remove();
  };
}
