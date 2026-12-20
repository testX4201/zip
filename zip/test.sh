#!/bin/bash
set -e
cd "$(dirname "$0")"
mkdir -p Checks.app/Contents/{MacOS,Resources}
cp Resources/Orbit.jpg Checks.app/Contents/Resources/
cp Info.plist Checks.app/Contents/Info.plist
plutil -replace CFBundleIdentifier -string dev.zip.test Checks.app/Contents/Info.plist
bash embed.sh Checks.app
bash swift.sh Sources/{MenuBar,Compact,Automation,Engine,Provider,Probe,Connect,Sight,Speculative,Voice,Session,Live,Screen}.swift Tests/Checks.swift Tests/MenuBarChecks.swift -o Checks.app/Contents/MacOS/Zip
Checks.app/Contents/MacOS/Zip "$@"
