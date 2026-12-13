# Open Fluxbot App — Android Development Setup

## 1. Install Android Studio

Download from https://developer.android.com/studio and run the installer.

During setup, accept defaults. It will install:
- Android SDK
- Android SDK Platform-Tools
- Android Emulator (optional — you'll use a real phone)

Then add CMake 3.31.6: SDK Manager, SDK Tools tab, tick "Show Package Details", and under CMake tick
3.31.6. The build pins this version for the native libraries (`fluxbotCmakeVersion` in
`android/gradle.properties`), since the 3.22.1 they ask for by default loops on Windows.

## 2. Set Environment Variables

Open **System Environment Variables** (Win+S → "environment variables"):

- Add `ANDROID_HOME` = `%LOCALAPPDATA%\Android\Sdk`
- Add to `Path`:
  - `%ANDROID_HOME%\platform-tools`
  - `%ANDROID_HOME%\tools`

Verify in a **new** PowerShell window:
```powershell
adb --version
```

## 3. Install Dependencies

From PowerShell (not WSL — npm needs Windows filesystem access):

```powershell
cd <repo>\fluxbot-app
npm install
```

## 4. Enable Developer Mode on Phone

1. Settings → About Phone → tap **Build Number** 7 times
2. Settings → Developer Options → enable **USB Debugging**
3. Plug phone in via USB, accept the debugging prompt

Verify the phone is visible:
```powershell
adb devices
```
Should show your device ID with `device` status.

## 5. Build & Run

```powershell
cd <repo>\fluxbot-app
npx react-native run-android
```

First build takes a few minutes (Gradle downloads dependencies). Subsequent builds are fast.

The app will install and launch on your phone. Metro bundler stays running — code changes hot-reload automatically.

## 6. Run Tests

```powershell
npm test
```

## 7. Generate Release APK

When you want a standalone APK (no USB required):

```powershell
cd android
.\gradlew assembleRelease
```

APK output: `android/app/build/outputs/apk/release/app-release.apk`

Transfer to phone and install (may need to allow "Install from unknown sources").

The release app id is `org.openfluxbot.app`; debug builds add `.debug`, so the two install side
by side. A release build is signed with the key named by an untracked properties file (see the
comment above `signingConfigs` in `android/app/build.gradle`); without it, Gradle falls back to
the public debug key (`android/app/debug.keystore`), which is fine for testing but must never be
used for an APK you distribute. `scripts/build-release-apk.sh` builds a release-signed APK, refuses
to fall back to the debug key, and copies it out as `dist/Fluxbot.apk`.

## Troubleshooting

- **"SDK location not found"**: Create `android/local.properties` with:
  ```
  sdk.dir=<path to your Android SDK, with each backslash doubled>
  ```
- **Gradle build fails**: Try `cd android && .\gradlew clean` then rebuild
- **`ninja: error: manifest 'build.ninja' still dirty after 100 tries`** (in
  `react-native-reanimated` or `react-native-worklets`): the build is using CMake 3.22.1, which loops on
  Windows. Check that CMake 3.31.6 is installed in the SDK (section 1) and that
  `android/gradle.properties` still sets `fluxbotCmakeVersion`, delete the libraries' `android/.cxx`
  folders under `node_modules`, and rebuild.
- **Phone not detected**: Try a different USB cable (some are charge-only), or enable wireless debugging
- **WSL note**: Run all npm/build commands from PowerShell, not WSL. The Windows filesystem permissions block npm from WSL.

## Checks Before a Commit

`npm install` does not set up git hooks. Run these by hand:

Before a commit:
- `npx lint-staged`: ESLint on staged `.ts`/`.tsx`/`.js`/`.jsx` files (`--max-warnings 0`) and Jest on the tests related to them
- `npx tsc --noEmit` project-wide

Before a push:
- Full Jest suite (`npx jest --bail`)
