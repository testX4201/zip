#!/bin/bash
set -e
cd "$(dirname "$0")"
mkdir -p Checks.app/Contents/{MacOS,Resources}
cp Resources/Orbit.jpg Checks.app/Contents/Resources/
cp Info.plist Checks.app/Contents/Info.plist
plutil -replace CFBundleIdentifier -string dev.zip.test Checks.app/Contents/Info.plist
bash embed.sh Checks.app
# Everything except the app's own entry point.
bash swift.sh $(ls Sources/*.swift | grep -v ZipApp.swift) Tests/Checks.swift Tests/MenuBarChecks.swift -o Checks.app/Contents/MacOS/Zip
Checks.app/Contents/MacOS/Zip "$@"
