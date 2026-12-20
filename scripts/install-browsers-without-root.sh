#!/usr/bin/env bash
set -euo pipefail

if [ $# -lt 2 ]; then
  echo "usage: $0 <directory for the browsers and their system libraries> <browser>..." >&2
  exit 2
fi

mkdir -p "$1"
libs=$(cd "$1" && pwd)
shift
browsers=("$@")
playwright=(pnpm --filter @resolay/web exec playwright)
export PLAYWRIGHT_BROWSERS_PATH=$libs/browsers

"${playwright[@]}" install "${browsers[@]}"

mkdir -p "$libs/lists/partial" "$libs/cache/archives/partial" "$libs/root"
export APT_CONFIG=$libs/apt.conf
printf 'Dir::State::Lists "%s/lists";\nDir::Cache "%s/cache";\nDebug::NoLocking "true";\n' "$libs" "$libs" > "$APT_CONFIG"
apt-get update
report=$("${playwright[@]}" install-deps --dry-run "${browsers[@]}" 2>&1) || true
echo "$report"
grep -qE '^(All system dependencies are installed|Missing system dependencies)' <<<"$report"
mapfile -t packages < <(grep -oP '^  \K[^ ]+$' <<<"$report" || true)
if [ ${#packages[@]} -gt 0 ]; then
  apt-get install --download-only --yes --no-install-recommends "${packages[@]}"
fi
shopt -s nullglob
for deb in "$libs"/cache/archives/*.deb; do dpkg-deb --extract "$deb" "$libs/root"; done

arch=$(uname -m)-linux-gnu
unpacked_libraries=$libs/root/usr/lib/$arch:$libs/root/lib/$arch
keeps_the_callers_libraries='${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"'

failed=0
for browser in "${browsers[@]}"; do
  installations=("$PLAYWRIGHT_BROWSERS_PATH/$browser"-* "$PLAYWRIGHT_BROWSERS_PATH/${browser}_"*)
  if [ ${#installations[@]} -eq 0 ]; then
    echo "playwright install left no $browser in $PLAYWRIGHT_BROWSERS_PATH." >&2
    exit 1
  fi
  for installed in "${installations[@]}"; do
    if [ "$browser" = webkit ]; then
      launchers=("$installed"/minibrowser-*/MiniBrowser)
      if [ ${#launchers[@]} -eq 0 ]; then
        echo "$installed has no minibrowser-*/MiniBrowser launcher to point at $libs/root." >&2
        exit 1
      fi
      for launcher in "${launchers[@]}"; do
        if ! grep -qF "$keeps_the_callers_libraries" "$launcher"; then
          sed -i 's|^export LD_LIBRARY_PATH="\(.*\)"$|export LD_LIBRARY_PATH="\1${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"|' "$launcher"
        fi
        if ! grep -qF "$keeps_the_callers_libraries" "$launcher"; then
          echo "$launcher sets LD_LIBRARY_PATH in a way this script does not know, so WebKit would not find the libraries in $libs/root." >&2
          exit 1
        fi
      done
    fi
    bundled=$(find "$installed" -type f -name '*.so*' -printf '%h\n' | sort -u | paste -sd:)
    while IFS= read -r -d '' file; do
      head -c 4 "$file" | grep -q ELF || continue
      if ! linked=$(LD_LIBRARY_PATH=${bundled:+$bundled:}$unpacked_libraries ldd "$file" 2>&1); then
        if ! grep -qE 'not a dynamic executable|statically linked' <<<"$linked"; then
          echo "ldd failed on $file:" >&2
          echo "$linked" >&2
          failed=1
        fi
        continue
      fi
      if missing=$(grep 'not found' <<<"$linked"); then
        echo "$file misses libraries that are neither in $libs/root nor in the browser's own folders:" >&2
        echo "$missing" >&2
        failed=1
      fi
    done < <(find "$installed" -type f \( -perm -u+x -o -name '*.so*' \) -print0)
  done
done
if [ "$failed" -ne 0 ]; then
  exit 1
fi

printf '<?xml version="1.0"?>\n<fontconfig><dir>%s/root/usr/share/fonts</dir><cachedir>%s/fontconfig</cachedir></fontconfig>\n' "$libs" "$libs" > "$libs/fonts.conf"
unpacked_data=(
  "__EGL_VENDOR_LIBRARY_DIRS=usr/share/glvnd/egl_vendor.d"
  "LIBGL_DRIVERS_PATH=usr/lib/$arch/dri"
  "GBM_BACKENDS_PATH=usr/lib/$arch/gbm"
  "XKB_CONFIG_ROOT=usr/share/X11/xkb"
  "GIO_EXTRA_MODULES=usr/lib/$arch/gio/modules"
  "GST_PLUGIN_SYSTEM_PATH=usr/lib/$arch/gstreamer-1.0"
  "GST_PLUGIN_SCANNER=usr/lib/$arch/gstreamer1.0/gstreamer-1.0/gst-plugin-scanner"
)
{
  echo "PLAYWRIGHT_BROWSERS_PATH=$PLAYWRIGHT_BROWSERS_PATH"
  echo "PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS=1"
  echo "LD_LIBRARY_PATH=$unpacked_libraries"
  echo "FONTCONFIG_FILE=$libs/fonts.conf"
  echo "XDG_DATA_DIRS=$libs/root/usr/share:${XDG_DATA_DIRS:-/usr/local/share:/usr/share}"
  for variable in "${unpacked_data[@]}"; do
    if [ -e "$libs/root/${variable#*=}" ]; then
      echo "${variable%%=*}=$libs/root/${variable#*=}"
    fi
  done
} > "$libs/env"
if [ -n "${GITHUB_ENV:-}" ]; then
  cat "$libs/env" >> "$GITHUB_ENV"
else
  echo "Run Playwright with the variables in $libs/env."
fi
