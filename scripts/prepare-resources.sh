#!/bin/zsh
# Puts the bundled server and an official Node.js build into the Tauri resources.
set -euo pipefail
ROOT=${0:A:h:h}
NODE_VERSION=v24.18.0
RES="$ROOT/app/src-tauri/resources"
CACHE="$ROOT/.cache/node-$NODE_VERSION-darwin-arm64"
mkdir -p "$RES" "$ROOT/.cache"
if [[ ! -x "$CACHE/bin/node" ]]; then
  cd "$ROOT/.cache"
  curl -sSfO "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-darwin-arm64.tar.gz"
  curl -sSf "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt" | grep " node-$NODE_VERSION-darwin-arm64.tar.gz\$" | shasum -a 256 -c -
  tar xzf "node-$NODE_VERSION-darwin-arm64.tar.gz" && rm "node-$NODE_VERSION-darwin-arm64.tar.gz"
fi
cp "$CACHE/bin/node" "$RES/node"
(cd "$ROOT/server" && node build.mjs >/dev/null)
cp "$ROOT/server/dist/server.mjs" "$RES/server.mjs"
# The web app for phone and browser (served by the hub, concept 3.18).
rm -rf "$RES/web" && cp -R "$ROOT/app/dist" "$RES/web"
echo "resources ready: $(du -sh "$RES" | cut -f1)"
