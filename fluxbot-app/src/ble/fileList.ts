// Data Files (0x002C, firmware 0.21.0 with multi-file download): every data
// file on the unit's card, so the app can download from any of them by
// identity. Layout (little-endian, firmware ble_service.c):
//   u8 count (0 to 16), u8 list_flags (bit 0: more than 16 files on the card,
//   only the first 16 listed), then count entries of 24 bytes:
//   u8 index, u8 kind, u16 number, u8 file_version, u8 valid_flags,
//   u8[6] writer_addr (least significant byte first), u32 created_timestamp,
//   u32 cycle_count, u32 file_size.
// A field whose valid bit is clear is zero on the wire and decoded as null.
//
// The 9-byte Cycle Request {u8 index, u32 first, u32 last} downloads from the
// entry `index`; chunks then carry header v2 (ChunkAssembler).

import {ALARM_FLAGS} from '../models/types';
import {formatWriterAddr} from './fileIdentity';

export const FILE_LIST_HEADER_SIZE = 2;
export const FILE_ENTRY_SIZE = 24;
export const FILE_LIST_MAX = 16;
/** `last` = this means "to the end of the file" (the firmware clamps it). */
export const CYCLE_TO_END = 0xffffffff;

export const LIST_FLAGS = {
  TRUNCATED: 0x01,
} as const;

export const ENTRY_FLAGS = {
  IDENTITY: 0x01,        // writer_addr and created_timestamp (a v3 header)
  CREATED_RTC_SET: 0x02, // created_timestamp came from a set RTC
  COUNT_KNOWN: 0x04,     // cycle_count
  DOWNLOADABLE: 0x08,    // served by the 9-byte request; implies IDENTITY
} as const;

export enum FileKind {
  Current = 0, // fluxbot.dat
  Lost = 1,    // LOSTnnnn.DAT
  Foreign = 2, // FRGNnnnn.DAT
  V2Backup = 3, // V2BAKnnn.DAT
  Other = 4,   // any other *.DAT
  Archive = 5, // ARCHnnnn.DAT, kept when a new file was started (0x002E)
}

export interface DataFileEntry {
  index: number;
  kind: number;
  number: number;
  fileVersion: number;
  validFlags: number;
  /** Most significant byte first, upper case; null without identity. */
  writerAddr: string | null;
  createdTimestamp: number | null;
  createdRtcSet: boolean | null;
  /** null until the unit has scanned the file (the first download from it). */
  cycleCount: number | null;
  fileSize: number;
  downloadable: boolean;
}

export interface DataFileList {
  /** The card holds more files than the 16 listed. */
  truncated: boolean;
  entries: DataFileEntry[];
}

/**
 * Decode a 0x002C read. null when the read is malformed (point G): a length
 * other than 2 + 24 × count, a count above 16, or an entry marked
 * downloadable without its identity. The firmware never sends any of these.
 */
export function parseDataFileList(bytes: Uint8Array): DataFileList | null {
  if (bytes.length < FILE_LIST_HEADER_SIZE) return null;
  const count = bytes[0];
  if (count > FILE_LIST_MAX) return null;
  if (bytes.length !== FILE_LIST_HEADER_SIZE + FILE_ENTRY_SIZE * count) return null;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries: DataFileEntry[] = [];
  for (let i = 0; i < count; i++) {
    const o = FILE_LIST_HEADER_SIZE + FILE_ENTRY_SIZE * i;
    const flags = v.getUint8(o + 5);
    const has = (bit: number) => (flags & bit) !== 0;
    if (has(ENTRY_FLAGS.DOWNLOADABLE) && !has(ENTRY_FLAGS.IDENTITY)) return null;
    const id = has(ENTRY_FLAGS.IDENTITY);
    entries.push({
      index: v.getUint8(o),
      kind: v.getUint8(o + 1),
      number: v.getUint16(o + 2, true),
      fileVersion: v.getUint8(o + 4),
      validFlags: flags,
      writerAddr: id ? formatWriterAddr(bytes.subarray(o + 6, o + 12)) : null,
      createdTimestamp: id ? v.getUint32(o + 12, true) : null,
      createdRtcSet: id ? has(ENTRY_FLAGS.CREATED_RTC_SET) : null,
      cycleCount: has(ENTRY_FLAGS.COUNT_KNOWN) ? v.getUint32(o + 16, true) : null,
      fileSize: v.getUint32(o + 20, true),
      downloadable: has(ENTRY_FLAGS.DOWNLOADABLE),
    });
  }
  return {truncated: (bytes[1] & LIST_FLAGS.TRUNCATED) !== 0, entries};
}

