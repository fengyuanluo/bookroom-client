#!/usr/bin/env bash
# CI runner for the Android emulator lane (invoked as a single-line command from
# reactivecircus/android-emulator-runner, which runs `script:` line-by-line via sh -c).
set -euo pipefail

PKG="com.bookroom.reader"

echo "=== 1. Cold-launch smoke test on R8-minified RELEASE APK ==="
adb install -r "$RELEASE_APK"
adb logcat -c
adb shell am start -W -n "$PKG/.MainActivity"
sleep 10

PID=$(adb shell pidof "$PKG" 2>/dev/null | tr -d '\r' || true)
adb logcat -d -s AndroidRuntime:E DEBUG:E RustStdoutStderr:E tauri:E chromium:E > /tmp/release-launch.log || true

if [ -z "$PID" ]; then
  echo "::error::Release APK crashed on cold launch!"
  cat /tmp/release-launch.log
  exit 1
fi
echo "Release APK alive after 10s with PID=$PID"

if grep -Fq "FATAL EXCEPTION" /tmp/release-launch.log; then
  echo "::error::FATAL EXCEPTION detected in release APK logcat!"
  cat /tmp/release-launch.log
  exit 1
fi

adb uninstall "$PKG"

echo "=== 2. Debug APK CDP E2E tests ==="
adb install -r "$APK"
cd apps/readest-app
pnpm test:android
