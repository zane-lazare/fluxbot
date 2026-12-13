import {LiveSample} from '../models/types';

export function parseLiveSample(data: Uint8Array): LiveSample {
  if (data.length < 16) {
    throw new Error(`LiveSample buffer too short: ${data.length} bytes, need 16`);
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const phaseRaw = data[13];

  return {
    timestamp: view.getUint32(0, true),
    co2Ppm: view.getUint16(4, true),
    tempC: view.getInt16(6, true) / 100,
    humidityPct: view.getUint16(8, true) / 100,
    pressureHpa: view.getUint16(10, true) / 10,
    flags: data[12],
    phase: phaseRaw === 0x01 ? 'baseline' : 'burst',
    sampleIndex: data[14],
    sampleTotal: data[15],
  };
}
