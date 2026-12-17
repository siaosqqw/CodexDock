#!/bin/bash
# Both native and Universal images are built from the same signed app as the updater.
set -euo pipefail
target=$1
arch=$2
version=$(node -p 'require("./package.json").version')
root="target/$target/release/bundle/macos"
app="$root/CodexDock.app"
test "$(/usr/bin/plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist")" = "$version"
test "$(/usr/bin/plutil -extract CFBundleIdentifier raw "$app/Contents/Info.plist")" = "io.github.siaosqqw.codexdock"
test "$(/usr/bin/plutil -extract LSMinimumSystemVersion raw "$app/Contents/Info.plist")" = "12.0"
codesign --force --sign - "$app/Contents/MacOS/cockpit-cli-bundled"
codesign --force --sign - "$app"
codesign --verify --deep --strict "$app"
mkdir -p packages
image="CodexDock_${version}_${arch}.dmg"
node scripts/release/package-local-dmg.cjs --app "$app" --output "$root/$image"
mv "$root/$image" packages/
archive="packages/CodexDock_${arch}.app.tar.gz"
COPYFILE_DISABLE=1 tar -czf "$archive" -C "$root" CodexDock.app
verify=$(mktemp -d)
trap 'rm -rf "$verify"' EXIT
tar -xzf "$archive" -C "$verify"
codesign --verify --deep --strict "$verify/CodexDock.app"
