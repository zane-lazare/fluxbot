import {act, renderHook} from '@testing-library/react-native';
import {useLiveReadings} from '../useLiveReadings';

const release = jest.fn();
let listeners: Array<(r: any) => void> = [];
const mockBle = {
  acquireLiveStream: jest.fn(() => release),
  onLiveReadings: jest.fn((l: any) => { listeners.push(l); }),
  offLiveReadings: jest.fn((l: any) => { listeners = listeners.filter(x => x !== l); }),
  getLatestLiveReadings: jest.fn().mockReturnValue(null),
  getLatestLiveReadingsUpdatedAt: jest.fn().mockReturnValue(null),
};
jest.mock('../../ble/instance', () => ({getBLE: () => mockBle}));

beforeEach(() => { jest.clearAllMocks(); listeners = []; });

describe('useLiveReadings', () => {
  it('acquires the stream on mount and releases it on unmount', () => {
    const {unmount} = renderHook(() => useLiveReadings());
    expect(mockBle.acquireLiveStream).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
    unmount();
    expect(release).toHaveBeenCalledTimes(1);
    expect(mockBle.offLiveReadings).toHaveBeenCalledTimes(1);
  });

  it('re-renders with each reading from the emitter', () => {
    const {result} = renderHook(() => useLiveReadings());
    expect(result.current.reading).toBeNull();
    const reading = {co2Ppm: 412, tempC: 20, humidityPct: 50, pressureHpa: 1013,
      timestamp: 1786000000, batteryMv: 11400, age: 0, lidClosed: false, flags: 0};
    act(() => { listeners.forEach(l => l(reading)); });
    expect(result.current.reading).toEqual(reading);
    expect(result.current.lastUpdated).not.toBeNull();
  });
});
