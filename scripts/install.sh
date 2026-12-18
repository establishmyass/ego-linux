#!/usr/bin/env bash
set -euo pipefail

repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
root=${EGO_LINUX_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/ego-linux}
mkdir -p "$root" "$HOME/.local/bin" "$HOME/.agents/skills" "$HOME/.codex/skills"
root=$(cd "$root" && pwd)

command -v node >/dev/null || { echo 'Node.js 22+ is required' >&2; exit 1; }
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' || {
  echo 'Node.js 22+ is required' >&2; exit 1;
}
node -e 'import(process.argv[1]).then(m => console.log("Chromium:", m.chromiumBinary()))' "$repo/src/chromium.js"

for path in "$HOME/.local/bin/ego-browser" "$HOME/.agents/skills/ego-browser-linux" "$HOME/.codex/skills/ego-browser-linux"; do
  if [[ -e $path && ! -L $path ]]; then
    echo "Move the existing path before installing: $path" >&2
    exit 1
  fi
done

stage=$(mktemp -d "$root/.runtime.XXXXXX")
source_dir=
backup=
cleanup() {
  rm -rf "$stage"
  [[ -z $source_dir ]] || rm -rf "$source_dir"
  if [[ -n $backup && -d $backup ]]; then
    rm -rf "$root/runtime"
    mv "$backup" "$root/runtime"
  fi
}
trap cleanup EXIT

if [[ -n ${EGO_LINUX_SDK_OUT:-} ]]; then
  sdk_out=$EGO_LINUX_SDK_OUT
else
  command -v git >/dev/null || { echo 'git is required to fetch ego-lite' >&2; exit 1; }
  command -v npm >/dev/null || { echo 'npm is required to build ego-lite' >&2; exit 1; }
  source_dir=$(mktemp -d "$root/.source.XXXXXX")
  read -r sdk_revision < "$repo/scripts/ego-lite-revision"
  git clone --quiet https://github.com/citrolabs/ego-lite.git "$source_dir"
  git -C "$source_dir" checkout --quiet "$sdk_revision"
  (cd "$source_dir/package/ego-browser" && npm ci --no-audit --no-fund && npm run build)
  sdk_out=$source_dir/package/ego-browser/dist/out
fi
[[ -f $sdk_out/index.js && -f $sdk_out/ego-browser/SKILL.md ]] || {
  echo "SDK bundle and guide are required in $sdk_out" >&2; exit 1;
}
cp -a "$repo/bin" "$repo/src" "$repo/package.json" "$stage/"
mkdir -p "$stage/skills"
cp -a "$repo/skills/ego-browser-linux" "$stage/skills/"
cp -a "$sdk_out" "$stage/sdk"

if [[ -e $root/runtime ]]; then
  backup=$(mktemp -d "$root/.previous.XXXXXX")
  rmdir "$backup"
  mv "$root/runtime" "$backup"
fi
mv "$stage" "$root/runtime"
ln -sfn "$root/runtime/bin/ego-browser" "$HOME/.local/bin/ego-browser"
ln -sfn "$root/runtime/skills/ego-browser-linux" "$HOME/.agents/skills/ego-browser-linux"
ln -sfn "$root/runtime/skills/ego-browser-linux" "$HOME/.codex/skills/ego-browser-linux"
[[ -z $backup ]] || rm -rf "$backup"

"$HOME/.local/bin/ego-browser" doctor
echo "Installed. Add $HOME/.local/bin to PATH if needed."
