import {
  formatWriterAddr,
  parseDataFileIdentity,
  settingsForCycle,
} from '../fileIdentity';

const MAC = 'E2:BC:12:34:56:78';

// Build a 25-byte 0x002A read; the address is given MSB first and written LSB first.
function identityBytes(opts: {
  version?: number;
  flags?: number;
  addr?: string;
  created?: number;
  idHash?: number;
  settingsHash?: number;
  since?: number;
  geometry?: number;
  length?: number;
} = {}): Uint8Array {
  const b = new Uint8Array(opts.length ?? 25);
  const v = new DataView(b.buffer);
  if (b.length < 25) return b;
  b[0] = opts.version ?? 3;
  b[1] = opts.flags ?? 0x03;
  const addr = (opts.addr ?? MAC).split(':').map(h => parseInt(h, 16)).reverse();
  b.set(addr, 2);
  v.setUint32(8, opts.created ?? 1796000000, true);
  v.setUint32(12, opts.idHash ?? 0xcafe, true);
  v.setUint32(16, opts.settingsHash ?? 0, true);
  v.setUint32(20, opts.since ?? 0, true);
  b[24] = opts.geometry ?? 0;
  return b;
}

describe('formatWriterAddr', () => {
  it('formats least-significant-first bytes most significant first, upper case', () => {
    expect(formatWriterAddr(new Uint8Array([0x78, 0x56, 0x34, 0x12, 0xbc, 0xe2]))).toBe(MAC);
  });
});

describe('parseDataFileIdentity', () => {
  it('decodes a v3 file with its identity and leaves absent fields null', () => {
    const id = parseDataFileIdentity(identityBytes({settingsHash: 0xdead, since: 5, geometry: 2}))!;
    expect(id).toEqual({
      fileVersion: 3,
      validFlags: 0x03,
      writerAddr: MAC,
      createdTimestamp: 1796000000,
      createdRtcSet: true,
      deviceIdHash: 0xcafe,
      // bits 2 to 5 clear: zero on the wire carries no meaning
      settingsHash: null,
      settingsSince: null,
      settingsSinceRtcSet: null,
      geometrySource: null,
    });
  });

  it('keeps the RTC-set flag false when bit 1 is clear', () => {
    expect(parseDataFileIdentity(identityBytes({flags: 0x01}))!.createdRtcSet).toBe(false);
  });

  it('decodes the settings fields when their bits are set', () => {
    const id = parseDataFileIdentity(
      identityBytes({flags: 0x3f, settingsHash: 0xdeadbeef, since: 1796000500, geometry: 2}),
    )!;
    expect(id.settingsHash).toBe(0xdeadbeef);
    expect(id.settingsSince).toBe(1796000500);
    expect(id.settingsSinceRtcSet).toBe(true);
    expect(id.geometrySource).toBe(2);
  });

  it('reads settings_since without its RTC bit as not set', () => {
    expect(parseDataFileIdentity(identityBytes({flags: 0x0b, since: 7}))!.settingsSinceRtcSet).toBe(false);
  });

  it('treats a read shorter than 25 bytes as malformed', () => {
    expect(parseDataFileIdentity(identityBytes({length: 24}))).toBeNull();
  });

  it('treats a v3 file without its identity bit as malformed', () => {
    expect(parseDataFileIdentity(identityBytes({flags: 0x00}))).toBeNull();
  });

  it('decodes a file needing conversion with every other field null', () => {
    const id = parseDataFileIdentity(identityBytes({version: 2, flags: 0, addr: '00:00:00:00:00:00', created: 0, idHash: 0}))!;
    expect(id.fileVersion).toBe(2);
    expect(id.writerAddr).toBeNull();
    expect(id.createdTimestamp).toBeNull();
    expect(id.createdRtcSet).toBeNull();
    expect(id.deviceIdHash).toBeNull();
  });
});

describe('settingsForCycle', () => {
  const file = {
    writerAddr: MAC,
    createdTimestamp: 1796000000,
    createdRtcSet: true,
    deviceIdHash: 1,
    settingsHash: 0xabc,
    settingsSince: 1796000500,
    settingsSinceRtcSet: true,
    geometrySource: 1,
  };

  it('gives the settings fields to a cycle at or after settings_since', () => {
    expect(settingsForCycle(file, 1796000500)).toEqual({
      settingsHash: 0xabc, settingsSince: 1796000500, settingsSinceRtcSet: true, geometrySource: 1,
    });
  });

  it('leaves them null for an earlier cycle, or when settings_since is absent', () => {
    const none = {settingsHash: null, settingsSince: null, settingsSinceRtcSet: null, geometrySource: null};
    expect(settingsForCycle(file, 1796000499)).toEqual(none);
    expect(settingsForCycle({...file, settingsSince: null}, 1796009999)).toEqual(none);
  });
});
