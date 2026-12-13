import BleManager from 'react-native-ble-manager';
import {Platform} from 'react-native';
import {
  FluxbotBLE,
  READ_TIMEOUT_MS,
  WRITE_TIMEOUT_MS,
  CARD_SAVE_WRITE_TIMEOUT_MS,
  isCardSaveFailedError,
  DISCONNECT_QUEUE_WAIT_MS,
  CONNECT_TIMEOUT_MS,
  CONNECT_TIMEOUT_MESSAGE,
  isValueNotAllowedError,
  isWriteNotPermittedError,
} from '../FluxbotBLE';
import {UUIDS} from '../UUIDs';
import {DeviceMode, DISCONNECT_REASONS} from '../../models/types';

// Jest replaces the module with a mock, but the typed import doesn't expose
// mock methods. Use this untyped alias in tests that need mockResolvedValueOnce etc.
const BleMgr = BleManager as any;

describe('FluxbotBLE', () => {
  let ble: FluxbotBLE;

  beforeEach(async () => {
    ble = new FluxbotBLE();
    jest.clearAllMocks();
    await ble.ensureInitialized();
  });

  afterEach(() => {
    ble.destroy();
  });

  describe('scanning', () => {
    it('calls BleManager.scan with Coded PHY option', async () => {
      const originalOS = Platform.OS;
      Platform.OS = 'android';
      try {
        await ble.startScan(() => {});
        expect(BleManager.scan).toHaveBeenCalledWith(
          [],
          30,
          true,
          expect.objectContaining({phy: 3, legacy: false}),
        );
      } finally {
        Platform.OS = originalOS;
      }
    });

    it('stops scan', async () => {
      await ble.stopScan();
      expect(BleManager.stopScan).toHaveBeenCalled();
    });

    it('removes previous scan listener on repeated startScan', async () => {
      await ble.startScan(() => {});
      const firstListener = (ble as any).scanListener;
      await ble.startScan(() => {});
      expect(firstListener.remove).toHaveBeenCalled();
    });
  });

  describe('live readings stream', () => {
    // BleManager is mocked at the module level with `addListener: jest.fn()`
    // already, so we re-spec it per-test to capture the registered handler.
    const installListenerCapture = () => {
      const listeners: Array<{
        event: string;
        handler: (data: any) => void;
        remove: jest.Mock;
      }> = [];
      const originalAdd = BleMgr.addListener;
      BleMgr.addListener = jest.fn((event: string, handler: any) => {
        const remove = jest.fn();
        listeners.push({event, handler, remove});
        return {remove};
      });
      return {
        listeners,
        restore: () => {
          BleMgr.addListener = originalAdd;
        },
      };
    };

    it('subscribeLiveStream calls BleManager.startNotification for the stream UUID', async () => {
      const {restore} = installListenerCapture();
      try {
        const sub = ble.subscribeLiveStream('AA:BB:CC:DD:EE:FF', jest.fn());
        // Allow the enqueued startNotification to flush.
        await new Promise(resolve => setImmediate(resolve));
        expect(BleManager.startNotification).toHaveBeenCalledWith(
          'AA:BB:CC:DD:EE:FF',
          UUIDS.SERVICE,
          UUIDS.LIVE_READINGS_STREAM,
        );
        sub.remove();
      } finally {
        restore();
      }
    });

    it('emits parsed reading on a matching characteristic event', async () => {
      const {listeners, restore} = installListenerCapture();
      try {
        const onReading = jest.fn();
        // Battery read returns 3700 mV (uint16 LE), lid read returns closed.
        (BleManager.read as jest.Mock)
          .mockResolvedValueOnce([0x74, 0x0e]) // 3700
          .mockResolvedValueOnce([0x01]); // lid closed

        ble.subscribeLiveStream('AA:BB:CC:DD:EE:FF', onReading);

        const streamListener = listeners.find(
          l => l.event === 'BleManagerDidUpdateValueForCharacteristic',
        );
        expect(streamListener).toBeDefined();

        // Build a valid 13-byte payload: co2=420, temp=2350, hum=5012,
        // pressure=10132, ts=1700000000, flags=0
        const payload = [
          0xa4, 0x01, // 420
          0x2e, 0x09, // 2350 → 23.50°C
          0x94, 0x13, // 5012 → 50.12 %
          0x94, 0x27, // 10132 → 1013.2 hPa
          0x00, 0x5a, 0x52, 0x65, // 0x6552_5a00 = 1700000000-ish
          0x00, // flags
        ];

        await streamListener!.handler({
          peripheral: 'AA:BB:CC:DD:EE:FF',
          characteristic: UUIDS.LIVE_READINGS_STREAM,
          value: payload,
        });

        expect(onReading).toHaveBeenCalledTimes(1);
        const reading = onReading.mock.calls[0][0];
        expect(reading.co2Ppm).toBe(420);
        expect(reading.tempC).toBeCloseTo(23.5);
        expect(reading.humidityPct).toBeCloseTo(50.12);
        expect(reading.batteryMv).toBe(3700);
        expect(reading.lidClosed).toBe(true);
      } finally {
        restore();
      }
    });

    it('ignores events for non-matching characteristics', async () => {
      const {listeners, restore} = installListenerCapture();
      try {
        const onReading = jest.fn();
        ble.subscribeLiveStream('AA:BB:CC:DD:EE:FF', onReading);

        const streamListener = listeners.find(
          l => l.event === 'BleManagerDidUpdateValueForCharacteristic',
        );

        await streamListener!.handler({
          peripheral: 'AA:BB:CC:DD:EE:FF',
          characteristic: UUIDS.CYCLE_DATA, // unrelated char
          value: [0, 0, 0],
        });

        expect(onReading).not.toHaveBeenCalled();
        // BleManager.read should not be called for battery/lid either.
        expect(BleManager.read).not.toHaveBeenCalled();
      } finally {
        restore();
      }
    });

    describe('emitter dispatch', () => {
      // Valid 13-byte LIVE_READINGS_STREAM payload: co2=420, temp=2350,
      // hum=5012, pressure=10132, ts=0x6552_5a00, flags=0. Reused across
      // emitter-dispatch tests.
      const samplePayload = [
        0xa4, 0x01, // 420
        0x2e, 0x09, // 2350 → 23.50°C
        0x94, 0x13, // 5012 → 50.12 %
        0x94, 0x27, // 10132 → 1013.2 hPa
        0x00, 0x5a, 0x52, 0x65,
        0x00, // flags
      ];

      // Mocks battery + lid reads, installs subscribeLiveStream, returns a
      // helper that fires a synthetic notify through the captured handler.
      const arm = (
        listeners: Array<{event: string; handler: (data: any) => void}>,
      ) => {
        (BleManager.read as jest.Mock)
          .mockResolvedValueOnce([0x74, 0x0e]) // battery 3700 mV
          .mockResolvedValueOnce([0x01]); // lid closed
        ble.subscribeLiveStream('AA:BB:CC:DD:EE:FF', jest.fn());
        const streamListener = listeners.find(
          l => l.event === 'BleManagerDidUpdateValueForCharacteristic',
        );
        expect(streamListener).toBeDefined();
        return (payload: number[]) =>
          streamListener!.handler({
            peripheral: 'AA:BB:CC:DD:EE:FF',
            characteristic: UUIDS.LIVE_READINGS_STREAM,
            value: payload,
          });
      };

      it('dispatches to all listeners and updates the cache', async () => {
        const {listeners, restore} = installListenerCapture();
        try {
          const received1: any[] = [];
          const received2: any[] = [];
          ble.onLiveReadings(r => received1.push(r));
          ble.onLiveReadings(r => received2.push(r));

          const fire = arm(listeners);
          await fire(samplePayload);

          expect(received1).toHaveLength(1);
          expect(received2).toHaveLength(1);
          expect(received1[0]).toEqual(received2[0]);
          expect(received1[0].co2Ppm).toBe(420);
          expect(ble.getLatestLiveReadings()).toEqual(received1[0]);
          expect(ble.getLatestLiveReadingsUpdatedAt()).not.toBeNull();
        } finally {
          restore();
        }
      });

      it('survives a listener throwing — other listeners still receive and cache still updates', async () => {
        const {listeners, restore} = installListenerCapture();
        const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
          const received: any[] = [];
          ble.onLiveReadings(() => {
            throw new Error('boom');
          });
          ble.onLiveReadings(r => received.push(r));

          const fire = arm(listeners);
          await fire(samplePayload);

          expect(received).toHaveLength(1);
          expect(received[0].co2Ppm).toBe(420);
          expect(ble.getLatestLiveReadings()).toEqual(received[0]);
        } finally {
          errSpy.mockRestore();
          restore();
        }
      });

      it('offLiveReadings removes the listener', async () => {
        const {listeners, restore} = installListenerCapture();
        try {
          const received: any[] = [];
          const handler = (r: any) => received.push(r);
          ble.onLiveReadings(handler);
          ble.offLiveReadings(handler);

          const fire = arm(listeners);
          await fire(samplePayload);

          expect(received).toHaveLength(0);
          // Cache still updates — the emitter path is independent of any
          // individual listener.
          expect(ble.getLatestLiveReadings()).not.toBeNull();
        } finally {
          restore();
        }
      });
    });

    it('remove() stops notification and detaches the listener', async () => {
      const {listeners, restore} = installListenerCapture();
      try {
        const sub = ble.subscribeLiveStream('AA:BB:CC:DD:EE:FF', jest.fn());
        const streamListener = listeners.find(
          l => l.event === 'BleManagerDidUpdateValueForCharacteristic',
        );
        expect(streamListener).toBeDefined();

        sub.remove();
        await new Promise(resolve => setImmediate(resolve));

        expect(streamListener!.remove).toHaveBeenCalled();
        expect(BleManager.stopNotification).toHaveBeenCalledWith(
          'AA:BB:CC:DD:EE:FF',
          UUIDS.SERVICE,
          UUIDS.LIVE_READINGS_STREAM,
        );
      } finally {
        restore();
      }
    });

    describe('holder count', () => {
      const MAC = 'AA:BB:CC:DD:EE:FF';
      const flush = () => new Promise(resolve => setImmediate(resolve));

      it('connect tail does not start the stream when nobody holds it', async () => {
        (ble as any).connectedDeviceId = MAC;
        (ble as any).startLiveStreamIfHeld(MAC);
        await flush();
        expect(BleManager.startNotification).not.toHaveBeenCalledWith(
          MAC, UUIDS.SERVICE, UUIDS.LIVE_READINGS_STREAM);
      });

      it('first holder starts it, second does not restart, last release stops it', async () => {
        const {restore} = installListenerCapture();
        try {
          (ble as any).connectedDeviceId = MAC;
          const release1 = ble.acquireLiveStream();
          await flush();
          expect(BleManager.startNotification).toHaveBeenCalledTimes(1);
          const release2 = ble.acquireLiveStream();
          await flush();
          expect(BleManager.startNotification).toHaveBeenCalledTimes(1);
          release1();
          await flush();
          expect(BleManager.stopNotification).not.toHaveBeenCalled();
          release2();
          await flush();
          expect(BleManager.stopNotification).toHaveBeenCalledWith(
            MAC, UUIDS.SERVICE, UUIDS.LIVE_READINGS_STREAM);
        } finally {
          restore();
        }
      });

      it('a holder acquired before connect gets the stream at the connect tail', async () => {
        const {restore} = installListenerCapture();
        try {
          const release = ble.acquireLiveStream();          // not connected yet
          await flush();
          expect(BleManager.startNotification).not.toHaveBeenCalled();
          (ble as any).connectedDeviceId = MAC;
          (ble as any).startLiveStreamIfHeld(MAC);
          await flush();
          expect(BleManager.startNotification).toHaveBeenCalledTimes(1);
          release();
        } finally {
          restore();
        }
      });

      it('a holder acquired during an in-flight connect waits for the connect tail', async () => {
        const {restore} = installListenerCapture();
        try {
          (ble as any).connectedDeviceId = MAC;
          (ble as any).isConnecting = true;
          const release = ble.acquireLiveStream();
          await flush();
          expect(BleManager.startNotification).not.toHaveBeenCalled();
          (ble as any).isConnecting = false;
          (ble as any).startLiveStreamIfHeld(MAC);
          await flush();
          expect(BleManager.startNotification).toHaveBeenCalledTimes(1);
          expect(BleManager.startNotification).toHaveBeenCalledWith(
            MAC, UUIDS.SERVICE, UUIDS.LIVE_READINGS_STREAM);
          release();
        } finally {
          restore();
        }
      });

      it('double release is harmless', () => {
        const release = ble.acquireLiveStream();
        release();
        release();
        expect((ble as any).liveStreamHolders).toBe(0);
      });
    });
  });

  describe('config operations', () => {
    it('readConfig returns a DeviceConfig with all fields', async () => {
      // Each read call returns bytes for the appropriate characteristic
      // Order: DEVICE_ID, SITE_ID, WAKE_INTERVAL, CYCLE_OFFSET,
      //        BASELINE_DUR, BASELINE_INT, BURST_DUR, BURST_INT, START_MODE
      (BleManager.read as jest.Mock)
        .mockResolvedValueOnce([0x46, 0x4c, 0x58, 0x2d, 0x30, 0x31]) // "FLX-01"
        .mockResolvedValueOnce([0x53, 0x49, 0x54, 0x45, 0x41])        // "SITEA"
        .mockResolvedValueOnce([0x3c, 0x00])                           // 60 (uint16 LE)
        .mockResolvedValueOnce([0x0a, 0x00])                           // 10
        .mockResolvedValueOnce([0x05, 0x00])                           // 5
        .mockResolvedValueOnce([0x1e, 0x00])                           // 30
        .mockResolvedValueOnce([0x0f, 0x00])                           // 15
        .mockResolvedValueOnce([0x0a, 0x00])                           // 10
        .mockResolvedValueOnce([0x00]);                                // startMode 0

      const config = await ble.readConfig('AA:BB:CC:DD:EE:FF');

      expect(config).not.toBeNull();
      expect(config!.deviceId).toBe('FLX-01');
      expect(config!.siteId).toBe('SITEA');
      expect(config!.wakeIntervalMin).toBe(60);
      expect(config!.cycleOffsetMin).toBe(10);
      expect(config!.baselineDurationMin).toBe(5);
      expect(config!.baselineIntervalSec).toBe(30);
      expect(config!.burstDurationMin).toBe(15);
      expect(config!.burstIntervalSec).toBe(10);
      expect(config!.startMode).toBe(0);
    });

    it('writeDeviceId calls BleManager.write with DEVICE_ID UUID and correct bytes', async () => {
      await ble.writeDeviceId('AA:BB:CC:DD:EE:FF', 'ABC');
      expect(BleManager.write).toHaveBeenCalledWith(
        'AA:BB:CC:DD:EE:FF',
        UUIDS.SERVICE,
        UUIDS.DEVICE_ID,
        [0x41, 0x42, 0x43], // "ABC"
      );
    });

    it('writeDeviceId sends UTF-8 bytes, not UTF-16 code units', async () => {
      await ble.writeDeviceId('AA:BB:CC:DD:EE:FF', 'é');
      expect(BleManager.write).toHaveBeenCalledWith(
        'AA:BB:CC:DD:EE:FF',
        UUIDS.SERVICE,
        UUIDS.DEVICE_ID,
        [0xc3, 0xa9],
      );
    });

    it('writeSiteId calls BleManager.write with SITE_ID UUID and correct bytes', async () => {
      await ble.writeSiteId('AA:BB:CC:DD:EE:FF', 'XY');
      expect(BleManager.write).toHaveBeenCalledWith(
        'AA:BB:CC:DD:EE:FF',
        UUIDS.SERVICE,
        UUIDS.SITE_ID,
        [0x58, 0x59], // "XY"
      );
    });

    it('writePasskey sends 12-byte payload combining current and new passkey', async () => {
      await ble.writePasskey('AA:BB:CC:DD:EE:FF', '123456', '789012');
      // "123456" = [49,50,51,52,53,54], "789012" = [55,56,57,48,49,50]
      expect(BleManager.write).toHaveBeenCalledWith(
        'AA:BB:CC:DD:EE:FF',
        UUIDS.SERVICE,
        UUIDS.CHANGE_PASSKEY,
        [49, 50, 51, 52, 53, 54, 55, 56, 57, 48, 49, 50],
      );
    });

    it('writeWakeInterval sends uint16 little-endian bytes', async () => {
      await ble.writeWakeInterval('AA:BB:CC:DD:EE:FF', 60);
      expect(BleManager.write).toHaveBeenCalledWith(
        'AA:BB:CC:DD:EE:FF',
        UUIDS.SERVICE,
        UUIDS.WAKE_INTERVAL_MIN,
        [0x3c, 0x00],
      );
    });

    it('writeCycleOffset sends uint16 LE bytes', async () => {
      await ble.writeCycleOffset('AA:BB:CC:DD:EE:FF', 256);
      expect(BleManager.write).toHaveBeenCalledWith(
        'AA:BB:CC:DD:EE:FF',
        UUIDS.SERVICE,
        UUIDS.CYCLE_OFFSET_MIN,
        [0x00, 0x01],
      );
    });

    it('writeBaselineDuration sends uint16 LE bytes', async () => {
      await ble.writeBaselineDuration('AA:BB:CC:DD:EE:FF', 5);
      expect(BleManager.write).toHaveBeenCalledWith(
        'AA:BB:CC:DD:EE:FF',
        UUIDS.SERVICE,
        UUIDS.BASELINE_DURATION,
        [0x05, 0x00],
      );
    });

    it('writeBaselineInterval sends uint16 LE bytes', async () => {
      await ble.writeBaselineInterval('AA:BB:CC:DD:EE:FF', 30);
      expect(BleManager.write).toHaveBeenCalledWith(
        'AA:BB:CC:DD:EE:FF',
        UUIDS.SERVICE,
        UUIDS.BASELINE_INTERVAL,
        [0x1e, 0x00],
      );
    });

    it('writeBurstDuration sends uint16 LE bytes', async () => {
      await ble.writeBurstDuration('AA:BB:CC:DD:EE:FF', 15);
      expect(BleManager.write).toHaveBeenCalledWith(
        'AA:BB:CC:DD:EE:FF',
        UUIDS.SERVICE,
        UUIDS.BURST_DURATION,
        [0x0f, 0x00],
      );
    });

    it('writeBurstInterval sends uint16 LE bytes', async () => {
      await ble.writeBurstInterval('AA:BB:CC:DD:EE:FF', 10);
      expect(BleManager.write).toHaveBeenCalledWith(
        'AA:BB:CC:DD:EE:FF',
        UUIDS.SERVICE,
        UUIDS.BURST_INTERVAL,
        [0x0a, 0x00],
      );
    });
  });

  describe('servo operations', () => {
    it('writeServoPosition calls BleManager.write with uint16 LE for position', async () => {
      await ble.writeServoPosition('AA:BB:CC:DD:EE:FF', 1500);
      expect(BleManager.write).toHaveBeenCalledWith(
        'AA:BB:CC:DD:EE:FF',
        UUIDS.SERVICE,
        UUIDS.SERVO_POSITION,
        [0xdc, 0x05], // 1500 = 0x05DC → LE: [0xDC, 0x05]
      );
    });

    it('writeServoHold sends 1 for true', async () => {
      await ble.writeServoHold('AA:BB:CC:DD:EE:FF', true);
      expect(BleManager.write).toHaveBeenCalledWith(
        'AA:BB:CC:DD:EE:FF',
        UUIDS.SERVICE,
        UUIDS.SERVO_HOLD,
        [0x01],
      );
    });

    it('writeServoHold sends 0 for false', async () => {
      await ble.writeServoHold('AA:BB:CC:DD:EE:FF', false);
      expect(BleManager.write).toHaveBeenCalledWith(
        'AA:BB:CC:DD:EE:FF',
        UUIDS.SERVICE,
        UUIDS.SERVO_HOLD,
        [0x00],
      );
    });

    it('saveServoOpen writes 0x01 to SERVO_SAVE_OPEN', async () => {
      await ble.saveServoOpen('AA:BB:CC:DD:EE:FF');
      expect(BleManager.write).toHaveBeenCalledWith(
        'AA:BB:CC:DD:EE:FF',
        UUIDS.SERVICE,
        UUIDS.SERVO_SAVE_OPEN,
        [0x01],
      );
    });

    it('saveServoClosed writes 0x01 to SERVO_SAVE_CLOSED', async () => {
      await ble.saveServoClosed('AA:BB:CC:DD:EE:FF');
      expect(BleManager.write).toHaveBeenCalledWith(
        'AA:BB:CC:DD:EE:FF',
        UUIDS.SERVICE,
        UUIDS.SERVO_SAVE_CLOSED,
        [0x01],
      );
    });

    it('saveServoRest writes 0x01 to SERVO_SAVE_REST', async () => {
      await ble.saveServoRest('AA:BB:CC:DD:EE:FF');
      expect(BleManager.write).toHaveBeenCalledWith(
        'AA:BB:CC:DD:EE:FF',
        UUIDS.SERVICE,
        UUIDS.SERVO_SAVE_REST,
        [0x01],
      );
    });

    it('readServoPosition returns uint16 from SERVO_POSITION', async () => {
      (BleManager.read as jest.Mock).mockResolvedValueOnce([0xdc, 0x05]); // 1500
      const pos = await ble.readServoPosition('AA:BB:CC:DD:EE:FF');
      expect(pos).toBe(1500);
      expect(BleManager.read).toHaveBeenCalledWith(
        'AA:BB:CC:DD:EE:FF',
        UUIDS.SERVICE,
        UUIDS.SERVO_POSITION,
      );
    });

    it('readServoHold returns true when byte is non-zero', async () => {
      (BleManager.read as jest.Mock).mockResolvedValueOnce([0x01]);
      const hold = await ble.readServoHold('AA:BB:CC:DD:EE:FF');
      expect(hold).toBe(true);
    });

    it('readServoHold returns false when byte is zero', async () => {
      (BleManager.read as jest.Mock).mockResolvedValueOnce([0x00]);
      const hold = await ble.readServoHold('AA:BB:CC:DD:EE:FF');
      expect(hold).toBe(false);
    });
  });

  describe('syncTime (extended)', () => {
    it('reads DEVICE_TIME before writing TIME_SYNC and returns both values', async () => {
      (BleManager.read as jest.Mock).mockResolvedValueOnce([0x78, 0x56, 0x34, 0x12]); // 0x12345678

      const before = Math.floor(Date.now() / 1000);
      const result = await ble.syncTime('AA:BB:CC:DD:EE:FF');
      const after = Math.floor(Date.now() / 1000);

      expect(result.deviceTimeBefore).toBe(0x12345678);
      expect(result.phoneTime).toBeGreaterThanOrEqual(before);
      expect(result.phoneTime).toBeLessThanOrEqual(after);

      expect(BleManager.read).toHaveBeenCalledWith(
        'AA:BB:CC:DD:EE:FF',
        UUIDS.SERVICE,
        UUIDS.DEVICE_TIME,
      );
      expect(BleManager.write).toHaveBeenCalledWith(
        'AA:BB:CC:DD:EE:FF',
        UUIDS.SERVICE,
        UUIDS.TIME_SYNC,
        expect.arrayContaining([expect.any(Number)]),
      );
    });
  });

  describe('operation queue', () => {
    it('serializes a write behind an in-flight read', async () => {
      let concurrency = 0;
      let maxConcurrency = 0;

      const trackConcurrency = () => {
        concurrency++;
        maxConcurrency = Math.max(maxConcurrency, concurrency);
        return new Promise(resolve => {
          setTimeout(() => {
            concurrency--;
            resolve([0x01, 0x00]);
          }, 10);
        });
      };

      (BleManager.read as jest.Mock).mockImplementation(trackConcurrency);
      (BleManager.write as jest.Mock).mockImplementation(trackConcurrency);

      // Fire a read and a write concurrently
      const p1 = ble.readBatteryMv('AA:BB:CC:DD:EE:FF');
      const p2 = ble.writeWakeInterval('AA:BB:CC:DD:EE:FF', 60);
      await Promise.all([p1, p2]);

      expect(maxConcurrency).toBe(1);
    });

    it('serializes concurrent reads so they do not overlap', async () => {
      let concurrency = 0;
      let maxConcurrency = 0;

      (BleManager.read as jest.Mock).mockImplementation(() => {
        concurrency++;
        maxConcurrency = Math.max(maxConcurrency, concurrency);
        return new Promise(resolve => {
          setTimeout(() => {
            concurrency--;
            resolve([0x01, 0x00]);
          }, 10);
        });
      });

      // Fire two reads concurrently
      const p1 = ble.readBatteryMv('AA:BB:CC:DD:EE:FF');
      const p2 = ble.readDeviceTime('AA:BB:CC:DD:EE:FF');
      await Promise.all([p1, p2]);

      expect(maxConcurrency).toBe(1);
      expect(BleManager.read).toHaveBeenCalledTimes(2);
    });

    it('continues processing after a failed operation', async () => {
      (BleManager.read as jest.Mock)
        .mockRejectedValueOnce(new Error('GATT error'))
        .mockResolvedValueOnce([0x2a, 0x00]); // 42

      // First read will fail (swallowed by readUint16Safe)
      const val1 = await ble.readBatteryMv('AA:BB:CC:DD:EE:FF');
      // Second read should still succeed — queue chain not broken
      const val2 = await ble.readBatteryMv('AA:BB:CC:DD:EE:FF');

      expect(val1).toBeNull(); // readUint16Safe returns null on failure
      expect(val2).toBe(42);
    });
  });

  describe('read timeout', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('rejects a stuck read after READ_TIMEOUT_MS', async () => {
      (BleManager.read as jest.Mock).mockImplementation(
        () => new Promise(() => {}), // never resolves
      );

      const readPromise = ble.readBatteryMv('AA:BB:CC:DD:EE:FF');
      jest.advanceTimersByTime(READ_TIMEOUT_MS + 100);

      // readUint16Safe swallows the rejection and returns null
      await expect(readPromise).resolves.toBeNull();
    });

    it('lets the queue recover after a timed-out read', async () => {
      (BleManager.read as jest.Mock)
        .mockImplementationOnce(() => new Promise(() => {})) // first read hangs
        .mockResolvedValueOnce([0x2a, 0x00]); // second read succeeds: 42

      const p1 = ble.readBatteryMv('AA:BB:CC:DD:EE:FF');
      jest.advanceTimersByTime(READ_TIMEOUT_MS + 100);
      const v1 = await p1;

      const v2 = await ble.readBatteryMv('AA:BB:CC:DD:EE:FF');

      expect(v1).toBeNull(); // first read timed out, swallowed by *Safe wrapper
      expect(v2).toBe(42); // queue not stuck
    });
  });

  describe('write and notify timeout', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('rejects a stuck write after WRITE_TIMEOUT_MS and lets the queue recover', async () => {
      (BleManager.write as jest.Mock)
        .mockImplementationOnce(() => new Promise(() => {})) // first write hangs
        .mockResolvedValueOnce(undefined);

      const p1 = ble
        .writeServoPosition('AA:BB:CC:DD:EE:FF', 1500)
        .then(() => null, (e: Error) => e);
      jest.advanceTimersByTime(WRITE_TIMEOUT_MS + 100);
      expect((await p1)?.message).toMatch(/timeout/);

      await expect(
        ble.writeServoPosition('AA:BB:CC:DD:EE:FF', 1600),
      ).resolves.toBeUndefined();
    });

    it('waits past the firmware 10 s card save for a config write and surfaces its 0x0E', async () => {
      // No card: the firmware answers 0x0E only after its save gives up (up to 10 s).
      (BleManager.write as jest.Mock).mockImplementationOnce(
        () => new Promise((_, reject) => setTimeout(() => reject(new Error('Write failed, status=14')), 10_000)),
      );
      const p = ble
        .writeIdleTimeout('AA:BB:CC:DD:EE:FF', 301)
        .then(() => null, (e: Error) => e);
      jest.advanceTimersByTime(WRITE_TIMEOUT_MS + 100);
      jest.advanceTimersByTime(10_000 - WRITE_TIMEOUT_MS);
      const err = await p;
      expect(err?.message).not.toMatch(/timeout/);
      expect(isCardSaveFailedError(err)).toBe(true);
    });

    it('still times out a stuck config write, after CARD_SAVE_WRITE_TIMEOUT_MS', async () => {
      (BleManager.write as jest.Mock).mockImplementationOnce(() => new Promise(() => {}));
      const p = ble
        .writeWakeInterval('AA:BB:CC:DD:EE:FF', 60)
        .then(() => null, (e: Error) => e);
      jest.advanceTimersByTime(CARD_SAVE_WRITE_TIMEOUT_MS + 100);
      expect((await p)?.message).toMatch(/timeout after 15000ms/);
    });

    it('rejects a stuck startNotification after WRITE_TIMEOUT_MS', async () => {
      (BleManager.startNotification as jest.Mock).mockImplementationOnce(
        () => new Promise(() => {}),
      );

      const p = ble
        .subscribeLidState('AA:BB:CC:DD:EE:FF', jest.fn())
        .then(() => null, (e: Error) => e);
      jest.advanceTimersByTime(WRITE_TIMEOUT_MS + 100);
      expect((await p)?.message).toMatch(/timeout/);
    });

    it('disconnect() does not wait forever on a stuck queue', async () => {
      (ble as any).connectedDeviceId = 'AA:BB:CC:DD:EE:FF';
      (ble as any).queue = new Promise(() => {}); // stuck op
      BleMgr.disconnect.mockResolvedValueOnce(undefined);

      const p = ble.disconnect();
      jest.advanceTimersByTime(DISCONNECT_QUEUE_WAIT_MS + 100);
      await p;

      expect(BleManager.disconnect).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF');
    });
  });

  describe('safe reads null contract', () => {
    const MAC = 'AA:BB:CC:DD:EE:FF';

    it('readUint32Safe returns null when the read rejects', async () => {
      (BleManager.read as jest.Mock).mockRejectedValueOnce(
        new Error('GATT timeout'),
      );
      await expect(
        (ble as any).readUint32Safe(MAC, UUIDS.CYCLE_COUNT, 'CYCLE_COUNT'),
      ).resolves.toBeNull();
    });

    it('readUint32Safe returns null on a short read', async () => {
      (BleManager.read as jest.Mock).mockResolvedValueOnce([0x01, 0x02]);
      await expect(
        (ble as any).readUint32Safe(MAC, UUIDS.CYCLE_COUNT, 'CYCLE_COUNT'),
      ).resolves.toBeNull();
    });

    it('readUint16Safe returns null when the read rejects', async () => {
      (BleManager.read as jest.Mock).mockRejectedValueOnce(
        new Error('GATT timeout'),
      );
      await expect(
        (ble as any).readUint16Safe(MAC, UUIDS.BATTERY_MV, 'BATTERY_MV'),
      ).resolves.toBeNull();
    });

    it('readUint16Safe returns null on a short read', async () => {
      (BleManager.read as jest.Mock).mockResolvedValueOnce([0x01]);
      await expect(
        (ble as any).readUint16Safe(MAC, UUIDS.BATTERY_MV, 'BATTERY_MV'),
      ).resolves.toBeNull();
    });

    it('readUint8Safe returns null on an empty read', async () => {
      (BleManager.read as jest.Mock).mockResolvedValueOnce([]);
      await expect(
        (ble as any).readUint8Safe(MAC, UUIDS.STATUS, 'STATUS'),
      ).resolves.toBeNull();
    });

    it('readUint8Safe returns null when the read rejects', async () => {
      (BleManager.read as jest.Mock).mockRejectedValueOnce(
        new Error('GATT timeout'),
      );
      await expect(
        (ble as any).readUint8Safe(MAC, UUIDS.STATUS, 'STATUS'),
      ).resolves.toBeNull();
    });

    it('readStringSafe returns null when the read rejects', async () => {
      (BleManager.read as jest.Mock).mockRejectedValueOnce(
        new Error('GATT timeout'),
      );
      await expect(
        (ble as any).readStringSafe(MAC, UUIDS.DEVICE_ID, 'DEVICE_ID'),
      ).resolves.toBeNull();
    });

    it('readConfig returns null when any field read fails', async () => {
      // DEVICE_ID read fails; every other field resolves fine.
      (BleManager.read as jest.Mock)
        .mockRejectedValueOnce(new Error('GATT timeout')) // DEVICE_ID
        .mockResolvedValueOnce([0x53, 0x49, 0x54, 0x45]) // SITE_ID
        .mockResolvedValueOnce([0x3c, 0x00])
        .mockResolvedValueOnce([0x0a, 0x00])
        .mockResolvedValueOnce([0x05, 0x00])
        .mockResolvedValueOnce([0x1e, 0x00])
        .mockResolvedValueOnce([0x0f, 0x00])
        .mockResolvedValueOnce([0x0a, 0x00])
        .mockResolvedValueOnce([0x00]);
      await expect(ble.readConfig(MAC)).resolves.toBeNull();
    });

    it('syncTime still writes phone time and reports a null deviceTimeBefore when the read fails', async () => {
      (BleManager.read as jest.Mock).mockRejectedValueOnce(
        new Error('GATT timeout'),
      );
      const result = await ble.syncTime(MAC);
      expect(result.deviceTimeBefore).toBeNull();
      expect(BleManager.write).toHaveBeenCalledWith(
        MAC,
        UUIDS.SERVICE,
        UUIDS.TIME_SYNC,
        expect.arrayContaining([expect.any(Number)]),
      );
    });
  });

  describe('status reads', () => {
    it('readStatus returns DeviceMode.Error when byte is 0x02', async () => {
      (BleManager.read as jest.Mock).mockResolvedValueOnce([0x02]);
      const status = await ble.readStatus('AA:BB:CC:DD:EE:FF');
      expect(status).toBe(DeviceMode.Error);
    });

    it('readStatus returns DeviceMode.Normal when byte is 0x00', async () => {
      (BleManager.read as jest.Mock).mockResolvedValueOnce([0x00]);
      const status = await ble.readStatus('AA:BB:CC:DD:EE:FF');
      expect(status).toBe(DeviceMode.Normal);
    });

    it('readLastCycleStatus returns {status, ext} from 2 bytes', async () => {
      (BleManager.read as jest.Mock).mockResolvedValueOnce([0x07, 0x02]);
      const result = await ble.readLastCycleStatus('AA:BB:CC:DD:EE:FF');
      expect(result).toEqual({status: 7, ext: 2});
    });

    it('readLastCycleStatus returns ext=0 for 1-byte firmware', async () => {
      (BleManager.read as jest.Mock).mockResolvedValueOnce([0x05]);
      const result = await ble.readLastCycleStatus('AA:BB:CC:DD:EE:FF');
      expect(result).toEqual({status: 5, ext: 0});
    });

    it('readDeviceTime returns uint32 LE value', async () => {
      (BleManager.read as jest.Mock).mockResolvedValueOnce([0x01, 0x00, 0x00, 0x00]);
      const time = await ble.readDeviceTime('AA:BB:CC:DD:EE:FF');
      expect(time).toBe(1);
    });
  });

  describe('disconnect classification', () => {
    it('lastConnectFailedAuth defaults to false on a fresh instance', () => {
      expect(ble.lastConnectFailedAuth).toBe(false);
    });

    it('connect() resets lastConnectFailedAuth and intentionalDisconnect at the start', async () => {
      // Pre-set both flags as if a previous session had set them
      (ble as any).lastConnectFailedAuth = true;
      (ble as any).intentionalDisconnect = true;

      // Mock a connect path that runs the early resets but we don't care if
      // the rest of connect() succeeds — we only check the flags are cleared.
      const BleManagerModule = require('react-native-ble-manager').default
        ?? require('react-native-ble-manager');
      BleManagerModule.connect.mockResolvedValueOnce(undefined);
      BleManagerModule.createBond.mockResolvedValueOnce(undefined);
      BleManagerModule.retrieveServices.mockResolvedValueOnce(undefined);
      // DIS_FW_REV (firmware version) must read as v0.21.0+ or connect()
      // throws on the min-firmware gate. Return ASCII "0.21.0" first, then
      // zeros for everything else.
      BleManagerModule.read
        .mockResolvedValueOnce([0x30, 0x2e, 0x32, 0x31, 0x2e, 0x30])
        .mockResolvedValue([0]);
      BleManagerModule.requestMTU.mockResolvedValue(247);

      try {
        await ble.connect('test-mac');
      } catch {
        // ignore — incomplete mocking is expected; we only care about the flags
      }

      expect(ble.lastConnectFailedAuth).toBe(false);
      expect((ble as any).intentionalDisconnect).toBe(false);
    });

    it('connect() rethrows createBond errors and sets lastConnectFailedAuth', async () => {
      BleMgr.connect.mockResolvedValueOnce(undefined);
      BleMgr.createBond.mockRejectedValueOnce(
        new Error('Bond request has been denied'),
      );
      // Make the cleanup disconnect call also resolve quietly
      BleMgr.disconnect.mockResolvedValueOnce(undefined);

      await expect(ble.connect('test-mac')).rejects.toThrow(
        'Bond request has been denied',
      );
      expect(ble.lastConnectFailedAuth).toBe(true);
    });

    it('throws "could not read firmware version" if DIS_FW_REV read fails on both attempts', async () => {
      BleMgr.isPeripheralConnected.mockResolvedValue(false);
      BleMgr.connect.mockResolvedValueOnce(undefined);
      BleMgr.createBond.mockResolvedValueOnce(undefined);
      BleMgr.retrieveServices.mockResolvedValueOnce(undefined);
      BleMgr.requestMTU.mockResolvedValue(247);
      BleMgr.disconnect.mockResolvedValue(undefined);
      (BleManager.read as jest.Mock).mockImplementation(
        (_mac: string, _service: string, char: string) => {
          if (char.toLowerCase() === UUIDS.DIS_FW_REV.toLowerCase()) {
            return Promise.reject(new Error('GATT timeout'));
          }
          return Promise.resolve([]);
        },
      );

      await expect(ble.connect('AA:BB:CC:DD:EE:FF')).rejects.toThrow(
        /Could not read firmware version/i,
      );
    });

    it('classifyDisconnect returns auth_failed when lastConnectFailedAuth is set', () => {
      ble.lastConnectFailedAuth = true;
      expect(ble.lastDisconnectClassification).toBe('auth_failed');
    });

    it('classifyDisconnect returns auth_failed even if intentionalDisconnect is also set', () => {
      // Auth failure must take precedence — if pairing was denied, that is the
      // most actionable cause to surface, even if other flags are also set.
      ble.lastConnectFailedAuth = true;
      (ble as any).intentionalDisconnect = true;
      expect(ble.lastDisconnectClassification).toBe('auth_failed');
    });

    it('disconnect listener has an explicit auth_failed branch (not falling through to else)', async () => {
      // Save the original listener mock so we can restore it even if an
      // assertion throws mid-test. Without the try/finally, a failed
      // assertion would leak the custom mock into subsequent tests.
      const originalAddListener = BleMgr.addListener;
      let consoleSpy: jest.SpyInstance | null = null;

      try {
        let disconnectCallback: ((peripheral: any) => void) | null = null;
        BleMgr.addListener = jest.fn((event: string, cb: any) => {
          if (event === 'BleManagerDisconnectPeripheral') {
            disconnectCallback = cb;
          }
          return {remove: jest.fn()};
        });

        BleMgr.connect.mockResolvedValueOnce(undefined);
        BleMgr.createBond.mockRejectedValueOnce(
          new Error('Bond request has been denied'),
        );
        BleMgr.disconnect.mockResolvedValueOnce(undefined);

        const onDisconnect = jest.fn();
        try {
          await ble.connect('test-mac', onDisconnect);
        } catch {
          // expected
        }

        expect(disconnectCallback).not.toBeNull();
        expect(ble.lastConnectFailedAuth).toBe(true);

        consoleSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
        const reconnectAttemptSpy = jest.spyOn(
          (ble as any).reconnect,
          'attempt',
        );

        disconnectCallback!({peripheral: 'test-mac'});

        expect(reconnectAttemptSpy).not.toHaveBeenCalled();
        expect(onDisconnect).toHaveBeenCalled();
        // The new explicit branch must log this — failing-first sentinel
        expect(consoleSpy).toHaveBeenCalledWith(
          expect.stringContaining('auth failed, skipping reconnect'),
        );
      } finally {
        consoleSpy?.mockRestore();
        BleMgr.addListener = originalAddListener;
      }
    });

    it('does NOT trigger reconnect when a disconnect fires during connect() (stale-link clear race)', async () => {
      // Regression for the re-pair race: after the user forgets a device in
      // Android Bluetooth settings, isPeripheralConnected() still returns
      // true (Android has a zombie GATT link). connect() calls
      // BleManager.disconnect(mac) to clear it — that emits a
      // BleManagerDisconnectPeripheral event on the listener connect()
      // just installed. Before the fix, the listener classified this as
      // 'unexpected' and kicked off Reconnect.attempt → nested connect()
      // that raced with the outer connect(), producing duplicate reads
      // and leaving DeviceDetailScreen stuck on "connecting".


      const originalAddListener = BleMgr.addListener;
      try {
        let disconnectCallback: ((peripheral: any) => void) | null = null;
        BleMgr.addListener = jest.fn((event: string, cb: any) => {
          if (event === 'BleManagerDisconnectPeripheral') {
            disconnectCallback = cb;
          }
          return {remove: jest.fn()};
        });

        // Simulate the zombie-GATT state: native layer says connected
        BleMgr.isPeripheralConnected.mockResolvedValueOnce(true);
        // When connect() issues its stale-clear disconnect, fire the event
        // synchronously from inside BleManager.disconnect — that is the
        // order the native module produces on Android.
        BleMgr.disconnect.mockImplementationOnce(async () => {
          disconnectCallback?.({peripheral: 'test-mac'});
        });
        BleMgr.connect.mockResolvedValueOnce(undefined);
        BleMgr.createBond.mockResolvedValueOnce(undefined);
        BleMgr.retrieveServices.mockResolvedValueOnce(undefined);
        BleMgr.read.mockResolvedValue([0]);
        BleMgr.requestMTU.mockResolvedValue(247);

        const reconnectAttemptSpy = jest.spyOn(
          (ble as any).reconnect,
          'attempt',
        );
        const onDisconnect = jest.fn();

        try {
          await ble.connect('test-mac', onDisconnect);
        } catch {
          // Incomplete read mocking may cause the outer read sequence to
          // throw; we only care about the reconnect-attempt behaviour.
        }

        expect(reconnectAttemptSpy).not.toHaveBeenCalled();
        // And the stale-clear disconnect must not have propagated a
        // spurious onDisconnect callback up to the screen either.
        expect(onDisconnect).not.toHaveBeenCalled();
      } finally {
        BleMgr.addListener = originalAddListener;
      }
    });

    it('plain disconnect() classifies as intentional', async () => {
      (ble as any).connectedDeviceId = 'AA:BB:CC:DD:EE:FF';
      await ble.disconnect();
      expect(ble.lastDisconnectClassification).toBe('intentional');
    });
    it('disconnect({background: true}) classifies as background', async () => {
      (ble as any).connectedDeviceId = 'AA:BB:CC:DD:EE:FF';
      await ble.disconnect({background: true});
      expect(ble.lastDisconnectClassification).toBe('background');
    });

    // Regression: a disconnect({background: true}) that lands while a
    // same-mac connect() is in flight sets backgroundDisconnect before the
    // in-flight guard runs. The guard must clear backgroundDisconnect the
    // same way it clears intentionalDisconnect, or the stale flag survives
    // into the newly (re-)established session and misclassifies a later
    // genuine disconnect as 'background' instead of its real reason.
    it('a stale background-disconnect flag from an in-flight connect race does not survive into the new session', async () => {
      let releaseConnect!: () => void;
      const connectGate = new Promise<void>(resolve => {
        releaseConnect = resolve;
      });

      BleMgr.isPeripheralConnected.mockResolvedValue(false);
      BleMgr.connect.mockImplementationOnce(() => connectGate);
      BleMgr.createBond.mockResolvedValue(undefined);
      BleMgr.retrieveServices.mockResolvedValue(undefined);
      BleMgr.requestMTU.mockResolvedValue(247);
      BleMgr.startNotification.mockResolvedValue(undefined);
      BleMgr.read
        .mockResolvedValueOnce([0x30, 0x2e, 0x32, 0x31, 0x2e, 0x30]) // "0.21.0"
        .mockResolvedValue([0, 0, 0, 0]);

      // First caller — blocks inside BleMgr.connect() on connectGate.
      const firstPromise = ble.connect('test-mac');
      await Promise.resolve();

      // A background disconnect lands while the first connect() is still
      // in flight (e.g. the app was backgrounded mid-connect). No session
      // exists yet, so this only sets the flags.
      await ble.disconnect({background: true});

      // A same-mac connect() re-entry hits the in-flight guard.
      const secondPromise = ble.connect('test-mac');

      releaseConnect();
      await Promise.all([firstPromise, secondPromise]);

      // A real, peer-initiated disconnect now happens on the established
      // session. It must be classified by its actual reason, not by the
      // stale background flag from the earlier race.
      (ble as any).disconnectReason = DISCONNECT_REASONS.IDLE_TIMEOUT;
      expect(ble.lastDisconnectClassification).toBe('timeout');
    });
  });

  describe('firmware update reset', () => {
    it('classifies a disconnect as dfu_upload while a reset is expected, over the reason', () => {
      (ble as any).disconnectReason = DISCONNECT_REASONS.DFU_REBOOT;
      ble.expectDfuReset(true);
      expect(ble.lastDisconnectClassification).toBe('dfu_upload');
      (ble as any).disconnectReason = null;
      expect(ble.lastDisconnectClassification).toBe('dfu_upload');
    });

    it('goes back to the normal classification when cleared', () => {
      ble.expectDfuReset(true);
      ble.expectDfuReset(false);
      expect(ble.lastDisconnectClassification).toBe('unexpected');
    });

    it('lets an auth failure win', () => {
      ble.expectDfuReset(true);
      ble.lastConnectFailedAuth = true;
      expect(ble.lastDisconnectClassification).toBe('auth_failed');
    });
  });

  describe('power off', () => {
    const MAC = 'AA:BB:CC:DD:EE:FF';

    it('writes 0xF0 to Power Off and marks the disconnect expected', async () => {
      await ble.powerOff(MAC);
      expect(BleManager.write).toHaveBeenCalledWith(MAC, UUIDS.SERVICE, UUIDS.POWER_OFF, [0xf0]);
      expect(ble.lastDisconnectClassification).toBe('powered_off');
    });

    it('classifies reason 0x05 as powered_off without the mark', () => {
      (ble as any).disconnectReason = DISCONNECT_REASONS.POWER_OFF;
      expect(ble.lastDisconnectClassification).toBe('powered_off');
    });

    it.each([
      ['busy (0xFE)', 'Error writing 464c5558-002d status=254'],
      ['refused (0x13)', 'Error writing 464c5558-002d status=19'],
      ['no 0x002D on the unit', 'Could not find characteristic 464c5558-002d'],
    ])('clears the mark and throws when %s', async (_label, message) => {
      (ble as any).connectedDeviceId = MAC;
      BleMgr.write.mockRejectedValueOnce(new Error(message));
      await expect(ble.powerOff(MAC)).rejects.toThrow(message);
      expect(ble.lastDisconnectClassification).toBe('unexpected');
      (ble as any).connectedDeviceId = null;
    });

    it('counts a failed write as success when the link drops', async () => {
      (ble as any).connectedDeviceId = MAC;
      BleMgr.write.mockRejectedValueOnce(new Error('Device disconnected'));
      setTimeout(() => { (ble as any).connectedDeviceId = null; }, 150);
      await expect(ble.powerOff(MAC)).resolves.toBeUndefined();
      expect(ble.lastDisconnectClassification).toBe('powered_off');
    });

    it('throws a failed write when the link stays up', async () => {
      jest.useFakeTimers();
      try {
        (ble as any).connectedDeviceId = MAC;
        BleMgr.write.mockRejectedValueOnce(new Error('Device disconnected'));
        const p = ble.powerOff(MAC).then(() => null, (e: Error) => e);
        await jest.advanceTimersByTimeAsync(2500);
        expect((await p)?.message).toBe('Device disconnected');
        expect(ble.lastDisconnectClassification).toBe('unexpected');
      } finally {
        (ble as any).connectedDeviceId = null;
        jest.useRealTimers();
      }
    });
  });

  describe('new data file', () => {
    const MAC = 'AA:BB:CC:DD:EE:FF';

    it('writes 0xDF to New Data File', async () => {
      await ble.writeNewDataFile(MAC);
      expect(BleManager.write).toHaveBeenCalledWith(MAC, UUIDS.SERVICE, UUIDS.NEW_DATA_FILE, [0xdf]);
    });

    it('waits for an answer which comes after 13 s', async () => {
      jest.useFakeTimers();
      try {
        BleMgr.write.mockImplementationOnce(
          () => new Promise<void>(resolve => { setTimeout(resolve, 13_000); }),
        );
        const p = ble.writeNewDataFile(MAC).then(() => 'answered', (e: Error) => e.message);
        await jest.advanceTimersByTimeAsync(13_000);
        expect(await p).toBe('answered');
      } finally {
        jest.useRealTimers();
      }
    });

    it('refreshFileState puts the counters and alarm in the session snapshot', async () => {
      (ble as any).connectedDeviceId = MAC;
      (ble as any).lastConnectedDevice = {
        mac: MAC, cycleCount: 20, lastCollected: 8, pendingCycles: 12, alarm: null, alarmFlags: 0,
      };
      jest.spyOn(ble, 'readCycleCount').mockResolvedValue(0);
      jest.spyOn(ble, 'readLastCollected').mockResolvedValue(0);
      const alarm = {flags: 4, lostCycles: 1, firstTimestamp: 5} as any;
      const readAlarm = jest.spyOn(ble, 'readAlarm').mockResolvedValue(alarm);
      await ble.refreshFileState(MAC);
      expect(ble.getCachedDevice(MAC)).toMatchObject({
        cycleCount: 0, lastCollected: 0, pendingCycles: 0, alarm, alarmFlags: 4,
      });
      readAlarm.mockResolvedValue(null); // a failed read keeps the alarm
      await ble.refreshFileState(MAC);
      expect(ble.getCachedDevice(MAC)).toMatchObject({alarm, alarmFlags: 4});
      (ble as any).connectedDeviceId = null;
      (ble as any).lastConnectedDevice = null;
    });
  });

  describe('single-session invariant', () => {
    const MAC_A = 'AA:AA:AA:AA:AA:AA';
    const MAC_B = 'BB:BB:BB:BB:BB:BB';

    // Listener capture that honors remove(): emitted events are only
    // dispatched to listeners whose remove() has not been called, matching
    // the real NativeEventEmitter contract. Needed to prove old-session
    // listeners are actually detached, not just replaced in a field.
    const installEmitterCapture = () => {
      const listeners: Array<{
        event: string;
        handler: (data: any) => void;
        removed: boolean;
        remove: jest.Mock;
      }> = [];
      const originalAdd = BleMgr.addListener;
      BleMgr.addListener = jest.fn((event: string, handler: any) => {
        const entry = {
          event,
          handler,
          removed: false,
          remove: jest.fn(),
        };
        entry.remove.mockImplementation(() => {
          entry.removed = true;
        });
        listeners.push(entry);
        return {remove: entry.remove};
      });
      const emit = (event: string, data: any) => {
        for (const l of listeners.slice()) {
          if (!l.removed && l.event === event) {
            l.handler(data);
          }
        }
      };
      return {
        listeners,
        emit,
        restore: () => {
          BleMgr.addListener = originalAdd;
        },
      };
    };

    // Mocks a full successful connect flow for any mac. DIS_FW_REV reads
    // as "0.21.0" so the min-firmware gate passes; everything else reads
    // as 4 zero bytes.
    const mockFullConnect = () => {
      BleMgr.isPeripheralConnected.mockResolvedValue(false);
      BleMgr.connect.mockResolvedValue(undefined);
      BleMgr.createBond.mockResolvedValue(undefined);
      BleMgr.retrieveServices.mockResolvedValue(undefined);
      BleMgr.requestMTU.mockResolvedValue(247);
      BleMgr.startNotification.mockResolvedValue(undefined);
      BleMgr.stopNotification.mockResolvedValue(undefined);
      BleMgr.disconnect.mockResolvedValue(undefined);
      BleMgr.read.mockImplementation(
        (_mac: string, _svc: string, char: string) => {
          if (char.toLowerCase().startsWith('00002a26')) {
            return Promise.resolve([0x30, 0x2e, 0x32, 0x31, 0x2e, 0x30]); // "0.21.0"
          }
          return Promise.resolve([0, 0, 0, 0]);
        },
      );
    };

    const flush = async () => {
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
    };

    it('connect(B) while A is connected tears down A first', async () => {
      const {listeners, restore} = installEmitterCapture();
      try {
        ble.acquireLiveStream();
        mockFullConnect();
        await ble.connect(MAC_A);
        await flush();

        expect((ble as any).sessionLiveStreamHandle?.mac).toBe(MAC_A);
        const aStreamListeners = listeners.filter(
          l => l.event === 'BleManagerDidUpdateValueForCharacteristic',
        );
        expect(aStreamListeners.length).toBeGreaterThan(0);

        BleMgr.disconnect.mockClear();
        BleMgr.stopNotification.mockClear();

        await ble.connect(MAC_B);
        await flush();

        // A's native link was torn down before B's session started.
        expect(BleMgr.disconnect).toHaveBeenCalledWith(MAC_A);
        // A's session live stream was unsubscribed against A, not leaked.
        expect(BleMgr.stopNotification).toHaveBeenCalledWith(
          MAC_A,
          UUIDS.SERVICE,
          UUIDS.LIVE_READINGS_STREAM,
        );
        // The session stream handle now belongs to B.
        expect((ble as any).sessionLiveStreamHandle?.mac).toBe(MAC_B);
        // Every listener registered during A's session is detached.
        for (const l of aStreamListeners) {
          expect(l.removed).toBe(true);
        }
      } finally {
        restore();
      }
    });

    it("B's disconnect tears down B's stream, not A's", async () => {
      const {emit, restore} = installEmitterCapture();
      try {
        ble.acquireLiveStream();
        mockFullConnect();
        await ble.connect(MAC_A);
        await flush();
        await ble.connect(MAC_B);
        await flush();

        BleMgr.stopNotification.mockClear();
        // Keep the classification off the auto-reconnect path — this test
        // is only about which device the stream teardown targets.
        (ble as any).intentionalDisconnect = true;

        emit('BleManagerDisconnectPeripheral', {peripheral: MAC_B});
        await flush();

        const stopCalls = (BleManager.stopNotification as jest.Mock).mock
          .calls;
        expect(stopCalls.some(c => c[0] === MAC_A)).toBe(false);
        expect(
          stopCalls.some(
            c => c[0] === MAC_B && c[2] === UUIDS.LIVE_READINGS_STREAM,
          ),
        ).toBe(true);
      } finally {
        restore();
      }
    });

    it('drops the fresh link when disconnect() lands during an in-flight reconnect connect', async () => {
      // Path: user hits Disconnect while the reconnect loop's connect() is
      // in flight, BEFORE connectedDeviceId is set. disconnect() sees no
      // device and skips the native disconnect; the in-flight connect then
      // succeeds and re-arms the session stream. The abandoned loop must
      // clean up that fresh link — otherwise the UI shows disconnected
      // while the link is up and the stream feeds the firmware idle timer
      // so it may never drop.
      const {emit, restore} = installEmitterCapture();
      try {
        mockFullConnect();
        await ble.connect(MAC_A);
        await flush();

        // Park the reconnect attempt inside BleManager.connect.
        let releaseConnect!: () => void;
        const gate = new Promise<void>(resolve => {
          releaseConnect = resolve;
        });
        BleMgr.connect.mockImplementationOnce(() => gate);

        emit('BleManagerDisconnectPeripheral', {peripheral: MAC_A});
        // Let the reconnect attempt reach the gated BleManager.connect.
        await flush();

        // User disconnects mid-attempt — no connectedDeviceId yet, so the
        // native disconnect is skipped here.
        BleMgr.disconnect.mockClear();
        await ble.disconnect();
        expect(BleMgr.disconnect).not.toHaveBeenCalled();

        // The parked connect now completes successfully.
        releaseConnect();
        const deadline = Date.now() + 5000;
        while (
          Date.now() < deadline &&
          !(BleManager.disconnect as jest.Mock).mock.calls.some(
            c => c[0] === MAC_A,
          )
        ) {
          await new Promise(resolve => setTimeout(resolve, 50));
        }

        // The abandoned fresh link was torn down: native disconnect
        // issued, no session stream armed, no session state left behind.
        expect(BleMgr.disconnect).toHaveBeenCalledWith(MAC_A);
        expect((ble as any).sessionLiveStreamHandle).toBeNull();
        expect(ble.connectedMac).toBeNull();
      } finally {
        restore();
      }
    });

    it('a user reconnect that coalesces onto an in-flight reconnect attempt survives the abandoned loop', async () => {
      // Regression guard for the abandoned-loop cleanup: unexpected
      // disconnect → loop's connect(A) parked in native connect → user
      // taps Disconnect (no native disconnect, connectedDeviceId unset) →
      // user taps Connect to the SAME device, which coalesces onto the
      // loop's in-flight attempt → connect resolves, UI shows connected.
      // The abandoned loop's cleanup must NOT tear down the session the
      // user just deliberately re-established.
      const {emit, restore} = installEmitterCapture();
      try {
        ble.acquireLiveStream();
        mockFullConnect();
        await ble.connect(MAC_A);
        await flush();

        // Park the reconnect attempt inside BleManager.connect.
        let releaseConnect!: () => void;
        const gate = new Promise<void>(resolve => {
          releaseConnect = resolve;
        });
        BleMgr.connect.mockImplementationOnce(() => gate);

        emit('BleManagerDisconnectPeripheral', {peripheral: MAC_A});
        await flush();

        // User disconnects mid-attempt...
        await ble.disconnect();
        // ...then immediately reconnects to the same device. This call
        // coalesces onto the loop's still-parked in-flight attempt.
        BleMgr.disconnect.mockClear();
        const reconnectPromise = ble.connect(MAC_A);
        await flush(); // let the coalesce guard run before releasing
        releaseConnect();
        await reconnectPromise;

        // Give the abandoned loop's cleanup a chance to run — it must
        // decline to touch the user's fresh session.
        await new Promise(resolve => setTimeout(resolve, 300));

        expect(ble.connectedMac).toBe(MAC_A);
        expect((ble as any).sessionLiveStreamHandle?.mac).toBe(MAC_A);
        expect(BleMgr.disconnect).not.toHaveBeenCalled();
      } finally {
        restore();
      }
    });

    it('disconnect() cancels an in-flight reconnect loop', async () => {
      const {emit, restore} = installEmitterCapture();
      try {
        mockFullConnect();
        await ble.connect(MAC_A);
        await flush();

        const states: any[] = [];
        ble.onReconnectState(s => states.push(s));

        jest.useFakeTimers();
        try {
          // Every reconnect attempt from here on fails at the native layer.
          BleMgr.connect.mockRejectedValue(new Error('link lost'));
          const baseline = (BleManager.connect as jest.Mock).mock.calls
            .length;

          // Unexpected disconnect → auto-reconnect loop starts.
          emit('BleManagerDisconnectPeripheral', {peripheral: MAC_A});
          await jest.advanceTimersByTimeAsync(50);
          expect((BleManager.connect as jest.Mock).mock.calls.length).toBe(
            baseline + 1,
          );

          // The loop is now parked in its 1000 ms backoff. A user
          // disconnect must kill it.
          await ble.disconnect();
          await jest.advanceTimersByTimeAsync(60000);

          // No further connect attempts fired after disconnect().
          expect((BleManager.connect as jest.Mock).mock.calls.length).toBe(
            baseline + 1,
          );
          // The reconnect observer got a terminal state — no screen is left
          // waiting on "reconnecting" forever.
          expect(states[states.length - 1]).toEqual({status: 'idle'});
        } finally {
          jest.useRealTimers();
        }
      } finally {
        restore();
      }
    });
  });

  describe('last calibration (0x002B)', () => {
    const ascii = (v: string) => Array.from(v, c => c.charCodeAt(0));
    // A background calibration record, 19 bytes LE as the firmware packs it.
    const record = [
      1, 1, 2, 0x0f,
      0x8c, 0x2b, 0x10, 0x6b, // timestamp 1796221836
      0x9c, 0x01, // 412 ppm before
      0x91, 0x01, // 401 ppm after
      0x8b, 0x27, // 10123 = 1012.3 hPa
      0x5c, 0x08, // 2140 = 21.40 degC
      0, 19, 0,
    ];

    function mockConnectReads(fw: string, lastCal: () => Promise<number[]>) {
      BleMgr.isPeripheralConnected.mockResolvedValue(false);
      BleMgr.connect.mockResolvedValueOnce(undefined);
      BleMgr.createBond.mockResolvedValueOnce(undefined);
      BleMgr.retrieveServices.mockResolvedValue(undefined);
      BleMgr.requestMTU.mockResolvedValue(247);
      BleMgr.startNotification.mockResolvedValue(undefined);
      BleMgr.read.mockImplementation((_mac: string, _svc: string, char: string) => {
        const c = char.toLowerCase();
        if (c === UUIDS.DIS_FW_REV.toLowerCase()) return Promise.resolve(ascii(fw));
        if (c === UUIDS.LAST_CALIBRATION.toLowerCase()) return lastCal();
        return Promise.resolve([0, 0, 0, 0]);
      });
    }
    const lastCalReads = () =>
      BleMgr.read.mock.calls.filter(
        (call: any[]) => call[2].toLowerCase() === UUIDS.LAST_CALIBRATION.toLowerCase(),
      ).length;

    it('reads and decodes the record', async () => {
      mockConnectReads('0.21.0', () => Promise.resolve(record));
      const dev = await ble.connect('cal-mac');
      expect(dev.lastCalibration).toEqual({
        kind: 1, result: 2, flags: 0x0f, timestamp: 1796221836, rtcValid: true,
        co2BeforePpm: 412, co2AfterPpm: 401, pressureHpa: 1012.3, temperatureC: 21.4,
        firmwareVersion: '0.19.0',
      });
    });

    it("gives 'none' when the device has recorded no calibration", async () => {
      mockConnectReads('0.21.0', () => Promise.resolve(new Array(19).fill(0)));
      const dev = await ble.connect('cal-mac');
      expect(dev.lastCalibration).toBe('none');
    });

    it('refuses to connect to firmware below 0.21.0 (the one gate), reading nothing after the version', async () => {
      mockConnectReads('0.20.0', () => Promise.resolve(record));
      await expect(ble.connect('cal-mac')).rejects.toThrow('Firmware 0.20.0 is too old. Update to v0.21.0+.');
      expect(lastCalReads()).toBe(0);
    });

    it('a build which fails the read still connects', async () => {
      mockConnectReads('0.21.0', () => Promise.reject(new Error('Characteristic not found')));
      const dev = await ble.connect('cal-mac');
      expect(dev.lastCalibration).toBeNull();
      expect(dev.deviceId).not.toBeUndefined();
    });

    it('readLastCalibration re-reads on the live session and refreshes the cache', async () => {
      mockConnectReads('0.21.0', () => Promise.resolve(new Array(19).fill(0)));
      await ble.connect('cal-mac');
      expect(ble.getCachedDevice('cal-mac')!.lastCalibration).toBe('none');
      BleMgr.read.mockImplementation(() => Promise.resolve(record));
      const rec = await ble.readLastCalibration('cal-mac');
      expect(rec).not.toBeNull();
      expect(ble.getCachedDevice('cal-mac')!.lastCalibration).toEqual(rec);
    });

    it('readLastCalibration returns null with no session', async () => {
      expect(await ble.readLastCalibration('nobody')).toBeNull();
      expect(BleMgr.read).not.toHaveBeenCalled();
    });
  });

  // The cycle countdown reads the clock and schedule from the cached snapshot.
  describe('cached clock and schedule', () => {
    const MAC = 'clock-mac';
    const u32 = (v: number) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
    const DEVICE_TIME = 1796000000;
    let reads: Record<string, () => Promise<number[]>>;

    beforeEach(async () => {
      reads = {
        [UUIDS.DIS_FW_REV.toLowerCase()]: () =>
          Promise.resolve(Array.from('0.21.0').map(c => c.charCodeAt(0))),
        [UUIDS.DEVICE_TIME.toLowerCase()]: () => Promise.resolve(u32(DEVICE_TIME)),
        [UUIDS.WAKE_INTERVAL_MIN.toLowerCase()]: () => Promise.resolve([60, 0]),
      };
      BleMgr.isPeripheralConnected.mockResolvedValue(false);
      BleMgr.connect.mockResolvedValueOnce(undefined);
      BleMgr.createBond.mockResolvedValueOnce(undefined);
      BleMgr.retrieveServices.mockResolvedValue(undefined);
      BleMgr.requestMTU.mockResolvedValue(247);
      BleMgr.startNotification.mockResolvedValue(undefined);
      BleMgr.write.mockResolvedValue(undefined);
      BleMgr.read.mockImplementation((_mac: string, _svc: string, char: string) =>
        (reads[char.toLowerCase()] ?? (() => Promise.resolve([0, 0, 0, 0])))(),
      );
      await ble.connect(MAC);
    });

    it('readDeviceTime refreshes the clock and its drift', async () => {
      const later = Math.floor(Date.now() / 1000) - 240;
      reads[UUIDS.DEVICE_TIME.toLowerCase()] = () => Promise.resolve(u32(later));
      await ble.readDeviceTime(MAC);
      const dev = ble.getCachedDevice(MAC)!;
      expect(dev.deviceTime).toBe(later);
      expect(Math.abs(dev.clockDrift! - 240)).toBeLessThanOrEqual(2);
    });

    it('a failed clock read leaves the clock unknown', async () => {
      reads[UUIDS.DEVICE_TIME.toLowerCase()] = () => Promise.reject(new Error('read failed'));
      await ble.readDeviceTime(MAC);
      const dev = ble.getCachedDevice(MAC)!;
      expect(dev.deviceTime).toBeNull();
      expect(dev.clockDrift).toBeNull();
    });

    it('syncTime sets the clock to the phone time it wrote', async () => {
      const {phoneTime} = await ble.syncTime(MAC);
      const dev = ble.getCachedDevice(MAC)!;
      expect(dev.deviceTime).toBe(phoneTime);
      expect(dev.clockDrift).toBe(0);
    });

    it('readConfig refreshes the schedule and the IDs (the Config screen\'s verify read after a save)', async () => {
      const ascii = (v: string) => () => Promise.resolve(Array.from(v).map(c => c.charCodeAt(0)));
      reads[UUIDS.DEVICE_ID.toLowerCase()] = ascii('FLUX-009');
      reads[UUIDS.SITE_ID.toLowerCase()] = ascii('DESK');
      reads[UUIDS.WAKE_INTERVAL_MIN.toLowerCase()] = () => Promise.resolve([4, 0]);
      reads[UUIDS.CYCLE_OFFSET_MIN.toLowerCase()] = () => Promise.resolve([1, 0]);
      reads[UUIDS.BASELINE_DURATION.toLowerCase()] = () => Promise.resolve([2, 0]);
      reads[UUIDS.BASELINE_INTERVAL.toLowerCase()] = () => Promise.resolve([30, 0]);
      reads[UUIDS.BURST_DURATION.toLowerCase()] = () => Promise.resolve([1, 0]);
      reads[UUIDS.BURST_INTERVAL.toLowerCase()] = () => Promise.resolve([5, 0]);
      expect(ble.getCachedDevice(MAC)!.wakeIntervalMin).toBe(60);
      await ble.readConfig(MAC);
      expect(ble.getCachedDevice(MAC)).toMatchObject({
        deviceId: 'FLUX-009',
        siteId: 'DESK',
        wakeIntervalMin: 4,
        cycleOffsetMin: 1,
        baselineDurationMin: 2,
        baselineIntervalSec: 30,
        burstDurationMin: 1,
        burstIntervalSec: 5,
      });
    });

    it('readConfig stores a failed ID read as unknown, not the value before', async () => {
      reads[UUIDS.SITE_ID.toLowerCase()] = () => Promise.reject(new Error('read failed'));
      await ble.readConfig(MAC);
      expect(ble.getCachedDevice(MAC)!.siteId).toBeNull();
    });
  });

  describe('fast-path resume', () => {
    // Regression for the "screen re-mount shows Connecting… for 15 s" bug.
    // When the BLE link is still live and connect() is called again with
    // the same mac, it should return the cached ConnectedDevice from the
    // first connect without touching retrieveServices, requestMTU, or
    // BleManager.read again. DeviceDetailScreen relies on this to skip
    // the connecting flicker on back-nav.
    it('returns cached device without re-reading characteristics', async () => {
      BleMgr.isPeripheralConnected.mockResolvedValue(false);
      BleMgr.connect.mockResolvedValueOnce(undefined);
      BleMgr.createBond.mockResolvedValueOnce(undefined);
      BleMgr.retrieveServices.mockResolvedValue(undefined);
      BleMgr.requestMTU.mockResolvedValue(247);
      BleMgr.startNotification.mockResolvedValue(undefined);
      BleMgr.read.mockImplementation((_mac: string, _svc: string, char: string) => {
        // Return plausible bytes so the first connect() can build a full
        // ConnectedDevice snapshot without throwing.
        const lower = char.toLowerCase();
        if (lower.startsWith('00002a26')) {
          // DIS_FW_REV — must be >= v0.17.0 to pass the min-firmware gate.
          return Promise.resolve([0x30, 0x2e, 0x32, 0x31, 0x2e, 0x30]); // "0.21.0"
        }
        if (lower.endsWith('0010')) return Promise.resolve([70,76,85,88,45,48,48,48]); // DEVICE_ID "FLUX-000"
        if (lower.endsWith('0011')) return Promise.resolve([68,69,83,75]); // SITE_ID "DESK"
        return Promise.resolve([0, 0, 0, 0]);
      });

      const firstResult = await ble.connect('test-mac');
      expect(ble.getCachedDevice('test-mac')).toBe(firstResult);

      // Now simulate the screen re-mount: link is still live (native
      // reports connected), JS state still has the mac. Reset the mocks
      // we care about so we can assert the second call is a no-op on them.
      BleMgr.isPeripheralConnected.mockResolvedValueOnce(true);
      BleMgr.retrieveServices.mockClear();
      BleMgr.requestMTU.mockClear();
      BleMgr.startNotification.mockClear();
      BleMgr.read.mockClear();
      BleMgr.connect.mockClear();
      BleMgr.createBond.mockClear();

      const secondResult = await ble.connect('test-mac');

      expect(secondResult).toBe(firstResult);
      expect(BleMgr.connect).not.toHaveBeenCalled();
      expect(BleMgr.createBond).not.toHaveBeenCalled();
      expect(BleMgr.retrieveServices).not.toHaveBeenCalled();
      expect(BleMgr.requestMTU).not.toHaveBeenCalled();
      expect(BleMgr.startNotification).not.toHaveBeenCalled();
      expect(BleMgr.read).not.toHaveBeenCalled();
    });

    // Regression for the duplicate-connect race: a second connect() for the
    // same mac while the first is still in flight (e.g. DeviceDetailScreen's
    // mount useEffect firing during a Reconnect.attempt() retry) must NOT
    // start a parallel full-connect flow. Both callers should await the same
    // in-flight promise and resolve to the same ConnectedDevice.
    it('coalesces concurrent connect() calls for the same mac', async () => {
      // Gate BleMgr.connect so we can dispatch a second ble.connect() while
      // the first is parked inside the underlying BleMgr.connect() call.
      let releaseConnect!: () => void;
      const connectGate = new Promise<void>(resolve => {
        releaseConnect = resolve;
      });

      BleMgr.isPeripheralConnected.mockResolvedValue(false);
      BleMgr.connect.mockImplementationOnce(() => connectGate);
      BleMgr.createBond.mockResolvedValue(undefined);
      BleMgr.retrieveServices.mockResolvedValue(undefined);
      BleMgr.requestMTU.mockResolvedValue(247);
      BleMgr.startNotification.mockResolvedValue(undefined);
      // DIS_FW_REV first → "0.21.0" so the min-firmware gate passes; then
      // zeros for the rest of the connect read sequence.
      BleMgr.read
        .mockResolvedValueOnce([0x30, 0x2e, 0x32, 0x31, 0x2e, 0x30])
        .mockResolvedValue([0, 0, 0, 0]);

      // First caller — will block inside BleMgr.connect on connectGate.
      const firstPromise = ble.connect('test-mac');
      // Yield so the first call reaches the gated BleMgr.connect().
      await Promise.resolve();
      // Second caller — must hit the in-flight guard and not start a parallel flow.
      const secondPromise = ble.connect('test-mac');

      // Release the first flow.
      releaseConnect();

      const [firstResult, secondResult] = await Promise.all([
        firstPromise,
        secondPromise,
      ]);

      // Both callers receive the same ConnectedDevice snapshot.
      expect(secondResult).toBe(firstResult);
      // Only one underlying connect/discovery/read pass happened.
      expect(BleMgr.connect).toHaveBeenCalledTimes(1);
      expect(BleMgr.createBond).toHaveBeenCalledTimes(1);
      expect(BleMgr.retrieveServices).toHaveBeenCalledTimes(1);
      // 13 reads in the real flow; single-pass assertion is what matters.
      const readCallCount = (BleManager.read as jest.Mock).mock.calls.length;
      expect(readCallCount).toBeGreaterThan(0);
      expect(readCallCount).toBeLessThan(26); // strictly less than 2x the real read count
    });

    it('getCachedDevice returns null when mac does not match', async () => {
      // Fresh instance: no cache yet
      expect(ble.getCachedDevice('test-mac')).toBeNull();
    });

    it('cache is cleared on intentional disconnect', async () => {
      BleMgr.isPeripheralConnected.mockResolvedValue(false);
      BleMgr.connect.mockResolvedValueOnce(undefined);
      BleMgr.createBond.mockResolvedValueOnce(undefined);
      BleMgr.retrieveServices.mockResolvedValue(undefined);
      BleMgr.requestMTU.mockResolvedValue(247);
      BleMgr.startNotification.mockResolvedValue(undefined);
      // DIS_FW_REV first → "0.21.0" so the min-firmware gate passes; then
      // zeros for the rest of the connect read sequence.
      BleMgr.read
        .mockResolvedValueOnce([0x30, 0x2e, 0x32, 0x31, 0x2e, 0x30])
        .mockResolvedValue([0, 0, 0, 0]);
      BleMgr.disconnect.mockResolvedValue(undefined);

      await ble.connect('test-mac');
      expect(ble.getCachedDevice('test-mac')).not.toBeNull();

      await ble.disconnect();
      expect(ble.getCachedDevice('test-mac')).toBeNull();
    });
  });

  // A native connect which never settles (the adapter went off mid-connect,
  // so ble-manager dropped the peripheral and its callback) must not leave
  // the in-flight connect pending, or every later connect() coalesces onto
  // it and the unit cannot be reached until the app restarts.
  describe('connect that never settles', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    const mockConnectFlow = () => {
      BleMgr.isPeripheralConnected.mockResolvedValue(false);
      BleMgr.createBond.mockResolvedValue(undefined);
      BleMgr.retrieveServices.mockResolvedValue(undefined);
      BleMgr.requestMTU.mockResolvedValue(247);
      BleMgr.startNotification.mockResolvedValue(undefined);
      BleMgr.disconnect.mockResolvedValue(undefined);
      // DIS_FW_REV "0.21.0" so the gate passes, then zeros for the rest.
      BleMgr.read
        .mockResolvedValueOnce([0x30, 0x2e, 0x32, 0x31, 0x2e, 0x30])
        .mockResolvedValue([0, 0, 0, 0]);
    };

    it('rejects after CONNECT_TIMEOUT_MS, drops the native attempt, and a later connect starts afresh', async () => {
      mockConnectFlow();
      BleMgr.connect.mockImplementationOnce(() => new Promise(() => {}));

      const first = ble.connect('test-mac');
      const firstResult = first.catch((e: Error) => e);
      // Let connect() reach the native call (which arms the deadline)
      // before moving the clock.
      for (let i = 0; i < 50 && BleMgr.connect.mock.calls.length === 0; i++) {
        await Promise.resolve();
      }
      expect(BleMgr.connect).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(CONNECT_TIMEOUT_MS + 100);

      const err = await firstResult;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe(
        'Could not reach the unit within 20 seconds. Swipe the magnet to wake it and try again.',
      );
      expect(CONNECT_TIMEOUT_MESSAGE).toBe((err as Error).message);
      expect(BleMgr.disconnect).toHaveBeenCalledWith('test-mac');

      // The next connect runs its own flow instead of awaiting the dead one.
      BleMgr.connect.mockResolvedValueOnce(undefined);
      const device = await ble.connect('test-mac');
      expect(device.mac).toBe('test-mac');
      expect(BleMgr.connect).toHaveBeenCalledTimes(2);
    });

    it('rejects when the adapter turns off and releases the in-flight connect at once', async () => {
      const listeners: Array<{event: string; handler: (d: any) => void; removed: boolean}> = [];
      const originalAdd = BleMgr.addListener;
      BleMgr.addListener = jest.fn((event: string, handler: any) => {
        const entry = {event, handler, removed: false};
        listeners.push(entry);
        return {remove: jest.fn(() => { entry.removed = true; })};
      });
      const emit = (event: string, data: any) => {
        for (const l of listeners.slice()) {
          if (!l.removed && l.event === event) l.handler(data);
        }
      };
      try {
        mockConnectFlow();
        BleMgr.connect.mockImplementationOnce(() => new Promise(() => {}));

        const first = ble.connect('test-mac');
        const firstResult = first.catch((e: Error) => e);
        for (let i = 0; i < 5; i++) await Promise.resolve();

        // 'on' leaves the attempt alone; 'turning_off' (Android sends it
        // before 'off') ends it.
        emit('BleManagerDidUpdateState', {state: 'on'});
        expect(BleMgr.connect).toHaveBeenCalledTimes(1);
        emit('BleManagerDidUpdateState', {state: 'turning_off'});

        // A connect issued straight after the adapter-off event (before the
        // first attempt has unwound) must not coalesce onto the dead attempt.
        BleMgr.connect.mockResolvedValueOnce(undefined);
        const second = ble.connect('test-mac');

        const err = await firstResult;
        expect((err as Error).message).toBe('Device disconnected');
        const device = await second;
        expect(device.mac).toBe('test-mac');
        expect(BleMgr.connect).toHaveBeenCalledTimes(2);
        // The adapter listeners are removed once each attempt settles.
        expect(
          listeners.filter(l => l.event === 'BleManagerDidUpdateState' && !l.removed),
        ).toHaveLength(0);
      } finally {
        BleMgr.addListener = originalAdd;
      }
    });
  });
});

