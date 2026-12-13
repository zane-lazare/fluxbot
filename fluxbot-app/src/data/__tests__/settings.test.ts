import {loadSettings, saveSetting, resetSettings, setSettingsDriver} from '../settings';
import {DEFAULT_SETTINGS} from '../../models/types';

let mockStore: Record<string, string> = {};

const mockQuery = jest.fn(async (sql: string, _params?: any[]) => {
  if (sql.includes('SELECT')) {
    return Object.entries(mockStore).map(([key, value]) => ({key, value}));
  }
  return [];
});

const mockExec = jest.fn(async (sql: string, params?: any[]) => {
  if (sql.includes('INSERT OR REPLACE') && params) {
    mockStore[params[0]] = params[1];
  }
  if (sql.includes('DELETE FROM settings')) {
    mockStore = {};
  }
});

describe('settings', () => {
  beforeEach(() => {
    mockStore = {};
    jest.clearAllMocks();
    setSettingsDriver(mockExec, mockQuery);
  });

  it('returns defaults when no stored settings', async () => {
    const settings = await loadSettings();
    expect(settings).toEqual(DEFAULT_SETTINGS);
  });

  it('a new install defaults to the 103.6 mm × 125 mm chamber', async () => {
    const settings = await loadSettings();
    expect(settings).toMatchObject({
      chamberDiameterMm: 103.6,
      chamberHeightMm: 125,
      chamberAreaCm2Default: 84.3,
      chamberVolumeMlDefault: 1053.71,
    });
  });

  it('keeps a chamber the user saved over the default', async () => {
    mockStore = {
      chamberDiameterMm: '200',
      chamberHeightMm: '150',
      chamberAreaCm2Default: '314.16',
      chamberVolumeMlDefault: '4712.39',
    };
    const settings = await loadSettings();
    expect(settings).toMatchObject({
      chamberDiameterMm: 200,
      chamberHeightMm: 150,
      chamberAreaCm2Default: 314.16,
      chamberVolumeMlDefault: 4712.39,
    });
  });

  it('merges stored settings with defaults', async () => {
    mockStore = {tempUnit: '"F"'};
    const settings = await loadSettings();
    expect(settings.tempUnit).toBe('F');
    expect(settings.clockDriftThresholdSec).toBe(30);
  });

  it('saves a single setting', async () => {
    await saveSetting('tempUnit', 'F');
    expect(mockStore.tempUnit).toBe('"F"');
  });

  it('resets all settings', async () => {
    mockStore = {tempUnit: '"F"', csvDelimiter: '"\\t"'};
    await resetSettings();
    expect(Object.keys(mockStore).length).toBe(0);
  });
});
