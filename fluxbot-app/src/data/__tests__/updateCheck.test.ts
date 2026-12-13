import {act, renderHook} from '@testing-library/react-native';
import {AppState, Platform} from 'react-native';
import {setSettingsDriver} from '../settings';

jest.mock('../../../package.json', () => ({version: '0.17.0'}));

const BASE = 'https://github.com/zane-lazare/fluxbot/releases/download/';
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const T0 = new Date('2026-12-13T00:00:00Z').getTime();

function release(tag: string, over: Record<string, unknown> = {}) {
  return {
    tag_name: tag,
    draft: false,
    prerelease: false,
    assets: [{name: 'Fluxbot.apk', browser_download_url: `${BASE}${tag}/Fluxbot.apk`}],
    ...over,
  };
}

const answer = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

let store: Record<string, string>;
let fetchMock: jest.Mock;
let mod: typeof import('../updateCheck');

beforeEach(() => {
  jest.useFakeTimers({now: T0, advanceTimers: false});
  store = {};
  setSettingsDriver(
    async (_sql, params) => {
      store[params![0]] = params![1];
    },
    async () => Object.entries(store).map(([key, value]) => ({key, value})),
  );
  fetchMock = jest.fn();
  (globalThis as any).fetch = fetchMock;
  jest.spyOn(console, 'log').mockImplementation(() => {});
  mod = require('../updateCheck');
});

afterEach(async () => {
  // The found release lives in the module: clear it for the next test.
  store = {};
  fetchMock.mockReset().mockResolvedValue(answer([]));
  await act(async () => {
    await mod.checkForUpdate();
  });
  jest.restoreAllMocks();
  jest.useRealTimers();
});

async function check() {
  await act(async () => {
    await mod.checkForUpdate();
  });
}

describe('isNewer', () => {
  it.each([
    ['0.17.1', '0.17.0', true],
    ['0.18.0', '0.17.9', true],
    ['0.10.0', '0.9.0', true],
    ['1.0.0', '0.99.99', true],
    ['0.17.0', '0.17.0', false],
    ['0.16.9', '0.17.0', false],
    ['0.18', '0.17.0', false],
    ['0.18.0-rc1', '0.17.0', false],
  ])('%s over %s: %s', (a, b, want) => {
    expect(mod.isNewer(a, b)).toBe(want);
  });
});

describe('newestAppRelease', () => {
  it('takes the highest app version, whatever the order, and skips firmware releases', () => {
    const list = [
      release('fw-v0.23.0'),
      release('app-v0.9.0'),
      release('app-v0.18.0'),
      release('app-v0.17.0'),
    ];
    expect(mod.newestAppRelease(list)).toEqual({
      version: '0.18.0',
      url: `${BASE}app-v0.18.0/Fluxbot.apk`,
    });
  });

  it.each([
    ['a draft', release('app-v0.18.0', {draft: true})],
    ['a pre-release', release('app-v0.18.0', {prerelease: true})],
    ['a malformed tag', release('app-v0.18')],
    ['a tag with a suffix', release('app-v0.18.0-rc1')],
    ['a release without the APK', release('app-v0.18.0', {assets: []})],
    ['an APK hosted elsewhere', release('app-v0.18.0', {
      assets: [{name: 'Fluxbot.apk', browser_download_url: 'https://example.com/Fluxbot.apk'}],
    })],
    ['a null entry', null],
  ])('skips %s', (_name, entry) => {
    expect(mod.newestAppRelease([entry])).toBeNull();
  });

  it('throws on a body which is not a list', () => {
    expect(() => mod.newestAppRelease({message: 'rate limit'})).toThrow();
  });
});

