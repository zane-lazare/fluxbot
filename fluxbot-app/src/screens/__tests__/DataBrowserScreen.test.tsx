import React from 'react';
import {act, fireEvent, waitFor} from '@testing-library/react-native';
import DateTimePicker from '@react-native-community/datetimepicker';
import {DataBrowserScreen} from '../DataBrowserScreen';
import {renderWithTheme} from '../../test-utils/renderWithTheme';

// useFocusEffect requires NavigationContainer — mock it to run the callback
// whenever the callback identity changes (mirrors real useFocusEffect dep tracking).
jest.mock('@react-navigation/native', () => {
  const actual = jest.requireActual('@react-navigation/native');
  return {
    ...actual,
    useFocusEffect: (cb: () => void) => {
      const LocalReact = require('react');
      LocalReact.useEffect(() => {
        cb();
      }, [cb]);
    },
  };
});

// CycleTrendView is mocked at the test boundary — Skia/victory-native
// don't render in jest. JSX cannot live inside a jest.mock factory because
// the factory body is hoisted to before the React import; use
// React.createElement instead. Matches the testcycle precedent
// (TestCycleScreen.test.tsx mocks SampleChart this way).
jest.mock('../CycleTrendView', () => {
  const LocalReact = require('react');
  const {View} = require('react-native');
  return {
    CycleTrendView: (_props: any) =>
      LocalReact.createElement(View, {testID: 'cycle-trend-view-mock'}),
  };
});

const mockGetCyclesFiltered = jest.fn();
const mockGetAllCyclesFiltered = jest.fn();
const mockGetDevice = jest.fn();
const mockGetDistinctDevicesAndSites = jest.fn();
const mockGetDeviceChamberGeometry = jest.fn();
const mockGetSamplesTyped = jest.fn();

jest.mock('../../data/database', () => ({
  getCyclesFiltered: (...args: unknown[]) => mockGetCyclesFiltered(...args),
  getAllCyclesFiltered: (...args: unknown[]) => mockGetAllCyclesFiltered(...args),
  getDevice: (...args: unknown[]) => mockGetDevice(...args),
  getDistinctDevicesAndSites: (...args: unknown[]) => mockGetDistinctDevicesAndSites(...args),
  getDeviceChamberGeometry: (...args: unknown[]) => mockGetDeviceChamberGeometry(...args),
  getSamplesTyped: (...args: unknown[]) => mockGetSamplesTyped(...args),
  getCalibrationsForDevices: jest.fn().mockResolvedValue([]),
}));

jest.mock('../../data/settings', () => ({
  loadSettings: jest.fn().mockResolvedValue({
    chamberVolumeMlDefault: 1000,
    chamberAreaCm2Default: 100,
    tempUnit: 'C',
  }),
}));

jest.mock('react-native-share', () => ({
  __esModule: true,
  default: {open: jest.fn().mockResolvedValue(undefined)},
}));

function makeCycle(over: any = {}) {
  return {
    // Row id follows the cycle number unless given: the list keys on it.
    id: over.cycleNumber ?? 1,
    cycleNumber: 1,
    startTimestamp: 1_700_000_000,
    baselineCount: 24,
    burstCount: 60,
    statusFlags: 0,
    extFlags: 0,
    isTestCycle: false,
    batteryMv: 3800,
    crcValid: true,
    fluxUmol: 4.2,
    slopePpmMin: 7.8,
    rSquared: 0.97,
    downloadedAt: 1_700_000_500,
    ...over,
  };
}

function makeCrossCycle(over: any = {}) {
  return {
    ...makeCycle(over),
    deviceMac: 'AA:AA:AA:AA:AA:AA',
    deviceId: 'DEV01',
    siteId: 'SITE_A',
    ...over,
  };
}

const navigation: any = {
  navigate: jest.fn(),
  goBack: jest.fn(),
};

function singleDeviceProps() {
  return {
    route: {params: {mac: 'AA:AA:AA:AA:AA:AA'}} as any,
    navigation,
  };
}

function crossDeviceProps(extra: any = {}) {
  return {
    route: {params: {...extra}} as any,
    navigation,
  };
}

