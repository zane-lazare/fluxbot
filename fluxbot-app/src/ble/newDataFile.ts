// Start a new data file on the unit (New Data File 0x002E, firmware 0.23.0).
// The unit keeps its current file on the card as ARCHnnnn.DAT, starts an
// empty one and resets its cycle count and last-collected pointer. Cycles
// stored in the app are keyed on the data file, so they stay as they are and
// the new file's cycles, numbered from 1 again, sit beside them.

import {CARD_SWAP_MESSAGE, isCardSwapReloadError} from '../data/cycleRestart';
import {sleep} from '../util/sleep';
import {
  firmwareAtLeast,
  isCharacteristicMissingError,
  isProcedureInProgressError,
  isValueNotAllowedError,
  isWriteNotPermittedError,
} from './FluxbotBLE';
import type {FluxbotBLE} from './FluxbotBLE';
import {FILE_VERSION_V3} from './fileIdentity';
import {FileKey, FileKind, entryName, findEntry, sameFile} from './fileList';

const NEW_FILE_FIRMWARE = {major: 0, minor: 23, patch: 0};

/** True when the connected unit has the command. */
export function hasNewDataFile(firmwareVersion: string | undefined): boolean {
  return firmwareVersion !== undefined && firmwareAtLeast(firmwareVersion, NEW_FILE_FIRMWARE);
}

/**
 * Wait before the second look at the unit's file. The unit answers within
 * 13 s, but after an answer of 0x0E the new file may still appear.
 */
export const RECHECK_WAIT_MS = 10_000;

export const NEW_FILE_TITLE = 'Start a new data file?';
export const NEW_FILE_UNCONFIRMED_MESSAGE =
  'The unit did not confirm the new data file. Reconnect and check the cycle count: 0 means the new file was started. The recorded cycles stay on the card either way.';

type NewFileBle = Pick<
  FluxbotBLE,
  | 'connectedMac'
  | 'readCycleCount'
  | 'readLastCollected'
  | 'readDataFileIdentity'
  | 'readDataFiles'
  | 'refreshFileState'
  | 'writeNewDataFile'
>;

interface NewFileDb {
  countValidCyclesInFile(file: FileKey, upTo: number): Promise<number>;
  resetDeviceCounters(mac: string): Promise<void>;
}

/** What the confirm dialog needs to know about the current file. */
export interface NewFileState {
  key: FileKey;
  cycleCount: number | null;
  /** Cycles not yet collected from the unit by any phone; null when unread. */
  pendingCycles: number | null;
  /** How many of the file's cycles this phone holds; null when unknown. */
  heldCycles: number | null;
}

export type NewFileCheck =
  | {kind: 'ready'; state: NewFileState}
  | {kind: 'refused'; message: string};

/**
 * Read the current file before asking. The unit refuses the command for a
 * file it cannot read, with the same 0x0E as a card error, so those cases
 * are named here instead.
 */
export async function checkNewDataFile(
  ble: NewFileBle,
  db: NewFileDb,
  mac: string,
): Promise<NewFileCheck> {
  const refused = (message: string): NewFileCheck => ({kind: 'refused', message});
  const read = await ble.readDataFileIdentity(mac);
  if (read.kind === 'card-swap') return refused(CARD_SWAP_MESSAGE);
  if (read.kind !== 'ok') {
    return refused("Could not read the unit's data file. Try reconnecting.");
  }
  const {fileVersion, writerAddr, createdTimestamp} = read.identity;
  if (fileVersion === 0) {
    return refused('The unit has no data file. Check that its SD card is in place.');
  }
  if (fileVersion !== FILE_VERSION_V3 || writerAddr === null || createdTimestamp === null) {
    return refused(
      'The data file on the card was written by older firmware and needs conversion first. Its cycles cannot be read or counted until then.',
    );
  }
  if (writerAddr.toUpperCase() !== mac.toUpperCase()) {
    return refused('The data file on the card was written by another unit, so this unit cannot archive it.');
  }

  const key: FileKey = {writerAddr, createdTimestamp};
  const cycleCount = await ble.readCycleCount(mac);
  const lastCollected = await ble.readLastCollected(mac);
  if (cycleCount === 0 && lastCollected === 0) {
    return refused('The data file is already empty. The next cycle is number 1.');
  }
  const heldCycles =
    cycleCount === null
      ? null
      : await db.countValidCyclesInFile(key, cycleCount).catch(() => null);
  return {
    kind: 'ready',
    state: {
      key,
      cycleCount,
      pendingCycles:
        cycleCount === null || lastCollected === null
          ? null
          : Math.max(0, cycleCount - lastCollected),
      heldCycles,
    },
  };
}

