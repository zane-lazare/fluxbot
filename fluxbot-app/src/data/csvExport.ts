import {format} from 'date-fns';
import {Sample, AppSettings, CycleSummary} from '../models/types';
import {CalibrationRecord, calibrationCsvText} from '../ble/calRecord';

/** A CO2 calibration held by the app, labelled with the device it belongs to. */
export interface ExportCalibration {
  deviceId: string;
  record: CalibrationRecord;
}

/**
 * '#' lines listing the CO2 calibrations the app holds for the exported
 * devices (read from each device's Last Calibration characteristic), or one
 * line saying there are none.
 */
export function buildCalibrationLines(calibrations: ExportCalibration[]): string {
  if (calibrations.length === 0) {
    return '# CO2 calibration: none recorded by the app\n';
  }
  return calibrations
    .map(c => `# CO2 calibration, device ${metaValue(c.deviceId)}: ${calibrationCsvText(c.record)}`)
    .join('\n') + '\n';
}

export interface MetadataInfo {
  deviceId: string;
  siteId: string;
  cycleRange: string;
  chamberVolumeMl: number;
  chamberAreaCm2: number;
  firmware: string;
}

/**
 * Quote a CSV field per RFC 4180: wrap in double quotes when it contains
 * the delimiter, a quote, CR or LF, and double any quotes inside.
 */
export function csvField(value: string, delimiter: string): string {
  if (
    value.includes(delimiter) ||
    value.includes('"') ||
    value.includes('\r') ||
    value.includes('\n')
  ) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

// Metadata lines are '#' comments: a line break inside a value would end
// the comment and start a bogus data row.
function metaValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ');
}

export function buildMetadataHeader(info: MetadataInfo): string {
  const lines = [
    '# Fluxbot Data Export',
    `# Device: ${metaValue(info.deviceId)}`,
    `# Site: ${metaValue(info.siteId)}`,
    `# Exported: ${new Date().toISOString()}`,
    `# Cycles: ${info.cycleRange}`,
  ];
  if (info.chamberVolumeMl > 0) {
    lines.push(`# Chamber volume (mL): ${info.chamberVolumeMl}`);
  }
  if (info.chamberAreaCm2 > 0) {
    lines.push(`# Chamber area (cm²): ${info.chamberAreaCm2}`);
  }
  lines.push(`# Firmware: ${metaValue(info.firmware)}`);
  lines.push(
    '# CO2 ppm: raw sensor reading; flux uses 1.58 %/kPa pressure correction vs 101.325 kPa and water-vapour dilution correction (dry CO2 from T, RH, P)',
  );
  return lines.join('\n') + '\n';
}

/**
 * Labels for an exported cycle: the device and site IDs stored with the cycle when it
 * was downloaded, falling back to the device's current IDs only when the cycle has none
 * (cycles stored before the per-cycle columns existed).
 */
export function cycleLabels(
  cycle: {deviceId?: string; siteId?: string} | null | undefined,
  device: {device_id?: string | null; site_id?: string | null} | null | undefined,
): {deviceId: string; siteId: string} {
  return {
    deviceId: cycle?.deviceId || device?.device_id || '?',
    siteId: cycle?.siteId || device?.site_id || '',
  };
}

/** The data-file identity a cycle carries (0x002A); null = absent on the unit. */
export type CsvFileFields = Pick<CycleSummary,
  'fileWriter' | 'fileCreated' | 'fileCreatedRtcSet' | 'fileDeviceIdHash' |
  'settingsHash' | 'settingsSince' | 'settingsSinceRtcSet' | 'geometrySource'>;

/**
 * The identity columns, last so the earlier columns keep their positions.
 * An absent field is an empty cell, never 0, so nothing reads 1970-01-01.
 */
const FILE_HEADERS = [
  'file_writer', 'file_created_unix', 'file_created_rtc_set', 'file_device_id_hash',
  'settings_hash', 'settings_since_unix', 'settings_since_rtc_set', 'geometry_source',
];

function hex32(v: number): string {
  return `0x${(v >>> 0).toString(16).padStart(8, '0')}`;
}

