#!/bin/bash
set -e
cd "$(dirname "$0")"
app="Zip.app/Contents"
mkdir -p "$app/MacOS" "$app/Resources"
cp Info.plist "$app/Info.plist"
cp Resources/{Orbit.jpg,Zip.icns} "$app/Resources/"
bash embed.sh Zip.app
bash swift.sh Sources/*.swift -o "$app/MacOS/Zip"
SIGN_ID="${ZIP_SIGN_IDENTITY:-}"
if [ -z "$SIGN_ID" ]; then
  SIGN_ID="$(security find-identity -v -p codesigning 2>/dev/null | sed -n 's/.*"\(Apple Development:[^"]*\|Zip Local Sign[^"]*\)".*/\1/p' | head -n 1)"
fi
if [ -n "$SIGN_ID" ]; then
  codesign -f -s "$SIGN_ID" --options runtime --entitlements Audio.plist Zip.app
else
  codesign -f -s - --options runtime --entitlements Audio.plist Zip.app
fi
codesign --verify --strict Zip.app
