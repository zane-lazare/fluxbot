const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');

/**
 * Metro configuration
 * https://reactnative.dev/docs/metro
 *
 * @type {import('@react-native/metro-config').MetroConfig}
 */
const fs = require('fs');
const path = require('path');

const escape = (p) => path.resolve(__dirname, p).replace(/[\\]/g, '\\\\');
const blocked = ['android/build', 'android/app/build', 'ios/build', 'ios/Pods'];

// A git worktree may link node_modules in from another checkout. Metro only
// indexes files under the project and its watch folders, so watch the link's
// real location too; in a checkout with its own node_modules this is empty.
const realModules = fs.realpathSync(path.join(__dirname, 'node_modules'));
const outside = path.relative(__dirname, realModules).startsWith('..');

const config = {
  watchFolders: outside ? [realModules] : [],
  resolver: {
    blockList: blocked.map((p) => new RegExp(escape(p) + '.*')),
  },
};

module.exports = mergeConfig(getDefaultConfig(__dirname), config);
