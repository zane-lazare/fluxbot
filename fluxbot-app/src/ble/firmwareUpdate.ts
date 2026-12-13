import {NativeEventEmitter} from 'react-native';
import {Buffer} from 'buffer';
import NativeFirmwareUpdate from '../specs/NativeFirmwareUpdate';
import {checkMcubootImage, McubootImageCheck} from './mcubootImage';

export type UpgradeState = 'NONE' | 'VALIDATE' | 'UPLOAD' | 'TEST' | 'RESET' | 'CONFIRM';

export interface PickedFirmware {
  uri: string;
  name: string;
  size: number;
  check: McubootImageCheck;
}

export interface UpgradeHandlers {
  onState: (state: UpgradeState) => void;
  onProgress: (bytesSent: number, imageSize: number) => void;
  onDone: (result: 'completed' | 'failed' | 'cancelled', state: UpgradeState, message: string) => void;
}

function nativeModule() {
  if (!NativeFirmwareUpdate) {
    throw new Error('This build of the app has no firmware update support. Install the current app.');
  }
  return NativeFirmwareUpdate;
}

/** Opens the file picker and checks the chosen file; null when the user backs out. */
export async function pickFirmwareFile(): Promise<PickedFirmware | null> {
  const f = await nativeModule().pickFile();
  if (!f) return null;
  const check: McubootImageCheck = f.base64
    ? checkMcubootImage(new Uint8Array(Buffer.from(f.base64, 'base64')))
    : {ok: false, reason: `The file is too large to be a firmware image (${Math.round(f.size / 1024)} KB).`};
  return {uri: f.uri, name: f.name, size: f.size, check};
}

/**
 * Starts the MCUmgr upgrade (TEST_ONLY) over the held link. Returns a
 * function which removes the event listeners. Rejects if it cannot start.
 */
export async function startFirmwareUpgrade(
  mac: string,
  uri: string,
  estimatedSwapTimeMs: number,
  handlers: UpgradeHandlers,
): Promise<() => void> {
  const native = nativeModule();
  const emitter = new NativeEventEmitter(native as any);
  const subs = [
    emitter.addListener('FirmwareUpdateState', (e: any) => handlers.onState(e.state)),
    emitter.addListener('FirmwareUpdateProgress', (e: any) => handlers.onProgress(e.bytesSent, e.imageSize)),
    emitter.addListener('FirmwareUpdateDone', (e: any) => handlers.onDone(e.result, e.state, e.message)),
  ];
  const remove = () => subs.forEach(s => s.remove());
  try {
    await native.start(mac, uri, estimatedSwapTimeMs);
  } catch (e) {
    remove();
    throw e;
  }
  return remove;
}

export function cancelFirmwareUpgrade(): void {
  NativeFirmwareUpdate?.cancel();
}
