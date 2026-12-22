#!/bin/bash
set -e
cd "$(dirname "$0")"
mkdir -p .modules
export SDKROOT=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
if [ ! -d "$SDKROOT" ]; then unset SDKROOT; export SDKROOT="$(xcrun --sdk macosx --show-sdk-path)"; fi
swiftc -module-cache-path "$PWD/.modules" -O -wmo -swift-version 5 -target arm64-apple-macos26.0 -parse-as-library "$@"
