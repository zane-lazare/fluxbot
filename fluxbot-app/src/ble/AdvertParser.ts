import {DeviceMode} from '../models/types';

export interface FluxbotAdvert {
  advertVersion: number;
  deviceIdHash: number;
  firmwareVersion: string;
  batteryVoltage: number;
  statusFlags: number;
  cycleCount: number;
  mode: DeviceMode;
  alarmFlags: number;  // byte 11 (reserved, always 0 on firmware without the data-loss alarm)
}

export function parseManufacturerData(
  data: Uint8Array,
): FluxbotAdvert | null {
  // Accept the payload with or without the 0xFFFF vendor prefix (react-native-ble-manager
  // strips it). Without the prefix, byte 0 is the advert format (1 or 2), never 0xFF.
  // Format 1 is 12 bytes with the prefix (10 stripped); format 2 adds the firmware major,
  // minor and patch as three more bytes (15 / 13).
  let offset = 0;

  if (data.length >= 12 && data[0] === 0xff && data[1] === 0xff) {
    offset = 2; // Skip vendor prefix
  } else if (data.length >= 10) {
    offset = 0; // Already stripped
  } else {
    return null;
  }

  const advertVersion = data[offset];
  return {
    advertVersion,
    deviceIdHash: data[offset + 1] | (data[offset + 2] << 8),
    firmwareVersion: advertFirmwareVersion(data, offset, advertVersion),
    batteryVoltage: data[offset + 4] === 0 ? 0 : Math.round((data[offset + 4] * 5000) / 255 + 8000),
    statusFlags: data[offset + 5],
    cycleCount: data[offset + 6] | (data[offset + 7] << 8),
    mode: data[offset + 8] as DeviceMode,
    alarmFlags: data[offset + 9],
  };
}

function advertFirmwareVersion(data: Uint8Array, offset: number, advertVersion: number): string {
  if (advertVersion >= 2 && data.length >= offset + 13) {
    return `${data[offset + 10]}.${data[offset + 11]}.${data[offset + 12]}`;
  }
  // Format 1 packs major << 4 | minor into one byte, so a minor above 15 spills into the
  // major nibble (0.19 sends 0x13). Every firmware which sent format 1 was major 0, so
  // the whole byte is the minor version.
  return `0.${data[offset + 3]}`;
}