function fileCells(f: CsvFileFields | null | undefined): string[] {
  if (!f) return FILE_HEADERS.map(() => '');
  const opt = <T>(v: T | null, fmt: (x: T) => string) => (v === null ? '' : fmt(v));
  return [
    f.fileWriter,
    f.fileWriter ? String(f.fileCreated) : '',
    f.fileWriter ? String(f.fileCreatedRtcSet) : '',
    opt(f.fileDeviceIdHash, hex32),
    opt(f.settingsHash, hex32),
    opt(f.settingsSince, String),
    opt(f.settingsSinceRtcSet, String),
    opt(f.geometrySource, String),
  ];
}

/** The sample table's header line. */
export function sampleHeader(settings: AppSettings): string {
  const d = settings.csvDelimiter;
  const tsHeaders = settings.timestampFormat === 'iso'
    ? ['timestamp_unix', 'timestamp_iso']
    : ['timestamp_unix'];
  return [
    'device_id', 'site_id', 'cycle_number', 'phase', 'sample_index', ...tsHeaders,
    'co2_ppm', 'temp_c', 'humidity_pct', 'pressure_hpa', 'sample_flags', 'valid',
    'status_flags', 'ext_flags', ...FILE_HEADERS,
  ].join(d) + '\n';
}

export interface SampleRowInput {
  deviceId: string;
  siteId: string;
  cycleNumber: number;
  phase: string;
  sampleIndex: number;
  sample: Sample;
  statusFlags: number;
  extFlags: number;
  // False for a CRC-invalid cycle: every one of its samples exports as
  // not valid, since its zero-filled holes carry flags 0. Default true.
  crcValid?: boolean;
  // The cycle's data-file identity; absent = empty identity cells.
  file?: CsvFileFields | null;
  settings: AppSettings;
}

export function formatSampleRow(input: SampleRowInput): string {
  const {deviceId, siteId, cycleNumber, phase, sampleIndex, sample, statusFlags, extFlags, settings} = input;
  const valid = input.crcValid !== false && sample.isValid && sample.timestamp !== 0;
  const d = settings.csvDelimiter;
  const ts = sample.timestamp;
  const isoTs = settings.timestampFormat === 'iso'
    ? format(new Date(ts * 1000), "yyyy-MM-dd'T'HH:mm:ssXXX")
    : '';

  const fields = [
    csvField(deviceId, d),
    csvField(siteId, d),
    String(cycleNumber),
    phase,
    String(sampleIndex),
    String(ts),
    ...(settings.timestampFormat === 'iso' ? [isoTs] : []),
    String(sample.co2Ppm),
    sample.tempC.toFixed(2),
    sample.humidityPct.toFixed(2),
    sample.pressureHpa.toFixed(1),
    `0x${sample.flags.toString(16).padStart(2, '0')}`,
    String(valid),
    `0x${statusFlags.toString(16).padStart(2, '0')}`,
    `0x${extFlags.toString(16).padStart(2, '0')}`,
    ...fileCells(input.file).map(v => csvField(v, d)),
  ];
  return fields.join(d);
}

export interface CycleCsvInput {
  deviceId: string;
  siteId: string;
  firmware: string;
  cycleNumber: number;
  statusFlags: number;
  extFlags: number;
  crcValid?: boolean;
  baselineSamples: Sample[];
  burstSamples: Sample[];
  chamberVolumeMl: number;
  chamberAreaCm2: number;
  // null when the cycle's stored row could not be read: empty identity cells.
  file: CsvFileFields | null;
  settings: AppSettings;
}

