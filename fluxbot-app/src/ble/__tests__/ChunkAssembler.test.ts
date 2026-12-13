import {ChunkAssembler} from '../ChunkAssembler';
import {AssemblerEvent} from '../../models/types';

// Chunk header v2: u8 flags, u8 index, u32 cycle, u16 offset, u16 len.
function buildChunk(
  flags: number,
  cycleNum: number,
  chunkOffset: number,
  payload: Uint8Array,
  index = 0,
  len = payload.length,
): Uint8Array {
  const chunk = new Uint8Array(10 + payload.length);
  const v = new DataView(chunk.buffer);
  v.setUint8(0, flags);
  v.setUint8(1, index);
  v.setUint32(2, cycleNum, true);
  v.setUint16(6, chunkOffset, true);
  v.setUint16(8, len, true);
  chunk.set(payload, 10);
  return chunk;
}

describe('ChunkAssembler', () => {
  let assembler: ChunkAssembler;

  beforeEach(() => {
    assembler = new ChunkAssembler();
  });

  describe('single-chunk cycle', () => {
    it('returns cycleComplete for first+last chunk', () => {
      const payload = new Uint8Array([0xaa, 0xbb, 0xcc]);
      const event = assembler.onChunk(buildChunk(0x03, 100, 0, payload));
      expect(event).not.toBeNull();
      expect(event!.type).toBe('cycleComplete');
      expect(event!.cycleNum).toBe(100);
      expect(event!.moreCycles).toBe(false);
      expect(event!.data).toEqual(payload);
    });

    it('sets moreCycles when bit 2 is set', () => {
      const payload = new Uint8Array([0x01]);
      const event = assembler.onChunk(buildChunk(0x07, 50, 0, payload));
      expect(event!.moreCycles).toBe(true);
    });
  });

  describe('multi-chunk cycle', () => {
    it('reassembles three chunks in order', () => {
      const part1 = new Uint8Array([0x10, 0x20, 0x30]);
      const part2 = new Uint8Array([0x40, 0x50]);
      const part3 = new Uint8Array([0x60]);

      const e1 = assembler.onChunk(buildChunk(0x05, 200, 0, part1));
      expect(e1!.type).toBe('chunkReceived');
      expect(e1!.progress).toBe(3);

      const e2 = assembler.onChunk(buildChunk(0x04, 200, 3, part2));
      expect(e2!.type).toBe('chunkReceived');
      expect(e2!.progress).toBe(5);

      const e3 = assembler.onChunk(buildChunk(0x06, 200, 5, part3));
      expect(e3!.type).toBe('cycleComplete');
      expect(e3!.data).toEqual(
        new Uint8Array([0x10, 0x20, 0x30, 0x40, 0x50, 0x60]),
      );
      expect(e3!.moreCycles).toBe(true);
    });
  });

  describe('realistic cycle size', () => {
    it('reassembles a 1379-byte cycle from 6 chunks (237-byte MTU payload)', () => {
      const totalSize = 1379;
      const chunkPayloadSize = 237;
      const fullData = new Uint8Array(totalSize);
      for (let i = 0; i < totalSize; i++) {
        fullData[i] = i & 0xff;
      }

      let event: AssemblerEvent | null = null;
      let offset = 0;
      let chunkIndex = 0;
      const totalChunks = Math.ceil(totalSize / chunkPayloadSize);

      while (offset < totalSize) {
        const len = Math.min(chunkPayloadSize, totalSize - offset);
        const payload = fullData.slice(offset, offset + len);

        let flags = 0x04;
        if (chunkIndex === 0) flags |= 0x01;
        if (chunkIndex === totalChunks - 1) {
          flags |= 0x02;
          flags &= ~0x04;
        }

        event = assembler.onChunk(buildChunk(flags, 4501, offset, payload));
        offset += len;
        chunkIndex++;
      }

      expect(chunkIndex).toBe(6);
      expect(event!.type).toBe('cycleComplete');
      expect(event!.data).toEqual(fullData);
    });
  });

  describe('multiple cycles in sequence', () => {
    it('handles two consecutive cycles', () => {
      const e1 = assembler.onChunk(
        buildChunk(0x07, 10, 0, new Uint8Array([0xaa])),
      );
      expect(e1!.type).toBe('cycleComplete');
      expect(e1!.moreCycles).toBe(true);

      const e2 = assembler.onChunk(
        buildChunk(0x03, 11, 0, new Uint8Array([0xbb])),
      );
      expect(e2!.type).toBe('cycleComplete');
      expect(e2!.moreCycles).toBe(false);
    });
  });

  describe('error cases', () => {
    it('returns null for chunk without prior first chunk', () => {
      const event = assembler.onChunk(
        buildChunk(0x00, 999, 50, new Uint8Array([0x01])),
      );
      expect(event).toBeNull();
    });

    it('returns null for too-short data', () => {
      expect(assembler.onChunk(new Uint8Array([0x01, 0x02]))).toBeNull();
    });

    it('cleans up buffer after cycle completes', () => {
      assembler.onChunk(buildChunk(0x03, 42, 0, new Uint8Array([0x01])));
      const event = assembler.onChunk(
        buildChunk(0x00, 42, 1, new Uint8Array([0x02])),
      );
      expect(event).toBeNull();
    });
  });

  describe('reset', () => {
    it('clears all in-progress buffers', () => {
      assembler.onChunk(
        buildChunk(0x05, 100, 0, new Uint8Array([0x01])),
      );
      assembler.reset();
      const event = assembler.onChunk(
        buildChunk(0x02, 100, 1, new Uint8Array([0x02])),
      );
      expect(event).toBeNull();
    });
  });

  describe('32-bit cycle numbers', () => {
    it('handles cycle numbers past 65535', () => {
      const event = assembler.onChunk(
        buildChunk(0x03, 70000, 0, new Uint8Array([0xff])),
      );
      expect(event!.cycleNum).toBe(70000);
    });
  });

  describe('header-only notifications', () => {
    it('reads flags 0x00 with len 0 as the end marker', () => {
      expect(assembler.onChunk(buildChunk(0x00, 0, 0, new Uint8Array(0)))).toEqual({type: 'end', cycleNum: 0});
    });

    it('reads flags 0x04 with len 0 as a keep-alive', () => {
      expect(assembler.onChunk(buildChunk(0x04, 0, 0, new Uint8Array(0)))).toEqual({type: 'keepAlive', cycleNum: 0});
    });

    it('keeps a partial record across a keep-alive', () => {
      assembler.onChunk(buildChunk(0x05, 3, 0, new Uint8Array([1, 2])));
      assembler.onChunk(buildChunk(0x04, 0, 0, new Uint8Array(0)));
      const e = assembler.onChunk(buildChunk(0x02, 3, 2, new Uint8Array([3])));
      expect(e!.data).toEqual(new Uint8Array([1, 2, 3]));
    });
  });

  describe('file index', () => {
    it('drops a chunk naming another list entry', () => {
      const a = new ChunkAssembler(2);
      expect(a.onChunk(buildChunk(0x03, 9, 0, new Uint8Array([1]), 3))).toEqual({type: 'wrongIndex', cycleNum: 9});
      expect(a.onChunk(buildChunk(0x03, 9, 0, new Uint8Array([1]), 2))!.type).toBe('cycleComplete');
    });

    it('reset(index) switches the expected entry', () => {
      assembler.reset(4);
      expect(assembler.onChunk(buildChunk(0x03, 1, 0, new Uint8Array([1]), 0))!.type).toBe('wrongIndex');
      expect(assembler.onChunk(buildChunk(0x03, 1, 0, new Uint8Array([1]), 4))!.type).toBe('cycleComplete');
    });

    it('returns null when the notification is shorter than its len', () => {
      expect(assembler.onChunk(buildChunk(0x03, 1, 0, new Uint8Array([1]), 0, 5))).toBeNull();
    });
  });

  describe('corrupt header', () => {
    it('drops a chunk whose offset+length exceeds the max cycle size instead of throwing', () => {
      // isFirst, cycle 1, chunkOffset 65535 (corrupt), chunkLength 4
      const chunk = buildChunk(0x01, 1, 0xffff, new Uint8Array(4));
      expect(() => assembler.onChunk(chunk)).not.toThrow();
      expect(assembler.onChunk(chunk)).toBeNull();
    });
  });
});
