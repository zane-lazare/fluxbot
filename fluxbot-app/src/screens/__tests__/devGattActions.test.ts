// src/screens/__tests__/devGattActions.test.ts
import {runDevGattAction, DevGattState, DevGattBle} from '../devGattActions';

const MAC = 'AA:BB:CC:DD:EE:FF';

function makeBle(): jest.Mocked<DevGattBle> {
  return {
    connect: jest.fn().mockResolvedValue(undefined),
    disconnect: jest.fn().mockResolvedValue(undefined),
    getCachedDevice: jest.fn().mockReturnValue(null),
    devReadBytes: jest.fn().mockResolvedValue(new Uint8Array([0x2c, 0x01])),
    devWriteBytes: jest.fn().mockResolvedValue(undefined),
    devSetNotify: jest.fn().mockResolvedValue(undefined),
    acquireLiveStream: jest.fn().mockReturnValue(jest.fn()),
  };
}

describe('runDevGattAction', () => {
  let ble: jest.Mocked<DevGattBle>;
  let lines: string[];
  let state: DevGattState;
  const log = (l: string) => lines.push(l);

  beforeEach(() => {
    ble = makeBle();
    lines = [];
    state = {releaseStream: null};
  });

  it('connect connects when not connected', async () => {
    await runDevGattAction(ble, {mac: MAC, action: 'connect'}, log, state);
    expect(ble.connect).toHaveBeenCalledWith(MAC);
    expect(lines).toEqual(['DEVGATT connect - ok']);
  });

  it('connect is a no-op when already connected', async () => {
    ble.getCachedDevice.mockReturnValue({mac: MAC} as any);
    await runDevGattAction(ble, {mac: MAC, action: 'connect'}, log, state);
    expect(ble.connect).not.toHaveBeenCalled();
    expect(lines).toEqual(['DEVGATT connect - ok (already connected)']);
  });

  it('read connects first, then logs hex', async () => {
    await runDevGattAction(ble, {mac: MAC, action: 'read', char: '0028'}, log, state);
    expect(ble.connect).toHaveBeenCalledWith(MAC);
    expect(ble.devReadBytes).toHaveBeenCalledWith(MAC, '0028');
    expect(lines[lines.length - 1]).toBe('DEVGATT read 0028 2C01');
  });

  it('write parses hex and writes bytes', async () => {
    ble.getCachedDevice.mockReturnValue({mac: MAC} as any);
    await runDevGattAction(ble, {mac: MAC, action: 'write', char: '0028', hex: '2c01'}, log, state);
    expect(ble.devWriteBytes).toHaveBeenCalledWith(MAC, '0028', [0x2c, 0x01]);
    expect(lines).toEqual(['DEVGATT write 0028 ok']);
  });

  it('write with odd-length hex logs an error and does not write', async () => {
    ble.getCachedDevice.mockReturnValue({mac: MAC} as any);
    await runDevGattAction(ble, {mac: MAC, action: 'write', char: '0028', hex: '2C0'}, log, state);
    expect(ble.devWriteBytes).not.toHaveBeenCalled();
    expect(lines).toEqual(['DEVGATT write 0028 err:hex must have an even number of digits']);
  });

  it('rejects a bad char suffix before touching BLE', async () => {
    ble.getCachedDevice.mockReturnValue({mac: MAC} as any);
    await runDevGattAction(ble, {mac: MAC, action: 'read', char: '28'}, log, state);
    expect(ble.devReadBytes).not.toHaveBeenCalled();
    expect(lines).toEqual(['DEVGATT read 28 err:char must be 4 hex digits']);
  });

  it('notify on subscribes and logs values as they arrive', async () => {
    ble.getCachedDevice.mockReturnValue({mac: MAC} as any);
    await runDevGattAction(ble, {mac: MAC, action: 'notify', char: '0027', on: '1'}, log, state);
    expect(ble.devSetNotify).toHaveBeenCalledWith(MAC, '0027', true, expect.any(Function));
    const cb = ble.devSetNotify.mock.calls[0][3]!;
    cb(new Uint8Array([0xaa, 0xbb]));
    expect(lines).toEqual(['DEVGATT notify 0027 on', 'DEVGATT value 0027 AABB']);
  });

  it('notify off unsubscribes', async () => {
    ble.getCachedDevice.mockReturnValue({mac: MAC} as any);
    await runDevGattAction(ble, {mac: MAC, action: 'notify', char: '0027', on: '0'}, log, state);
    expect(ble.devSetNotify).toHaveBeenCalledWith(MAC, '0027', false, undefined);
    expect(lines).toEqual(['DEVGATT notify 0027 off']);
  });

  it('hold-stream on acquires once and off releases', async () => {
    ble.getCachedDevice.mockReturnValue({mac: MAC} as any);
    const release = jest.fn();
    ble.acquireLiveStream.mockReturnValue(release);
    await runDevGattAction(ble, {mac: MAC, action: 'hold-stream', on: '1'}, log, state);
    await runDevGattAction(ble, {mac: MAC, action: 'hold-stream', on: '1'}, log, state);
    expect(ble.acquireLiveStream).toHaveBeenCalledTimes(1);
    await runDevGattAction(ble, {mac: MAC, action: 'hold-stream', on: '0'}, log, state);
    expect(release).toHaveBeenCalledTimes(1);
    expect(state.releaseStream).toBeNull();
    expect(lines).toEqual([
      'DEVGATT hold-stream - on',
      'DEVGATT hold-stream - on (already held)',
      'DEVGATT hold-stream - off',
    ]);
  });

  it('disconnect releases a held stream then disconnects', async () => {
    const release = jest.fn();
    state.releaseStream = release;
    await runDevGattAction(ble, {mac: MAC, action: 'disconnect'}, log, state);
    expect(release).toHaveBeenCalled();
    expect(ble.disconnect).toHaveBeenCalled();
    expect(lines).toEqual(['DEVGATT disconnect - ok']);
  });

  it('BLE errors are logged, never thrown', async () => {
    ble.getCachedDevice.mockReturnValue({mac: MAC} as any);
    ble.devReadBytes.mockRejectedValue(new Error('read 0028 timed out'));
    await expect(
      runDevGattAction(ble, {mac: MAC, action: 'read', char: '0028'}, log, state),
    ).resolves.toBeUndefined();
    expect(lines).toEqual(['DEVGATT read 0028 err:read 0028 timed out']);
  });

  it('no action does nothing', async () => {
    await runDevGattAction(ble, {mac: MAC}, log, state);
    expect(lines).toEqual([]);
  });
});