export function buildCycleCsv(input: CycleCsvInput, calibrations: ExportCalibration[] = []): string {
  const {deviceId, siteId, firmware, cycleNumber, statusFlags, extFlags, crcValid, baselineSamples, burstSamples, chamberVolumeMl, chamberAreaCm2, file, settings} = input;

  let csv = buildMetadataHeader({
    deviceId, siteId, firmware,
    cycleRange: String(cycleNumber),
    chamberVolumeMl, chamberAreaCm2,
  });
  csv += buildCalibrationLines(calibrations);
  csv += sampleHeader(settings);

  for (let i = 0; i < baselineSamples.length; i++) {
    csv += formatSampleRow({deviceId, siteId, cycleNumber, phase: 'baseline', sampleIndex: i, sample: baselineSamples[i], statusFlags, extFlags, crcValid, file, settings}) + '\n';
  }
  for (let i = 0; i < burstSamples.length; i++) {
    csv += formatSampleRow({deviceId, siteId, cycleNumber, phase: 'burst', sampleIndex: i, sample: burstSamples[i], statusFlags, extFlags, crcValid, file, settings}) + '\n';
  }

  return csv;
}

export function buildMultiCycleCsv(cycles: CycleCsvInput[], calibrations: ExportCalibration[] = []): string {
  if (cycles.length === 0) return '';
  const first = cycles[0];
  const cycleRange = cycles.length === 1
    ? String(first.cycleNumber)
    : `${cycles[0].cycleNumber}-${cycles[cycles.length - 1].cycleNumber}`;

  // One metadata header only when every cycle shares device, site,
  // firmware and geometry; otherwise one line per distinct combination.
  const groupKey = (c: CycleCsvInput) =>
    JSON.stringify([c.deviceId, c.siteId, c.firmware, c.chamberVolumeMl, c.chamberAreaCm2]);
  const groups = new Map<string, CycleCsvInput[]>();
  for (const c of cycles) {
    const k = groupKey(c);
    const g = groups.get(k);
    if (g) g.push(c);
    else groups.set(k, [c]);
  }

  let csv: string;
  if (groups.size === 1) {
    csv = buildMetadataHeader({
      deviceId: first.deviceId,
      siteId: first.siteId,
      firmware: first.firmware,
      cycleRange,
      chamberVolumeMl: first.chamberVolumeMl,
      chamberAreaCm2: first.chamberAreaCm2,
    });
  } else {
    const lines = [
      '# Fluxbot Data Export',
      `# Exported: ${new Date().toISOString()}`,
      `# Cycles: ${cycles.length} from ${groups.size} device/site/geometry groups (see device_id and site_id columns)`,
    ];
    for (const g of groups.values()) {
      const nums = g.map(c => c.cycleNumber);
      const lo = Math.min(...nums);
      const hi = Math.max(...nums);
      const parts = [
        `site ${metaValue(g[0].siteId)}`,
        `firmware ${metaValue(g[0].firmware)}`,
        `cycles ${lo === hi ? lo : `${lo}-${hi}`}`,
      ];
      if (g[0].chamberVolumeMl > 0) parts.push(`chamber volume (mL) ${g[0].chamberVolumeMl}`);
      if (g[0].chamberAreaCm2 > 0) parts.push(`chamber area (cm²) ${g[0].chamberAreaCm2}`);
      lines.push(`# Device ${metaValue(g[0].deviceId)}: ${parts.join(', ')}`);
    }
    csv = lines.join('\n') + '\n';
  }
  csv += buildCalibrationLines(calibrations);
  csv += sampleHeader(first.settings);

  for (const c of cycles) {
    for (let i = 0; i < c.baselineSamples.length; i++) {
      csv += formatSampleRow({deviceId: c.deviceId, siteId: c.siteId, cycleNumber: c.cycleNumber, phase: 'baseline', sampleIndex: i, sample: c.baselineSamples[i], statusFlags: c.statusFlags, extFlags: c.extFlags, crcValid: c.crcValid, file: c.file, settings: c.settings}) + '\n';
    }
    for (let i = 0; i < c.burstSamples.length; i++) {
      csv += formatSampleRow({deviceId: c.deviceId, siteId: c.siteId, cycleNumber: c.cycleNumber, phase: 'burst', sampleIndex: i, sample: c.burstSamples[i], statusFlags: c.statusFlags, extFlags: c.extFlags, crcValid: c.crcValid, file: c.file, settings: c.settings}) + '\n';
    }
  }

  return csv;
}
