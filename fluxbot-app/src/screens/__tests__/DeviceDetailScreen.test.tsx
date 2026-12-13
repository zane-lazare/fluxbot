import React from 'react';
import type {ReactTestInstance} from 'react-test-renderer';
import {fireEvent, waitFor, act} from '@testing-library/react-native';
import {Alert, StyleSheet} from 'react-native';
import {renderWithTheme as render} from '../../test-utils/renderWithTheme';
import {lightTheme} from '../../theme/themes';
import {DeviceDetailScreen} from '../DeviceDetailScreen';
import {DataTransferManager} from '../../ble/DataTransferManager';
import {holdSession} from '../../ble/SessionLifecycle';

// useFocusEffect requires NavigationContainer — mock it to run the callback
// on mount, and again on each mockRefocus() (the screen coming back to front).
const mockFocusCallbacks = new Set<() => void>();
function mockRefocus() {
  mockFocusCallbacks.forEach(fire => fire());
}
jest.mock('@react-navigation/native', () => {
  const actual = jest.requireActual('@react-navigation/native');
  return {
    ...actual,
    useFocusEffect: (cb: () => void) => {
      const LocalReact = require('react');
      const cbRef = LocalReact.useRef(cb);
      cbRef.current = cb;
      LocalReact.useEffect(() => {
        const fire = () => cbRef.current();
        mockFocusCallbacks.add(fire);
        const cleanup = cbRef.current();
        return () => {
          mockFocusCallbacks.delete(fire);
          if (typeof cleanup === 'function') cleanup();
        };
      }, []);
    },
  };
});

const mockConnect = jest.fn();
const mockDisconnect = jest.fn();
const mockReadLive = jest.fn();
const mockSyncTime = jest.fn();
const mockReadLastCycleStatus = jest.fn().mockResolvedValue({status: 0, ext: 0});
const mockOnReconnectState = jest.fn().mockReturnValue({remove: jest.fn()});
const mockOnLiveReadings = jest.fn();
const mockOffLiveReadings = jest.fn();
const mockGetLatestLiveReadings = jest.fn().mockReturnValue(null);
const mockGetLatestLiveReadingsUpdatedAt = jest.fn().mockReturnValue(null);

const mockBleInstance = {
  connect: mockConnect,
  disconnect: mockDisconnect,
  readLive: mockReadLive,
  syncTime: mockSyncTime,
  readLastCycleStatus: mockReadLastCycleStatus,
  readCycleCount: jest.fn().mockResolvedValue(100),
  readLastCollected: jest.fn().mockResolvedValue(50),
  readDeviceTime: jest.fn().mockResolvedValue(0),
  onReconnectState: mockOnReconnectState,
  acquireLiveStream: jest.fn(() => jest.fn()),
  // Session-scoped live readings emitter (replaced per-screen startPolling).
  onLiveReadings: mockOnLiveReadings,
  offLiveReadings: mockOffLiveReadings,
  getLatestLiveReadings: mockGetLatestLiveReadings,
  getLatestLiveReadingsUpdatedAt: mockGetLatestLiveReadingsUpdatedAt,
  lastDisconnectClassification: 'unexpected',
  lastConnectFailedAuth: false,
  connectedMac: null as string | null,
  getCachedDevice: jest.fn().mockReturnValue(null),
};

jest.mock('../../ble/instance', () => ({
  getBLE: () => mockBleInstance,
}));

const mockInsertCalibration = jest.fn().mockResolvedValue(true);
jest.mock('../../data/database', () => ({
  upsertDevice: jest.fn().mockResolvedValue(undefined),
  insertCalibration: (...a: unknown[]) => mockInsertCalibration(...a),
}));

const mockGetOpenDeployment = jest.fn().mockResolvedValue(null);
jest.mock('../../data/deployments', () => ({
  getOpenDeployment: (...a: unknown[]) => mockGetOpenDeployment(...a),
}));

jest.mock('../../data/settings', () => ({
  loadSettings: jest.fn().mockResolvedValue({
    tempUnit: 'C',
    pressureUnit: 'hPa',
    liveReadingIntervalSec: 5,
    clockDriftThresholdSec: 30,
    chamberVolumeMlDefault: 0,
    chamberAreaCm2Default: 0,
    chamberDiameterMm: 0,
    chamberHeightMm: 0,
    timestampFormat: 'iso',
    csvDelimiter: ',',
  }),
}));

const mockNavigation = {
  navigate: jest.fn(),
  goBack: jest.fn(),
} as any;

const mockRoute = {
  key: 'detail',
  name: 'DeviceDetail' as const,
  params: {mac: 'AA:BB:CC:DD:EE:FF'},
};