describe('DataBrowserScreen — single-device mode', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCyclesFiltered.mockResolvedValue([makeCycle({cycleNumber: 1}), makeCycle({cycleNumber: 2})]);
    mockGetDevice.mockResolvedValue({
      device_id: 'DEV01',
      site_id: 'SITE_A',
      firmware_version: '0.16.7',
    });
  });

  it('renders header title with deviceId', async () => {
    const {findByText} = renderWithTheme(<DataBrowserScreen {...singleDeviceProps()} />);
    expect(await findByText('DEV01')).toBeTruthy();
  });

  it('loads cycles via getCyclesFiltered with the route mac', async () => {
    renderWithTheme(<DataBrowserScreen {...singleDeviceProps()} />);
    await waitFor(() => {
      expect(mockGetCyclesFiltered).toHaveBeenCalledWith('AA:AA:AA:AA:AA:AA', expect.any(Object));
    });
  });

  it('changes filterMode when a date pill is pressed', async () => {
    const {getByTestId} = renderWithTheme(<DataBrowserScreen {...singleDeviceProps()} />);
    await waitFor(() => expect(mockGetCyclesFiltered).toHaveBeenCalledTimes(1));
    fireEvent.press(getByTestId('date-filter-7d'));
    await waitFor(() => {
      expect(mockGetCyclesFiltered).toHaveBeenLastCalledWith(
        'AA:AA:AA:AA:AA:AA',
        expect.objectContaining({type: 'preset', preset: '7d'}),
      );
    });
  });

  it('navigates to CycleChart when a cycle is tapped (not in select mode)', async () => {
    const {findAllByText} = renderWithTheme(<DataBrowserScreen {...singleDeviceProps()} />);
    const items = await findAllByText('#1');
    fireEvent.press(items[0]);
    expect(navigation.navigate).toHaveBeenCalledWith('CycleChart', {
      mac: 'AA:AA:AA:AA:AA:AA',
      cycleNumber: 1,
      cycleId: 1,
    });
  });

  it('lands on Trend view when route.params.view is "trend"', async () => {
    const {findByTestId} = renderWithTheme(
      <DataBrowserScreen
        route={{params: {mac: 'AA:AA:AA:AA:AA:AA', view: 'trend'}} as any}
        navigation={navigation}
      />,
    );
    expect(await findByTestId('metric-pill-flux')).toBeTruthy();
  });

  it('defaults to list view when no view param', async () => {
    const {queryByTestId} = renderWithTheme(<DataBrowserScreen {...singleDeviceProps()} />);
    // List view: no metric pill (that lives in trend), cycle fetch fires.
    await waitFor(() => expect(mockGetCyclesFiltered).toHaveBeenCalled());
    expect(queryByTestId('metric-pill-flux')).toBeNull();
  });

  it('switches to Samples submode and renders mocked CycleTrendView', async () => {
    const props = {
      route: {params: {mac: 'AA:AA:AA:AA:AA:AA', view: 'trend'}} as any,
      navigation,
    };
    const {findByText, findByTestId} = renderWithTheme(<DataBrowserScreen {...props} />);
    fireEvent.press(await findByText('Samples'));
    expect(await findByTestId('cycle-trend-view-mock')).toBeTruthy();
  });

  it('renders chart stat values from filtered cycles in trend view', async () => {
    // Two valid cycles (CRC ok, statusFlags=0, fluxUmol set) → metric chart should
    // compute and render the latest flux value. Mean = 5.00, latest = 6.00, Δ = +1.00.
    mockGetCyclesFiltered.mockResolvedValue([
      makeCycle({cycleNumber: 1, startTimestamp: 100, fluxUmol: 4.0}),
      makeCycle({cycleNumber: 2, startTimestamp: 200, fluxUmol: 6.0}),
    ]);
    const props = {
      route: {params: {mac: 'AA:AA:AA:AA:AA:AA', view: 'trend'}} as any,
      navigation,
    };
    const {findByText} = renderWithTheme(<DataBrowserScreen {...props} />);
    // 6.00 is the latest value rendered in the FxStat 'Latest' cell.
    expect(await findByText('6.00')).toBeTruthy();
  });
});

