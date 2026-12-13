import React from 'react';
import {Alert} from 'react-native';
import {act, fireEvent} from '@testing-library/react-native';
import {renderWithTheme as render} from '../../test-utils/renderWithTheme';
import {ScanScreen} from '../ScanScreen';

// Mock navigation
const mockNavigate = jest.fn();
const mockNavigation = {navigate: mockNavigate} as any;
const mockRoute = {key: 'scan', name: 'Scan' as const, params: undefined};

// Mock PermissionsAndroid
jest.mock('react-native/Libraries/PermissionsAndroid/PermissionsAndroid', () => ({
  requestMultiple: jest.fn().mockResolvedValue({
    'android.permission.BLUETOOTH_SCAN': 'granted',
    'android.permission.BLUETOOTH_CONNECT': 'granted',
    'android.permission.ACCESS_FINE_LOCATION': 'granted',
  }),
  PERMISSIONS: {
    BLUETOOTH_SCAN: 'android.permission.BLUETOOTH_SCAN',
    BLUETOOTH_CONNECT: 'android.permission.BLUETOOTH_CONNECT',
    ACCESS_FINE_LOCATION: 'android.permission.ACCESS_FINE_LOCATION',
  },
  RESULTS: {GRANTED: 'granted'},
}));

// useFocusEffect mock: simulates real @react-navigation/native semantics —
// fires the callback once on mount (inside a React.useEffect, so state updates
// are deferred past the render phase), runs any returned cleanup on unmount,
// and lets tests trigger an explicit focus-return via `simulateFocusReturn()`.
// The previous `(cb) => cb()` form ran cb during render on every render, which
// deadlocked once real production code (Task 5's scan-on-focus) started
// calling setState from cb.
let mockFocusEntries: Array<() => void> = [];

jest.mock('@react-navigation/native', () => {
  const ReactModule = require('react');
  return {
    useFocusEffect: (cb: () => any) => {
      ReactModule.useEffect(() => {
        let cleanup: any = cb();
        const rerun = () => {
          if (typeof cleanup === 'function') cleanup();
          cleanup = cb();
        };
        mockFocusEntries.push(rerun);
        return () => {
          mockFocusEntries = mockFocusEntries.filter(e => e !== rerun);
          if (typeof cleanup === 'function') cleanup();
        };
      }, [cb]);
    },
  };
});

async function simulateFocusReturn() {
  // Async act() flushes pending microtasks — required because the
  // production useFocusEffect callback awaits requestPermissions() before
  // calling ble.startScan, and tests need to observe the scan call after
  // the await resolves.
  await act(async () => {
    mockFocusEntries.forEach(e => e());
  });
}

// Mock database
jest.mock('../../data/database', () => ({
  getAllDevices: jest.fn().mockResolvedValue([
    {
      mac: 'CC:DD:EE:FF:00:11',
      deviceId: 'FLUX-099',
      siteId: 'CACHED-SITE',
      lastSeen: new Date('2024-01-01'),
      lastSynced: null,
      lastCollected: 100,
      totalCycles: 200,
    },
  ]),
  getDownloadedCycleCount: jest.fn().mockResolvedValue(0),
  forgetDevice: jest.fn().mockResolvedValue(undefined),
}));

// Capture the scan callback so tests can fire simulated scan results
let capturedScanCallback: ((device: any) => void) | null = null;
// mockScanCallCount must be prefixed with "mock" so jest.mock() factory can reference it.
let mockScanCallCount = 0;

// getBLE() is a singleton in production (src/ble/instance.ts); the test mock
// must also return the same object across calls so that `const ble = getBLE()`
// is reference-stable across renders. Without this, every render mints a new
// `ble`, which destabilizes startScan's useCallback deps and cascades into
// an infinite re-render loop once useFocusEffect calls startScan.
const mockBLE = {
  startScan: jest.fn().mockImplementation((onDevice: (device: any) => void) => {
    mockScanCallCount++;
    capturedScanCallback = onDevice;
  }),
  stopScan: jest.fn().mockResolvedValue(undefined),
};

