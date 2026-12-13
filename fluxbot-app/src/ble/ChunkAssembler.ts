import {AssemblerEvent} from '../models/types';

// Chunk header v2 (transfers started with the 9-byte Cycle Request), 10
// bytes little-endian: u8 flags, u8 index, u32 cycle, u16 offset, u16 len,
// then len record bytes. flags: bit 0 first chunk of a record, bit 1 last
// chunk, bit 2 more data follows in this transfer. Two header-only
// notifications (len 0, cycle 0, offset 0, bits 0 and 1 clear): flags 0x00
// is the end marker (the transfer ended without a final record chunk), flags
// 0x04 a keep-alive while the unit scans a file.
const MAX_CYCLE_SIZE = 7000;
export const CHUNK_HEADER_SIZE = 10;

const FLAG_FIRST = 0x01;
const FLAG_LAST = 0x02;
const FLAG_MORE = 0x04;

export class ChunkAssembler {
  private buffers: Map<number, Uint8Array> = new Map();
  private bytesReceived: Map<number, number> = new Map();
  // The list index the request named; a chunk for any other index is
  // dropped, since the header is the chunk's only key.
  private expectedIndex: number;

  constructor(expectedIndex = 0) {
    this.expectedIndex = expectedIndex;
  }

  onChunk(raw: Uint8Array): AssemblerEvent | null {
    if (raw.length < CHUNK_HEADER_SIZE) return null;

    const v = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const flags = v.getUint8(0);
    const index = v.getUint8(1);
    const cycleNum = v.getUint32(2, true);
    const chunkOffset = v.getUint16(6, true);
    const chunkLength = v.getUint16(8, true);

    if (index !== this.expectedIndex) {
      return {type: 'wrongIndex', cycleNum};
    }

    const isFirst = (flags & FLAG_FIRST) !== 0;
    const isLast = (flags & FLAG_LAST) !== 0;
    const moreCycles = (flags & FLAG_MORE) !== 0;

    if (chunkLength === 0 && !isFirst && !isLast) {
      return {type: moreCycles ? 'keepAlive' : 'end', cycleNum: 0};
    }

    if (raw.length < CHUNK_HEADER_SIZE + chunkLength) return null;
    const payload = raw.slice(CHUNK_HEADER_SIZE, CHUNK_HEADER_SIZE + chunkLength);

    if (isFirst) {
      this.buffers.set(cycleNum, new Uint8Array(MAX_CYCLE_SIZE));
      this.bytesReceived.set(cycleNum, 0);
    }

    const buf = this.buffers.get(cycleNum);
    if (!buf) return null;

    if (chunkOffset + chunkLength > MAX_CYCLE_SIZE) {
      // Corrupt header — drop this cycle's buffer rather than throw a
      // RangeError inside the BLE emitter callback.
      this.buffers.delete(cycleNum);
      this.bytesReceived.delete(cycleNum);
      return null;
    }

    buf.set(payload, chunkOffset);
    const totalReceived = chunkOffset + chunkLength;
    this.bytesReceived.set(cycleNum, totalReceived);

    if (isLast) {
      const complete = buf.slice(0, totalReceived);
      this.buffers.delete(cycleNum);
      this.bytesReceived.delete(cycleNum);
      return {type: 'cycleComplete', cycleNum, data: complete, moreCycles};
    }

    return {type: 'chunkReceived', cycleNum, progress: totalReceived};
  }

  /** Clear partial records; with an index, expect chunks for that list entry from now on. */
  reset(expectedIndex?: number): void {
    this.buffers.clear();
    this.bytesReceived.clear();
    if (expectedIndex !== undefined) this.expectedIndex = expectedIndex;
  }
}