export function newDataFileMessage({cycleCount, pendingCycles, heldCycles}: NewFileState): string {
  const parts = [
    'The unit starts an empty data file, and cycle numbers restart at 1. The current file stays on the card as an archive, which you can still download. Archives can only be removed on a computer.',
    'A cycle in progress is saved as incomplete in the archived file.',
  ];
  if (pendingCycles === null) {
    parts.push('The number of cycles not yet downloaded could not be read.');
  } else if (pendingCycles > 0) {
    parts.push(
      `${pendingCycles} ${pendingCycles === 1 ? 'cycle has' : 'cycles have'} not been downloaded.`,
    );
  }
  if (cycleCount !== null && cycleCount > 0 && heldCycles !== null) {
    parts.push(
      `This phone holds ${heldCycles} of the file's ${cycleCount} ${cycleCount === 1 ? 'cycle' : 'cycles'}.`,
    );
  }
  return parts.join('\n\n');
}

export type NewFileResult =
  /** archive: the old file's name on the card, null when not seen or none was kept. */
  | {kind: 'started'; archive: string | null}
  | {kind: 'refused'; message: string}
  | {kind: 'unconfirmed'};

// Every error except 0x0E means the unit changed nothing. null for 0x0E, a
// timeout or a lost link, where only the unit's file can tell.
function refusalMessage(e: unknown): string | null {
  const msg = e instanceof Error ? e.message : String(e);
  const status = Number(/\bstatus=(\d+)\b/.exec(msg)?.[1] ?? NaN);
  if (isProcedureInProgressError(e)) {
    return 'The unit is busy with a test cycle, a calibration, a download or an earlier request. Try again when it finishes.';
  }
  if (isCardSwapReloadError(e)) return CARD_SWAP_MESSAGE;
  if (status === 0x11) {
    return 'The card already holds 16 data files, the most the unit can list. Remove old archives on a computer first.';
  }
  if (isWriteNotPermittedError(e)) {
    return 'The unit is running on default settings because it could not read its SD card. Check the card first.';
  }
  if (
    isValueNotAllowedError(e) ||
    isCharacteristicMissingError(e) ||
    status === 0x05 ||
    status === 0x0d
  ) {
    return `The unit refused the command: ${msg}`;
  }
  return null;
}

async function newFileAppeared(ble: NewFileBle, mac: string, old: FileKey): Promise<boolean> {
  const read = await ble.readDataFileIdentity(mac);
  if (read.kind !== 'ok') return false;
  const {fileVersion, writerAddr, createdTimestamp} = read.identity;
  return (
    fileVersion === FILE_VERSION_V3 &&
    writerAddr !== null &&
    createdTimestamp !== null &&
    !sameFile({writerAddr, createdTimestamp}, old)
  );
}

/**
 * Send the command once, never again by itself, and find out what the unit
 * did. After a success the unit's counters, alarm and file list are read
 * again: an index from before the command no longer holds.
 */
export async function startNewDataFile(
  ble: NewFileBle,
  db: NewFileDb,
  mac: string,
  old: FileKey,
): Promise<NewFileResult> {
  try {
    await ble.writeNewDataFile(mac);
  } catch (e) {
    const message = refusalMessage(e);
    if (message !== null) return {kind: 'refused', message};
    console.log('New data file: no clear answer, checking the unit:', e);
    if (!(await newFileAppeared(ble, mac, old))) {
      await sleep(RECHECK_WAIT_MS);
      if (ble.connectedMac !== mac || !(await newFileAppeared(ble, mac, old))) {
        // The pointer may already be 0 with the old file still current.
        await ble.refreshFileState(mac);
        return {kind: 'unconfirmed'};
      }
    }
  }

  await ble.refreshFileState(mac);
  await db.resetDeviceCounters(mac).catch(e => {
    console.error('New data file: local counters not reset:', e);
  });
  const files = await ble.readDataFiles(mac);
  const entry = files.kind === 'ok' ? findEntry(files.list, old) : null;
  return {
    kind: 'started',
    archive: entry && entry.kind !== FileKind.Current ? entryName(entry) : null,
  };
}
