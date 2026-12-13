// Unit and data-file identity (0x002A, firmware 0.21.0+): which data file the
// unit serves, so stored cycles are keyed on (writer address, file created
// time, cycle number) and never overwritten when cycle numbers restart in a
// new file. Layout (25 bytes, little-endian, firmware ble_service.c):
//   u8 file_version (0 no card or no data file; 3 a v3 file; other = the
//      header version of a file which needs conversion),
//   u8 valid_flags, u8[6] writer_addr (least significant byte first),
//   u32 created_timestamp, u32 device_id_hash, u32 settings_hash,
//   u32 settings_since, u8 geometry_source.
// A field whose valid bit is clear is zero on the wire and carries no
// meaning, so it is decoded as null and never stored as 0.

export const IDENTITY_SIZE = 25;
export const FILE_VERSION_V3 = 3;

export const IDENTITY_FLAGS = {
  FILE_IDENTITY: 0x01,       // writer_addr, created_timestamp, device_id_hash
  CREATED_RTC_SET: 0x02,     // created_timestamp came from a set RTC
  SETTINGS_HASH: 0x04,
  SETTINGS_SINCE: 0x08,
  SETTINGS_SINCE_RTC_SET: 0x10,
  GEOMETRY_SOURCE: 0x20,
} as const;

/** One 0x002A read, decoded. Absent fields are null. */
export interface DataFileIdentity {
  fileVersion: number;
  validFlags: number;
  /** Most significant byte first, upper case ("E2:BC:..."), as the connected address. */
  writerAddr: string | null;
  createdTimestamp: number | null;
  /** null when createdTimestamp is null. */
  createdRtcSet: boolean | null;
  deviceIdHash: number | null;
  settingsHash: number | null;
  settingsSince: number | null;
  /** null when settingsSince is null. */
  settingsSinceRtcSet: boolean | null;
  geometrySource: number | null;
}

/** The identity a stored cycle carries: a v3 file with its identity present. */
export interface CycleFileIdentity {
  writerAddr: string;
  createdTimestamp: number;
  createdRtcSet: boolean;
  deviceIdHash: number | null;
  settingsHash: number | null;
  settingsSince: number | null;
  settingsSinceRtcSet: boolean | null;
  geometrySource: number | null;
}

/** Format a wire-order (least significant first) address as "E2:BC:...". */
export function formatWriterAddr(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = bytes.length - 1; i >= 0; i--) {
    parts.push(bytes[i].toString(16).toUpperCase().padStart(2, '0'));
  }
  return parts.join(':');
}

/**
 * Decode a 0x002A read. null when the read is malformed: shorter than 25
 * bytes, or a v3 file without its identity (the firmware never sends that).
 */
export function parseDataFileIdentity(bytes: Uint8Array): DataFileIdentity | null {
  if (bytes.length < IDENTITY_SIZE) {
    return null;
  }
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fileVersion = v.getUint8(0);
  const flags = v.getUint8(1);
  const has = (bit: number) => (flags & bit) !== 0;
  if (fileVersion === FILE_VERSION_V3 && !has(IDENTITY_FLAGS.FILE_IDENTITY)) {
    return null;
  }
  const idPresent = has(IDENTITY_FLAGS.FILE_IDENTITY);
  const sincePresent = has(IDENTITY_FLAGS.SETTINGS_SINCE);
  return {
    fileVersion,
    validFlags: flags,
    writerAddr: idPresent ? formatWriterAddr(bytes.subarray(2, 8)) : null,
    createdTimestamp: idPresent ? v.getUint32(8, true) : null,
    createdRtcSet: idPresent ? has(IDENTITY_FLAGS.CREATED_RTC_SET) : null,
    deviceIdHash: idPresent ? v.getUint32(12, true) : null,
    settingsHash: has(IDENTITY_FLAGS.SETTINGS_HASH) ? v.getUint32(16, true) : null,
    settingsSince: sincePresent ? v.getUint32(20, true) : null,
    settingsSinceRtcSet: sincePresent ? has(IDENTITY_FLAGS.SETTINGS_SINCE_RTC_SET) : null,
    geometrySource: has(IDENTITY_FLAGS.GEOMETRY_SOURCE) ? v.getUint8(24) : null,
  };
}

/**
 * What a 0x002A read gave: the decoded identity, ATT 0x81 during a card swap,
 * or a failed or malformed read. (Firmware below 0.21.0, which has no 0x002A,
 * is refused at connect by MIN_FIRMWARE.)
 */
export type IdentityRead =
  | {kind: 'ok'; identity: DataFileIdentity}
  | {kind: 'card-swap'}
  | {kind: 'failed'};

export const IDENTITY_READ_FAILED_MESSAGE =
  "Could not read the unit's identity, so nothing was downloaded. Try reconnecting.";
export const NO_DATA_FILE_MESSAGE =
  'The unit has no data file (no card, or no file on the card), so there is nothing to download.';
export const NEEDS_CONVERSION_MESSAGE =
  'The data file on the card needs conversion (written by older firmware), so nothing can be downloaded until it is converted.';

/**
 * The settings fields describe the unit's current measurement settings, which
 * hold from settingsSince on. A cycle gets them only when it started at or
 * after settingsSince; otherwise (or when settingsSince is absent) they are
 * null for that cycle.
 */
export function settingsForCycle(
  file: CycleFileIdentity,
  startTimestamp: number,
): {settingsHash: number | null; settingsSince: number | null; settingsSinceRtcSet: boolean | null; geometrySource: number | null} {
  if (file.settingsSince === null || startTimestamp < file.settingsSince) {
    return {settingsHash: null, settingsSince: null, settingsSinceRtcSet: null, geometrySource: null};
  }
  return {
    settingsHash: file.settingsHash,
    settingsSince: file.settingsSince,
    settingsSinceRtcSet: file.settingsSinceRtcSet,
    geometrySource: file.geometrySource,
  };
}
