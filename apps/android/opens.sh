#!/usr/bin/env bash
# Installs the app on the connected phone or emulator, and checks that the site opens in it.
set -euo pipefail
adb logcat -c
adb install -r "$1"
adb shell am start -W -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n work.kaisha.app/.LauncherActivity
for _ in $(seq 30); do
  sleep 2
  if adb logcat -d -s AndroidRuntime:E | grep -A25 'Process: work.kaisha.app'; then
    echo "It crashed." >&2
    exit 1
  fi
  if adb shell dumpsys activity activities | grep 'topResumedActivity.*com.android.chrome'; then
    echo "It opened."
    exit 0
  fi
done
echo "It never showed the site." >&2
adb shell dumpsys activity activities | grep topResumedActivity >&2
exit 1