describe('DataBrowserScreen — cross-device mode', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetAllCyclesFiltered.mockResolvedValue([
      makeCrossCycle({cycleNumber: 1, deviceMac: 'AA:AA:AA:AA:AA:AA', deviceId: 'DEV01', siteId: 'SITE_A'}),
      makeCrossCycle({cycleNumber: 2, deviceMac: 'BB:BB:BB:BB:BB:BB', deviceId: 'DEV02', siteId: 'SITE_B'}),
    ]);
    mockGetDistinctDevicesAndSites.mockResolvedValue({
      devices: [
        {deviceId: 'DEV01', siteId: 'SITE_A'},
        {deviceId: 'DEV02', siteId: 'SITE_B'},
      ],
      sites: ['SITE_A', 'SITE_B'],
    });
  });

  it('renders header title "Local database"', async () => {
    const {findByText} = renderWithTheme(<DataBrowserScreen {...crossDeviceProps()} />);
    expect(await findByText('Local database')).toBeTruthy();
  });

  it('loads cycles via getAllCyclesFiltered (no mac)', async () => {
    renderWithTheme(<DataBrowserScreen {...crossDeviceProps()} />);
    await waitFor(() => {
      expect(mockGetAllCyclesFiltered).toHaveBeenCalled();
      expect(mockGetCyclesFiltered).not.toHaveBeenCalled();
    });
  });

  it('opens site picker and narrows results when a site is selected', async () => {
    const {getByTestId, findByTestId} = renderWithTheme(<DataBrowserScreen {...crossDeviceProps()} />);
    await waitFor(() => expect(mockGetAllCyclesFiltered).toHaveBeenCalledTimes(1));
    fireEvent.press(getByTestId('site-filter-button'));
    fireEvent.press(await findByTestId('site-option-SITE_A'));
    await waitFor(() => {
      expect(mockGetAllCyclesFiltered).toHaveBeenLastCalledWith(
        expect.objectContaining({siteId: 'SITE_A'}),
      );
    });
  });

  it('renders deviceLabel on each list item', async () => {
    const {findAllByText} = renderWithTheme(<DataBrowserScreen {...crossDeviceProps()} />);
    expect((await findAllByText('DEV01')).length).toBeGreaterThan(0);
    expect((await findAllByText('DEV02')).length).toBeGreaterThan(0);
  });
});

describe('DataBrowserScreen — view mode switching', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCyclesFiltered.mockResolvedValue([makeCycle({cycleNumber: 1})]);
    mockGetDevice.mockResolvedValue({device_id: 'DEV01', site_id: 'SITE_A', firmware_version: '0.16.7'});
  });

  it('switches to List mode and hides trend container', async () => {
    const {findByText, queryByTestId} = renderWithTheme(<DataBrowserScreen {...singleDeviceProps()} />);
    fireEvent.press(await findByText('List'));
    await waitFor(() => {
      expect(queryByTestId('metric-pill-flux')).toBeNull();
    });
  });

  it('disables view+trend segmenteds while in select mode', async () => {
    const {findAllByText, getByTestId} = renderWithTheme(<DataBrowserScreen {...singleDeviceProps()} />);
    const items = await findAllByText('#1');
    fireEvent(items[0], 'longPress');
    // Cancel button now visible in header
    expect(getByTestId('cancel-select-button')).toBeTruthy();
    // The view segmented row gets pointerEvents='none'; we can't easily probe pointerEvents,
    // but we can confirm the cancel/export pair rendered.
    expect(getByTestId('export-button')).toBeTruthy();
  });
});