const mockDevice = {
  mac: 'AA:BB:CC:DD:EE:FF',
  deviceId: 'FLUX-001',
  siteId: 'SITE-A',
  firmwareVersion: '0.11.0',
  cycleCount: 42,
  pendingCycles: 5,
  batteryMv: 11400,
  clockDrift: 10,
  wakeIntervalMin: 30,
  statusFlags: 0,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockReadLastCycleStatus.mockResolvedValue({status: 0, ext: 0});
  mockReadLive.mockResolvedValue(null);
  mockDisconnect.mockResolvedValue(undefined);
  mockSyncTime.mockResolvedValue({deviceTimeBefore: 0, phoneTime: 0});
  // Reset mock BLE instance
  const bleInstance = require('../../ble/instance').getBLE();
  bleInstance.lastDisconnectClassification = 'unexpected';
  bleInstance.lastConnectFailedAuth = false;
  bleInstance.connectedMac = null;
  bleInstance.getCachedDevice.mockReturnValue(null);
});

describe('DeviceDetailScreen', () => {
  it('renders connect button in pre-connect state', () => {
    const {getByTestId} = render(
      <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
    );
    expect(getByTestId('connect-button')).toBeTruthy();
  });

  it('renders MAC address', () => {
    const {getByText} = render(
      <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
    );
    expect(getByText('AA:BB:CC:DD:EE:FF')).toBeTruthy();
  });

  it('renders pre-connect chrome with MAC and Connect button', () => {
    const {getByText, getByTestId} = render(
      <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
    );
    expect(getByText('AA:BB:CC:DD:EE:FF')).toBeTruthy();
    expect(getByTestId('connect-button')).toBeTruthy();
  });

  it('centres the Connect button under the MAC', () => {
    const {getByTestId} = render(
      <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
    );
    expect(StyleSheet.flatten(getByTestId('connect-button').props.style).alignSelf).toBe('center');
  });

  it('Device Tools button navigates to DeviceTools', async () => {
    mockConnect.mockResolvedValue(mockDevice);

    const {getByTestId} = render(
      <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
    );

    fireEvent.press(getByTestId('connect-button'));

    await waitFor(
      () => expect(getByTestId('device-tools-button')).toBeTruthy(),
      {timeout: 20000},
    );

    fireEvent.press(getByTestId('device-tools-button'));

    expect(mockNavigation.navigate).toHaveBeenCalledWith('DeviceTools', {
      mac: 'AA:BB:CC:DD:EE:FF',
    });
  }, 30000);

  it('download button navigates to DataDownload', async () => {
    mockConnect.mockResolvedValue(mockDevice);

    const {getByTestId} = render(
      <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
    );

    fireEvent.press(getByTestId('connect-button'));

    await waitFor(() => {
      expect(getByTestId('download-data-button')).toBeTruthy();
    });

    fireEvent.press(getByTestId('download-data-button'));

    expect(mockNavigation.navigate).toHaveBeenCalledWith(
      'DataDownload',
      {mac: 'AA:BB:CC:DD:EE:FF'},
    );
  });

  it('shows reconnecting overlay when reconnect state is active', async () => {
    mockConnect.mockResolvedValue(mockDevice);

    let reconnectCallback = (_state: {
      status: string;
      attempt: number;
      maxAttempts: number;
    }) => {
      throw new Error('reconnectCallback was not set by mockImplementation');
    };
    mockOnReconnectState.mockImplementation((cb: any) => {
      reconnectCallback = cb;
      return {remove: jest.fn()};
    });

    const {getByTestId, getByText} = render(
      <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
    );

    fireEvent.press(getByTestId('connect-button'));
    await waitFor(() => expect(getByTestId('device-tools-button')).toBeTruthy());

    // Simulate reconnect starting
    reconnectCallback({status: 'reconnecting', attempt: 1, maxAttempts: 3});

    await waitFor(() => {
      expect(getByText('Reconnecting... (attempt 1/3)')).toBeTruthy();
    });
  });

  it('alerts and navigates to Scan when onDisconnect classification is auth_failed', async () => {
    let capturedOnDisconnect: (() => void) | null = null;
    mockConnect.mockImplementation((_mac: string, onDisconnect: () => void) => {
      capturedOnDisconnect = onDisconnect;
      return Promise.resolve(mockDevice);
    });

    // Mock Alert.alert so we can capture the call and trigger the OK button
     
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(
      // @ts-expect-error - jest.spyOn/mockImplementation typing mismatch
      (_title: string, _msg: string, buttons: any[]) => {
        // Simulate the user tapping OK
        buttons?.[0]?.onPress?.();
      },
    );

    try {
      const {getByTestId} = render(
        <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
      );

      fireEvent.press(getByTestId('connect-button'));
      await waitFor(() => expect(capturedOnDisconnect).not.toBeNull(), {timeout: 10000});

      // Make the BLE mock return 'auth_failed' classification, then fire the disconnect callback
       
      const bleInstance = require('../../ble/instance').getBLE();
      bleInstance.lastDisconnectClassification = 'auth_failed';
      // @ts-expect-error - Optional chaining after waitFor check
      capturedOnDisconnect?.();

      expect(alertSpy).toHaveBeenCalledWith(
        'Pairing Failed',
        expect.stringContaining('passkey'),
        expect.any(Array),
      );
      expect(mockNavigation.navigate).toHaveBeenCalledWith('Scan');
    } finally {
      alertSpy.mockRestore();
      // Defensive reset: beforeEach also resets this, but mirroring the
      // cleanup locally keeps the test self-contained against future
      // changes to the beforeEach ordering.
       
      require('../../ble/instance').getBLE().lastDisconnectClassification = 'unexpected';
    }
  }, 30000);

  it('alerts and navigates to Scan when onDisconnect classification is unexpected', async () => {
    let capturedOnDisconnect: (() => void) | null = null;
    mockConnect.mockImplementation((_mac: string, onDisconnect: () => void) => {
      capturedOnDisconnect = onDisconnect;
      return Promise.resolve(mockDevice);
    });

    const bleInstance = require('../../ble/instance').getBLE();
    bleInstance.lastDisconnectClassification = 'unexpected';

     
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(
      // @ts-expect-error - jest.spyOn/mockImplementation typing mismatch
      (_title: string, _msg: string, buttons: any[]) => {
        buttons?.[0]?.onPress?.();
      },
    );

    try {
      const {getByTestId} = render(
        <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
      );

      fireEvent.press(getByTestId('connect-button'));
      await waitFor(() => expect(capturedOnDisconnect).not.toBeNull(), {timeout: 10000});

      // @ts-expect-error - Optional chaining after waitFor check
      capturedOnDisconnect?.();

      expect(alertSpy).toHaveBeenCalledWith(
        'Disconnected',
        expect.stringContaining('Connection to device was lost'),
        expect.any(Array),
      );
      expect(mockNavigation.navigate).toHaveBeenCalledWith('Scan');
    } finally {
      alertSpy.mockRestore();
      // Defensive reset (no-op here since 'unexpected' is the default, but
      // kept symmetric with the auth_failed test above).
       
      require('../../ble/instance').getBLE().lastDisconnectClassification = 'unexpected';
    }
  }, 30000);

  it('shows "Unit switched off" after a power-off, then goes to Scan', async () => {
    let capturedOnDisconnect: (() => void) | null = null;
    mockConnect.mockImplementation((_mac: string, onDisconnect: () => void) => {
      capturedOnDisconnect = onDisconnect;
      return Promise.resolve(mockDevice);
    });
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(
      // @ts-expect-error - jest.spyOn/mockImplementation typing mismatch
      (_title: string, _msg: string, buttons: any[]) => {
        buttons?.[0]?.onPress?.();
      },
    );

    try {
      const {getByTestId} = render(
        <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
      );
      fireEvent.press(getByTestId('connect-button'));
      await waitFor(() => expect(capturedOnDisconnect).not.toBeNull(), {timeout: 10000});

      require('../../ble/instance').getBLE().lastDisconnectClassification = 'powered_off';
      // @ts-expect-error - Optional chaining after waitFor check
      capturedOnDisconnect?.();

      expect(alertSpy).toHaveBeenCalledWith(
        'Unit switched off',
        expect.stringContaining('Swipe the magnet over the reed switch'),
        expect.any(Array),
      );
      expect(mockNavigation.navigate).toHaveBeenCalledWith('Scan');
    } finally {
      alertSpy.mockRestore();
      require('../../ble/instance').getBLE().lastDisconnectClassification = 'unexpected';
    }
  }, 30000);

  it('re-arms the disconnect alert after a successful reconnect', async () => {
    let capturedOnDisconnect: (() => void) | null = null;
    mockConnect.mockImplementation((_mac: string, onDisconnect: () => void) => {
      capturedOnDisconnect = onDisconnect;
      return Promise.resolve(mockDevice);
    });

    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(
      // @ts-expect-error - jest.spyOn/mockImplementation typing mismatch
      (_title: string, _msg: string, buttons: any[]) => {
        buttons?.[0]?.onPress?.();
      },
    );

    try {
      const {getByTestId} = render(
        <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
      );

      fireEvent.press(getByTestId('connect-button'));
      await waitFor(() => expect(getByTestId('disconnect-button')).toBeTruthy());

      // First unexpected disconnect alerts.
      // @ts-expect-error - Optional chaining after waitFor check
      capturedOnDisconnect?.();
      expect(alertSpy).toHaveBeenCalledTimes(1);

      // User reconnects from the pre-connect state.
      await waitFor(() => expect(getByTestId('connect-button')).toBeTruthy());
      fireEvent.press(getByTestId('connect-button'));
      await waitFor(() => expect(getByTestId('disconnect-button')).toBeTruthy());

      // A later unexpected disconnect must alert again — the suppression
      // flag was re-armed by the successful reconnect.
      // @ts-expect-error - Optional chaining after waitFor check
      capturedOnDisconnect?.();
      expect(alertSpy).toHaveBeenCalledTimes(2);
    } finally {
      alertSpy.mockRestore();
    }
  }, 30000);

  it('shows IDs saved on the Config screen when it regains focus, with no reconnect', async () => {
    mockConnect.mockResolvedValue(mockDevice);
    const bleInstance = require('../../ble/instance').getBLE();
    const {getByTestId, getAllByText, queryByText} = render(
      <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
    );
    fireEvent.press(getByTestId('connect-button'));
    await waitFor(() => expect(getByTestId('disconnect-button')).toBeTruthy());
    expect(getAllByText('SITE-A').length).toBeGreaterThan(0);

    // The Config screen's verify read after its save refreshed the snapshot.
    bleInstance.connectedMac = 'AA:BB:CC:DD:EE:FF';
    bleInstance.getCachedDevice.mockReturnValue({...mockDevice, deviceId: 'FLUX-009', siteId: 'DESK'});
    const countReads = bleInstance.readCycleCount.mock.calls.length;
    await act(async () => {
      mockRefocus();
      await new Promise<void>(r => jest.requireActual('timers').setImmediate(r));
    });

    expect(getAllByText('DESK').length).toBeGreaterThan(0);
    expect(getAllByText('FLUX-009').length).toBeGreaterThan(0);
    expect(queryByText('SITE-A')).toBeNull();
    // Only the counter refresh the focus already did; no reconnect.
    expect(bleInstance.readCycleCount).toHaveBeenCalledTimes(countReads + 1);
    expect(mockConnect).toHaveBeenCalledTimes(1);
  });

  it('re-syncs on focus after another screen reconnected over a firmware update restart', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert');
    let onDisconnect: (() => void) | undefined;
    mockConnect.mockImplementation(async (_mac: string, cb?: () => void) => {
      onDisconnect = cb;
      return mockDevice;
    });
    try {
      const {getByTestId} = render(
        <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
      );
      fireEvent.press(getByTestId('connect-button'));
      await waitFor(() => expect(getByTestId('disconnect-button')).toBeTruthy());
      const bleInstance = require('../../ble/instance').getBLE();

      // The update's restart drops the link while the Firmware update
      // screen covers this one; no alert.
      bleInstance.lastDisconnectClassification = 'dfu_upload';
      act(() => onDisconnect!());
      await waitFor(() => expect(getByTestId('connect-button')).toBeTruthy());
      expect(alertSpy).not.toHaveBeenCalled();
      expect(mockConnect).toHaveBeenCalledTimes(1);

      // Back in front with no link: nothing to re-sync.
      act(() => mockRefocus());
      expect(mockConnect).toHaveBeenCalledTimes(1);

      // The update screen reconnected to read the version: back in front,
      // the screen takes the session over and shows it connected.
      bleInstance.connectedMac = 'AA:BB:CC:DD:EE:FF';
      act(() => mockRefocus());
      await waitFor(() => expect(getByTestId('disconnect-button')).toBeTruthy());
      expect(mockConnect).toHaveBeenCalledTimes(2);
    } finally {
      alertSpy.mockRestore();
    }
  }, 30000);

  it('background disconnect: no alert, hint shown under Connect', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert');
    let onDisconnect: (() => void) | undefined;
    mockConnect.mockImplementation(async (_mac: string, cb?: () => void) => {
      onDisconnect = cb;
      return mockDevice;
    });

    try {
      const {getByTestId, getByText} = render(
        <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
      );
      fireEvent.press(getByTestId('connect-button')); // mount only auto-connects on a live link
      await waitFor(() => expect(getByTestId('disconnect-button')).toBeTruthy());
      const bleInstance = require('../../ble/instance').getBLE();
      bleInstance.lastDisconnectClassification = 'background';
      act(() => onDisconnect!());
      await waitFor(() => expect(getByTestId('connect-button')).toBeTruthy());
      expect(getByText(/Disconnected while the app was in the background/)).toBeTruthy();
      expect(alertSpy).not.toHaveBeenCalled();
    } finally {
      alertSpy.mockRestore();
      require('../../ble/instance').getBLE().lastDisconnectClassification = 'unexpected';
    }
  }, 30000);

  it('does not alert on a timeout disconnect after the screen unmounted', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert');
    let onDisconnect: (() => void) | undefined;
    mockConnect.mockImplementation(async (_mac: string, cb?: () => void) => {
      onDisconnect = cb;
      return mockDevice;
    });

    try {
      const {getByTestId, unmount} = render(
        <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
      );
      fireEvent.press(getByTestId('connect-button'));
      await waitFor(() => expect(getByTestId('disconnect-button')).toBeTruthy());
      unmount();
      const bleInstance = require('../../ble/instance').getBLE();
      bleInstance.lastDisconnectClassification = 'timeout';
      act(() => onDisconnect!());
      expect(alertSpy).not.toHaveBeenCalled();
      expect(mockNavigation.navigate).not.toHaveBeenCalledWith('Scan');
    } finally {
      alertSpy.mockRestore();
      require('../../ble/instance').getBLE().lastDisconnectClassification = 'unexpected';
    }
  }, 30000);

  it('does not alert when connect resolves after unmount and a timeout disconnect follows', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert');
    let onDisconnect: (() => void) | undefined;
    let resolveConnect!: (d: typeof mockDevice) => void;
    mockConnect.mockImplementation((_mac: string, cb?: () => void) => {
      onDisconnect = cb;
      return new Promise(r => {
        resolveConnect = r;
      });
    });

    try {
      const {getByTestId, unmount} = render(
        <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
      );
      fireEvent.press(getByTestId('connect-button'));
      await waitFor(() => expect(mockConnect).toHaveBeenCalled());
      unmount();
      // The connect finishes after the user left; its success path re-arms
      // the disconnect alert, so only the mounted check keeps it silent.
      await act(async () => {
        resolveConnect(mockDevice);
      });
      await waitFor(() => expect(mockReadLastCycleStatus).toHaveBeenCalled());
      const bleInstance = require('../../ble/instance').getBLE();
      bleInstance.lastDisconnectClassification = 'timeout';
      act(() => onDisconnect!());
      expect(alertSpy).not.toHaveBeenCalled();
      expect(mockNavigation.navigate).not.toHaveBeenCalled();
    } finally {
      alertSpy.mockRestore();
      require('../../ble/instance').getBLE().lastDisconnectClassification = 'unexpected';
    }
  }, 30000);

  it('does not show Connection Failed alert when lastConnectFailedAuth is true', async () => {
     
    const bleInstance = require('../../ble/instance').getBLE();
    bleInstance.lastConnectFailedAuth = true;

    mockConnect.mockRejectedValueOnce(new Error('Bond request has been denied'));

     
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});

    try {
      const {getByTestId} = render(
        <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
      );

      fireEvent.press(getByTestId('connect-button'));
      await waitFor(() => expect(mockConnect).toHaveBeenCalled());

      // The handleConnect catch should NOT have shown a Connection Failed alert
      expect(alertSpy).not.toHaveBeenCalledWith(
        'Connection Failed',
        expect.anything(),
      );
    } finally {
      alertSpy.mockRestore();
       
      require('../../ble/instance').getBLE().lastConnectFailedAuth = false;
    }
  }, 30000);

  it('shows Connection Failed alert when connect throws and lastConnectFailedAuth is false', async () => {
     
    const bleInstance = require('../../ble/instance').getBLE();
    bleInstance.lastConnectFailedAuth = false;

    mockConnect.mockRejectedValueOnce(new Error('GATT error 133'));

     
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});

    try {
      const {getByTestId} = render(
        <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
      );

      fireEvent.press(getByTestId('connect-button'));
      await waitFor(() =>
        expect(alertSpy).toHaveBeenCalledWith(
          'Connection Failed',
          expect.stringContaining('GATT error 133'),
        ),
      );
    } finally {
      alertSpy.mockRestore();
    }
  }, 30000);

  it('renders status flag alerts as chips when connected', async () => {
    mockConnect.mockResolvedValue({
      ...mockDevice,
      statusFlags: 0x40, // LOW_BATTERY
    });

    const {getByTestId, getByText} = render(
      <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
    );

    fireEvent.press(getByTestId('connect-button'));

    await waitFor(() => {
      expect(getByText('Low battery')).toBeTruthy();
    });
  });

  it('renders clock drift chip when drift exceeds threshold', async () => {
    mockConnect.mockResolvedValue({
      ...mockDevice,
      clockDrift: 60,
    });

    const {getByTestId, getByText} = render(
      <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
    );

    fireEvent.press(getByTestId('connect-button'));

    await waitFor(() => {
      expect(getByText('Drift 60s')).toBeTruthy();
    });
  });

  it('does not render clock drift chip when within threshold', async () => {
    mockConnect.mockResolvedValue({
      ...mockDevice,
      clockDrift: 10,
    });

    const {getByTestId, queryByTestId} = render(
      <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
    );

    fireEvent.press(getByTestId('connect-button'));

    await waitFor(() => {
      expect(getByTestId('device-tools-button')).toBeTruthy();
    });

    expect(queryByTestId('status-chip-Drift 10s')).toBeNull();
  });

  it('shows a failed state, no drift chip, and a disabled Download when device reads fail', async () => {
    mockConnect.mockResolvedValue({
      ...mockDevice,
      cycleCount: null,
      lastCollected: null,
      pendingCycles: null,
      deviceTime: null,
      clockDrift: null,
      batteryMv: null,
      wakeIntervalMin: null,
    });

    const {getByTestId, getAllByText, queryByText} = render(
      <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
    );

    fireEvent.press(getByTestId('connect-button'));

    await waitFor(
      () => expect(getByTestId('device-read-failed')).toBeTruthy(),
      {timeout: 20000},
    );

    // No fabricated drift chip / sync prompt from a null device time.
    expect(queryByText(/Drift/)).toBeNull();
    expect(mockNavigation.navigate).not.toHaveBeenCalledWith('SyncTime', expect.anything());
    // Counters render explicit unknowns, never zeros.
    expect(getAllByText('—').length).toBeGreaterThanOrEqual(3);
    expect(queryByText('0')).toBeNull();
    expect(queryByText('Download (0)')).toBeNull();

    // Download row is disabled — pressing it must not navigate.
    fireEvent.press(getByTestId('download-data-button'));
    expect(mockNavigation.navigate).not.toHaveBeenCalledWith(
      'DataDownload',
      expect.anything(),
    );

    // Retry re-runs the counter reads (defaults: 100/50/0).
    fireEvent.press(getByTestId('device-read-failed-retry'));
    await waitFor(
      () => {
        expect(mockBleInstance.readCycleCount).toHaveBeenCalled();
        // The Pending row carries the count; the section heading no longer repeats it.
        expect(queryByText('50')).toBeTruthy();
        expect(queryByText(/PENDING/)).toBeNull();
      },
      {timeout: 20000},
    );
  }, 30000);

  it('shows battery and firmware once, in Device info, not again under the status line', async () => {
    mockConnect.mockResolvedValue(mockDevice);
    const {getByTestId, getAllByText, queryByText} = render(
      <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
    );
    fireEvent.press(getByTestId('connect-button'));
    await waitFor(() => expect(getByTestId('disconnect-button')).toBeTruthy());
    // Before, the hero card repeated "battery · firmware" under the status line.
    expect(getAllByText('0.11.0')).toHaveLength(1);
    expect(queryByText('·')).toBeNull();
  });

  it('renders no alert chips when statusFlags is 0 and drift is normal', async () => {
    mockConnect.mockResolvedValue({
      ...mockDevice,
      statusFlags: 0,
      clockDrift: 5,
    });

    const {getByTestId, queryByText, queryByTestId} = render(
      <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
    );

    fireEvent.press(getByTestId('connect-button'));

    await waitFor(() => {
      expect(getByTestId('device-tools-button')).toBeTruthy();
    });

    expect(queryByText('Low battery')).toBeNull();
    expect(queryByTestId('status-chip-Drift 5s')).toBeNull();
  });

  it('renders Battery row with formatted voltage when low', async () => {
    mockConnect.mockResolvedValue({...mockDevice, batteryMv: 9800});
    const {getByTestId, getAllByText} = render(
      <DeviceDetailScreen route={mockRoute as any} navigation={mockNavigation} />,
    );
    fireEvent.press(getByTestId('connect-button'));
    // Battery voltage appears in both hero meta and info grid
    await waitFor(() => expect(getAllByText('9.80 V').length).toBeGreaterThan(0), {timeout: 20000});
    expect(getByTestId('disconnect-button')).toBeTruthy();
  });

  it('renders Config gear in header when connected', async () => {
    mockConnect.mockResolvedValue(mockDevice);
    const {getByTestId} = render(
      <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
    );
    fireEvent.press(getByTestId('connect-button'));
    await waitFor(() => expect(getByTestId('config-button')).toBeTruthy());
  });

  it('disconnect button calls ble.disconnect and navigates to Scan', async () => {
    mockConnect.mockResolvedValue(mockDevice);
    const {getByTestId} = render(
      <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
    );
    fireEvent.press(getByTestId('connect-button'));
    await waitFor(() => expect(getByTestId('disconnect-button')).toBeTruthy());
    fireEvent.press(getByTestId('disconnect-button'));
    await waitFor(() => expect(mockDisconnect).toHaveBeenCalled());
    expect(mockNavigation.navigate).toHaveBeenCalledWith('Scan');
  });

  it('hero copy reflects lid-stuck status when close failed', async () => {
    // Simulate last cycle with LID_CLOSE_FAILED (0x01) — lid stuck OPEN
    mockReadLastCycleStatus.mockResolvedValue({status: 0x01, ext: 0});
    mockConnect.mockResolvedValue(mockDevice);
    const {getByTestId, getByText} = render(
      <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
    );

    fireEvent.press(getByTestId('connect-button'));

    await waitFor(() => {
      expect(getByText('Lid stuck open — close failed')).toBeTruthy();
    });
  });

  it('hero copy reflects lid-stuck status when open failed', async () => {
    // Simulate last cycle with LID_OPEN_FAILED (0x02) — lid stuck CLOSED
    mockReadLastCycleStatus.mockResolvedValue({status: 0x02, ext: 0});
    mockConnect.mockResolvedValue(mockDevice);
    const {getByTestId, getByText} = render(
      <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
    );

    fireEvent.press(getByTestId('connect-button'));

    await waitFor(() => {
      expect(getByText('Lid stuck closed — open failed')).toBeTruthy();
    });
  });

  describe('Chamber row', () => {
    it('shows Not set when the open deployment has no geometry, and opens the Chamber screen', async () => {
      mockGetOpenDeployment.mockResolvedValueOnce({volumeMl: null, areaCm2: null});
      const {getByTestId, getByText} = render(
        <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
      );
      fireEvent.press(getByTestId('connect-button'));
      await waitFor(() => expect(getByText('Not set  ›')).toBeTruthy());
      fireEvent.press(getByTestId('device-chamber-row'));
      expect(mockNavigation.navigate).toHaveBeenCalledWith('Deployment', {mac: 'AA:BB:CC:DD:EE:FF'});
    });

    it("shows the open deployment's geometry", async () => {
      mockGetOpenDeployment.mockResolvedValueOnce({volumeMl: 5000, areaCm2: 314});
      const {getByTestId, getByText} = render(
        <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
      );
      fireEvent.press(getByTestId('connect-button'));
      await waitFor(() => expect(getByText('5000 mL · 314 cm²  ›')).toBeTruthy());
    });
  });

  describe('Last calibration record', () => {
    const calRec = {
      kind: 1, result: 2, flags: 0x0f,
      timestamp: Date.UTC(2026, 10, 29, 14, 5) / 1000, rtcValid: true,
      co2BeforePpm: 412, co2AfterPpm: 401, pressureHpa: 1012.3, temperatureC: 21.4,
      firmwareVersion: '0.19.0',
    };

    it('keeps the record read at connect in the app; the device card has no calibration row', async () => {
      mockConnect.mockResolvedValue({...mockDevice, lastCalibration: calRec});
      const {getByTestId, queryByTestId, queryByText} = render(
        <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
      );
      fireEvent.press(getByTestId('connect-button'));
      await waitFor(() => expect(getByTestId('disconnect-button')).toBeTruthy());
      expect(mockInsertCalibration).toHaveBeenCalledWith('AA:BB:CC:DD:EE:FF', 'FLUX-001', calRec);
      expect(queryByTestId('device-last-calibrated')).toBeNull();
      expect(queryByText('Last calibrated')).toBeNull();
    });

    it.each([
      ['the device has recorded none', 'none'],
      ['the firmware lacks the characteristic', null],
    ])('stores nothing when %s', async (_name, lastCalibration) => {
      mockConnect.mockResolvedValue({...mockDevice, lastCalibration});
      const {getByTestId} = render(
        <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
      );
      fireEvent.press(getByTestId('connect-button'));
      await waitFor(() => expect(getByTestId('disconnect-button')).toBeTruthy());
      expect(mockInsertCalibration).not.toHaveBeenCalled();
    });
  });

  describe('cycle countdown', () => {
    const utc = (h: number, m: number, sec = 0) => Date.UTC(2026, 11, 2, h, m, sec);

    // Connected from the cached snapshot, with the unit's clock equal to the
    // phone's unless deviceTime says otherwise; hourly slots, 5 + 5 min.
    const open = async (nowMs: number, deviceTime: number | null = nowMs / 1000) => {
      jest.useFakeTimers({now: nowMs, advanceTimers: false});
      const dev = {
        ...mockDevice,
        lastCollected: 37,
        deviceTime,
        clockDrift: deviceTime === null ? null : nowMs / 1000 - deviceTime,
        wakeIntervalMin: 60,
        cycleOffsetMin: 0,
        baselineDurationMin: 5,
        burstDurationMin: 5,
      };
      mockBleInstance.getCachedDevice.mockReturnValue(dev);
      mockBleInstance.readDeviceTime.mockResolvedValue(deviceTime);
      const screen = render(<DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />);
      await act(async () => {});
      return screen;
    };
    const advance = (ms: number) => act(async () => { jest.advanceTimersByTime(ms); });

    afterEach(() => {
      jest.restoreAllMocks();
      mockBleInstance.readDeviceTime.mockResolvedValue(0);
      jest.useRealTimers();
    });

    // "14:05" in the phone's local time, as the screen formats it.
    const hhmm = (ms: number) => {
      const d = new Date(ms);
      return [d.getHours(), d.getMinutes()].map(n => String(n).padStart(2, '0')).join(':');
    };
    const colour = (el: ReactTestInstance) => StyleSheet.flatten(el.props.style)?.color;

    it('ticks down, and turns amber from 7 min before lid close', async () => {
      const {getByTestId} = await open(utc(13, 55));
      expect(getByTestId('cycle-countdown').props.children).toBe('Next cycle in 5 min');
      expect(colour(getByTestId('cycle-countdown'))).not.toBe(lightTheme.amber);
      await advance(2 * 60_000);
      expect(getByTestId('cycle-countdown').props.children).toBe('Next cycle in 3 min');
      expect(colour(getByTestId('cycle-countdown'))).not.toBe(lightTheme.amber);
      await advance(60_000);
      expect(getByTestId('cycle-countdown').props.children).toBe(
        `Lid closes at ${hhmm(utc(14, 5))}. Disconnect now to keep this cycle's flux.`,
      );
      expect(colour(getByTestId('cycle-countdown'))).toBe(lightTheme.amber);
    });

    it('has no warning banner', async () => {
      const {queryByTestId} = await open(utc(14, 1));
      expect(queryByTestId('cycle-warning')).toBeNull();
      expect(queryByTestId('cycle-warning-disconnect')).toBeNull();
    });

    it('in the baseline the status line says the baseline is paused', async () => {
      const {getByText, queryByText} = await open(utc(14, 1));
      getByText('Chamber open. Baseline paused while connected.');
      expect(queryByText('Chamber open. Awaiting schedule.')).toBeNull();
    });

    it('in the burst it says plainly that the cycle is missed, without amber', async () => {
      const {getByTestId, getByText} = await open(utc(14, 6));
      expect(getByTestId('cycle-countdown').props.children).toBe('This cycle is missed while connected.');
      expect(colour(getByTestId('cycle-countdown'))).not.toBe(lightTheme.amber);
      getByText('Chamber open.');
    });

    it('shows no countdown while a download runs', async () => {
      jest.spyOn(DataTransferManager, 'isAnyActive').mockReturnValue(true);
      const {queryByTestId} = await open(utc(13, 57));
      expect(queryByTestId('cycle-countdown')).toBeNull();
    });

    it('shows no countdown while a test cycle or calibration holds the session', async () => {
      const release = holdSession();
      try {
        const {queryByTestId} = await open(utc(13, 57));
        expect(queryByTestId('cycle-countdown')).toBeNull();
      } finally {
        release();
      }
    });

    it.each([
      ['was not read', null],
      ['was never set', Date.UTC(2023, 0, 1) / 1000],
    ])('shows no countdown when the unit clock %s', async (_name, deviceTime) => {
      const {queryByTestId} = await open(utc(13, 57), deviceTime);
      expect(queryByTestId('cycle-countdown')).toBeNull();
    });

    it('takes a changed schedule from the snapshot when the screen regains focus', async () => {
      jest.useFakeTimers({now: utc(13, 51), advanceTimers: false});
      const dev = {
        ...mockDevice, lastCollected: 37, deviceTime: utc(13, 51) / 1000, clockDrift: 0,
        wakeIntervalMin: 60, cycleOffsetMin: 0, baselineDurationMin: 5, burstDurationMin: 5,
      };
      mockBleInstance.readDeviceTime.mockResolvedValue(utc(13, 51) / 1000);
      // First render sees the old schedule; the focus refresh the saved one.
      mockBleInstance.getCachedDevice.mockReturnValue({
        ...dev, wakeIntervalMin: 30, cycleOffsetMin: 5, baselineDurationMin: 2, burstDurationMin: 1,
      });
      mockBleInstance.getCachedDevice.mockReturnValueOnce(dev);
      const {getByTestId} = render(
        <DeviceDetailScreen navigation={mockNavigation} route={mockRoute} />,
      );
      expect(getByTestId('cycle-countdown').props.children).toBe('Next cycle in 9 min');
      await act(async () => {});
      expect(getByTestId('cycle-countdown').props.children).toBe('Next cycle in 14 min');
    });
  });
});
