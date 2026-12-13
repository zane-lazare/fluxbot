import {
  buildMetadataHeader,
  formatSampleRow,
  buildCycleCsv,
  buildMultiCycleCsv,
  csvField,
  cycleLabels,
  CycleCsvInput,
  buildCalibrationLines,
} from '../csvExport';
import {CalibrationRecord, calibrationCsvText} from '../../ble/calRecord';
import {DEFAULT_SETTINGS, Sample, AppSettings} from '../../models/types';

const makeSample = (overrides?: Partial<Sample>): Sample => ({
  timestamp: 1704067200,
  co2Ppm: 421,
  tempC: 22.5,
  humidityPct: 65.3,
  pressureHpa: 1013.2,
  flags: 0x00,
  isValid: true,
  isBleGap: false,
  ...overrides,
});

describe('buildMetadataHeader', () => {
  it('generates comment lines with device info', () => {
    const header = buildMetadataHeader({
      deviceId: 'FLUX-042',
      siteId: 'WETLAND-A',
      cycleRange: '4501-4510',
      chamberVolumeMl: 5000,
      chamberAreaCm2: 314,
      firmware: '0.10',
    });
    expect(header).toContain('# Device: FLUX-042');
    expect(header).toContain('# Site: WETLAND-A');
    expect(header).toContain('# Cycles: 4501-4510');
    expect(header).toContain('# Chamber volume (mL): 5000');
    expect(header).toContain('# Chamber area (cm²): 314');
    header.split('\n').filter(l => l.length > 0).forEach(line => {
      expect(line.startsWith('#')).toBe(true);
    });
  });

  it('omits chamber geometry when zero', () => {
    const header = buildMetadataHeader({
      deviceId: 'FLUX-042',
      siteId: 'WETLAND-A',
      cycleRange: '100',
      chamberVolumeMl: 0,
      chamberAreaCm2: 0,
      firmware: '0.10',
    });
    expect(header).not.toContain('Chamber volume');
  });

  it('states that co2_ppm is raw and flux is pressure-corrected', () => {
    const header = buildMetadataHeader({
      deviceId: 'FLUX-001', siteId: 'S', firmware: '0.19.0',
      cycleRange: '1', chamberVolumeMl: 5000, chamberAreaCm2: 314,
    });
    expect(header).toContain(
      '# CO2 ppm: raw sensor reading; flux uses 1.58 %/kPa pressure correction vs 101.325 kPa and water-vapour dilution correction (dry CO2 from T, RH, P)',
    );
  });
});

describe('formatSampleRow', () => {
  it('formats a sample with comma delimiter and ISO timestamp', () => {
    const row = formatSampleRow({
      deviceId: 'FLUX-042',
      siteId: 'WETLAND-A',
      cycleNumber: 4501,
      phase: 'baseline',
      sampleIndex: 0,
      sample: makeSample(),
      statusFlags: 0,
      extFlags: 0,
      settings: DEFAULT_SETTINGS,
    });
    const parts = row.split(',');
    expect(parts[0]).toBe('FLUX-042');
    expect(parts[1]).toBe('WETLAND-A');
    expect(parts[2]).toBe('4501');
    expect(parts[3]).toBe('baseline');
    expect(parts[4]).toBe('0');
    expect(row).toContain('1704067200');
    expect(row).toContain('421');
    expect(row).toContain('22.50');
    expect(row).toContain('true');
  });

  it('uses tab delimiter when configured', () => {
    const settings: AppSettings = {...DEFAULT_SETTINGS, csvDelimiter: '\t'};
    const row = formatSampleRow({
      deviceId: 'FLUX-042',
      siteId: 'WETLAND-A',
      cycleNumber: 4501,
      phase: 'burst',
      sampleIndex: 0,
      sample: makeSample(),
      statusFlags: 0,
      extFlags: 0,
      settings,
    });
    expect(row.split('\t').length).toBeGreaterThan(5);
  });

  it('marks invalid samples', () => {
    const row = formatSampleRow({
      deviceId: 'FLUX-042',
      siteId: 'WETLAND-A',
      cycleNumber: 4501,
      phase: 'burst',
      sampleIndex: 3,
      sample: makeSample({flags: 0x02, isValid: false}),
      statusFlags: 0,
      extFlags: 0,
      settings: DEFAULT_SETTINGS,
    });
    expect(row).toContain('false');
  });

  it('marks every sample of a CRC-invalid cycle invalid, and a zero-filled hole too', () => {
    const base = {
      deviceId: 'FLUX-042',
      siteId: 'WETLAND-A',
      cycleNumber: 4501,
      phase: 'burst',
      sampleIndex: 0,
      statusFlags: 0,
      extFlags: 0,
      settings: DEFAULT_SETTINGS,
    };
    // Default settings export an ISO column after timestamp_unix.
    const validCol = (r: string) => r.split(',')[12];
    expect(validCol(formatSampleRow({...base, sample: makeSample()}))).toBe('true');
    expect(validCol(formatSampleRow({...base, sample: makeSample(), crcValid: false}))).toBe('false');
    expect(validCol(formatSampleRow({...base, sample: makeSample({timestamp: 0})}))).toBe('false');
  });
});