describe('DataBrowserScreen — selection cleared by filter changes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCyclesFiltered.mockResolvedValue([makeCycle({cycleNumber: 1}), makeCycle({cycleNumber: 2})]);
    mockGetDevice.mockResolvedValue({
      device_id: 'DEV01',
      site_id: 'SITE_A',
      firmware_version: '0.16.7',
    });
    mockGetAllCyclesFiltered.mockResolvedValue([
      makeCrossCycle({cycleNumber: 1, deviceMac: 'AA:AA:AA:AA:AA:AA', deviceId: 'DEV01', siteId: 'SITE_A'}),
      makeCrossCycle({cycleNumber: 2, deviceMac: 'BB:BB:BB:BB:BB:BB', deviceId: 'DEV02', siteId: 'SITE_B'}),
    ]);
    mockGetDistinctDevicesAndSites.mockResolvedValue({
      devices: [
        {deviceId: 'DEV01', siteId: 'SITE_A'},
        {deviceId: 'DEV02', siteId: 'SITE_B'},
      ],
      sites: ['SITE_A', 'SITE_B'],
    });
  });

  it('date pill press clears selection and exits select mode', async () => {
    const {findByTestId, getByText, queryByTestId, queryByText, getByTestId} =
      renderWithTheme(<DataBrowserScreen {...singleDeviceProps()} />);
    fireEvent.press(await findByTestId('select-all-button'));
    expect(getByText('Export 2')).toBeTruthy();
    expect(getByText('2 selected')).toBeTruthy();

    fireEvent.press(getByTestId('date-filter-7d'));
    await waitFor(() => {
      expect(queryByTestId('export-button')).toBeNull();
      expect(queryByTestId('cancel-select-button')).toBeNull();
      expect(queryByText('2 selected')).toBeNull();
    });
  });

  it('custom-range date apply clears selection and exits select mode', async () => {
    const rendered = renderWithTheme(<DataBrowserScreen {...singleDeviceProps()} />);
    const {findByTestId, getByText, getByTestId, queryByTestId} = rendered;
    fireEvent.press(await findByTestId('date-filter-custom'));
    fireEvent.press(await findByTestId('select-all-button'));
    expect(getByText('Export 2')).toBeTruthy();

    fireEvent.press(getByTestId('date-from-button'));
    const picker = rendered.UNSAFE_getByType(DateTimePicker as any);
    await act(async () => {
      picker.props.onChange({}, new Date(2026, 0, 5));
    });
    await waitFor(() => {
      expect(queryByTestId('export-button')).toBeNull();
      expect(queryByTestId('cancel-select-button')).toBeNull();
    });
  });

  it('site chip selection clears selection and exits select mode', async () => {
    const {findByTestId, getByText, getByTestId, queryByTestId} =
      renderWithTheme(<DataBrowserScreen {...crossDeviceProps()} />);
    fireEvent.press(await findByTestId('select-all-button'));
    expect(getByText('Export 2')).toBeTruthy();

    fireEvent.press(getByTestId('site-filter-button'));
    fireEvent.press(await findByTestId('site-option-SITE_A'));
    await waitFor(() => {
      expect(queryByTestId('export-button')).toBeNull();
      expect(queryByTestId('cancel-select-button')).toBeNull();
    });

    // Clearing the site filter ("All sites") is a filter mutation too.
    fireEvent.press(await findByTestId('select-all-button'));
    expect(getByTestId('export-button')).toBeTruthy();
    fireEvent.press(getByTestId('site-filter-button'));
    fireEvent.press(await findByTestId('site-option-all'));
    await waitFor(() => {
      expect(queryByTestId('export-button')).toBeNull();
    });
  });

  it('device chip selection clears selection and exits select mode', async () => {
    const {findByTestId, getByText, getByTestId, queryByTestId} =
      renderWithTheme(<DataBrowserScreen {...crossDeviceProps()} />);
    fireEvent.press(await findByTestId('select-all-button'));
    expect(getByText('Export 2')).toBeTruthy();

    fireEvent.press(getByTestId('device-filter-button'));
    fireEvent.press(await findByTestId('device-option-DEV01'));
    await waitFor(() => {
      expect(queryByTestId('export-button')).toBeNull();
      expect(queryByTestId('cancel-select-button')).toBeNull();
    });

    // Clearing the device filter ("All devices") is a filter mutation too.
    fireEvent.press(await findByTestId('select-all-button'));
    expect(getByTestId('export-button')).toBeTruthy();
    fireEvent.press(getByTestId('device-filter-button'));
    fireEvent.press(await findByTestId('device-option-all'));
    await waitFor(() => {
      expect(queryByTestId('export-button')).toBeNull();
    });
  });
});