describe('checkForUpdate', () => {
  it('offers a newer release with its own APK address', async () => {
    fetchMock.mockResolvedValue(answer([release('fw-v0.23.0'), release('app-v0.18.0')]));
    const {result} = renderHook(() => mod.useAvailableUpdate());
    await check();
    expect(fetchMock).toHaveBeenCalledWith(mod.RELEASES_URL, expect.anything());
    expect(result.current).toEqual({
      version: '0.18.0',
      url: `${BASE}app-v0.18.0/Fluxbot.apk`,
      dismissed: false,
    });
  });

  it.each(['app-v0.17.0', 'app-v0.16.0'])('offers nothing for %s', async tag => {
    fetchMock.mockResolvedValue(answer([release(tag)]));
    const {result} = renderHook(() => mod.useAvailableUpdate());
    await check();
    expect(result.current).toBeNull();
  });

  it('checks once a day, and keeps showing the release in between', async () => {
    fetchMock.mockResolvedValue(answer([release('app-v0.18.0')]));
    const {result} = renderHook(() => mod.useAvailableUpdate());
    await check();
    jest.setSystemTime(T0 + DAY - 1);
    await check();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.current?.version).toBe('0.18.0');
    jest.setSystemTime(T0 + DAY);
    await check();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['offline', () => Promise.reject(new TypeError('Network request failed'))],
    ['rate limited', () => Promise.resolve(answer({message: 'rate limit'}, 403))],
    ['a body which is not a list', () => Promise.resolve(answer({}))],
    ['bad JSON', () => Promise.resolve({
      ok: true, status: 200, json: async () => { throw new SyntaxError('bad'); },
    })],
  ])('%s: silent, and tried again after an hour', async (_name, reply) => {
    fetchMock.mockImplementation(reply);
    const {result} = renderHook(() => mod.useAvailableUpdate());
    await check();
    expect(result.current).toBeNull();
    jest.setSystemTime(T0 + HOUR - 1);
    await check();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    jest.setSystemTime(T0 + HOUR);
    await check();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('a failed check keeps the release found before', async () => {
    fetchMock.mockResolvedValueOnce(answer([release('app-v0.18.0')]));
    const {result} = renderHook(() => mod.useAvailableUpdate());
    await check();
    fetchMock.mockRejectedValueOnce(new TypeError('Network request failed'));
    jest.setSystemTime(T0 + DAY);
    await check();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.current?.version).toBe('0.18.0');
  });

  it('gives up on a request which hangs', async () => {
    fetchMock.mockImplementation((_url, {signal}) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('Aborted')));
      }),
    );
    let done = false;
    const pending = mod.checkForUpdate().then(() => { done = true; });
    await jest.advanceTimersByTimeAsync(mod.CHECK_TIMEOUT_MS - 1);
    expect(done).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await pending;
    expect(JSON.parse(store.updateCheck)).toEqual({
      lastSuccess: null, lastAttempt: T0, latest: null,
    });
  });

  it('a clock set back does not stop the check', async () => {
    store.updateCheck = JSON.stringify({
      lastSuccess: T0 + 30 * DAY, lastAttempt: T0 + 30 * DAY, latest: null,
    });
    fetchMock.mockResolvedValue(answer([]));
    await check();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a dismissal covers that version only, and is saved', async () => {
    fetchMock.mockResolvedValue(answer([release('app-v0.18.0')]));
    const {result} = renderHook(() => mod.useAvailableUpdate());
    await check();
    await act(async () => {
      await mod.dismissUpdate();
    });
    expect(result.current).toMatchObject({version: '0.18.0', dismissed: true});
    expect(JSON.parse(store.updateDismissedVersion)).toBe('0.18.0');

    await check(); // the next launch reads it back
    expect(result.current?.dismissed).toBe(true);

    fetchMock.mockResolvedValue(answer([release('app-v0.18.1')]));
    jest.setSystemTime(T0 + DAY);
    await check();
    expect(result.current).toMatchObject({version: '0.18.1', dismissed: false});
  });

  it('a saved release no longer newer than the app is not offered', async () => {
    store.updateCheck = JSON.stringify({
      lastSuccess: T0, lastAttempt: T0,
      latest: {version: '0.17.0', url: `${BASE}app-v0.17.0/Fluxbot.apk`},
    });
    const {result} = renderHook(() => mod.useAvailableUpdate());
    await check();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current).toBeNull();
  });
});

describe('installUpdateCheck', () => {
  const os = Platform.OS;
  afterEach(() => {
    Platform.OS = os;
  });

  it('checks at launch and again on return to the foreground when due', async () => {
    Platform.OS = 'android';
    const remove = jest.fn();
    let onChange: (s: any) => void = () => {};
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, cb: any) => {
      onChange = cb;
      return {remove} as any;
    });
    fetchMock.mockResolvedValue(answer([]));
    let uninstall = () => {};
    await act(async () => {
      uninstall = mod.installUpdateCheck();
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    jest.setSystemTime(T0 + DAY);
    await act(async () => {
      onChange('background');
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      onChange('active');
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    uninstall();
    expect(remove).toHaveBeenCalled();
  });

  it('does nothing on iOS, where an APK is no use', () => {
    Platform.OS = 'ios';
    mod.installUpdateCheck();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