describe('buildCycleCsv', () => {
  it('builds complete CSV with header + column names + rows', () => {
    const csv = buildCycleCsv({
      deviceId: 'FLUX-042',
      siteId: 'WETLAND-A',
      firmware: '0.10',
      cycleNumber: 4501,
      statusFlags: 0,
      extFlags: 0,
      baselineSamples: [makeSample()],
      burstSamples: [makeSample({timestamp: 1704070500, co2Ppm: 435})],
      chamberVolumeMl: 5000,
      chamberAreaCm2: 314,
      file: null,
      settings: DEFAULT_SETTINGS,
    });
    expect(csv).toContain('# Fluxbot Data Export');
    expect(csv).toContain('device_id,site_id,cycle_number,phase,sample_index');
    expect(csv).toContain('baseline');
    expect(csv).toContain('burst');
    const lines = csv.split('\n').filter(l => l.length > 0);
    const dataLines = lines.filter(l => !l.startsWith('#') && !l.startsWith('device_id'));
    expect(dataLines.length).toBe(2);
  });
});

describe('csvField (RFC 4180)', () => {
  it('leaves plain values alone', () => {
    expect(csvField('FLUX-042', ',')).toBe('FLUX-042');
  });
  it('quotes values containing the delimiter, quotes or line breaks', () => {
    expect(csvField('A,B', ',')).toBe('"A,B"');
    expect(csvField('say "hi"', ',')).toBe('"say ""hi"""');
    expect(csvField('a\nb', ',')).toBe('"a\nb"');
    expect(csvField('a\tb', '\t')).toBe('"a\tb"');
  });
  it('is applied to device and site IDs in sample rows', () => {
    const row = formatSampleRow({
      deviceId: 'FLUX,1',
      siteId: 'S"1',
      cycleNumber: 1,
      phase: 'burst',
      sampleIndex: 0,
      sample: makeSample(),
      statusFlags: 0,
      extFlags: 0,
      settings: {...DEFAULT_SETTINGS, csvDelimiter: ',', timestampFormat: 'unix'} as AppSettings,
    });
    expect(row.startsWith('"FLUX,1","S""1",1,burst,')).toBe(true);
  });
});

describe('buildMultiCycleCsv metadata', () => {
  const base = (over: Partial<CycleCsvInput>): CycleCsvInput => ({
    deviceId: 'FLUX-1',
    siteId: 'SITE-A',
    firmware: '0.19.0',
    cycleNumber: 1,
    statusFlags: 0,
    extFlags: 0,
    baselineSamples: [],
    burstSamples: [makeSample()],
    chamberVolumeMl: 5000,
    chamberAreaCm2: 314,
    file: null,
    settings: {...DEFAULT_SETTINGS, csvDelimiter: ','} as AppSettings,
    ...over,
  });

  it('keeps the single header when all cycles share device and geometry', () => {
    const csv = buildMultiCycleCsv([base({cycleNumber: 1}), base({cycleNumber: 2})]);
    expect(csv).toContain('# Device: FLUX-1');
    expect(csv).toContain('# Cycles: 1-2');
  });

  it('lists each device with its own geometry for mixed selections', () => {
    const csv = buildMultiCycleCsv([
      base({cycleNumber: 1}),
      base({deviceId: 'FLUX-2', siteId: 'SITE-B', cycleNumber: 7, chamberVolumeMl: 4000}),
    ]);
    expect(csv).not.toContain('# Device: FLUX-1');
    expect(csv).toContain(
      '# Device FLUX-1: site SITE-A, firmware 0.19.0, cycles 1, chamber volume (mL) 5000, chamber area (cm²) 314',
    );
    expect(csv).toContain(
      '# Device FLUX-2: site SITE-B, firmware 0.19.0, cycles 7, chamber volume (mL) 4000, chamber area (cm²) 314',
    );
  });
});

describe('cycleLabels', () => {
  it('uses the IDs stored with the cycle, not the device\'s current IDs', () => {
    expect(cycleLabels({deviceId: 'PLOT-A', siteId: 'North'}, {device_id: 'PLOT-B', site_id: 'South'}))
      .toEqual({deviceId: 'PLOT-A', siteId: 'North'});
  });

  it('falls back to the device only for a cycle stored without IDs', () => {
    expect(cycleLabels({deviceId: '', siteId: ''}, {device_id: 'PLOT-B', site_id: 'South'}))
      .toEqual({deviceId: 'PLOT-B', siteId: 'South'});
    expect(cycleLabels(null, null)).toEqual({deviceId: '?', siteId: ''});
  });
});

