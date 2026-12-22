#!/bin/bash
# Rebuilds WebDriverAgent with the signing set up in Xcode and installs it on the iPhone again.
# Arguments: <iPhone UDID> [Apple team ID]
DIR="$(cd "$(dirname "$0")" && pwd)"
UDID="$1"
TEAM="$2"

PROJECT="$(find "$HOME/.appium" -maxdepth 8 -name WebDriverAgent.xcodeproj -type d 2>/dev/null | head -1)"
if [ -z "$PROJECT" ]; then
  echo "WebDriverAgent project not found under ~/.appium. Run install.command again."
  exit 1
fi
echo "Project: $PROJECT"
echo "iPhone: $UDID"
[ -n "$TEAM" ] && echo "Team: $TEAM"

BUILD="$DIR/run/wda-build"
TEAM_ARGS=()
[ -n "$TEAM" ] && TEAM_ARGS=(DEVELOPMENT_TEAM="$TEAM")

echo ""
echo "Building (1–3 minutes)…"
xcodebuild -project "$PROJECT" -scheme WebDriverAgentRunner -destination "id=$UDID" \
  -derivedDataPath "$BUILD" -allowProvisioningUpdates "${TEAM_ARGS[@]}" build-for-testing \
  | grep -E "error|warning: .*sign|Signing|Provisioning|BUILD|\*\*" || true
if [ "${PIPESTATUS[0]}" -ne 0 ]; then
  echo "Build failed."
  exit 2
fi

APP="$(find "$BUILD/Build/Products" -maxdepth 2 -name 'WebDriverAgentRunner-Runner.app' -type d | head -1)"
if [ -z "$APP" ]; then
  echo "Built app not found in $BUILD."
  exit 3
fi

echo ""
echo "Installing on the iPhone…"
xcrun devicectl device install app --device "$UDID" "$APP" || exit 4
