#!/usr/bin/env bash
# Wrap workdir/salvo.webhapp in Kangaroo and build an installer for this OS.
# Needs Node 22+ and git. Run ./pack-webhapp.sh first.
#
#   ./electron/build.sh linux | win | mac-arm64 | mac-x64
#
# Installers end up in electron/dist/.
set -euo pipefail
cd "$(dirname "$0")"

# Pinned commit of holochain/kangaroo-electron, branch main-0.7. When moving it,
# compare its kangaroo.config.ts `bins` block with ours.
KANGAROO_REV=11367c77c3d85c3cf6c0677a720c30c2435b049d
TARGET=${1:?usage: build.sh linux|win|mac-arm64|mac-x64}
case "$TARGET" in
  linux) FLAGS=(--linux) ;;
  win) FLAGS=(--win) ;;
  mac-arm64) FLAGS=(--mac --arm64) ;;
  mac-x64) FLAGS=(--mac --x64) ;;
  *) echo "unknown target $TARGET" >&2; exit 1 ;;
esac
[[ -f ../workdir/salvo.webhapp ]] || { echo "run ./pack-webhapp.sh first" >&2; exit 1; }

yarn() { npx --yes yarn@1.22.22 "$@"; }

mkdir -p .kangaroo dist
cd .kangaroo
if [[ ! -d .git ]]; then
  git init -q
  git remote add origin https://github.com/holochain/kangaroo-electron
fi
git fetch -q --depth 1 origin "$KANGAROO_REV"
git checkout -qf "$KANGAROO_REV"

cp ../kangaroo.config.ts .
cp ../../workdir/salvo.webhapp pouch/
# Without this, electron-builder would point update metadata at Kangaroo's repo.
cat >> templates/electron-builder-template.yml <<'YML'
publish:
  provider: github
  owner: ConorTttttt
  repo: salvo
YML

yarn install --frozen-lockfile
yarn fetch:binaries
yarn build
rm -rf dist
yarn electron-builder "${FLAGS[@]}" --config electron-builder.yml --publish never
# Lets the .deb run on Ubuntu 24.04+, which restricts Electron's sandbox.
[[ "$TARGET" != linux ]] || node scripts/extend-deb-postinst.mjs >/dev/null

for f in dist/*.AppImage dist/*.deb dist/*.dmg dist/*-setup.exe; do
  [[ ! -f "$f" ]] || cp "$f" ../dist/
done
ls -l ../dist
