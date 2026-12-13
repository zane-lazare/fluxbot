// src/ble/__tests__/FluxbotBLE.dev.test.ts
import BleManager from 'react-native-ble-manager';
import {FluxbotBLE} from '../FluxbotBLE';
import {UUIDS} from '../UUIDs';

const BleMgr = BleManager as any;
const MAC = 'AA:BB:CC:DD:EE:FF';
const CHAR_0028 = '464C5558-0028-1000-8000-00805F9B34FB';

describe('FluxbotBLE dev byte-level access', () => {
  let ble: FluxbotBLE;

  beforeEach(async () => {
    ble = new FluxbotBLE();
    jest.clearAllMocks();
    // The global mock returns ONE shared {remove} object for every
    // addListener call, which would make the "replaces the first listener"
    // assertions pass trivially. Give each subscription its own remove().
    BleMgr.addListener.mockImplementation(() => ({remove: jest.fn()}));
    await ble.ensureInitialized();
  });

  afterEach(() => {
    ble.destroy();
  });

  it('devCharUuid expands a 4-digit suffix on the Fluxbot base, upper-case', () => {
    expect(FluxbotBLE.devCharUuid('0028')).toBe(CHAR_0028);
    expect(FluxbotBLE.devCharUuid('002a')).toBe('464C5558-002A-1000-8000-00805F9B34FB');
  });

  it('devReadBytes reads the expanded uuid and returns bytes', async () => {
    BleMgr.read.mockResolvedValueOnce([0x2c, 0x01]);
    const out = await ble.devReadBytes(MAC, '0028');
    expect(BleManager.read).toHaveBeenCalledWith(MAC, UUIDS.SERVICE, CHAR_0028);
    expect(Array.from(out)).toEqual([0x2c, 0x01]);
  });

  it('devWriteBytes writes the bytes with response', async () => {
    await ble.devWriteBytes(MAC, '0028', [0x2c, 0x01]);
    expect(BleManager.write).toHaveBeenCalledWith(MAC, UUIDS.SERVICE, CHAR_0028, [0x2c, 0x01]);
  });

  it('devSetNotify on starts notification and forwards values for that char only', async () => {
    const seen: number[][] = [];
    await ble.devSetNotify(MAC, '0027', true, b => seen.push(Array.from(b)));
    expect(BleManager.startNotification).toHaveBeenCalledWith(
      MAC, UUIDS.SERVICE, '464C5558-0027-1000-8000-00805F9B34FB',
    );
    const listenerCb = BleMgr.addListener.mock.calls
      .filter((c: any[]) => c[0] === 'BleManagerDidUpdateValueForCharacteristic')
      .pop()[1];
    listenerCb({peripheral: MAC, characteristic: '464c5558-0027-1000-8000-00805f9b34fb', value: [1, 2]});
    listenerCb({peripheral: MAC, characteristic: CHAR_0028, value: [9]});
    listenerCb({peripheral: 'other', characteristic: '464c5558-0027-1000-8000-00805f9b34fb', value: [3]});
    expect(seen).toEqual([[1, 2]]);
  });

  it('second devSetNotify on replaces the first listener', async () => {
    await ble.devSetNotify(MAC, '0027', true, () => {});
    const first = BleMgr.addListener.mock.results
      .map((r: any) => r.value)
      .pop();
    await ble.devSetNotify(MAC, '0027', true, () => {});
    expect(first.remove).toHaveBeenCalled();
  });

  it('devSetNotify off stops notification and removes the listener', async () => {
    await ble.devSetNotify(MAC, '0027', true, () => {});
    const sub = BleMgr.addListener.mock.results.map((r: any) => r.value).pop();
    await ble.devSetNotify(MAC, '0027', false);
    expect(BleManager.stopNotification).toHaveBeenCalledWith(
      MAC, UUIDS.SERVICE, '464C5558-0027-1000-8000-00805F9B34FB',
    );
    expect(sub.remove).toHaveBeenCalled();
  });

  it('destroy removes dev notify listeners', async () => {
    await ble.devSetNotify(MAC, '0027', true, () => {});
    const sub = BleMgr.addListener.mock.results.map((r: any) => r.value).pop();
    ble.destroy();
    expect(sub.remove).toHaveBeenCalled();
  });
});
