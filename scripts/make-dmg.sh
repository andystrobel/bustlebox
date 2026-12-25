#!/bin/zsh
# Signs the built app (Developer ID if available, else ad-hoc), packs a DMG and
# notarizes it when the keychain profile "bustlebox-notary" exists.
set -euo pipefail
ROOT=${0:A:h:h}
BUNDLE="$ROOT/app/src-tauri/target/release/bundle"
APP="$BUNDLE/macos/Bustlebox.app"
VERSION=$(node -p "require('$ROOT/app/src-tauri/tauri.conf.json').version")
IDENTITY=$(security find-identity -v -p codesigning | sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p' | head -1)
PROFILE=bustlebox-notary

# This script only packs what `pnpm tauri build --bundles app` built. A stale bundle
# would go out under the new version number: clients install it, still run the old
# version and are offered the "update" again and again. Refuse that.
BUILT=$(defaults read "$APP/Contents/Info.plist" CFBundleShortVersionString 2>/dev/null || echo none)
if [[ "$BUILT" != "$VERSION" ]]; then
  echo "ERROR: the built app is $BUILT, tauri.conf.json says $VERSION." >&2
  echo "Build first: cd app && RUSTFLAGS=\"--remap-path-prefix=\$HOME=~\" PATH=\$HOME/.cargo/bin:\$PATH pnpm tauri build --bundles app" >&2
  exit 1
fi

# The background service runs as its own small app bundle (Node.js inside), so
# macOS shows it as "Bustlebox" with the icon in System Settings (screen
# recording, accessibility) instead of a bare "node".
SERVER="$APP/Contents/Resources/server"
SVC="$SERVER/Bustlebox Service.app"
if [[ -f "$SERVER/node" ]]; then
  rm -rf "$SVC"
  mkdir -p "$SVC/Contents/MacOS" "$SVC/Contents/Resources"
  mv "$SERVER/node" "$SVC/Contents/MacOS/Bustlebox Service"
  cp "$ROOT/app/src-tauri/icons/icon.icns" "$SVC/Contents/Resources/AppIcon.icns"
  cat > "$SVC/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>app.bustlebox.service</string>
  <key>CFBundleName</key><string>Bustlebox Service</string>
  <key>CFBundleDisplayName</key><string>Bustlebox Service</string>
  <key>CFBundleExecutable</key><string>Bustlebox Service</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>LSUIElement</key><true/>
</dict></plist>
PLIST
fi

if [[ -n "$IDENTITY" ]]; then
  echo "signing with: $IDENTITY"
  # Node.js needs JIT under the hardened runtime: same entitlements as the official build.
  codesign --force --options runtime --timestamp --entitlements "$ROOT/scripts/service.entitlements" --sign "$IDENTITY" "$SVC"
  # The app itself needs the microphone entitlement (voice calls, dictation).
  codesign --force --options runtime --timestamp --entitlements "$ROOT/scripts/app.entitlements" --sign "$IDENTITY" "$APP/Contents/MacOS/bustlebox"
  codesign --force --options runtime --timestamp --entitlements "$ROOT/scripts/app.entitlements" --sign "$IDENTITY" "$APP"
else
  echo "no Developer ID found, signing ad-hoc"
  codesign --force --deep --sign - "$APP"
fi
codesign --verify --deep --strict "$APP"
# Without it the microphone is denied silently (no prompt): stop instead of shipping that.
if [[ -n "$IDENTITY" ]] && ! codesign -d --entitlements - "$APP" 2>/dev/null | grep -q "com.apple.security.device.audio-input"; then
  echo "error: the app is missing the microphone entitlement" >&2
  exit 1
fi

rm -rf "$BUNDLE/dmg-stage" && mkdir -p "$BUNDLE/dmg-stage" "$BUNDLE/dmg"
cp -R "$APP" "$BUNDLE/dmg-stage/"
ln -s /Applications "$BUNDLE/dmg-stage/Applications"
OUT="$BUNDLE/dmg/Bustlebox_${VERSION}_aarch64.dmg"
hdiutil create -volname Bustlebox -srcfolder "$BUNDLE/dmg-stage" -ov -format UDZO "$OUT" >/dev/null
rm -rf "$BUNDLE/dmg-stage"
if [[ -n "$IDENTITY" ]]; then
  codesign --force --timestamp --sign "$IDENTITY" "$OUT"
  if xcrun notarytool history --keychain-profile "$PROFILE" >/dev/null 2>&1; then
    echo "notarizing …"
    xcrun notarytool submit "$OUT" --keychain-profile "$PROFILE" --wait
    xcrun stapler staple "$OUT"
    spctl -a -t open --context context:primary-signature -v "$OUT" || true
  else
    echo "NOTE: keychain profile '$PROFILE' missing, DMG is signed but not notarized"
  fi
fi

# Update package for the in-app updater (tauri-plugin-updater): the signed app as
# tar.gz, signed with the updater key from the keychain, plus latest.json.
# UPDATE_DIR (optional): where the update address is served from.
UPD="$BUNDLE/updater" && rm -rf "$UPD" && mkdir -p "$UPD"
if UPDATER_KEY=$(security find-generic-password -s bustlebox-updater-key -w 2>/dev/null); then
  [[ -n "$IDENTITY" ]] && xcrun stapler staple "$APP" >/dev/null 2>&1 || true
  TAR="Bustlebox_${VERSION}_aarch64.app.tar.gz"
  COPYFILE_DISABLE=1 tar -czf "$UPD/$TAR" -C "$BUNDLE/macos" Bustlebox.app
  (cd "$ROOT/app" && TAURI_SIGNING_PRIVATE_KEY="$UPDATER_KEY" TAURI_SIGNING_PRIVATE_KEY_PASSWORD="" pnpm -s tauri signer sign "$UPD/$TAR" >/dev/null)
  # latest.json for one address the update package is downloaded from.
  manifest() {
    node -e '
      const [dir, tar, version, url, out] = process.argv.slice(1);
      const fs = require("fs");
      const signature = fs.readFileSync(`${dir}/${tar}.sig`, "utf8").trim();
      const manifest = { version, pub_date: new Date().toISOString(), platforms: { "darwin-aarch64": { signature, url } } };
      fs.writeFileSync(out, JSON.stringify(manifest, null, 2) + "\n");
    ' "$UPD" "$TAR" "$VERSION" "$1" "$2"
  }
  # UPDATE_DIR needs UPDATE_BASE_URL: the address that folder is served from.
  if [[ -n "${UPDATE_DIR:-}" ]]; then
    if [[ -z "${UPDATE_BASE_URL:-}" ]]; then
      echo "ERROR: UPDATE_DIR needs UPDATE_BASE_URL (the address UPDATE_DIR is served from)." >&2
      exit 1
    fi
    manifest "$UPDATE_BASE_URL/$TAR" "$UPD/latest.json"
    mkdir -p "$UPDATE_DIR"
    cp "$UPD/$TAR" "$UPDATE_DIR/"
    cp "$UPD/latest.json" "$UPDATE_DIR/latest.json"   # last: clients only see a complete update
    echo "update published to $UPDATE_DIR"
  fi
  # GITHUB_RELEASE=1: also publish a GitHub release, the updater's second address
  # (tauri.conf.json). Needs the gh CLI, logged in with write access to the repository.
  if [[ "${GITHUB_RELEASE:-}" == 1 ]]; then
    REPO=${GITHUB_REPO:-andystrobel/bustlebox}
    mkdir -p "$UPD/github"
    manifest "https://github.com/$REPO/releases/download/v$VERSION/$TAR" "$UPD/github/latest.json"
    gh release create "v$VERSION" "$OUT" "$UPD/$TAR" "$UPD/github/latest.json" \
      --repo "$REPO" --title "Bustlebox $VERSION" --generate-notes
    echo "GitHub release v$VERSION published to $REPO"
  fi
else
  echo "NOTE: keychain item 'bustlebox-updater-key' missing, no update package"
fi
echo "$OUT"
