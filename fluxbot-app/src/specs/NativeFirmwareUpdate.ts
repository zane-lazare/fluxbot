import {TurboModuleRegistry} from 'react-native';
import type {TurboModule} from 'react-native';

// Thin module over Nordic's mcumgr-android (no Expo): picks the update file
// and runs an MCUmgr image upgrade in TEST_ONLY mode over the BLE link the
// app already holds. Events (via NativeEventEmitter):
//   FirmwareUpdateState    {state: 'VALIDATE'|'UPLOAD'|'TEST'|'RESET'|'CONFIRM'|'NONE'}
//   FirmwareUpdateProgress {bytesSent: number, imageSize: number}
//   FirmwareUpdateDone     {result: 'completed'|'failed'|'cancelled', state: string, message: string}

export interface PickedFile {
  uri: string;
  name: string;
  size: number;
  /** The whole file as base64, or '' when it is over 1 MB (the size says why). */
  base64: string;
}

export interface Spec extends TurboModule {
  /** Opens the system file picker; resolves null when the user backs out. */
  pickFile(): Promise<PickedFile | null>;
  /** Starts the upgrade; results arrive as events. Rejects only if it cannot start. */
  start(mac: string, uri: string, estimatedSwapTimeMs: number): Promise<void>;
  cancel(): void;
  addListener(eventName: string): void;
  removeListeners(count: number): void;
}

// get, not getEnforcing: an app binary built before this module (e.g. a debug
// build served newer JS by Metro) must still start; the screen reports it.
export default TurboModuleRegistry.get<Spec>('FirmwareUpdate');