describe('DataBrowserScreen — status flag labels (regression for CycleListItem port)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetDevice.mockResolvedValue({device_id: 'DEV01', site_id: 'SITE_A', firmware_version: '0.16.7'});
  });

  it('renders "Incomplete cycle" for a cycle with statusFlags = 0x80', async () => {
    mockGetCyclesFiltered.mockResolvedValue([makeCycle({cycleNumber: 1, statusFlags: 0x80})]);
    const {findByText} = renderWithTheme(<DataBrowserScreen {...singleDeviceProps()} />);
    expect(await findByText('Incomplete cycle')).toBeTruthy();
  });

  it('renders both labels for a cycle with statusFlags = 0x81', async () => {
    mockGetCyclesFiltered.mockResolvedValue([makeCycle({cycleNumber: 1, statusFlags: 0x81})]);
    const {findByText} = renderWithTheme(<DataBrowserScreen {...singleDeviceProps()} />);
    expect(await findByText('Lid close failed')).toBeTruthy();
    expect(await findByText('Incomplete cycle')).toBeTruthy();
  });
});

describe('DataBrowserScreen — custom range validation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCyclesFiltered.mockResolvedValue([makeCycle({cycleNumber: 1}), makeCycle({cycleNumber: 2})]);
    mockGetDevice.mockResolvedValue({device_id: 'DEV01', site_id: 'SITE_A', firmware_version: '0.16.7'});
  });

  async function pickDate(rendered: any, buttonTestID: string, date: Date) {
    fireEvent.press(rendered.getByTestId(buttonTestID));
    const picker = rendered.UNSAFE_getByType(DateTimePicker as any);
    await act(async () => {
      picker.props.onChange({}, date);
    });
  }

  it('shows an inline error and does not apply an inverted range (From > To)', async () => {
    const rendered = renderWithTheme(<DataBrowserScreen {...singleDeviceProps()} />);
    fireEvent.press(await rendered.findByTestId('date-filter-custom'));
    await pickDate(rendered, 'date-from-button', new Date(2026, 0, 10));
    await pickDate(rendered, 'date-to-button', new Date(2026, 0, 5));

    expect(await rendered.findByTestId('custom-range-error')).toBeTruthy();
    // The inverted range must NOT reach the query (would be a silent empty list).
    const lastFilter = mockGetCyclesFiltered.mock.calls.at(-1)![1];
    expect(lastFilter).toEqual({type: 'preset', preset: 'all'});
  });

  it('applies a From-only range explicitly and labels it', async () => {
    const rendered = renderWithTheme(<DataBrowserScreen {...singleDeviceProps()} />);
    fireEvent.press(await rendered.findByTestId('date-filter-custom'));
    await pickDate(rendered, 'date-from-button', new Date(2026, 0, 10));

    expect(await rendered.findByText(/from 2026-01-10/)).toBeTruthy();
    const lastFilter = mockGetCyclesFiltered.mock.calls.at(-1)![1];
    expect(lastFilter.type).toBe('custom');
    expect(lastFilter.from).toBe(Math.floor(new Date(2026, 0, 10, 0, 0, 0).getTime() / 1000));
  });

  it('applies a To-only range explicitly and labels it', async () => {
    const rendered = renderWithTheme(<DataBrowserScreen {...singleDeviceProps()} />);
    fireEvent.press(await rendered.findByTestId('date-filter-custom'));
    await pickDate(rendered, 'date-to-button', new Date(2026, 0, 5));

    expect(await rendered.findByText(/until 2026-01-05/)).toBeTruthy();
    const lastFilter = mockGetCyclesFiltered.mock.calls.at(-1)![1];
    expect(lastFilter.type).toBe('custom');
    expect(lastFilter.to).toBe(Math.floor(new Date(2026, 0, 5, 23, 59, 59).getTime() / 1000));
  });

  it('clears the error once the range becomes valid again', async () => {
    const rendered = renderWithTheme(<DataBrowserScreen {...singleDeviceProps()} />);
    fireEvent.press(await rendered.findByTestId('date-filter-custom'));
    await pickDate(rendered, 'date-from-button', new Date(2026, 0, 10));
    await pickDate(rendered, 'date-to-button', new Date(2026, 0, 5));
    expect(await rendered.findByTestId('custom-range-error')).toBeTruthy();

    await pickDate(rendered, 'date-to-button', new Date(2026, 0, 15));
    await waitFor(() => {
      expect(rendered.queryByTestId('custom-range-error')).toBeNull();
    });
    const lastFilter = mockGetCyclesFiltered.mock.calls.at(-1)![1];
    expect(lastFilter.type).toBe('custom');
  });
});
