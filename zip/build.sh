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
  # macOS remembers permissions by who signed the app, so sign every build the same way. A
  # certificate made on this Mac isn't trusted anywhere else, which is why -v would leave it out.
  SIGN_ID="$(security find-identity -p codesigning 2>/dev/null | sed -n 's/.*) \([0-9A-F]\{40\}\) "Zip Local Signing".*/\1/p' | head -n 1)"
fi
if [ -z "$SIGN_ID" ]; then
  SIGN_ID="$(security find-identity -v -p codesigning 2>/dev/null | sed -n 's/.*"\(Apple Development:[^"]*\)".*/\1/p' | head -n 1)"
fi
if [ -n "$SIGN_ID" ]; then
  codesign -f -s "$SIGN_ID" --options runtime --entitlements Audio.plist Zip.app
else
  codesign -f -s - --options runtime --entitlements Audio.plist Zip.app
fi
codesign --verify --strict Zip.app
