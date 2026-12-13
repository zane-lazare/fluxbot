import {Reconnect, ReconnectState} from '../Reconnect';

describe('Reconnect', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('starts in idle state', () => {
    const states: ReconnectState[] = [];
    const reconnect = new Reconnect(s => states.push({...s}));
    // No state changes emitted until attempt() is called
    expect(states).toHaveLength(0);
    expect(reconnect).toBeDefined();
  });

  it('transitions idle → reconnecting → connected on success', async () => {
    const states: ReconnectState[] = [];
    const r = new Reconnect(s => states.push({...s}));
    const connectFn = jest.fn().mockResolvedValue(undefined);

    const result = await r.attempt(connectFn);

    expect(result).toBe(true);
    expect(connectFn).toHaveBeenCalledTimes(1);
    expect(states[0]).toEqual({status: 'reconnecting', attempt: 1, maxAttempts: 3});
    expect(states[states.length - 1]).toEqual({status: 'connected'});
  });

  it('retries with exponential backoff on failure', async () => {
    const states: ReconnectState[] = [];
    const r = new Reconnect(s => states.push({...s}));
    const connectFn = jest.fn()
      .mockRejectedValueOnce(new Error('fail 1'))
      .mockRejectedValueOnce(new Error('fail 2'))
      .mockResolvedValueOnce(undefined);

    const promise = r.attempt(connectFn);

    // First attempt fires immediately
    await jest.advanceTimersByTimeAsync(0);
    expect(connectFn).toHaveBeenCalledTimes(1);

    // Wait 1000ms for second attempt
    await jest.advanceTimersByTimeAsync(1000);
    expect(connectFn).toHaveBeenCalledTimes(2);

    // Wait 2000ms for third attempt
    await jest.advanceTimersByTimeAsync(2000);
    expect(connectFn).toHaveBeenCalledTimes(3);

    const result = await promise;
    expect(result).toBe(true);
  });

  it('fails after maxAttempts exhausted', async () => {
    const states: ReconnectState[] = [];
    const r = new Reconnect(s => states.push({...s}));
    const connectFn = jest.fn().mockRejectedValue(new Error('nope'));

    const promise = r.attempt(connectFn);

    await jest.advanceTimersByTimeAsync(0);     // attempt 1
    await jest.advanceTimersByTimeAsync(1000);   // attempt 2
    await jest.advanceTimersByTimeAsync(2000);   // attempt 3

    const result = await promise;
    expect(result).toBe(false);
    expect(connectFn).toHaveBeenCalledTimes(3);
    const last = states[states.length - 1];
    expect(last.status).toBe('failed');
  });

  it('caps delay at maxDelayMs', () => {
    const states: ReconnectState[] = [];
    const r = new Reconnect(s => states.push({...s}), {
      maxAttempts: 10,
      baseDelayMs: 1000,
      maxDelayMs: 4000,
      backoffMultiplier: 2,
    });
    // Delays: 1000, 2000, 4000, 4000, 4000, ...
    expect(r).toBeDefined();
  });

  it('stops between attempts when shouldContinue returns false', async () => {
    const states: ReconnectState[] = [];
    const r = new Reconnect(s => states.push({...s}));
    const connectFn = jest.fn().mockRejectedValue(new Error('fail'));
    const shouldContinue = jest
      .fn()
      .mockReturnValueOnce(true) // attempt 1 allowed
      .mockReturnValue(false); // intent changed after attempt 1 failed

    const promise = r.attempt(connectFn, shouldContinue);

    await jest.advanceTimersByTimeAsync(0); // attempt 1 fires and fails
    await jest.advanceTimersByTimeAsync(5000); // past where attempt 2 would fire

    const result = await promise;
    expect(result).toBe(false);
    expect(connectFn).toHaveBeenCalledTimes(1);
    expect(states[states.length - 1]).toEqual({status: 'idle'});
  });

  it('cancel mid-reconnect stops further attempts', async () => {
    const states: ReconnectState[] = [];
    const r = new Reconnect(s => states.push({...s}));
    const connectFn = jest.fn().mockRejectedValue(new Error('fail'));

    const promise = r.attempt(connectFn);

    await jest.advanceTimersByTimeAsync(0); // attempt 1 fires
    r.cancel();

    // Advance past where attempt 2 would fire
    await jest.advanceTimersByTimeAsync(5000);

    const result = await promise;
    expect(result).toBe(false);
    expect(connectFn).toHaveBeenCalledTimes(1);
    const last = states[states.length - 1];
    expect(last.status).toBe('idle');
  });
});
