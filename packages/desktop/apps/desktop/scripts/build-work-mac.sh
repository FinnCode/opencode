#!/usr/bin/env bash
# Builds the OpenCode Work macOS app (production or beta) on top of the upstream `build-app.sh`.
#
# The upstream script only knows the official OpenCode identities. This wrapper compiles the Work
# identity in, stages the Work payload (`work-config` and, when given, a locally built browser
# engine) into the app bundle, re-signs ad-hoc, and packs `.zip` and `.dmg` beside the `.app`.
#
#   apps/desktop/scripts/build-work-mac.sh                         # production, release
#   apps/desktop/scripts/build-work-mac.sh --variant beta
#   apps/desktop/scripts/build-work-mac.sh --profile release-quick --engine "$ENGINE_DIR"
#
# Environment:
#   OPENCODE_WORK_ENGINE          built engine version folder holding `OpenCode Browser Engine.app`
#   OPENCODE_RUNE_CLI_BIN         reuse an installed opencode-cli instead of fetching from npm
#   OPENCODE_RUNE_VERSION         version stamped into the app (default 2.6.7)
#   OPENCODE_RUNE_PROFILE         cargo profile (default release)
#   OPENCODE_WORK_OUT             output folder (default <desktop>/out/work-mac)
#   OPENCODE_BROWSER_ENGINE_TRUST trust rule compiled in; defaults to `local` when an engine is
#                                 staged, because a locally built engine is not signed by
#                                 OpenCode's Developer ID team
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
VARIANT=${OPENCODE_WORK_VARIANT:-production}
VERSION=${OPENCODE_RUNE_VERSION:-2.6.7}
PROFILE=${OPENCODE_RUNE_PROFILE:-release}
OUT=${OPENCODE_WORK_OUT:-"$ROOT/out/work-mac"}
ENGINE=${OPENCODE_WORK_ENGINE:-}

die() { echo "build-work-mac: $*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --variant) VARIANT=${2:?--variant needs production or beta}; shift 2 ;;
    --version) VERSION=${2:?--version needs a value}; shift 2 ;;
    --profile) PROFILE=${2:?--profile needs a value}; shift 2 ;;
    --out) OUT=${2:?--out needs a folder}; shift 2 ;;
    --engine) ENGINE=${2:?--engine needs a folder}; shift 2 ;;
    -h|--help) sed -n '2,22p' "$0"; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done

[ "$(uname -s)" = Darwin ] || die "macOS only (run this on a Mac)"

case "$VARIANT" in
  production)
    APP_NAME="OpenCode Work"
    BUNDLE_ID="ai.opencode.work"
    URL_SCHEME="opencode-work"
    CHANNEL="stable"
    SUFFIX=""
    ;;
  beta)
    APP_NAME="OpenCode Work Beta"
    BUNDLE_ID="ai.opencode.work.beta"
    URL_SCHEME="opencode-work-beta"
    CHANNEL="beta"
    SUFFIX="-Beta"
    ;;
  *) die "unknown variant '$VARIANT'" ;;
esac

if [ -n "$ENGINE" ]; then
  [ -d "$ENGINE/OpenCode Browser Engine.app" ] || die "not an engine version folder (missing 'OpenCode Browser Engine.app'): $ENGINE"
  ENGINE=$(cd "$ENGINE" && pwd -P)
  ENGINE_VER=$(basename "$ENGINE")
  # A locally built engine carries no Developer ID signature, so the release build's default
  # publisher rule would refuse it. The trust rule is compiled in (option_env), so it must be set
  # before build-app.sh runs. Callers can still pin another rule explicitly.
  : "${OPENCODE_BROWSER_ENGINE_TRUST:=local}"
else
  echo "build-work-mac: no engine staged (pass --engine); the browser pane will have to fetch one" >&2
fi

export OPENCODE_RUNE_VERSION="$VERSION"
export OPENCODE_RUNE_BUILD_CHANNEL="$CHANNEL"
export OPENCODE_RUNE_PROFILE="$PROFILE"
export OPENCODE_RUNE_APP_NAME="$APP_NAME"
export OPENCODE_RUNE_BUNDLE_ID="$BUNDLE_ID"
export OPENCODE_RUNE_URL_SCHEME="$URL_SCHEME"
export OPENCODE_RUNE_WINDOW_TITLE="$APP_NAME"
export OPENCODE_RUNE_SQUIRREL_BRIDGE=0
export OPENCODE_RUNE_LEGACY_MACOS_TRAMPOLINE=0
export OPENCODE_RUNE_BUNDLE_CLI=${OPENCODE_RUNE_BUNDLE_CLI:-1}
[ -n "${OPENCODE_BROWSER_ENGINE_TRUST:-}" ] && export OPENCODE_BROWSER_ENGINE_TRUST

mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd -P)

bash "$ROOT/apps/desktop/scripts/build-app.sh" "$OUT"

APP="$OUT/$APP_NAME.app"
[ -d "$APP" ] || die "build-app.sh did not produce $APP"

# The Work config bundle the setup installs on Windows; install-work-mac.sh copies it into
# ~/.config/opencodework without overwriting files that already exist.
rm -rf "$APP/Contents/Resources/work-config"
ditto "$ROOT/apps/installer/bundle" "$APP/Contents/Resources/work-config"

if [ -n "$ENGINE" ]; then
  rm -rf "$APP/Contents/Resources/work-engine"
  mkdir -p "$APP/Contents/Resources/work-engine"
  ditto "$ENGINE" "$APP/Contents/Resources/work-engine/$ENGINE_VER"
fi

# New resources sit under the app's seal; re-sign ad-hoc so the bundle still verifies.
codesign --force --deep --sign - "$APP"
codesign --verify --deep --strict "$APP"

ARCH=$(uname -m)
STEM="$OUT/OpenCode-Work$SUFFIX-$VERSION-macos-$ARCH"
rm -f "$STEM.zip" "$STEM.dmg"
ditto -c -k --sequesterRsrc --keepParent "$APP" "$STEM.zip"

DMG_STAGE=$(mktemp -d "${TMPDIR:-/tmp}/opencode-work-dmg.XXXXXX")
cp -R "$APP" "$DMG_STAGE/"
ln -s /Applications "$DMG_STAGE/Applications"
hdiutil create -quiet -volname "$APP_NAME" -srcfolder "$DMG_STAGE" -ov -format UDZO "$STEM.dmg"
rm -rf "$DMG_STAGE"

echo "$APP"
echo "$STEM.zip"
echo "$STEM.dmg"
