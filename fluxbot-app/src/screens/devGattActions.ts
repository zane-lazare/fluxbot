import {parseHex, toHex, isCharSuffix} from '../util/hex';
import type {RootStackParamList} from '../navigation/AppNavigator';

export type DevGattParams = RootStackParamList['DevGatt'];

/** The slice of FluxbotBLE the dev screen uses; narrow so tests can mock it. */
export interface DevGattBle {
  connect(mac: string): Promise<unknown>;
  disconnect(): Promise<void>;
  getCachedDevice(mac: string): unknown | null;
  devReadBytes(mac: string, charSuffix: string): Promise<Uint8Array>;
  devWriteBytes(mac: string, charSuffix: string, bytes: number[]): Promise<void>;
  devSetNotify(
    mac: string,
    charSuffix: string,
    on: boolean,
    onValue?: (bytes: Uint8Array) => void,
  ): Promise<void>;
  acquireLiveStream(): () => void;
}

export interface DevGattState {
  releaseStream: (() => void) | null;
}

export type DevGattLog = (line: string) => void;

/**
 * Runs one action from the route params. Every outcome is one log line
 * `DEVGATT <action> <char|-> <result>`; errors never propagate. The screen
 * mirrors each line to console.log so logcat is the ground truth.
 */
export async function runDevGattAction(
  ble: DevGattBle,
  params: DevGattParams,
  log: DevGattLog,
  state: DevGattState,
): Promise<void> {
  const {mac, action} = params;
  if (!action) {
    return;
  }
  const char = params.char ?? '-';
  const fail = (msg: string) => log(`DEVGATT ${action} ${char} err:${msg}`);

  try {
    switch (action) {
      case 'connect': {
        if (ble.getCachedDevice(mac)) {
          log('DEVGATT connect - ok (already connected)');
        } else {
          await ble.connect(mac);
          log('DEVGATT connect - ok');
        }
        return;
      }
      case 'disconnect': {
        state.releaseStream?.();
        state.releaseStream = null;
        await ble.disconnect();
        log('DEVGATT disconnect - ok');
        return;
      }
      case 'hold-stream': {
        if (params.on === '0') {
          state.releaseStream?.();
          state.releaseStream = null;
          log('DEVGATT hold-stream - off');
        } else if (state.releaseStream) {
          log('DEVGATT hold-stream - on (already held)');
        } else {
          state.releaseStream = ble.acquireLiveStream();
          log('DEVGATT hold-stream - on');
        }
        return;
      }
      case 'read':
      case 'write':
      case 'notify': {
        if (!params.char || !isCharSuffix(params.char)) {
          fail('char must be 4 hex digits');
          return;
        }
        let bytes: number[] = [];
        if (action === 'write') {
          try {
            bytes = parseHex(params.hex ?? '');
          } catch (e) {
            fail(e instanceof Error ? e.message : String(e));
            return;
          }
        }
        if (!ble.getCachedDevice(mac)) {
          await ble.connect(mac);
          log('DEVGATT connect - ok');
        }
        if (action === 'read') {
          const out = await ble.devReadBytes(mac, params.char);
          log(`DEVGATT read ${params.char} ${toHex(out)}`);
        } else if (action === 'write') {
          await ble.devWriteBytes(mac, params.char, bytes);
          log(`DEVGATT write ${params.char} ok`);
        } else {
          const on = params.on !== '0';
          const suffix = params.char;
          await ble.devSetNotify(
            mac,
            suffix,
            on,
            on ? (b: Uint8Array) => log(`DEVGATT value ${suffix} ${toHex(b)}`) : undefined,
          );
          log(`DEVGATT notify ${suffix} ${on ? 'on' : 'off'}`);
        }
        return;
      }
      default:
        fail(`unknown action ${String(action)}`);
    }
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  }
}
