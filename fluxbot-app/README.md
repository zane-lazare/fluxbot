# Open Fluxbot Companion App

A React Native app for the Open Fluxbot soil CO2 flux sensor. It talks to Fluxbot units over
Bluetooth Low Energy: it scans for nearby devices, downloads measurement cycles, computes
flux, and lets you change device configuration, sync the clock, and run calibration and
test cycles.

- React Native 0.84, TypeScript
- Package manager: **npm** (`package-lock.json`). Do not use yarn.
- Node >= 22.11
- Main development target is Android on a physical phone. BLE does not work in an emulator.
- The `ios/` folder is an untested scaffold from the React Native template.

## Getting started

Finish the React Native [environment setup](https://reactnative.dev/docs/set-up-your-environment)
first. `SETUP.md` has the Windows and Android Studio steps used for this project.

```sh
npm install          # install dependencies (also runs patch-package)
npm start            # start the Metro bundler
npm run android      # build and install on a connected Android device
npm run ios          # build and run on iOS (untested)
```

## Checks

```sh
npx tsc --noEmit     # type check
npx eslint src       # lint
npx jest             # unit tests
```

`npm install` does not set up git hooks, so run these three checks before you commit.
`npx lint-staged` runs ESLint (zero warnings allowed) and the related Jest tests on the
staged files only.

## BLE library

The app uses `react-native-ble-manager`, not `react-native-ble-plx`. Fluxbot advertises on
the Coded PHY (long range), and ble-plx cannot scan on Coded PHY. Keep this in mind before
you change or replace the BLE layer.

## Layout

| Path | Contents |
|---|---|
| `src/ble/` | BLE connection, packet parsing, and cycle transfer |
| `src/data/` | Local SQLite storage (op-sqlite), migrations, flux calculation, CSV export |
| `src/screens/` | App screens |
| `src/components/ui/` | Fx UI primitives shared by the screens |
| `src/theme/` | Theme tokens and `ThemeProvider` |
| `patches/` | patch-package patches applied on install |

## More documentation

- `docs/PRIMITIVES.md`: reference for the Fx UI primitives.
- `CHANGELOG.md`: release history.

## Fonts

The app bundles Inter Tight and JetBrains Mono (`assets/fonts/`), both under the SIL Open
Font License 1.1. The licence texts are in `assets/licenses/`.

## Third-party code

`patches/react-native-ble-manager+11.7.1.patch` is a patch-package patch for
[react-native-ble-manager](https://github.com/innoveit/react-native-ble-manager) 11.7.1. It
holds lines of that package and is therefore derived from it. The package is licensed under
the Apache License 2.0, and the patch stays under that licence; the MIT licence of the app
does not apply to it. The licence text is the `LICENSE` file of the package
(`node_modules/react-native-ble-manager/LICENSE` after install).
