// src/navigation/__tests__/linking.test.ts
import {getStateFromPath} from '@react-navigation/native';
import {linking} from '../linking';

const MAC = 'AA:BB:CC:DD:EE:FF';

function leaf(path: string) {
  const state = getStateFromPath(path, linking.config as any);
  const route = state?.routes[state.routes.length - 1];
  return {name: route?.name, params: route?.params as any};
}

describe('deep links', () => {
  it('has the fluxbot:// prefix only', () => {
    expect(linking.prefixes).toEqual(['fluxbot://']);
  });

  it('mac with colons survives', () => {
    expect(leaf(`device/${MAC}`)).toEqual({name: 'DeviceDetail', params: {mac: MAC}});
  });

  it.each([
    ['scan', 'Scan'],
    ['settings', 'Settings'],
    [`tools/${MAC}`, 'DeviceTools'],
    [`config/${MAC}`, 'Config'],
    [`servo/${MAC}`, 'ServoCalibration'],
    [`sync-time/${MAC}`, 'SyncTime'],
    [`raw-status/${MAC}`, 'RawStatus'],
    [`co2-cal/${MAC}`, 'CO2Calibration'],
    [`download/${MAC}`, 'DataDownload'],
    [`test-cycle/${MAC}`, 'TestCycle'],
  ])('%s -> %s', (path, name) => {
    expect(leaf(path).name).toBe(name);
  });

  it('cycle number parses to a number', () => {
    expect(leaf(`cycle/${MAC}/42`)).toEqual({
      name: 'CycleChart',
      params: {mac: MAC, cycleNumber: 42},
    });
  });

  it('browse mac and view are optional', () => {
    expect(leaf('browse').name).toBe('DataBrowser');
    expect(leaf(`browse/${MAC}?view=trend`).params).toEqual({mac: MAC, view: 'trend'});
  });

  it('dev gatt carries query params', () => {
    expect(leaf(`dev/gatt/${MAC}?action=write&char=0028&hex=2C01`)).toEqual({
      name: 'DevGatt',
      params: {mac: MAC, action: 'write', char: '0028', hex: '2C01'},
    });
  });
});
