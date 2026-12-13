const reactNative = require('@react-native/eslint-config/flat');

module.exports = [
  {
    ignores: [
      'node_modules/**',
      'android/**',
      'ios/**',
      'coverage/**',
      'metro.log',
      '*.config.js',
    ],
  },
  ...reactNative,
  {
    // ft-flow detects Flow type annotations; this is a pure TypeScript
    // project. Bundled eslint-plugin-ft-flow@2.0.3 also uses APIs
    // removed in ESLint 9 (context.getAllComments), causing crashes
    // on any .js file. Disable both rules unconditionally.
    rules: {
      'ft-flow/define-flow-type': 'off',
      'ft-flow/use-flow-type': 'off',
    },
  },
  {
    // BLE wire-protocol parsing (CRC32, multi-byte unpack, flag bytes)
    // makes bitwise ops a normal idiom here, not a typo risk.
    rules: {
      'no-bitwise': 'off',
    },
  },
];