describe('CO2 calibrations in the export', () => {
  const rec: CalibrationRecord = {
    kind: 1, result: 2, flags: 0x0f,
    timestamp: 1796220300, rtcValid: true,
    co2BeforePpm: 412, co2AfterPpm: 401, pressureHpa: 1012.3, temperatureC: 21.4,
    firmwareVersion: '0.19.0',
  };
  const input: CycleCsvInput = {
    deviceId: 'FLUX-1', siteId: 'SITE-A', firmware: '0.19.0', cycleNumber: 3,
    statusFlags: 0, extFlags: 0, baselineSamples: [], burstSamples: [makeSample()],
    chamberVolumeMl: 5000, chamberAreaCm2: 314, file: null,
    settings: {...DEFAULT_SETTINGS, csvDelimiter: ','} as AppSettings,
  };

  it('says none are recorded when the app holds none', () => {
    expect(buildCalibrationLines([])).toBe('# CO2 calibration: none recorded by the app\n');
    expect(buildCycleCsv(input)).toContain('# CO2 calibration: none recorded by the app\n');
  });

  it('adds one comment line per calibration before the column header', () => {
    const csv = buildCycleCsv(input, [{deviceId: 'FLUX-1', record: rec}]);
    const line = `# CO2 calibration, device FLUX-1: ${calibrationCsvText(rec)}`;
    expect(csv).toContain(line + '\n');
    expect(csv.indexOf(line)).toBeLessThan(csv.indexOf('device_id,site_id'));
  });

  it('lists calibrations of every device in a multi-device export', () => {
    const csv = buildMultiCycleCsv(
      [input, {...input, deviceId: 'FLUX-2', cycleNumber: 9}],
      [
        {deviceId: 'FLUX-1', record: rec},
        {deviceId: 'FLUX-2', record: {...rec, result: 3}},
      ],
    );
    expect(csv).toContain('# CO2 calibration, device FLUX-1: ');
    expect(csv).toContain('# CO2 calibration, device FLUX-2: ');
    expect(csv).toContain('fresh-air calibration failed');
    // Comment lines never break into data rows.
    const dataLines = csv.split('\n').filter(l => l && !l.startsWith('#') && !l.startsWith('device_id'));
    expect(dataLines).toHaveLength(2);
  });

  it('keeps a line break in a device ID inside the comment', () => {
    const csv = buildCalibrationLines([{deviceId: 'A\nB', record: rec}]);
    expect(csv.split('\n').filter(Boolean)).toHaveLength(1);
  });
});

describe('data-file identity columns', () => {
  const settings = {...DEFAULT_SETTINGS, csvDelimiter: ',', timestampFormat: 'unix'} as AppSettings;
  const file = {
    fileWriter: 'E2:BC:00:11:22:33',
    fileCreated: 1796000000,
    fileCreatedRtcSet: false,
    fileDeviceIdHash: 0x1a2b,
    settingsHash: null,
    settingsSince: null,
    settingsSinceRtcSet: null,
    geometrySource: null,
  };
  const input: CycleCsvInput = {
    deviceId: 'FLUX-1', siteId: 'SITE-A', firmware: '0.21.0', cycleNumber: 3,
    statusFlags: 0, extFlags: 0, baselineSamples: [], burstSamples: [makeSample()],
    chamberVolumeMl: 5000, chamberAreaCm2: 314, file, settings,
  };

  it('appends the identity headers after ext_flags', () => {
    expect(buildCycleCsv(input)).toContain(
      'status_flags,ext_flags,file_writer,file_created_unix,file_created_rtc_set,file_device_id_hash,settings_hash,settings_since_unix,settings_since_rtc_set,geometry_source\n',
    );
  });

  it('writes present fields and leaves absent ones empty, never 0', () => {
    const lines = buildCycleCsv(input).trim().split('\n');
    const cells = lines[lines.length - 1].split(',');
    expect(cells.slice(-8)).toEqual([
      'E2:BC:00:11:22:33', '1796000000', 'false', '0x00001a2b', '', '', '', '',
    ]);
  });

  it('writes the settings fields when the unit reported them', () => {
    const full = {...file, settingsHash: 0xdeadbeef, settingsSince: 1796000500, settingsSinceRtcSet: true, geometrySource: 2};
    const lines = buildCycleCsv({...input, file: full}).trim().split('\n');
    expect(lines[lines.length - 1].split(',').slice(-4)).toEqual(['0xdeadbeef', '1796000500', 'true', '2']);
  });

  it('leaves every identity cell empty when the cycle row is missing', () => {
    const lines = buildCycleCsv({...input, file: null}).trim().split('\n');
    expect(lines[lines.length - 1].split(',').slice(-8)).toEqual(['', '', '', '', '', '', '', '']);
  });
});