describe('isValueNotAllowedError', () => {
  it('matches the native Android write rejection for GATT status 19', () => {
    // Native format from Peripheral.java: "Error writing <UUID> status=19"
    expect(
      isValueNotAllowedError(
        new Error('Error writing 00001234-0000-1000-8000-00805f9b34fb status=19'),
      ),
    ).toBe(true);
  });

  it('matches "Value not allowed" wording as a permissive fallback', () => {
    expect(isValueNotAllowedError(new Error('Value not allowed'))).toBe(true);
    expect(isValueNotAllowedError('Value Not Allowed')).toBe(true);
  });

  it('matches explicit hex form 0x13', () => {
    expect(isValueNotAllowedError(new Error('GATT error 0x13'))).toBe(true);
  });

  it('does not match an unrelated error', () => {
    expect(isValueNotAllowedError(new Error('Device disconnected'))).toBe(false);
    expect(isValueNotAllowedError(new Error('Error writing <UUID> status=133'))).toBe(false);
  });
});

describe('isWriteNotPermittedError', () => {
  it('matches the native Android write rejection for GATT status 3', () => {
    expect(
      isWriteNotPermittedError(
        new Error('Error writing 00001234-0000-1000-8000-00805f9b34fb status=3'),
      ),
    ).toBe(true);
  });
  it('matches the iOS wording', () => {
    expect(isWriteNotPermittedError(new Error('Writing is not permitted.'))).toBe(true);
  });
  it('does not match 0x13, 133 or unrelated errors', () => {
    expect(isWriteNotPermittedError(new Error('Error writing <UUID> status=19'))).toBe(false);
    expect(isWriteNotPermittedError(new Error('Error writing <UUID> status=133'))).toBe(false);
    expect(isWriteNotPermittedError(new Error('Device disconnected'))).toBe(false);
  });
});
