#!/usr/bin/env bash
set -euo pipefail

if [ $# -ne 2 ]; then
  echo "usage: $0 <linux/amd64 image> <linux/arm64 image>" >&2
  exit 2
fi

work=$(mktemp -d)
containers=()
account_files=(etc/passwd etc/group etc/shadow etc/gshadow)
cleanup() {
  if [ ${#containers[@]} -gt 0 ]; then docker rm "${containers[@]}" >/dev/null || true; fi
  rm -rf "$work"
}
trap cleanup EXIT

fail() {
  echo "::error::$*" >&2
  exit 1
}

check_image() {
  local image=$1 arch=$2 native_target=$3
  local root=$work/$arch base_root=$work/$arch-base

  local config
  config=$(docker image inspect --format '{{.Os}}/{{.Architecture}} user={{.Config.User}} entrypoint={{json .Config.Entrypoint}} cmd={{json .Config.Cmd}}' "$image")
  local expected="linux/$arch user=10001 entrypoint=[\"resolay-server\"] cmd=[\"serve\"]"
  [ "$config" = "$expected" ] || fail "$image is configured as '$config', expected '$expected'"

  local base container
  base=$(docker create --pull=always --platform "linux/$arch" node:26-slim)
  containers+=("$base")
  mkdir "$base_root"
  docker export "$base" | tar --extract --directory "$base_root" etc

  container=$(docker create --platform "linux/$arch" "$image")
  containers+=("$container")
  mkdir "$root"
  docker export "$container" | tar --extract --directory "$root" etc usr/local/bin/resolay-server app

  local file
  for file in "${account_files[@]}"; do
    [ "$(grep --count '^resolay:' "$root/$file")" = 1 ] || fail "$image must have one resolay entry in /$file"
    diff "$base_root/$file" <(sed '/^resolay:/d' "$root/$file") || fail "$image changed base accounts in /$file"
  done
  for file in etc/subuid etc/subgid; do
    if [ -e "$base_root/$file" ] || [ -e "$root/$file" ]; then
      [ -f "$base_root/$file" ] && [ -f "$root/$file" ] || fail "$image changed whether /$file exists"
      diff "$base_root/$file" <(sed '/^resolay:/d' "$root/$file") || fail "$image changed base accounts in /$file"
    fi
  done

  grep --quiet '^resolay:x:10001:10001:' "$root/etc/passwd" || fail "$image has no resolay user with uid 10001 in /etc/passwd"
  grep --quiet '^resolay:x:10001:' "$root/etc/group" || fail "$image has no resolay group with gid 10001 in /etc/group"
  [ "$(readlink "$root/usr/local/bin/resolay-server")" = /app/dist/cli/main.js ] || fail "$image does not link resolay-server to /app/dist/cli/main.js"
  [ -x "$root/app/dist/cli/main.js" ] || fail "$image has no executable /app/dist/cli/main.js"

  local native_modules
  native_modules=$(cd "$root/app/node_modules" && find . -name '*.node' | sort)
  [ -n "$native_modules" ] || fail "$image has no native module in /app/node_modules"
  local foreign
  foreign=$(grep --invert-match "\.$native_target\.node$" <<<"$native_modules" || true)
  [ -z "$foreign" ] || fail "$image carries native modules that are not built for $native_target: $foreign"

  echo "$image ($arch):"
  echo "$native_modules"
  echo "${native_modules//$native_target/TARGET}" >"$work/$arch.native-modules"
}

check_image "$1" amd64 linux-x64-gnu
check_image "$2" arm64 linux-arm64-gnu

diff "$work/amd64.native-modules" "$work/arm64.native-modules" \
  || fail "the linux/amd64 and linux/arm64 images do not carry the same native modules"