/** The 9-byte Cycle Request: {u8 index, u32 first, u32 last}, little-endian. */
export function encodeCycleRequest(index: number, first: number, last: number): number[] {
  const buf = new Uint8Array(9);
  const v = new DataView(buf.buffer);
  v.setUint8(0, index);
  v.setUint32(1, first, true);
  v.setUint32(5, last, true);
  return Array.from(buf);
}

/** A data file as the app knows it: writer and created time. */
export interface FileKey {
  writerAddr: string;
  createdTimestamp: number;
}

export function sameFile(a: FileKey, b: FileKey): boolean {
  return (
    a.writerAddr.toUpperCase() === b.writerAddr.toUpperCase() &&
    a.createdTimestamp === b.createdTimestamp
  );
}

/** The entry with this identity (files are matched on identity, never on index). */
export function findEntry(list: DataFileList, key: FileKey): DataFileEntry | null {
  return (
    list.entries.find(
      e =>
        e.writerAddr !== null &&
        e.createdTimestamp !== null &&
        sameFile({writerAddr: e.writerAddr, createdTimestamp: e.createdTimestamp}, key),
    ) ?? null
  );
}

export function currentEntry(list: DataFileList): DataFileEntry | null {
  return list.entries.find(e => e.kind === FileKind.Current) ?? null;
}

export function entryKey(e: DataFileEntry): FileKey | null {
  return e.writerAddr !== null && e.createdTimestamp !== null
    ? {writerAddr: e.writerAddr, createdTimestamp: e.createdTimestamp}
    : null;
}

/** The file's name on the card, rebuilt from kind and number. */
export function entryName(e: DataFileEntry): string {
  switch (e.kind) {
    case FileKind.Current:
      return 'fluxbot.dat';
    case FileKind.Lost:
      return `LOST${String(e.number).padStart(4, '0')}.DAT`;
    case FileKind.Foreign:
      return `FRGN${String(e.number).padStart(4, '0')}.DAT`;
    case FileKind.V2Backup:
      return `V2BAK${String(e.number).padStart(3, '0')}.DAT`;
    case FileKind.Archive:
      return `ARCH${String(e.number).padStart(4, '0')}.DAT`;
    default:
      return 'Other .DAT file';
  }
}

/** Why an entry is not downloadable, in words for the file list; null when it is. */
export function notDownloadableReason(e: DataFileEntry): string | null {
  if (e.downloadable) return null;
  if (e.kind === FileKind.V2Backup) {
    return 'Copy kept from before conversion; its cycles download from the converted file';
  }
  if (e.fileVersion === 0) {
    return 'Set aside, header unreadable; stays on the card';
  }
  return 'Written by older firmware; needs conversion before it can be downloaded';
}

// GATT ATT error 0x0D (13): Invalid Attribute Value Length. Firmware without
// multi-file download answers the 9-byte Cycle Request with it, since it
// accepts only the 4-byte form: the unit's firmware needs updating.
// Native Android format: "Error writing <UUID> status=13"
export function isInvalidLengthError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /\bstatus=13\b|invalid attribute value length/i.test(msg);
}

export const FILE_LIST_FAILED_MESSAGE =
  "Could not read the unit's file list, so nothing was downloaded. Try reconnecting.";
export const UPDATE_FIRMWARE_MESSAGE =
  "The unit's firmware cannot download by file. Update the unit's firmware, then download again.";
export const FILE_GONE_MESSAGE =
  'That data file is no longer on the unit, so nothing was downloaded.';

/** What a 0x002C read gave. */
export type FileListRead =
  | {kind: 'ok'; list: DataFileList}
  | {kind: 'card-swap'}
  | {kind: 'missing'} // no 0x002C on this firmware: update it
  | {kind: 'failed'};

/**
 * Point B: acknowledge the data-loss alarm after a LOST download only when the
 * alarm holds nothing but "data file lost" (an ack clears every bit), the
 * list is complete, and every LOST entry is downloadable, has its count known
 * and is held whole in the app. `heldWhole` says whether cycles 1 to count of
 * a file are all stored CRC-valid.
 */
export async function lostFilesAllHeld(
  list: DataFileList,
  alarmFlags: number,
  heldWhole: (key: FileKey, count: number) => Promise<boolean>,
): Promise<boolean> {
  if (alarmFlags !== ALARM_FLAGS.DATA_FILE_LOST) return false;
  if (list.truncated) return false;
  const lost = list.entries.filter(e => e.kind === FileKind.Lost);
  if (lost.length === 0) return false;
  for (const e of lost) {
    const key = entryKey(e);
    if (!e.downloadable || key === null || e.cycleCount === null) return false;
    if (!(await heldWhole(key, e.cycleCount))) return false;
  }
  return true;
}
