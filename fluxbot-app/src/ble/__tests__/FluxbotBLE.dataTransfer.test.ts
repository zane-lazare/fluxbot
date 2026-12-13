import BleManager from 'react-native-ble-manager';
import {FluxbotBLE} from '../FluxbotBLE';
import {UUIDS} from '../UUIDs';

describe('FluxbotBLE data transfer', () => {
  let ble: FluxbotBLE;
  const MAC = 'AA:BB:CC:DD:EE:FF';

  beforeEach(() => {
    jest.clearAllMocks();
    ble = new FluxbotBLE();
  });

  describe('subscribeCycleData', () => {
    it('calls startNotification with correct UUIDs', async () => {
      await ble.subscribeCycleData(MAC, jest.fn());
      expect(BleManager.startNotification).toHaveBeenCalledWith(
        MAC,
        UUIDS.SERVICE,
        UUIDS.CYCLE_DATA,
      );
    });

    it('returns handle with remove that stops notification', async () => {
      const handle = await ble.subscribeCycleData(MAC, jest.fn());
      await handle.remove();
      expect(BleManager.stopNotification).toHaveBeenCalledWith(
        MAC,
        UUIDS.SERVICE,
        UUIDS.CYCLE_DATA,
      );
    });

    it('replaces its listener instead of stacking', async () => {
      // Capture listeners honoring remove(): emitting only dispatches to
      // listeners that have not been removed, like the real emitter.
      const originalAdd = (BleManager as any).addListener;
      const listeners: Array<{
        event: string;
        handler: (data: any) => void;
        removed: boolean;
      }> = [];
      (BleManager as any).addListener = jest.fn(
        (event: string, handler: any) => {
          const entry = {event, handler, removed: false};
          listeners.push(entry);
          return {
            remove: jest.fn(() => {
              entry.removed = true;
            }),
          };
        },
      );
      try {
        const cb1 = jest.fn();
        const cb2 = jest.fn();
        await ble.subscribeCycleData(MAC, cb1);
        await ble.subscribeCycleData(MAC, cb2);

        const chunkEvent = {
          peripheral: MAC,
          characteristic: UUIDS.CYCLE_DATA,
          value: [1, 2, 3],
        };
        for (const l of listeners.slice()) {
          if (
            !l.removed &&
            l.event === 'BleManagerDidUpdateValueForCharacteristic'
          ) {
            l.handler(chunkEvent);
          }
        }

        expect(cb1).not.toHaveBeenCalled();
        expect(cb2).toHaveBeenCalledTimes(1);
      } finally {
        (BleManager as any).addListener = originalAdd;
      }
    });
  });

  describe('requestCycleRange', () => {
    it('writes the 9-byte form: index(u8) + first(u32 LE) + last(u32 LE)', async () => {
      await ble.requestCycleRange(MAC, 2, 100, 200);
      expect(BleManager.write).toHaveBeenCalledWith(
        MAC,
        UUIDS.SERVICE,
        UUIDS.CYCLE_REQUEST,
        [2, 100, 0, 0, 0, 200, 0, 0, 0],
      );
    });

    it('encodes cycle numbers past 65535 and "to the end"', async () => {
      await ble.requestCycleRange(MAC, 0, 70000, 0xffffffff);
      expect(BleManager.write).toHaveBeenCalledWith(
        MAC,
        UUIDS.SERVICE,
        UUIDS.CYCLE_REQUEST,
        [0, 0x70, 0x11, 0x01, 0, 0xff, 0xff, 0xff, 0xff],
      );
    });
  });

  describe('readDataFiles', () => {
    it('parses the list, and tells a card swap and a missing characteristic from a failure', async () => {
      (BleManager.read as jest.Mock).mockResolvedValueOnce([0, 0]);
      expect(await ble.readDataFiles(MAC)).toEqual({kind: 'ok', list: {truncated: false, entries: []}});
      (BleManager.read as jest.Mock).mockResolvedValueOnce([1, 0, 0]);
      expect(await ble.readDataFiles(MAC)).toEqual({kind: 'failed'});
      (BleManager.read as jest.Mock).mockRejectedValueOnce(new Error('Error reading 464c5558-002c status=129'));
      expect(await ble.readDataFiles(MAC)).toEqual({kind: 'card-swap'});
      (BleManager.read as jest.Mock).mockRejectedValueOnce(new Error(`Characteristic ${UUIDS.DATA_FILES} not found.`));
      expect(await ble.readDataFiles(MAC)).toEqual({kind: 'missing'});
      (BleManager.read as jest.Mock).mockRejectedValueOnce(new Error('Error reading status=133'));
      expect(await ble.readDataFiles(MAC)).toEqual({kind: 'failed'});
    });
  });

  describe('writeLastCollected', () => {
    it('writes 4 bytes uint32 LE', async () => {
      await ble.writeLastCollected(MAC, 4892);
      expect(BleManager.write).toHaveBeenCalledWith(
        MAC,
        UUIDS.SERVICE,
        UUIDS.LAST_COLLECTED,
        [0x1c, 0x13, 0x00, 0x00],
      );
    });
  });
});
