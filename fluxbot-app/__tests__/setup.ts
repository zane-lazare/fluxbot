jest.mock('react-native-reanimated', () => require('react-native-reanimated/mock'));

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
  // BleManager extends NativeEventEmitter — addListener used for all events
  addListener: jest.fn().mockReturnValue({remove: jest.fn()}),
  removeAllListeners: jest.fn(),
}));

jest.mock('react-native/Libraries/EventEmitter/NativeEventEmitter', () => {
  const MockNativeEventEmitter = jest.fn().mockImplementation(() => ({
    addListener: jest.fn().mockReturnValue({remove: jest.fn()}),
    removeAllListeners: jest.fn(),
  }));
  return {
    __esModule: true,
    default: MockNativeEventEmitter,
  };
});

jest.mock('@react-native-community/slider', () => {
  const React = require('react');
  const {View} = require('react-native');
  return {
    __esModule: true,
    default: (props: any) =>
      React.createElement(View, {...props, testID: props.testID || 'slider'}),
  };
});

jest.mock('../src/specs/NativeKeepAwake', () => ({
  activate: jest.fn(),
  deactivate: jest.fn(),
}));

jest.mock('../src/specs/NativeFirmwareUpdate', () => ({
  __esModule: true,
  default: {
    pickFile: jest.fn().mockResolvedValue(null),
    start: jest.fn().mockResolvedValue(undefined),
    cancel: jest.fn(),
    addListener: jest.fn(),
    removeListeners: jest.fn(),
  },
}));

jest.mock('@op-engineering/op-sqlite', () => ({
  open: jest.fn().mockReturnValue({
    execute: jest.fn().mockReturnValue({rows: []}),
    close: jest.fn(),
  }),
}));

// No test reaches the network; one which needs an answer sets its own.
(globalThis as any).fetch = jest.fn().mockRejectedValue(new Error('no network in tests'));
