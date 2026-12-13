import {
  CYCLE_TO_END,
  DataFileList,
  FileKind,
  encodeCycleRequest,
  entryName,
  findEntry,
  isInvalidLengthError,
  lostFilesAllHeld,
  notDownloadableReason,
  parseDataFileList,
} from '../fileList';
import {ALARM_FLAGS} from '../../models/types';

const MAC = 'E2:BC:12:34:56:78';

interface EntryOpts {
  index?: number;
  kind?: number;
  number?: number;
  version?: number;
  flags?: number;
  addr?: string;
  created?: number;
  count?: number;
  size?: number;
}

// One 24-byte entry; the address is given MSB first and written LSB first.
function entryBytes(o: EntryOpts = {}): Uint8Array {
  const b = new Uint8Array(24);
  const v = new DataView(b.buffer);
  v.setUint8(0, o.index ?? 0);
  v.setUint8(1, o.kind ?? FileKind.Current);
  v.setUint16(2, o.number ?? 0, true);
  v.setUint8(4, o.version ?? 3);
  v.setUint8(5, o.flags ?? 0x0f);
  const addr = (o.addr ?? MAC).split(':').map(h => parseInt(h, 16)).reverse();
  b.set(addr, 6);
  v.setUint32(12, o.created ?? 1796000000, true);
  v.setUint32(16, o.count ?? 412, true);
  v.setUint32(20, o.size ?? 123456, true);
  return b;
}

function listBytes(entries: Uint8Array[], listFlags = 0, count = entries.length): Uint8Array {
  const b = new Uint8Array(2 + 24 * entries.length);
  b[0] = count;
  b[1] = listFlags;
  entries.forEach((e, i) => b.set(e, 2 + 24 * i));
  return b;
}

describe('parseDataFileList', () => {
  it('decodes every field of an entry', () => {
    const list = parseDataFileList(listBytes([
      entryBytes(),
      entryBytes({index: 1, kind: FileKind.Lost, number: 7, flags: 0x09, created: 1795000000}),
    ]))!;
    expect(list.truncated).toBe(false);
    expect(list.entries[0]).toEqual({
      index: 0, kind: 0, number: 0, fileVersion: 3, validFlags: 0x0f,
      writerAddr: MAC, createdTimestamp: 1796000000, createdRtcSet: true,
      cycleCount: 412, fileSize: 123456, downloadable: true,
    });
    // bit 1 and bit 2 clear: created time from an unset clock, count not known.
    expect(list.entries[1]).toMatchObject({
      index: 1, kind: FileKind.Lost, number: 7, createdRtcSet: false, cycleCount: null, downloadable: true,
    });
  });

  it('decodes fields whose bit is clear as null, and the truncated flag', () => {
    const list = parseDataFileList(listBytes([
      entryBytes({kind: FileKind.Lost, version: 0, flags: 0x00, count: 99}),
    ], 0x01))!;
    expect(list.truncated).toBe(true);
    expect(list.entries[0]).toMatchObject({
      writerAddr: null, createdTimestamp: null, createdRtcSet: null, cycleCount: null, downloadable: false,
    });
  });

  it('accepts an empty list', () => {
    expect(parseDataFileList(new Uint8Array([0, 0]))).toEqual({truncated: false, entries: []});
  });

  it('refuses a malformed read (point G)', () => {
    const one = entryBytes();
    expect(parseDataFileList(new Uint8Array([1]))).toBeNull();
    // Length not 2 + 24 x count.
    expect(parseDataFileList(listBytes([one], 0, 2))).toBeNull();
    expect(parseDataFileList(listBytes([one]).subarray(0, 25))).toBeNull();
    // Count above 16.
    const many = Array.from({length: 17}, (_, i) => entryBytes({index: i}));
    expect(parseDataFileList(listBytes(many))).toBeNull();
    // Downloadable without identity.
    expect(parseDataFileList(listBytes([entryBytes({flags: 0x08})]))).toBeNull();
  });
});

describe('encodeCycleRequest', () => {
  it('writes {u8 index, u32 first, u32 last} little-endian', () => {
    expect(encodeCycleRequest(3, 0x01020304, CYCLE_TO_END)).toEqual([
      3, 0x04, 0x03, 0x02, 0x01, 0xff, 0xff, 0xff, 0xff,
    ]);
    expect(encodeCycleRequest(0, 70000, 70001)).toEqual([0, 0x70, 0x11, 0x01, 0, 0x71, 0x11, 0x01, 0]);
  });
});

