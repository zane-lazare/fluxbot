import {AppState} from 'react-native';
import {
  installSessionLifecycle,
  BACKGROUND_DISCONNECT_GRACE_MS,
  holdSession,
  isSessionHeld,
} from '../SessionLifecycle';

type Handler = (state: string) => void;

function setup(
  over: Partial<{
    connectedMac: string | null;
    isConnectingNow: boolean;
    isReconnectingNow: boolean;
  }> = {},
) {
  let handler: Handler = () => {};
  const remove = jest.fn();
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_e: any, h: any) => {
    handler = h;
    return {remove} as any;
  });
  const ble = {
    connectedMac: 'AA:BB:CC:DD:EE:FF' as string | null,
    isConnectingNow: false,
    isReconnectingNow: false,
    disconnect: jest.fn().mockResolvedValue(undefined),
    ...over,
  };
  const isTransferActive = jest.fn().mockReturnValue(false);
  const uninstall = installSessionLifecycle(ble, {isTransferActive});
  return {ble, isTransferActive, fire: (s: string) => handler(s), remove, uninstall};
}

beforeEach(() => jest.useFakeTimers());

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('SessionLifecycle', () => {
  it('disconnects with background=true after the grace', () => {
    const {ble, fire} = setup();
    fire('background');
    jest.advanceTimersByTime(BACKGROUND_DISCONNECT_GRACE_MS - 1);
    expect(ble.disconnect).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(ble.disconnect).toHaveBeenCalledWith({background: true});
  });

  it('does nothing if the app comes back within the grace', () => {
    const {ble, fire} = setup();
    fire('background');
    jest.advanceTimersByTime(5000);
    fire('active');
    jest.advanceTimersByTime(BACKGROUND_DISCONNECT_GRACE_MS);
    expect(ble.disconnect).not.toHaveBeenCalled();
  });

  it('defers while a transfer is active, then disconnects once it ends', () => {
    const {ble, fire, isTransferActive} = setup();
    isTransferActive.mockReturnValue(true);
    fire('background');
    jest.advanceTimersByTime(BACKGROUND_DISCONNECT_GRACE_MS);
    expect(ble.disconnect).not.toHaveBeenCalled();
    isTransferActive.mockReturnValue(false);
    jest.advanceTimersByTime(BACKGROUND_DISCONNECT_GRACE_MS);
    expect(ble.disconnect).toHaveBeenCalledTimes(1);
  });

  it('defers while a connect is in flight', () => {
    const {ble, fire} = setup({isConnectingNow: true});
    fire('background');
    jest.advanceTimersByTime(BACKGROUND_DISCONNECT_GRACE_MS);
    expect(ble.disconnect).not.toHaveBeenCalled();
    ble.isConnectingNow = false;
    jest.advanceTimersByTime(BACKGROUND_DISCONNECT_GRACE_MS);
    expect(ble.disconnect).toHaveBeenCalledTimes(1);
  });

  it('does nothing when not connected', () => {
    const {ble, fire} = setup({connectedMac: null});
    fire('background');
    jest.advanceTimersByTime(BACKGROUND_DISCONNECT_GRACE_MS);
    expect(ble.disconnect).not.toHaveBeenCalled();
  });

  it('postpones while the session is held, disconnects on the next check after release', () => {
    const {ble, fire} = setup();
    const release = holdSession();
    expect(isSessionHeld()).toBe(true);
    fire('background');
    jest.advanceTimersByTime(BACKGROUND_DISCONNECT_GRACE_MS * 3);
    expect(ble.disconnect).not.toHaveBeenCalled();
    release();
    release(); // idempotent: a second release must not drop another holder
    expect(isSessionHeld()).toBe(false);
    jest.advanceTimersByTime(BACKGROUND_DISCONNECT_GRACE_MS);
    expect(ble.disconnect).toHaveBeenCalledTimes(1);
    expect(ble.disconnect).toHaveBeenCalledWith({background: true});
  });

  it('a double release does not free another holder', () => {
    const r1 = holdSession();
    const r2 = holdSession();
    r1();
    r1();
    expect(isSessionHeld()).toBe(true);
    r2();
    expect(isSessionHeld()).toBe(false);
  });

  it('disconnects during a reconnect backoff wait (no link, no connect in flight)', () => {
    const {ble, fire} = setup({connectedMac: null, isReconnectingNow: true});
    fire('background');
    jest.advanceTimersByTime(BACKGROUND_DISCONNECT_GRACE_MS);
    expect(ble.disconnect).toHaveBeenCalledWith({background: true});
  });

  it('uninstall removes the listener and clears a pending timer', () => {
    const {ble, fire, remove, uninstall} = setup();
    fire('background');
    uninstall();
    expect(remove).toHaveBeenCalled();
    jest.advanceTimersByTime(BACKGROUND_DISCONNECT_GRACE_MS);
    expect(ble.disconnect).not.toHaveBeenCalled();
  });
});
