#!/bin/zsh
set -eu -o pipefail
cd "${0:A:h}"
target=firefox
case "$#:${1-}" in
  0:) ;;
  1:--chromium) target=chromium ;;
  *) print -u2 'Usage: build.zsh [--chromium]'; exit 2 ;;
esac
command -v node >/dev/null || { print -u2 'Van TV build requires Node.js.'; exit 1; }
mkdir -p dist
staging=$(/usr/bin/mktemp -d "$PWD/dist/.build.XXXXXX")
trap '/bin/rm -rf "$staging"' EXIT
node build/generate-config.mjs "${CASTIT_LOCAL_CONFIG:-../local.json}" "$staging" "$target"
/bin/cp config.js icon.svg "$staging/"
/bin/cp -R background popup content youtube theme playback "$staging/"
if [[ $target == chromium ]]; then
  # Chromium requires raster icons. Render the shared source at build time.
  /usr/bin/sips -s format png icon.svg --out "$staging/icon.png" >/dev/null
  /bin/rm "$staging/background/page.html" "$staging/icon.svg"
  mkdir -p dist/chromium
  /bin/rm -rf dist/chromium/*(N)
  /bin/cp -R "$staging/." dist/chromium/
  printf '%s\n' "$PWD/dist/chromium"
  exit
fi
/bin/rm "$staging/background/worker.mjs"
(
  cd "$staging"
  /usr/bin/zip -X -q -r -D van-tv.xpi manifest.json background popup content youtube theme playback *.js icon.svg
)
# Publish only after validation and packaging succeed; these outputs contain local config.
mkdir -p dist/extension
/bin/rm -rf dist/extension/*(N)
/bin/mv -f "$staging/van-tv.xpi" dist/van-tv.xpi
/bin/cp -R "$staging/." dist/extension/
printf '%s\n' "$PWD/dist/van-tv.xpi"