describe('entries', () => {
  const list = parseDataFileList(listBytes([
    entryBytes(),
    entryBytes({index: 1, kind: FileKind.Foreign, number: 12, addr: 'AA:00:00:00:00:01', created: 1700000000}),
    entryBytes({index: 2, kind: FileKind.V2Backup, number: 4, version: 2, flags: 0x00}),
    entryBytes({index: 3, kind: FileKind.Lost, number: 1, version: 0, flags: 0x00}),
    entryBytes({index: 4, kind: FileKind.Other, version: 2, flags: 0x00}),
    entryBytes({index: 5, kind: FileKind.Archive, number: 3, flags: 0x0b, created: 1796000000}),
  ]))!;

  it('finds an entry by identity, case-insensitively, never by index', () => {
    expect(findEntry(list, {writerAddr: 'aa:00:00:00:00:01', createdTimestamp: 1700000000})?.index).toBe(1);
    expect(findEntry(list, {writerAddr: 'AA:00:00:00:00:01', createdTimestamp: 1700000001})).toBeNull();
  });

  it('names files as on the card', () => {
    expect(list.entries.map(entryName)).toEqual([
      'fluxbot.dat', 'FRGN0012.DAT', 'V2BAK004.DAT', 'LOST0001.DAT', 'Other .DAT file', 'ARCH0003.DAT',
    ]);
  });

  it('says why a file cannot be downloaded', () => {
    expect(notDownloadableReason(list.entries[0])).toBeNull();
    expect(notDownloadableReason(list.entries[2])).toMatch(/before conversion/);
    expect(notDownloadableReason(list.entries[3])).toMatch(/header unreadable; stays on the card/);
    expect(notDownloadableReason(list.entries[4])).toMatch(/needs conversion/);
  });
});

describe('isInvalidLengthError', () => {
  it('matches ATT 0x0D only', () => {
    expect(isInvalidLengthError(new Error('Error writing 464c5558-0008 status=13'))).toBe(true);
    expect(isInvalidLengthError(new Error('Error writing 464c5558-0008 status=130'))).toBe(false);
    expect(isInvalidLengthError(new Error('Error writing 464c5558-0008 status=19'))).toBe(false);
  });
});

describe('lostFilesAllHeld (point B)', () => {
  const lost = (o: EntryOpts) => entryBytes({kind: FileKind.Lost, ...o});
  const parse = (entries: Uint8Array[], flags = 0): DataFileList => parseDataFileList(listBytes(entries, flags))!;
  const held = jest.fn(async () => true);
  const LOST = ALARM_FLAGS.DATA_FILE_LOST;

  beforeEach(() => held.mockClear());

  it('holds when every LOST file is downloadable, counted and held whole', async () => {
    const l = parse([entryBytes(), lost({index: 1, count: 30}), lost({index: 2, created: 1, count: 5})]);
    expect(await lostFilesAllHeld(l, LOST, held)).toBe(true);
    expect(held).toHaveBeenCalledWith({writerAddr: MAC, createdTimestamp: 1796000000}, 30);
    expect(held).toHaveBeenCalledTimes(2);
  });

  it('does not hold while a LOST file is short in the app', async () => {
    const l = parse([lost({index: 1, count: 30}), lost({index: 2, created: 1, count: 5})]);
    held.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await lostFilesAllHeld(l, LOST, held)).toBe(false);
  });

  it('does not hold for an unreadable or uncounted LOST file, a truncated list, or no LOST file', async () => {
    expect(await lostFilesAllHeld(parse([lost({version: 0, flags: 0})]), LOST, held)).toBe(false);
    expect(await lostFilesAllHeld(parse([lost({flags: 0x0b})]), LOST, held)).toBe(false);
    expect(await lostFilesAllHeld(parse([lost({})], 0x01), LOST, held)).toBe(false);
    expect(await lostFilesAllHeld(parse([entryBytes()]), LOST, held)).toBe(false);
  });

  it('does not hold when the alarm carries any other bit, since the ack clears them all', async () => {
    const l = parse([lost({})]);
    expect(await lostFilesAllHeld(l, LOST | ALARM_FLAGS.CYCLES_DROPPED, held)).toBe(false);
    expect(await lostFilesAllHeld(l, 0, held)).toBe(false);
  });
});
