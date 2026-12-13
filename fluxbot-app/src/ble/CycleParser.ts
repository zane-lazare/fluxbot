import {CycleRecord, Sample} from '../models/types';
import {crc32} from './crc32';

const HEADER_SIZE_V2 = 10;
const HEADER_SIZE_V3 = 15;
const HEADER_SIZE_V4 = 13;
const SAMPLE_SIZE = 13;
const CRC_SIZE = 4;
const CYCLE_EXT_FLAG_V3 = 0x80;
const CYCLE_EXT_FLAG_V4 = 0x40;

export function parseCycleRecord(
  data: Uint8Array,
  cycleNumber: number,
): CycleRecord {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);

  if (data.length < HEADER_SIZE_V2 + CRC_SIZE) {
    throw new Error(
      `Cycle data too short: ${data.length} bytes, need at least ${HEADER_SIZE_V2 + CRC_SIZE}`,
    );
  }

  const startTimestamp = view.getUint32(0, true);
  const baselineCount = view.getUint16(4, true);
  const burstCount = view.getUint16(6, true);
  const statusFlags = view.getUint8(8);
  const extFlags = view.getUint8(9);

  let headerSize: number;
  if ((extFlags & CYCLE_EXT_FLAG_V4) !== 0) {
    headerSize = HEADER_SIZE_V4;
  } else if ((extFlags & CYCLE_EXT_FLAG_V3) !== 0) {
    headerSize = HEADER_SIZE_V3;
  } else {
    headerSize = HEADER_SIZE_V2;
  }

  let batteryMv: number | null = null;
  if (headerSize >= HEADER_SIZE_V4) {
    if (data.length < headerSize + CRC_SIZE) {
      throw new Error(`v${headerSize === HEADER_SIZE_V4 ? 4 : 3} cycle truncated: ${data.length} bytes`);
    }
    batteryMv = view.getUint16(11, true);
  }

  const expectedSize =
    headerSize + (baselineCount + burstCount) * SAMPLE_SIZE + CRC_SIZE;
  if (data.length < expectedSize) {
    throw new Error(
      `Cycle data truncated: ${data.length} bytes, expected ${expectedSize}`,
    );
  }

  const parseSample = (offset: number): Sample => {
    const flags = view.getUint8(offset + 12);
    return {
      timestamp: view.getUint32(offset, true),
      co2Ppm: view.getUint16(offset + 4, true),
      tempC: view.getInt16(offset + 6, true) / 100,
      humidityPct: view.getUint16(offset + 8, true) / 100,
      pressureHpa: view.getUint16(offset + 10, true) / 10,
      flags,
      isValid: flags === 0x00,
      isBleGap: (flags & 0x08) !== 0,
    };
  };

  const baselineSamples: Sample[] = [];
  let offset = headerSize;
  for (let i = 0; i < baselineCount; i++) {
    baselineSamples.push(parseSample(offset));
    offset += SAMPLE_SIZE;
  }

  const burstSamples: Sample[] = [];
  for (let i = 0; i < burstCount; i++) {
    burstSamples.push(parseSample(offset));
    offset += SAMPLE_SIZE;
  }

  const expectedCrc = view.getUint32(offset, true);
  const actualCrc = crc32(data.slice(0, offset));

  return {
    cycleNumber,
    startTimestamp,
    baselineCount,
    burstCount,
    statusFlags,
    extFlags,
    isTestCycle: (extFlags & 0x01) !== 0,
    batteryMv,
    baselineSamples,
    burstSamples,
    crcValid: expectedCrc === actualCrc,
    rawData: new Uint8Array(data),
  };
}
