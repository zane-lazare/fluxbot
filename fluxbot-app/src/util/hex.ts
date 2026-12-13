/** Hex helpers for the dev GATT screen: hex in, hex out, no value interpretation. */

export const MAX_WRITE_BYTES = 20;

export function parseHex(s: string): number[] {
  const str = s.trim();
  if (str.length === 0) {
    throw new Error('hex is empty');
  }
  if (str.length % 2 !== 0) {
    throw new Error('hex must have an even number of digits');
  }
  if (!/^[0-9a-fA-F]+$/.test(str)) {
    throw new Error('hex contains non-hex characters');
  }
  if (str.length / 2 > MAX_WRITE_BYTES) {
    throw new Error(`hex is longer than ${MAX_WRITE_BYTES} bytes`);
  }
  const out: number[] = [];
  for (let i = 0; i < str.length; i += 2) {
    out.push(parseInt(str.slice(i, i + 2), 16));
  }
  return out;
}

export function toHex(bytes: ArrayLike<number>): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) {
    s += bytes[i].toString(16).toUpperCase().padStart(2, '0');
  }
  return s;
}

export function isCharSuffix(s: string): boolean {
  return /^[0-9a-fA-F]{4}$/.test(s);
}
