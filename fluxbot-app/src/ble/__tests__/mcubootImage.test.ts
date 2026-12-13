import {
  checkMcubootImage,
  compareFirmwareVersion,
  IMAGE_MAGIC,
  MAX_IMAGE_BYTES,
  TLV_INFO_MAGIC,
  TLV_PROT_INFO_MAGIC,
} from '../mcubootImage';

// Builds a signed-image-shaped buffer: 0x200 header, `imageSize` body,
// optional protected TLV area, then the TLV area (SHA-256 + signature sized).
function makeImage(opts: {
  imageSize?: number;
  protectTlv?: number;
  tlvTotal?: number;
  version?: [number, number, number, number];
  trailing?: number;
} = {}): Uint8Array {
  const hdr = 0x200;
  const imageSize = opts.imageSize ?? 300_000;
  const protectTlv = opts.protectTlv ?? 0;
  const tlvTotal = opts.tlvTotal ?? 4 + 36 + 76;
  const total = hdr + imageSize + protectTlv + tlvTotal + (opts.trailing ?? 0);
  const b = new Uint8Array(total);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, IMAGE_MAGIC, true);
  dv.setUint16(8, hdr, true);
  dv.setUint16(10, protectTlv, true);
  dv.setUint32(12, imageSize, true);
  const [maj, min, rev, build] = opts.version ?? [0, 22, 0, 0];
  b[20] = maj;
  b[21] = min;
  dv.setUint16(22, rev, true);
  dv.setUint32(24, build, true);
  let off = hdr + imageSize;
  if (protectTlv) {
    dv.setUint16(off, TLV_PROT_INFO_MAGIC, true);
    dv.setUint16(off + 2, protectTlv, true);
    off += protectTlv;
  }
  dv.setUint16(off, TLV_INFO_MAGIC, true);
  dv.setUint16(off + 2, tlvTotal, true);
  return b;
}

describe('checkMcubootImage', () => {
  it('accepts a signed image and reads its version and sizes', () => {
    const r = checkMcubootImage(makeImage({version: [0, 22, 1, 0]}));
    expect(r).toEqual({
      ok: true,
      info: expect.objectContaining({
        version: '0.22.1', major: 0, minor: 22, revision: 1, build: 0,
        headerSize: 0x200, imageSize: 300_000, totalSize: 0x200 + 300_000 + 116,
      }),
    });
  });

  it('appends a non-zero build number to the version', () => {
    const r = checkMcubootImage(makeImage({version: [1, 2, 3, 7]}));
    expect(r.ok && r.info.version).toBe('1.2.3+7');
  });

  it('follows a protected TLV area to the main TLV area', () => {
    const r = checkMcubootImage(makeImage({protectTlv: 24}));
    expect(r.ok && r.info.totalSize).toBe(0x200 + 300_000 + 24 + 116);
  });

  it('refuses an unsigned image (no header magic)', () => {
    const b = makeImage();
    b[0] = 0x00; // a vector table's initial stack pointer, not the magic
    const r = checkMcubootImage(b);
    expect(r).toEqual({ok: false, reason: 'This file is not a signed firmware update image.'});
  });

  it('refuses a file cut off inside the image body', () => {
    const r = checkMcubootImage(makeImage().slice(0, 200_000));
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(/signature block is missing/);
  });

  it('refuses a file cut off inside the TLV area', () => {
    const b = makeImage();
    const r = checkMcubootImage(b.slice(0, b.length - 10));
    expect(!r.ok && r.reason).toMatch(/ends early/);
  });

  it('refuses a damaged protected TLV magic', () => {
    const b = makeImage({protectTlv: 24});
    b[0x200 + 300_000] = 0;
    expect(checkMcubootImage(b).ok).toBe(false);
  });

  it('refuses files too small or too large', () => {
    expect(checkMcubootImage(new Uint8Array(1000)).ok).toBe(false);
    const big = makeImage({imageSize: MAX_IMAGE_BYTES});
    const r = checkMcubootImage(big);
    expect(!r.ok && r.reason).toMatch(/too large/);
  });

  it('accepts trailing bytes after the TLV area', () => {
    expect(checkMcubootImage(makeImage({trailing: 8})).ok).toBe(true);
  });
});

describe('compareFirmwareVersion', () => {
  const img = {major: 0, minor: 22, revision: 0};
  it('compares on major.minor.revision', () => {
    expect(compareFirmwareVersion('0.22.0', img)).toBe(0);
    expect(compareFirmwareVersion('0.21.0', img)).toBe(-1);
    expect(compareFirmwareVersion('0.22.1', img)).toBe(1);
    expect(compareFirmwareVersion('1.0.0', img)).toBe(1);
  });
  it('ignores a build suffix on the unit version', () => {
    expect(compareFirmwareVersion('0.22.0-3ec3fa861851', img)).toBe(0);
  });
  it('returns null for an unreadable version', () => {
    expect(compareFirmwareVersion('?', img)).toBeNull();
    expect(compareFirmwareVersion('', img)).toBeNull();
  });
});
