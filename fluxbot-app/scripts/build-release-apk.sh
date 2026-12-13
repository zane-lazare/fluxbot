#!/usr/bin/env bash
# Build the signed release APK and copy it out as Fluxbot.apk, the fixed name which the
# README's download link expects on each GitHub release.
#
#   scripts/build-release-apk.sh [output-dir]      (default: fluxbot-app/dist/)
#
# Needs the release signing properties (see android/app/build.gradle): the path in
# FLUXBOT_SIGNING_PROPERTIES, or .config/fluxbot/release.properties in the home folder (the
# Windows one when the Windows Gradle wrapper does the build, see below). The build fails
# rather than fall back to the debug key, so a published APK is always release-signed.
set -euo pipefail

app="$(cd "$(dirname "$0")/.." && pwd)"
out="${1:-$app/dist}"

# WSL on a Windows drive: the npm tree is Windows-owned, so run the Windows Gradle wrapper.
windows_gradle=
if grep -qi microsoft /proc/version 2>/dev/null && [[ "$app" == /mnt/* ]]; then windows_gradle=1; fi

props="${FLUXBOT_SIGNING_PROPERTIES:-}"
if [ -z "$props" ]; then
    home="$HOME"
    if [ -n "$windows_gradle" ]; then
        home="$(wslpath "$(cd /mnt/c && cmd.exe /c "echo %USERPROFILE%" 2>/dev/null | tr -d '\r')")"
    fi
    props="$home/.config/fluxbot/release.properties"
fi
[ -f "$props" ] || { echo "release signing properties not found: $props" >&2; exit 1; }
# Resolve links: a git worktree may link the folder in, and Windows tools cannot follow a WSL link.
props="$(realpath "$props")"

cd "$app/android"
# Always rebuild the JS bundle: the React Native Gradle plugin tracks only .js/.jsx/.ts/.tsx
# files for it, so a change to package.json alone (e.g. a version bump, shown in the app from
# package.json) would otherwise ship the previous bundle.
rebundle=":app:createBundleReleaseJsAndAssets --rerun"
if [ -n "$windows_gradle" ]; then
    # AGP needs JDK 17; use Android Studio's bundled one when present, passed through WSLENV.
    jbr="/mnt/c/Program Files/Android/Android Studio/jbr"
    if [ -z "${ANDROID_JAVA_HOME:-}" ] && [ -d "$jbr" ]; then ANDROID_JAVA_HOME="$(wslpath -w "$jbr")"; fi
    if [ -n "${ANDROID_JAVA_HOME:-}" ]; then
        export JAVA_HOME="$ANDROID_JAVA_HOME"
        export WSLENV="${WSLENV:+$WSLENV:}JAVA_HOME/w"
    fi
    cmd.exe /c "gradlew.bat $rebundle assembleRelease -PfluxbotRequireReleaseSigning -PfluxbotSigningProperties=$(wslpath -w "$props")"
else
    ./gradlew $rebundle assembleRelease -PfluxbotRequireReleaseSigning "-PfluxbotSigningProperties=$props"
fi

mkdir -p "$out"
cp app/build/outputs/apk/release/app-release.apk "$out/Fluxbot.apk"
echo "$out/Fluxbot.apk"
