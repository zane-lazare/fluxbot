// Checks a firmware update file before it is sent to the unit: it must be an
// MCUboot-signed image (header magic, a TLV area where the header says it
// is) small enough for the unit's secondary slot. The unsigned zephyr.bin
// from a firmware build starts with the vector table instead of the header,
// and MCUboot would refuse it after a long upload, so it is refused here.
//
// Layout: bootutil/include/bootutil/image.h (struct image_header, 32 bytes,
// little-endian; struct image_tlv_info).

export const IMAGE_MAGIC = 0x96f3b83d;
export const TLV_INFO_MAGIC = 0x6907;
export const TLV_PROT_INFO_MAGIC = 0x6908;
const HEADER_BYTES = 32;

// The largest signed image the chain-load layout takes (slot1 368 KB less
// the swap-move trailer and scratch sector, as imgtool computes it for the
// firmware build's size gate).
export const MAX_IMAGE_BYTES = 375_529;
// A firmware image is never this small; anything below is the wrong file.
export const MIN_IMAGE_BYTES = 16 * 1024;

export interface McubootImageInfo {
  /** "major.minor.revision", with "+build" when the build number is not 0. */
  version: string;
  major: number;
  minor: number;
  revision: number;
  build: number;
  headerSize: number;
  imageSize: number;
  /** Bytes covered by the header, image and both TLV areas. */
  totalSize: number;
}

export type McubootImageCheck =
  | {ok: true; info: McubootImageInfo}
  | {ok: false; reason: string};

function u16(b: Uint8Array, off: number): number {
  return b[off] | (b[off + 1] << 8);
}

function u32(b: Uint8Array, off: number): number {
  return (b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24)) >>> 0;
}

export function checkMcubootImage(bytes: Uint8Array): McubootImageCheck {
  if (bytes.length < MIN_IMAGE_BYTES) {
    return {ok: false, reason: `The file is too small to be a firmware image (${bytes.length} bytes).`};
  }
  if (bytes.length > MAX_IMAGE_BYTES) {
    return {
      ok: false,
      reason: `The file is too large for the unit (${bytes.length} bytes; at most ${MAX_IMAGE_BYTES}).`,
    };
  }
  if (u32(bytes, 0) !== IMAGE_MAGIC) {
    return {ok: false, reason: 'This file is not a signed firmware update image.'};
  }
  const headerSize = u16(bytes, 8);
  const protectTlvSize = u16(bytes, 10);
  const imageSize = u32(bytes, 12);
  if (headerSize < HEADER_BYTES) {
    return {ok: false, reason: 'The image header is damaged.'};
  }

  let off = headerSize + imageSize;
  if (protectTlvSize > 0) {
    if (off + 4 > bytes.length || u16(bytes, off) !== TLV_PROT_INFO_MAGIC) {
      return {ok: false, reason: 'The image is incomplete: its signature block is missing.'};
    }
    off += protectTlvSize;
  }
  if (off + 4 > bytes.length || u16(bytes, off) !== TLV_INFO_MAGIC) {
    return {ok: false, reason: 'The image is incomplete: its signature block is missing.'};
  }
  const totalSize = off + u16(bytes, off + 2);
  if (totalSize > bytes.length) {
    return {ok: false, reason: 'The image is incomplete: the file ends early.'};
  }

  const major = bytes[20];
  const minor = bytes[21];
  const revision = u16(bytes, 22);
  const build = u32(bytes, 24);
  const version = `${major}.${minor}.${revision}${build ? `+${build}` : ''}`;
  return {ok: true, info: {version, major, minor, revision, build, headerSize, imageSize, totalSize}};
}

/**
 * Compares a firmware version string from the unit ("0.21.0", or with a
 * suffix such as "0.21.0-3ec3fa861851") with an image's version on
 * major.minor.revision. Returns null when either cannot be read.
 */
export function compareFirmwareVersion(
  unitVersion: string,
  image: Pick<McubootImageInfo, 'major' | 'minor' | 'revision'>,
): -1 | 0 | 1 | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(unitVersion.trim());
  if (!m) return null;
  const unit = [Number(m[1]), Number(m[2]), Number(m[3])];
  const img = [image.major, image.minor, image.revision];
  for (let i = 0; i < 3; i++) {
    if (unit[i] !== img[i]) return unit[i] < img[i] ? -1 : 1;
  }
  return 0;
}
