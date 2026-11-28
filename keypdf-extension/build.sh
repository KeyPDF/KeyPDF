#!/bin/sh
# Build the two store packages from this one source folder:
#   dist/keypdf-extension-chrome.zip   (manifest.json — MV3 service worker)
#   dist/keypdf-extension-firefox.zip  (manifest.firefox.json — MV3 event page + gecko id)
# The Firefox package is a SEPARATE edition: same code, its own manifest.
set -e
cd "$(dirname "$0")"
rm -rf dist
mkdir -p dist/chrome dist/firefox

FILES="background.js popup.html popup.js viewer.html viewer.js icon-16.png icon-32.png icon-48.png icon-128.png icon.png"

for f in $FILES; do
  cp "$f" dist/chrome/
  cp "$f" dist/firefox/
done
cp manifest.json dist/chrome/manifest.json
cp manifest.firefox.json dist/firefox/manifest.json

(cd dist/chrome && zip -qr ../keypdf-extension-chrome.zip .)
(cd dist/firefox && zip -qr ../keypdf-extension-firefox.zip .)
echo "built:"
ls -la dist/*.zip
