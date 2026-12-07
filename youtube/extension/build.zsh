#!/bin/zsh
set -eu -o pipefail
cd "${0:A:h}"
target=brave
case "$#:${1-}" in
  0:) ;;
  1:brave|1:firefox) target=$1 ;;
  *) print -u2 'Usage: build.zsh [brave|firefox]'; exit 2 ;;
esac
command -v node >/dev/null || { print -u2 'Van TV build requires Node.js.'; exit 1; }
mkdir -p dist
staging=$(/usr/bin/mktemp -d "$PWD/dist/.build.XXXXXX")
trap '/bin/rm -rf "$staging"' EXIT
node build/generate-config.mjs "${CASTIT_LOCAL_CONFIG:-../local.json}" "$staging" "$target"
/bin/cp config.js "$staging/"
/bin/cp -R background popup content youtube theme playback "$staging/"
for entry in "platforms/$target/"*(D); do
  [[ ${entry:t} == manifest.json ]] || /bin/cp -R "$entry" "$staging/"
done

# Publish only after validation and packaging succeed; these outputs contain local config.
if [[ $target == brave ]]; then
  # Chromium requires raster icons. Render the shared source at build time.
  /usr/bin/sips -s format png icon.svg --out "$staging/icon.png" >/dev/null
  mkdir -p dist/brave
  /bin/rm -rf dist/brave/*(N)
  /bin/cp -R "$staging/." dist/brave/
  printf '%s\n' "$PWD/dist/brave"
else
  /bin/cp icon.svg "$staging/"
  (
    cd "$staging"
    /usr/bin/zip -X -q -r -D van-tv.xpi manifest.json background popup content youtube theme playback *.js icon.svg
  )
  mkdir -p dist/firefox/unpacked
  /bin/rm -rf dist/firefox/unpacked/*(N)
  /bin/mv -f "$staging/van-tv.xpi" dist/firefox/van-tv.xpi
  /bin/cp -R "$staging/." dist/firefox/unpacked/
  printf '%s\n' "$PWD/dist/firefox/van-tv.xpi"
fi