jest.mock('../../ble/instance', () => ({
  getBLE: () => mockBLE,
}));

// Listener registry for BleManager events so tests can invoke the
// real callback paths installed by ScanScreen. Keyed by event name;
// each entry is the latest-registered listener for that event.
const bleManagerListeners: Record<string, ((arg: any) => void) | undefined> = {};

jest.mock('react-native-ble-manager', () => ({
  start: jest.fn().mockResolvedValue(undefined),
  scan: jest.fn().mockResolvedValue(undefined),
  stopScan: jest.fn().mockResolvedValue(undefined),
  connect: jest.fn().mockResolvedValue(undefined),
  disconnect: jest.fn().mockResolvedValue(undefined),
  retrieveServices: jest.fn().mockResolvedValue(undefined),
  read: jest.fn().mockResolvedValue([]),
  write: jest.fn().mockResolvedValue(undefined),
  startNotification: jest.fn().mockResolvedValue(undefined),
  stopNotification: jest.fn().mockResolvedValue(undefined),
  createBond: jest.fn().mockResolvedValue(undefined),
  isPeripheralConnected: jest.fn().mockResolvedValue(false),
  requestMTU: jest.fn().mockResolvedValue(247),
  checkState: jest.fn().mockResolvedValue('on'),
  enableBluetooth: jest.fn().mockResolvedValue(undefined),
  addListener: jest.fn((event: string, cb: (arg: any) => void) => {
    bleManagerListeners[event] = cb;
    return {
      remove: jest.fn(() => {
        if (bleManagerListeners[event] === cb) {
          bleManagerListeners[event] = undefined;
        }
      }),
    };
  }),
  removeAllListeners: jest.fn(),
}));

function fireDisconnect(mac: string) {
  const cb = bleManagerListeners.BleManagerDisconnectPeripheral;
  if (!cb) throw new Error('No BleManagerDisconnectPeripheral listener installed');
  act(() => {
    cb({peripheral: mac});
  });
}

function fireScanResult(device: any) {
  if (capturedScanCallback) {
    act(() => {
      capturedScanCallback!(device);
    });
  }
}

const LIVE_DEVICE = {
  mac: 'AA:BB:CC:DD:EE:FF',
  name: 'Fluxbot-001',
  rssi: -65,
  advertVersion: 1,
  firmwareVersion: '0.11.0',
  batteryVoltage: 3.7,
  statusFlags: 0,
  cycleCount: 42,
  mode: 0,
  lastSeen: new Date(),
};

const CACHED_MAC_DEVICE = {
  ...LIVE_DEVICE,
  mac: 'CC:DD:EE:FF:00:11',
  name: 'Fluxbot-099',
};

