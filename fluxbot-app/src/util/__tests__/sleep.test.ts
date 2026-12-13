import {sleep} from '../sleep';

describe('sleep', () => {
  it('resolves after the specified delay', async () => {
    jest.useFakeTimers();
    let resolved = false;
    const promise = sleep(100).then(() => {
      resolved = true;
    });
    expect(resolved).toBe(false);
    jest.advanceTimersByTime(100);
    await promise;
    expect(resolved).toBe(true);
    jest.useRealTimers();
  });
});
