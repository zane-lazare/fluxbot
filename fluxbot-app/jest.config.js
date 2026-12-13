module.exports = {
  preset: 'react-native',
  testTimeout: 30000,
  resolver: 'react-native-worklets/jest/resolver.js',
  setupFiles: ['./__tests__/setup.ts'],
  fakeTimers: {advanceTimers: true},
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx'],
  testPathIgnorePatterns: [
    '/node_modules/',
    '__tests__/setup\\.ts$',
    '__tests__/mocks/',
  ],
  transformIgnorePatterns: [
    'node_modules/(?!(react-native|@react-native|@react-navigation|react-native-ble-manager|react-native-safe-area-context|@op-engineering|@react-native-community|victory-native|react-native-svg|react-native-share|@shopify/react-native-skia|react-native-reanimated|react-native-worklets|d3-.*)/)',
  ],
  moduleNameMapper: {
    'react-native-safe-area-context':
      '<rootDir>/__tests__/mocks/react-native-safe-area-context.tsx',
    'victory-native': '<rootDir>/__tests__/mocks/victory-native.ts',
    'react-native-share': '<rootDir>/__tests__/mocks/react-native-share.ts',
    '@react-native-community/datetimepicker': '<rootDir>/__tests__/mocks/datetimepicker.ts',
    '@shopify/react-native-skia': '<rootDir>/__tests__/mocks/react-native-skia.ts',
    'react-native-keyboard-controller': '<rootDir>/__tests__/mocks/keyboard-controller.ts',
  },
};
