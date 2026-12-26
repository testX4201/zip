#!/bin/bash
set -eu
cd "$(dirname "$0")"
app="$1"/Contents
base="$app/Resources/Engine"
mkdir -p "$app/Helpers" "$base"/{app/{headless,controls},zip,node_modules/@koromix,licenses}
node_bin="$(command -v node)"
[ "$(node -p 'process.platform+" "+process.arch+" "+process.versions.node')" = "darwin arm64 24.24.0" ] || { echo "Build with Node.js v24.24.0 for Apple silicon"; exit 1; }
cp "$node_bin" "$app/Helpers/ZipEngine"
cp "$(dirname "$node_bin")/../LICENSE" "$base/licenses/Node.txt"
cp ../LICENSE "$base/licenses/Opensky.txt"
cp engine.cjs agent.cjs prompt.cjs search.cjs motion.cjs diagram.cjs lock.cjs instant.cjs loop_intel.cjs "$base/zip/"
cp ../app/{chat-completions,chat-stream,conversation,speech,realtime,zoom,commands,shortcuts,languages,native,input-guard,windows-apps,linux,gnome,wayland}.js ../app/phrases.json "$base/app/"
cp ../app/headless/{runner,open,capture,target}.js "$base/app/headless/"
cp ../app/controls/{mac,front,cost,question,map}.js "$base/app/controls/"
cp -R ../node_modules/{koffi,ws} "$base/node_modules/"
cp -R ../node_modules/@koromix/koffi-darwin-arm64 "$base/node_modules/@koromix/"
cp ../node_modules/ws/LICENSE "$base/licenses/ws.txt"
cp ../node_modules/koffi/LICENSE.txt "$base/licenses/Koffi.txt"
