import {AppState} from 'react-native';
import {act, renderHook} from '@testing-library/react-native';
import {useCycleCountdown} from '../useCycleCountdown';

const NOW = Date.UTC(2026, 11, 2, 13, 50, 20);
const nowSec = NOW / 1000;
const inputs = {
  deviceTime: nowSec,
  clockDrift: 0,
  wakeIntervalMin: 60,
  cycleOffsetMin: 0,
  baselineDurationMin: 5,
  burstDurationMin: 5,
};

let appStateListener: (s: string) => void;
const removeListener = jest.fn();

beforeEach(() => {
  jest.useFakeTimers({now: NOW, advanceTimers: false});
  removeListener.mockClear();
  (AppState.addEventListener as jest.Mock).mockImplementation((_e: string, cb: any) => {
    appStateListener = cb;
    return {remove: removeListener};
  });
});
afterEach(() => jest.useRealTimers());

describe('useCycleCountdown', () => {
  it("recomputes on each whole minute of the unit's clock", () => {
    const {result} = renderHook(() => useCycleCountdown(inputs, true));
    expect(result.current!.remainingSec).toBe(580);
    act(() => { jest.advanceTimersByTime(39_000); });
    expect(result.current!.remainingSec).toBe(580);
    act(() => { jest.advanceTimersByTime(1_000); });
    expect(result.current!.remainingSec).toBe(540);
    act(() => { jest.advanceTimersByTime(60_000); });
    expect(result.current!.remainingSec).toBe(480);
  });

  it('follows a new clock anchor at once', () => {
    const {result, rerender} = renderHook(
      (p: {drift: number}) => useCycleCountdown({...inputs, clockDrift: p.drift}, true),
      {initialProps: {drift: 240}},
    );
    expect(result.current!.remainingSec).toBe(820);
    rerender({drift: 0});
    expect(result.current!.remainingSec).toBe(580);
  });

  it('runs no timer while inactive or without a clock', () => {
    const {unmount} = renderHook(() => useCycleCountdown(inputs, false));
    expect(jest.getTimerCount()).toBe(0);
    unmount();
    const {result} = renderHook(() => useCycleCountdown(null, true));
    expect(result.current).toBeNull();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('stops in the background and catches up on return', () => {
    const {result, unmount} = renderHook(() => useCycleCountdown(inputs, true));
    act(() => appStateListener('background'));
    expect(jest.getTimerCount()).toBe(0);
    act(() => { jest.advanceTimersByTime(180_000); });
    expect(result.current!.remainingSec).toBe(580);
    act(() => appStateListener('active'));
    expect(result.current!.remainingSec).toBe(400);
    expect(jest.getTimerCount()).toBe(1);
    unmount();
    expect(jest.getTimerCount()).toBe(0);
    expect(removeListener).toHaveBeenCalled();
  });
});
