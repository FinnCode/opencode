#!/usr/bin/env bash
# Installs an OpenCode Work build on macOS, mirroring the Windows setup's behavior:
#   - quits the running app of the same variant,
#   - replaces the .app in /Applications (or ~/Applications when /Applications is not writable),
#   - copies `work-config` into ~/.config/opencodework, skipping files that already exist,
#   - copies the bundled browser engine into
#     ~/Library/Application Support/co.anomaly.opencode.work/browser-engine/<version>,
#   - opens the app unless asked not to (beta never opens by itself).
#
# It never deletes shared data: ~/.config/opencodework, ~/.local/{state,share}/opencodework and
# ~/Library/Application Support/rune-opencodework belong to both variants and to the sessions.
#
#   apps/desktop/scripts/install-work-mac.sh                    # production, default build output
#   apps/desktop/scripts/install-work-mac.sh --variant beta --no-launch
#   apps/desktop/scripts/install-work-mac.sh --app path/to/OpenCode\ Work.app
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
VARIANT=${OPENCODE_WORK_VARIANT:-production}
APP=${OPENCODE_WORK_APP:-}
DEST=${OPENCODE_WORK_DEST:-}
LAUNCH=""

die() { echo "install-work-mac: $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --variant) VARIANT=${2:?--variant needs production or beta}; shift 2 ;;
    --app) APP=${2:?--app needs a path}; shift 2 ;;
    --dest) DEST=${2:?--dest needs a folder}; shift 2 ;;
    --launch) LAUNCH=1; shift ;;
    --no-launch) LAUNCH=0; shift ;;
    -h|--help) sed -n '2,18p' "$0"; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done

[ "$(uname -s)" = Darwin ] || die "macOS only (run this on a Mac)"

case "$VARIANT" in
  production)
    APP_NAME="OpenCode Work"
    BUNDLE_ID="ai.opencode.work"
    ;;
  beta)
    APP_NAME="OpenCode Work Beta"
    BUNDLE_ID="ai.opencode.work.beta"
    ;;
  *) die "unknown variant '$VARIANT'" ;;
esac

if [ -z "$APP" ]; then
  APP="$ROOT/out/work-mac/$APP_NAME.app"
fi
[ -d "$APP" ] || die "app not found: $APP (build it with build-work-mac.sh first)"
APP=$(cd "$(dirname "$APP")" && pwd -P)/$(basename "$APP")

if [ -z "$DEST" ]; then
  if [ -w /Applications ]; then DEST=/Applications; else DEST="$HOME/Applications"; fi
fi
mkdir -p "$DEST"
DEST=$(cd "$DEST" && pwd -P)
TARGET="$DEST/$APP_NAME.app"

# Production opens after install unless told otherwise; beta stays closed unless --launch.
if [ -z "$LAUNCH" ]; then
  if [ "$VARIANT" = beta ]; then LAUNCH=0; else LAUNCH=1; fi
fi

echo "quitting $APP_NAME"
osascript -e "tell application id \"$BUNDLE_ID\" to quit" >/dev/null 2>&1 || true
for _ in 1 2 3 4 5 6; do
  pgrep -f "$TARGET/Contents/MacOS/" >/dev/null 2>&1 || break
  sleep 1
done
if pgrep -f "$TARGET/Contents/MacOS/" >/dev/null 2>&1; then
  pkill -f "$TARGET/Contents/MacOS/" || true
  sleep 1
fi

echo "installing $TARGET"
rm -rf "$TARGET"
ditto "$APP" "$TARGET"

# Seed the Work config bundle without overwriting anything the user already has.
CONFIG_SRC="$TARGET/Contents/Resources/work-config"
CONFIG_DST="$HOME/.config/opencodework"
if [ -d "$CONFIG_SRC" ]; then
  while IFS= read -r -d '' src; do
    rel=${src#"$CONFIG_SRC/"}
    out="$CONFIG_DST/$rel"
    [ -e "$out" ] && continue
    mkdir -p "$(dirname "$out")"
    if [ "$rel" = "opencode.json" ]; then
      sed "s|__HOME__|$HOME|g" "$src" > "$out"
    else
      cp "$src" "$out"
    fi
  done < <(find "$CONFIG_SRC" -type f -print0)
  echo "config kept/added in $CONFIG_DST"
fi

# Install bundled engine versions the user does not have yet.
ENGINE_SRC="$TARGET/Contents/Resources/work-engine"
ENGINE_DST="$HOME/Library/Application Support/co.anomaly.opencode.work/browser-engine"
if [ -d "$ENGINE_SRC" ]; then
  for dir in "$ENGINE_SRC"/*/; do
    [ -d "$dir" ] || continue
    ver=$(basename "$dir")
    [ -e "$ENGINE_DST/$ver" ] && continue
    mkdir -p "$ENGINE_DST"
    ditto "$dir" "$ENGINE_DST/$ver"
    echo "installed bundled browser engine $ver"
  done
fi

if [ "$LAUNCH" = 1 ]; then
  echo "launching $TARGET"
  open "$TARGET"
fi

echo "done"