describe('ScanScreen', () => {
  beforeEach(() => {
    capturedScanCallback = null;
    mockScanCallCount = 0;
    jest.clearAllMocks();
    // Re-set the mock after clearAllMocks
    const db = require('../../data/database');
    db.getAllDevices.mockResolvedValue([
      {
        mac: 'CC:DD:EE:FF:00:11',
        deviceId: 'FLUX-099',
        siteId: 'CACHED-SITE',
        lastSeen: new Date('2024-01-01'),
        lastSynced: null,
        lastCollected: 100,
        totalCycles: 200,
      },
    ]);
    db.getDownloadedCycleCount.mockResolvedValue(0);
    db.forgetDevice.mockResolvedValue(undefined);
    // Re-apply startScan's counter-bumping implementation after clearAllMocks.
    // getBLE() is memoized, so this targets the same object the component uses.
    mockBLE.startScan.mockImplementation((onDevice: (device: any) => void) => {
      mockScanCallCount++;
      capturedScanCallback = onDevice;
    });
    mockBLE.stopScan.mockResolvedValue(undefined);
    for (const k of Object.keys(bleManagerListeners)) bleManagerListeners[k] = undefined;
    mockFocusEntries = [];
  });

  it('renders title', () => {
    const {getByText} = render(
      <ScanScreen navigation={mockNavigation} route={mockRoute} />,
    );
    expect(getByText('Fluxbot Scanner')).toBeTruthy();
  });

  it('renders scan button', () => {
    const {getByTestId} = render(
      <ScanScreen navigation={mockNavigation} route={mockRoute} />,
    );
    expect(getByTestId('scan-button')).toBeTruthy();
  });

  it('shows cached devices before scan', async () => {
    const {findByText} = render(
      <ScanScreen navigation={mockNavigation} route={mockRoute} />,
    );
    // The cached device should appear by its deviceId
    expect(await findByText('FLUX-099')).toBeTruthy();
  });

  it('cached device shows last seen timestamp', async () => {
    const {findByText} = render(
      <ScanScreen navigation={mockNavigation} route={mockRoute} />,
    );
    // Cached entries show relative time via formatDistanceToNow (e.g. "over 2 years ago")
    expect(await findByText(/ago/)).toBeTruthy();
  });

  it('scan result replaces cached entry when MAC matches', async () => {
    const {findByText, queryByText, queryAllByTestId} = render(
      <ScanScreen navigation={mockNavigation} route={mockRoute} />,
    );
    // Confirm cached entry appears first
    expect(await findByText('FLUX-099')).toBeTruthy();

    // Fire a live scan result with the same MAC as the cached device
    fireScanResult(CACHED_MAC_DEVICE);

    // After live result arrives, no cached rows should exist (device is now live)
    expect(queryAllByTestId('device-row-cached-CC:DD:EE:FF:00:11')).toHaveLength(0);
    // Relative time label should be gone (cached row replaced by live)
    expect(queryByText(/ago/)).toBeNull();
  });

  it('new scan results appear above cached', async () => {
    const {findByTestId, findAllByTestId} = render(
      <ScanScreen navigation={mockNavigation} route={mockRoute} />,
    );

    // Wait for cached device to load
    await findByTestId('device-row-cached-CC:DD:EE:FF:00:11');

    // Fire a live result with a different MAC
    fireScanResult(LIVE_DEVICE);

    // Both live and cached rows should now exist
    const liveRows = await findAllByTestId('device-row-live');
    const cachedRows = await findAllByTestId('device-row-cached-CC:DD:EE:FF:00:11');
    expect(liveRows.length).toBeGreaterThanOrEqual(1);
    expect(cachedRows.length).toBeGreaterThanOrEqual(1);
  });

  it('a scan which hears nothing says no devices in range, with saved units still listed', async () => {
    const {findByTestId, getByTestId, findByText} = render(
      <ScanScreen navigation={mockNavigation} route={mockRoute} />,
    );
    await findByTestId('device-row-cached-CC:DD:EE:FF:00:11');
    await act(async () => { fireEvent.press(getByTestId('scan-button')); });

    expect(await findByText('No devices in range')).toBeTruthy();
    expect(getByTestId('device-row-cached-CC:DD:EE:FF:00:11')).toBeTruthy();
  });

  it('counts only the units heard in the scan, not saved ones', async () => {
    const {findByTestId, getByTestId, findByText} = render(
      <ScanScreen navigation={mockNavigation} route={mockRoute} />,
    );
    await findByTestId('device-row-cached-CC:DD:EE:FF:00:11');
    fireScanResult(LIVE_DEVICE);
    await act(async () => { fireEvent.press(getByTestId('scan-button')); });

    expect(await findByText('1 device found')).toBeTruthy();
  });

  it('drops live device from list when its disconnect event fires', async () => {
    const {findAllByTestId, queryAllByTestId, findByTestId} = render(
      <ScanScreen navigation={mockNavigation} route={mockRoute} />,
    );

    // Wait for initial scan to be wired up (cached row rendered).
    await findByTestId('device-row-cached-CC:DD:EE:FF:00:11');

    // Fire a live scan result that is NOT the cached MAC.
    fireScanResult(LIVE_DEVICE);
    const liveBefore = await findAllByTestId('device-row-live');
    expect(liveBefore).toHaveLength(1);

    // Simulate the firmware disconnecting (idle timeout) while the user sits
    // on Scan. ScanScreen's disconnect listener should remove the stale live
    // card so it no longer misrepresents the peer as advertising.
    fireDisconnect(LIVE_DEVICE.mac);

    expect(queryAllByTestId('device-row-live')).toHaveLength(0);
  });

  it('focus-in clears stale live entries and starts a fresh scan', async () => {
    const {findAllByTestId, queryAllByTestId, findByTestId} = render(
      <ScanScreen navigation={mockNavigation} route={mockRoute} />,
    );

    // Seed a live scan result.
    await findByTestId('device-row-cached-CC:DD:EE:FF:00:11');
    fireScanResult(LIVE_DEVICE);
    expect(await findAllByTestId('device-row-live')).toHaveLength(1);

    // Capture startScan call count before the simulated focus-return.
    const startScanCallsBefore = mockScanCallCount;

    // Simulate navigating away and back. `simulateFocusReturn()` runs the
    // registered useFocusEffect cleanup and re-invokes its callback — the
    // same lifecycle a stack-pop triggers at runtime.
    await simulateFocusReturn();

    // Fresh scan kicked off (strictly more startScan calls than before).
    expect(mockScanCallCount).toBeGreaterThan(startScanCallsBefore);

    // Live Map cleared at the start of the fresh scan — the previous live
    // entry is no longer present (it has not been re-advertised).
    expect(queryAllByTestId('device-row-live')).toHaveLength(0);
  });

  it('long-press on a device card opens Forget confirmation and forgets on accept', async () => {
    const db = require('../../data/database');
    const alertSpy = jest.spyOn(Alert, 'alert');

    const {findByTestId} = render(
      <ScanScreen navigation={mockNavigation} route={mockRoute} />,
    );

    // Wait for the cached device row to appear
    const cachedRow = await findByTestId('device-row-cached-CC:DD:EE:FF:00:11');

    // Long-press the cached row
    await act(async () => {
      fireEvent(cachedRow, 'longPress');
    });

    // Alert.alert should have been called with the Forget dialog
    expect(alertSpy).toHaveBeenCalledWith(
      'Forget device',
      expect.stringContaining('FLUX-099'),
      expect.arrayContaining([
        expect.objectContaining({text: 'Cancel'}),
        expect.objectContaining({text: 'Forget', style: 'destructive'}),
      ]),
    );

    // Record getAllDevices call count prior to accepting Forget. useFocusEffect
    // may fire more than once during re-renders, so we assert deltas, not totals.
    const callsBeforeForget = db.getAllDevices.mock.calls.length;

    // Simulate the user tapping "Forget"
    const buttons: any[] = alertSpy.mock.calls[0][2] as any[];
    const forgetButton = buttons.find((b: any) => b.text === 'Forget');
    await act(async () => {
      await forgetButton.onPress();
    });

    // forgetDevice should have been called with the cached device's MAC
    expect(db.forgetDevice).toHaveBeenCalledWith('CC:DD:EE:FF:00:11');

    // At least one additional getAllDevices call to refresh the list after forget
    expect(db.getAllDevices.mock.calls.length).toBeGreaterThan(callsBeforeForget);
  });

  it('cached row id carries the device mac', async () => {
    const {findByTestId} = render(
      <ScanScreen navigation={mockNavigation} route={mockRoute} />,
    );
    expect(await findByTestId('device-row-cached-CC:DD:EE:FF:00:11')).toBeTruthy();
  });
});
