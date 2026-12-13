export interface ParsedLiveReadingPayload {
  co2Ppm: number;
  tempC: number;
  humidityPct: number;
  pressureHpa: number;
  timestamp: number;
  flags: number;
}

/**
 * Parse the 13-byte LIVE_READING (0x0009) payload.
 * Returns null if the buffer is too short.
 *
 * Layout:
 *   [0..1]   uint16 LE  co2_ppm
 *   [2..3]   int16  LE  temperature × 100 (°C)
 *   [4..5]   uint16 LE  humidity × 100 (%)
 *   [6..7]   uint16 LE  pressure × 10 (hPa)
 *   [8..11]  uint32 LE  timestamp
 *   [12]     uint8      flags (SAMPLE_FLAG_*)
 */
export function parseLiveReadingPayload(
  data: Uint8Array,
): ParsedLiveReadingPayload | null {
  if (data.length < 13) return null;

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    co2Ppm: view.getUint16(0, true),
    tempC: view.getInt16(2, true) / 100,
    humidityPct: view.getUint16(4, true) / 100,
    pressureHpa: view.getUint16(6, true) / 10,
    timestamp: view.getUint32(8, true),
    flags: data[12],
  };
}
